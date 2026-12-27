const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { findJavaExecutable, javaMajorVersion, javaRuntimeDetails, installedJavaExecutable, SUPPORTED_JAVA_MAJORS, awaitJavaOperation } = require('./java-runtime');
const { DEFAULT_SEGMENT_CONCURRENCY, downloadFile, throwIfAborted } = require('./downloader');
const { userAgent } = require('../../shared/build-info');

const ADOPTIUM_API = 'https://api.adoptium.net/v3';
const AZUL_API = 'https://api.azul.com/metadata/v1/zulu';

function adoptiumPlatform(platform = process.platform) {
  if (platform === 'win32') return 'windows';
  if (platform === 'darwin') return 'mac';
  if (platform === 'linux') return 'linux';
  return undefined;
}

function adoptiumArchitecture(architecture = process.arch) {
  if (architecture === 'x64') return 'x64';
  if (architecture === 'arm64') return 'aarch64';
  if (architecture === 'ia32') return 'x86';
  if (architecture === 'arm' || architecture === 'armv7l') return 'arm';
  return undefined;
}

function unavailableRuntime(majorVersion, platform, architecture, provider = '') {
  return Object.assign(new Error(`未找到适用于 ${platform}/${architecture} 的 ${provider ? `${provider} ` : ''}Java ${majorVersion} JRE，请手动安装对应架构的 Java，并在设置中选择 Java 路径`), {
    code: 'JAVA_RUNTIME_UNAVAILABLE', retryable: false, details: { majorVersion, platform, architecture, provider }
  });
}

function selectRuntimePackage(assets, requiredMajorVersion, platform = process.platform, architecture = process.arch) {
  const expectedOs = adoptiumPlatform(platform);
  const expectedArchitecture = adoptiumArchitecture(architecture);
  const asset = Array.isArray(assets) ? assets.find((entry) => (
    Number(entry?.version?.major) === requiredMajorVersion
    && entry?.binary?.os === expectedOs
    && entry?.binary?.architecture === expectedArchitecture
    && entry?.binary?.image_type === 'jre'
    && entry?.binary?.package?.link
  )) : undefined;
  if (!expectedOs || !expectedArchitecture || !asset) throw unavailableRuntime(requiredMajorVersion, platform, architecture, 'Adoptium');
  const link = new URL(String(asset.binary.package.link));
  if (link.protocol !== 'https:') throw new Error('Java 运行时下载地址不安全');
  const packageName = path.basename(String(asset.binary.package.name ?? `java-${requiredMajorVersion}.${platform === 'win32' ? 'zip' : 'tar.gz'}`));
  const ext = platform === 'win32' ? '.zip' : '.tar.gz';
  if (!packageName.toLowerCase().endsWith(ext)) {
    throw new Error('Java 运行时压缩包格式不受支持');
  }
  const checksum = String(asset.binary.package.checksum ?? '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(checksum)) throw new Error('Java 运行时 SHA-256 校验信息不完整');
  return {
    checksum,
    link: link.toString(),
    name: packageName,
    releaseName: String(asset.release_name ?? `Java ${requiredMajorVersion}`),
    size: Number(asset.binary.package.size) || undefined
  };
}

function azulPlatform(platform = process.platform) {
  return platform === 'darwin' ? 'macos' : adoptiumPlatform(platform);
}

function azulArchitecture(architecture = process.arch) {
  if (architecture === 'x64') return 'x86_64';
  if (architecture === 'ia32') return 'i686';
  return adoptiumArchitecture(architecture);
}

function isZuluRuntimePackage(entry, majorVersion, platform, architecture) {
  const osName = { win32: 'win', darwin: 'macosx', linux: 'linux' }[platform];
  const archNames = { x64: ['x64'], arm64: ['aarch64'], ia32: ['i686', 'x86'], arm: ['aarch32hf', 'aarch32', 'arm32hf', 'armv7'], armv7l: ['aarch32hf', 'aarch32', 'arm32hf', 'armv7'] }[architecture];
  const extension = platform === 'win32' ? '.zip' : '.tar.gz';
  const name = String(entry?.name ?? '');
  return Number(entry?.java_version?.[0]) === majorVersion
    && name.includes(`-jre${majorVersion}.`)
    && Boolean(osName && archNames)
    && archNames.some((archName) => name.endsWith(`-${osName}_${archName}${extension}`))
    && (entry.java_package_type === undefined || entry.java_package_type === 'jre')
    && (entry.javafx_bundled === undefined || entry.javafx_bundled === false);
}

function selectZuluRuntimePackage(assets, majorVersion, platform = process.platform, architecture = process.arch) {
  const asset = Array.isArray(assets) ? assets.find((entry) => (
    isZuluRuntimePackage(entry, majorVersion, platform, architecture)
    && entry.java_package_type === 'jre'
    && entry.os === azulPlatform(platform)
    && (['x64', 'ia32'].includes(architecture) ? entry.arch === 'x86'
      : architecture === 'arm64' ? entry.arch === 'aarch64' : ['arm', 'aarch32'].includes(entry.arch))
    && entry.hw_bitness === (['ia32', 'arm', 'armv7l'].includes(architecture) ? 32 : 64)
  )) : undefined;
  if (!asset) throw unavailableRuntime(majorVersion, platform, architecture, 'Azul');
  const link = new URL(String(asset.download_url));
  if (link.protocol !== 'https:' || link.hostname !== 'cdn.azul.com'
    || link.pathname !== `/zulu/bin/${asset.name}` || link.username || link.password) {
    throw new Error('Azul Java 运行时下载地址不安全');
  }
  const checksum = String(asset.sha256_hash ?? '').toLowerCase();
  const size = Number(asset.size);
  if (!/^[a-f0-9]{64}$/.test(checksum) || !Number.isSafeInteger(size) || size <= 0) {
    throw new Error('Azul Java 运行时校验信息不完整');
  }
  return {
    checksum,
    link: link.toString(),
    name: path.basename(asset.name),
    releaseName: `Zulu JRE ${asset.java_version.join('.')}`,
    size
  };
}

async function fetchJson(url, signal) {
  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': userAgent },
    redirect: 'follow',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000)
  });
  if (!response.ok) throw new Error(`Java 运行时信息获取失败（HTTP ${response.status}）`);
  return response.json();
}

async function downloadArchive(url, destination, {
  signal, size, sha256, segmentConcurrency, onProgress = () => {}
} = {}) {
  let expectedSize = size;
  // Official metadata can lag the CDN file size; SHA-256 still verifies the archive.
  try {
    throwIfAborted(signal);
    const probeSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(10000)])
      : AbortSignal.timeout(10000);
    const response = await fetch(url, {
      headers: { Range: 'bytes=0-0', 'Accept-Encoding': 'identity', 'User-Agent': userAgent },
      redirect: 'follow',
      signal: probeSignal
    });
    try {
      const contentRange = /^bytes 0-0\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
      const serverSize = response.status === 206 && contentRange
        ? Number(contentRange[1])
        : response.status === 200 ? Number(response.headers.get('content-length')) : undefined;
      if (Number.isSafeInteger(serverSize) && serverSize > 0) expectedSize = serverSize;
    } finally {
      if (response.body) await response.body.cancel().catch(() => {});
    }
  } catch {
    throwIfAborted(signal);
  }
  throwIfAborted(signal);
  onProgress({ receivedBytes: 0, totalBytes: expectedSize });
  const result = await downloadFile({
    label: 'Java JRE',
    urls: [url],
    destination,
    size: expectedSize,
    sha256,
    signal,
    segmentConcurrency,
    onBytes: (receivedBytes) => onProgress({ receivedBytes, totalBytes: expectedSize })
  });
  return { ...result, expectedSize };
}

async function fileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  const file = await fs.open(filePath, 'r');
  try {
    for await (const chunk of file.createReadStream()) hash.update(chunk);
  } finally {
    await file.close().catch(() => {});
  }
  return hash.digest('hex');
}

async function findJavaInDirectory(root, executableName) {
  const queue = [{ directory: root, depth: 0 }];
  while (queue.length > 0) {
    const { directory, depth } = queue.shift();
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const candidate = path.join(directory, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === executableName) return candidate;
      if (entry.isDirectory() && depth < 6) queue.push({ directory: candidate, depth: depth + 1 });
    }
  }
  return undefined;
}

// A failed Java install leaves an extraction of hundreds of megabytes beside the
// JVM that usually survives it. Windows can hold the freshly written files open
// for a moment, so deletion gets one retry before the directory is given up on;
// the caller always ignores the outcome because cleanup never changes the result.
const TRANSIENT_CLEANUP_CODES = ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'];

async function removeTemporaryDirectory(directory) {
  try {
    await fs.rm(directory, { recursive: true, force: true });
  } catch (error) {
    if (error?.code === 'ENOENT' || !TRANSIENT_CLEANUP_CODES.includes(error.code)) return;
    await delay(100);
    await fs.rm(directory, { recursive: true, force: true });
  }
}

class ManagedJavaRuntime {
  constructor({
    gameDirectory,
    extractArchive,
    findSystemJava = findJavaExecutable,
    probeJava = javaMajorVersion,
    probeJavaDetails,
    fetchRuntimeAssets = fetchJson,
    download = downloadArchive,
    segmentConcurrency = DEFAULT_SEGMENT_CONCURRENCY,
    platform = process.platform,
    architecture = process.arch
  } = {}) {
    this.gameDirectory = gameDirectory;
    this.extractArchive = extractArchive;
    this.findSystemJava = findSystemJava;
    this.probeJava = probeJava;
    this.probeJavaDetails = probeJavaDetails ?? (probeJava === javaMajorVersion ? javaRuntimeDetails : undefined);
    this.fetchRuntimeAssets = fetchRuntimeAssets;
    this.download = download;
    this.segmentConcurrency = segmentConcurrency;
    this.platform = platform;
    this.architecture = architecture === 'armv7l' ? 'arm' : architecture;
    this.installing = new Map();
  }

  runtimeRoot(majorVersion) {
    return path.join(this.gameDirectory, 'runtime', 'melody', `java-${majorVersion}-${this.architecture}`);
  }

  async installedExecutable(majorVersion, signal) {
    return installedJavaExecutable(this.gameDirectory, majorVersion, this.probeJava, {
      architecture: this.architecture, platform: this.platform, signal
    });
  }

  async resolveForGame(explicitPath, requiredMajorVersion, savedRuntimes = [], onProgress = () => {}, signal) {
    throwIfAborted(signal);
    const candidates = [explicitPath, ...savedRuntimes.map((entry) => entry?.path)];
    const seen = new Set();
    const savedCandidates = [];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) continue;
      const normalized = path.normalize(candidate);
      const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
      if (seen.has(key)) continue;
      seen.add(key);
      savedCandidates.push(normalized);
    }
    if (savedCandidates.length) {
      try {
        const preferred = typeof explicitPath === 'string' && path.isAbsolute(explicitPath) ? path.normalize(explicitPath) : undefined;
        const executable = await findJavaExecutable(preferred, requiredMajorVersion, this.probeJava,
          async () => savedCandidates, { signal, onProgress });
        onProgress({ message: `使用 Java ${requiredMajorVersion}：${executable}`, javaPath: executable, majorVersion: requiredMajorVersion });
        return executable;
      } catch {
        throwIfAborted(signal);
      }
    }
    // No compatible saved path: use the existing system/managed lookup, without treating
    // the user's preferred path as a mandatory version override.
    const executable = await this.resolve(undefined, requiredMajorVersion, onProgress, signal);
    onProgress({ message: `使用 Java ${requiredMajorVersion}：${executable}`, javaPath: executable, majorVersion: requiredMajorVersion });
    return executable;
  }

  async resolve(explicitPath, requiredMajorVersion, onProgress = () => {}, signal) {
    throwIfAborted(signal);
    const findSystem = () => awaitJavaOperation(this.findSystemJava(explicitPath, requiredMajorVersion,
      this.probeJava, undefined, { signal, onProgress }), signal);
    onProgress({ message: `正在查找${Number.isInteger(requiredMajorVersion) ? ` Java ${requiredMajorVersion}` : ' Java'} 运行环境…` });
    if (!Number.isInteger(requiredMajorVersion)) {
      const executable = await findSystem();
      throwIfAborted(signal);
      return executable;
    }
    try {
      const executable = await findSystem();
      throwIfAborted(signal);
      onProgress({ message: `使用 Java ${requiredMajorVersion}：${executable}`, javaPath: executable, majorVersion: requiredMajorVersion });
      return executable;
    } catch (error) {
      throwIfAborted(signal);
      if (explicitPath) throw new Error(`手动指定的 Java 不可用或版本不兼容：${error.message}。请在设置中重新指定或切换自动检测`);
    }
    onProgress({ message: `正在检查启动器已安装的 Java ${requiredMajorVersion}…` });
    const installed = await awaitJavaOperation(this.installedExecutable(requiredMajorVersion, signal), signal);
    throwIfAborted(signal);
    if (installed) {
      onProgress({ message: `使用 Java ${requiredMajorVersion}：${installed}`, javaPath: installed, majorVersion: requiredMajorVersion });
      return installed;
    }
    throw new Error(`该游戏版本需要 Java ${requiredMajorVersion}，请在设置的 Java 环境旁下载对应运行环境，或选择已安装的 Java ${requiredMajorVersion}`);
  }

  async ensureInstalled(majorVersion, onProgress = () => {}, signal) {
    if (!SUPPORTED_JAVA_MAJORS.includes(majorVersion)) throw new Error('请选择 Java 8、16、17、21 或 25');
    throwIfAborted(signal);
    onProgress({ message: `正在检查已安装的 Java ${majorVersion}…`, majorVersion });
    const installed = await awaitJavaOperation(this.installedExecutable(majorVersion, signal), signal);
    throwIfAborted(signal);
    if (installed) return installed;
    const pending = this.installing.get(majorVersion);
    if (pending) return pending;
    const installation = this.install(majorVersion, onProgress, signal);
    this.installing.set(majorVersion, installation);
    try {
      return await installation;
    } finally {
      if (this.installing.get(majorVersion) === installation) this.installing.delete(majorVersion);
    }
  }

  async runtimePackage(majorVersion, provider, signal) {
    throwIfAborted(signal);
    if (provider === 'azul') {
      const query = new URLSearchParams({
        java_version: String(majorVersion),
        os: azulPlatform(this.platform),
        arch: azulArchitecture(this.architecture),
        hw_bitness: String(['ia32', 'arm'].includes(this.architecture) ? 32 : 64),
        archive_type: this.platform === 'win32' ? 'zip' : 'tar.gz',
        java_package_type: 'jre',
        javafx_bundled: 'false',
        release_status: 'ga',
        availability_types: 'CA',
        latest: 'true'
      });
      const assets = await this.fetchRuntimeAssets(`${AZUL_API}/packages/?${query}`, signal);
      throwIfAborted(signal);
      const candidate = Array.isArray(assets) ? assets.find((entry) => (
        isZuluRuntimePackage(entry, majorVersion, this.platform, this.architecture)
        && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(String(entry.package_uuid ?? ''))
      )) : undefined;
      if (!candidate) throw unavailableRuntime(majorVersion, this.platform, this.architecture, 'Azul');
      const details = await this.fetchRuntimeAssets(`${AZUL_API}/packages/${candidate.package_uuid}/`, signal);
      throwIfAborted(signal);
      return selectZuluRuntimePackage([details], majorVersion, this.platform, this.architecture);
    }
    const apiUrl = `${ADOPTIUM_API}/assets/latest/${majorVersion}/hotspot?architecture=${adoptiumArchitecture(this.architecture)}&image_type=jre&os=${adoptiumPlatform(this.platform)}&vendor=eclipse`;
    const assets = await this.fetchRuntimeAssets(apiUrl, signal);
    throwIfAborted(signal);
    return selectRuntimePackage(assets, majorVersion, this.platform, this.architecture);
  }

  async install(majorVersion, onProgress, signal) {
    throwIfAborted(signal);
    if (typeof this.extractArchive !== 'function') throw new Error('Java 运行时解压服务不可用');
    const os = adoptiumPlatform(this.platform);
    const architecture = adoptiumArchitecture(this.architecture);
    if (!os || !architecture) throw unavailableRuntime(majorVersion, this.platform, this.architecture);
    onProgress({ message: `正在获取 Java ${majorVersion} 运行时…`, majorVersion });
    const baseRoot = path.join(this.gameDirectory, 'runtime', 'melody');
    let archivePath;
    let runtimePackage;
    const temporaryRoot = path.join(baseRoot, `.java-${majorVersion}-${this.architecture}-${process.pid}-${crypto.randomUUID()}`);
    await fs.mkdir(baseRoot, { recursive: true });
    try {
      for (const provider of ['azul', 'adoptium']) {
        try {
          runtimePackage = await this.runtimePackage(majorVersion, provider, signal);
          archivePath = path.join(baseRoot, `.java-${majorVersion}-${this.architecture}-${crypto.randomUUID()}-${runtimePackage.name}`);
          onProgress({ message: `正在下载 Java ${majorVersion} JRE…`, majorVersion, totalBytes: runtimePackage.size });
          const downloadResult = await this.download(runtimePackage.link, archivePath, {
            signal,
            size: runtimePackage.size,
            sha256: runtimePackage.checksum,
            segmentConcurrency: this.segmentConcurrency,
            onProgress: (progress) => onProgress({
              message: `正在下载 Java ${majorVersion} JRE…`,
              majorVersion,
              ...progress
            })
          });
          throwIfAborted(signal);
          const expectedSize = this.download === downloadArchive
            ? downloadResult.expectedSize : runtimePackage.size;
          if (Number.isFinite(expectedSize)
            && (await fs.stat(archivePath)).size !== expectedSize) {
            throw new Error('Java 运行时文件大小校验失败');
          }
          if (runtimePackage.checksum && await fileSha256(archivePath) !== runtimePackage.checksum) {
            throw new Error('Java 运行时 SHA-256 校验失败');
          }
          throwIfAborted(signal);
          break;
        } catch (error) {
          if (archivePath) await fs.rm(archivePath, { force: true }).catch(() => {});
          throwIfAborted(signal);
          if (error?.name === 'AbortError' || ['ENOSPC', 'EACCES', 'EPERM', 'EROFS'].includes(error.code) || provider === 'adoptium') throw error;
          onProgress({ message: `Azul 源暂不可用，正在切换 Adoptium Java ${majorVersion} JRE…`, majorVersion });
        }
      }
      throwIfAborted(signal);
      onProgress({ message: `正在安装 Java ${majorVersion}…`, majorVersion });
      await fs.mkdir(temporaryRoot, { recursive: true });
      await this.extractArchive(archivePath, temporaryRoot);
      throwIfAborted(signal);
      const executableName = this.platform === 'win32' ? 'java.exe' : 'java';
      const executable = await findJavaInDirectory(temporaryRoot, executableName);
      throwIfAborted(signal);
      if (!executable || await this.probeJava(executable) !== majorVersion) {
        throw new Error(`下载的运行时不是有效的 Java ${majorVersion}`);
      }
      if (this.probeJavaDetails) {
        const details = await this.probeJavaDetails(executable);
        throwIfAborted(signal);
        if (details?.architecture !== this.architecture) {
          throw Object.assign(new Error(`下载的 Java 架构不匹配：需要 ${this.architecture}，实际为 ${details?.architecture ?? '未知'}，请手动安装对应架构的 Java`), {
            code: 'JAVA_ARCHITECTURE_MISMATCH', retryable: false
          });
        }
      }
      throwIfAborted(signal);
      const relativeExecutable = path.relative(temporaryRoot, executable);
      await fs.writeFile(path.join(temporaryRoot, '.melody-runtime.json'), `${JSON.stringify({
        schemaVersion: 1,
        majorVersion,
        architecture: this.architecture,
        releaseName: runtimePackage.releaseName,
        executable: relativeExecutable
      }, null, 2)}\n`, 'utf8');
      const finalRoot = this.runtimeRoot(majorVersion);
      throwIfAborted(signal);
      await fs.rm(finalRoot, { recursive: true, force: true });
      throwIfAborted(signal);
      await fs.rename(temporaryRoot, finalRoot);
      onProgress({ message: `Java ${majorVersion} 安装完成`, majorVersion });
      return path.join(finalRoot, relativeExecutable);
    } finally {
      if (archivePath) await fs.rm(archivePath, { force: true }).catch(() => {});
      // The archive and this directory sit next to the JVM that usually survives
      // the install. When the download or deployment fails, a lock left by the
      // antivirus or the Windows indexer would otherwise strand an extraction of
      // hundreds of megabytes for the rest of this game directory's life, so
      // cleanup gets one retry before it is given up on.
      await removeTemporaryDirectory(temporaryRoot).catch(() => {});
    }
  }
}

module.exports = {
  ADOPTIUM_API,
  AZUL_API,
  ManagedJavaRuntime,
  SUPPORTED_JAVA_MAJORS,
  adoptiumArchitecture,
  adoptiumPlatform,
  azulArchitecture,
  selectRuntimePackage,
  selectZuluRuntimePackage
};
