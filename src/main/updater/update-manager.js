const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { verifyAssetSignature, signatureError, readBoundedText, SIGNATURE_MAX_BYTES } = require('./release-signature');
const { pipeline } = require('node:stream/promises');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { constants: fsConstants } = require('node:fs');
const {
  isPublicBlobUrl, isStableRelease, isTrustedCdnUrl, isTrustedObjectStorageUrl,
  withBlobDownloads, withObjectStorageDownloads
} = require('../../shared/release-metadata');
const { TransactionStore, identity, transactionPaths, archivedBackupPath, assertManagedAncestors } = require('./transaction-store');
const { startInstallHelper, startWindowsHelper } = require('./install-helper');
const { downloadToFile } = require('./update-downloader');
const { rankDownloadCandidates } = require('./update-source-selector');
const { PATCH_MANIFEST_MAX_BYTES, PATCH_MANIFEST_NAME, applyDeltaPatch,
  readPatchManifest, selectPatch } = require('./update-patch');

const UPDATE_CHANNEL = 'updater:state';
const WEBSITE_ORIGIN = 'https://melodyoblivion.xyz';
const WEBSITE_RELEASE_URL = `${WEBSITE_ORIGIN}/api/latest-release`;
const LATEST_RELEASE_URL = 'https://api.github.com/repos/leiming2333/The-Melody-of-Oblivion-Remake/releases/latest';
const OBJECT_STORAGE_ORIGIN = 'https://downloads.melodyoblivion.xyz';
const PLATFORM_KEYWORDS = Object.freeze({ win32: 'Windows', darwin: 'macOS', linux: 'Linux' });
const USER_AGENT = 'melody-of-oblivion-launcher-updater';
const MIRRORED_PACKAGE_SOURCES = Symbol('mirrored-package-sources');

// R2、Blob、GitHub 镜像和官方源通过小流量测速选路，失败后保留其他候选。
const GITHUB_MIRRORS = Object.freeze([
  'https://ghproxy.net',
  'https://gh-proxy.com',
  'https://ghfast.top',
  'https://github.moeyy.xyz'
]);
const API_TIMEOUT_MS = 15000;

function percent(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(100, Math.round(number))) : 0;
}

function normalizeVersion(value) {
  const parts = String(value ?? '').trim().replace(/^v/i, '').split('.');
  const numbers = [0, 0, 0];
  for (let index = 0; index < 3; index += 1) {
    const number = Number(parts[index]);
    numbers[index] = Number.isFinite(number) ? number : 0;
  }
  return numbers;
}

function isNewerVersion(candidate, current) {
  const a = normalizeVersion(candidate);
  const b = normalizeVersion(current);
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index];
  }
  return false;
}

function pickAsset(assets, platform, arch) {
  const keyword = PLATFORM_KEYWORDS[platform];
  if (!keyword) return null;
  const extension = { win32: '.exe', darwin: '.zip', linux: '.AppImage' }[platform];
  const candidates = (Array.isArray(assets) ? assets : []).filter((asset) => (
    typeof asset?.name === 'string'
    && typeof asset?.browser_download_url === 'string'
    && asset.name.includes(keyword)
    && asset.name.endsWith(extension)
    && (platform !== 'win32' || !/-Windows-Setup-/i.test(asset.name))
    && !/[\\/\0\r\n<>:"|?*]/.test(asset.name)
  ));
  if (candidates.length === 0) return null;
  const archKeywords = arch === 'arm' ? ['armv7l', 'arm']
    : arch === 'x64' ? ['x64', 'x86_64'] : [arch];
  for (const archKeyword of archKeywords) {
    const hit = candidates.find((asset) => (
      asset.name.toLowerCase().endsWith(`-${archKeyword}${extension}`.toLowerCase())
    ));
    if (hit) return hit;
  }
  return null;
}

function isGithubUrl(url) {
  return /^https:\/\/(github\.com|api\.github\.com)\//i.test(String(url));
}

function isProtectedCdnUrl(value, tag, assetName) {
  try {
    const url = new URL(value);
    // 即使清单误存了短期签名地址，也应使用不依赖过期许可的公开更新线路。
    url.search = '';
    url.hash = '';
    return isTrustedCdnUrl(url.href, tag, assetName);
  } catch {
    return false;
  }
}

function mirrorUrls(url) {
  if (!isGithubUrl(url)) return [];
  return GITHUB_MIRRORS.map((prefix) => `${prefix}/${url}`);
}

function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw Object.assign(new Error('启动器更新已取消'), { name: 'AbortError', code: 'ABORT_ERR' });
}

function errorMessage(error) {
  return error?.message ?? String(error);
}

function errorCode(error) {
  return error?.code ?? error?.cause?.code ?? null;
}

function isNetworkError(error) {
  const code = errorCode(error);
  if (code && ['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH'].includes(code)) {
    return true;
  }
  if (isAbortError(error)) return true;
  const message = errorMessage(error).toLowerCase();
  return message.includes('fetch failed') || message.includes('network') || message.includes('socket hang up');
}

function formatBytes(bytes) {
  const value = typeof bytes === 'bigint' ? bytes : BigInt(Math.max(0, Number(bytes) || 0));
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let current = value;
  let unitIndex = 0;
  while (current >= 1024n && unitIndex < units.length - 1) {
    current /= 1024n;
    unitIndex += 1;
  }
  return `${current}${units[unitIndex]}`;
}

function parseSha256(text) {
  const match = String(text ?? '').match(/[a-f0-9]{64}/i);
  return match ? match[0].toLowerCase() : null;
}

async function sha256File(filePath, signal) {
  const hash = crypto.createHash('sha256');
  await pipeline(createReadStream(filePath), hash, { signal });
  return hash.digest('hex');
}

class UpdateManager {
  constructor({
    app,
    BrowserWindow,
    ipcMain,
    settingsStore = null,
    fetchImpl = globalThis.fetch,
    downloadFile = downloadToFile,
    rankCandidates = downloadFile === downloadToFile ? rankDownloadCandidates : null,
    fileSystem = fs,
    hashFile = sha256File,
    trustedKeys = require('./release-trust.json').keys,
    spawnProcess = spawn,
    runCommand = promisify(execFile),
    startHelper = startInstallHelper,
    installationTarget = null,
    shell = null,
    onUpdateAvailable = null,
    onUpdateReady = null,
    onStateChange = null,
    parentPid = process.pid,
    startLegacyHelper = null,
    platform = process.platform,
    arch = process.arch,
    env = process.env
  } = {}) {
    this.app = app;
    this.BrowserWindow = BrowserWindow;
    this.ipcMain = ipcMain;
    this.settingsStore = settingsStore;
    this.fetchImpl = fetchImpl;
    this.downloadFile = downloadFile;
    this.rankCandidates = rankCandidates;
    this.fileSystem = fileSystem;
    this.hashFile = hashFile;
    this.trustedKeys = trustedKeys;
    this.verifiedSignatures = new Map();
    this.spawnProcess = spawnProcess;
    this.runCommand = runCommand;
    this.startHelper = startHelper;
    this.installationTarget = installationTarget;
    this.shell = shell;
    this.onUpdateAvailable = onUpdateAvailable;
    this.onUpdateReady = onUpdateReady;
    this.onStateChange = onStateChange;
    this.parentPid = parentPid;
    this.startLegacyHelper = startLegacyHelper;
    this.platform = platform;
    this.arch = arch;
    this.env = env;
    this.started = false;
    this.release = null;
    this.updateFilePath = null;
    this.notifiedVersion = null;
    this.store = null;
    this.initialized = false;
    this.initializing = null;
    this.transaction = null;
    this.operation = null;
    this.operationPromise = null;
    this.state = {
      platform,
      status: app?.isPackaged ? 'idle' : 'unavailable',
      currentVersion: app?.getVersion?.() ?? '0.0.0',
      availableVersion: null,
      progress: 0,
      installAction: null,
      canCancel: false,
      recovery: null,
      manualInstallReason: null,
      rollbackAvailable: false,
      rollbackVersion: null,
      message: app?.isPackaged ? '尚未检查更新' : '开发模式不检查更新'
    };
  }

  publicState() {
    return { ...this.state, recovery: this.state.recovery ? { ...this.state.recovery,
      actions: [...this.state.recovery.actions] } : null };
  }

  getInstallationTarget() {
    if (this.installationTarget) return path.resolve(this.installationTarget);
    if (this.platform === 'win32') return this.env.PORTABLE_EXECUTABLE_FILE ? path.resolve(this.env.PORTABLE_EXECUTABLE_FILE) : null;
    if (this.platform === 'linux') return this.env.APPIMAGE ? path.resolve(this.env.APPIMAGE) : null;
    if (this.platform === 'darwin') {
      const executable = this.app.getPath?.('exe');
      if (executable && path.basename(path.dirname(executable)) === 'MacOS'
        && path.basename(path.dirname(path.dirname(executable))) === 'Contents') {
        const bundle = path.resolve(executable, '..', '..', '..');
        if (bundle.endsWith('.app')) return bundle;
      }
    }
    return null;
  }

  ensureStore() {
    const target = this.getInstallationTarget();
    if (!target) return null;
    if (!this.store || identity(this.store.target, this.platform) !== identity(target, this.platform)) {
      this.store = new TransactionStore({ directory: path.join(this.app.getPath('userData'), 'updates'),
        target, platform: this.platform, fileSystem: this.fileSystem });
    }
    return this.store;
  }

  async initialize() {
    if (this.initialized) return this.publicState();
    if (this.initializing) return this.initializing;
    this.initializing = (async () => {
      try {
        const store = this.ensureStore();
        if (!store) { this.initialized = true; return this.publicState(); }
        await store.load();
        const record = store.latest();
        if (record?.phase === 'confirmed') {
          const backup = await this.findBackup(record);
          this.setState({ rollbackAvailable: Boolean(backup), rollbackVersion: record.fromVersion });
        }
        if (record && !['confirmed', 'rolled-back', 'abandoned'].includes(record.phase)) {
          this.transaction = record;
          this.updateFilePath = record.downloadPath || record.sourcePath;
          this.setState({ status: record.phase === 'prepared' ? 'downloaded' : 'error',
            availableVersion: record.toVersion, progress: record.phase === 'prepared' ? 100 : 0,
            installAction: 'relaunch', recovery: this.recoveryFor(record),
            message: record.phase === 'prepared' ? '已保留上次下载的更新，可继续安装' : '上次更新尚未确认完成，请选择恢复操作' });
        }
        this.initialized = true;
      } catch (error) {
        this.setState({ status: 'error', errorCode: 'UPDATE_RECOVERY_INVALID', message: error.message,
          recovery: null, canCancel: false });
        throw error;
      }
      return this.publicState();
    })().finally(() => { this.initializing = null; });
    return this.initializing;
  }

  recoveryFor(record) {
    return { transactionId: record.id, phase: record.phase,
      actions: record.phase === 'prepared' ? ['retry', 'keep-current']
        : record.phase === 'awaiting-health' ? ['rollback', 'keep-current'] : ['retry', 'rollback', 'keep-current'],
      message: record.error || '更新尚未确认完成，备份与更新包已保留' };
  }

  async withOperation(runner) {
    if (this.operationPromise) return this.operationPromise;
    const controller = new AbortController();
    this.operation = controller;
    this.setState({ canCancel: true, errorCode: null });
    this.operationPromise = (async () => {
      let result;
      try { result = await runner(controller.signal); }
      finally {
        if (this.operation === controller) {
          this.operation = null;
          this.operationPromise = null;
          this.setState({ canCancel: false });
        }
      }
      return result?.status ? this.publicState() : result;
    })();
    return this.operationPromise;
  }

  async cancel() {
    if (!this.operation || !this.state.canCancel) return this.publicState();
    this.operation.abort();
    await this.operationPromise;
    return this.publicState();
  }

  setState(patch) {
    this.state = { ...this.state, ...patch };
    const state = this.publicState();
    this.onStateChange?.(state);
    for (const window of this.BrowserWindow?.getAllWindows?.() ?? []) {
      if (!window.isDestroyed?.()) window.webContents.send(UPDATE_CHANNEL, state);
    }
    return state;
  }

  start() {
    if (this.started) return;
    this.started = true;
    require('./ipc').registerUpdateIpc({ ipcMain: this.ipcMain, getUpdateManager: () => this });
  }

  async fetchLatestRelease() {
    const candidates = [WEBSITE_RELEASE_URL, LATEST_RELEASE_URL, ...mirrorUrls(LATEST_RELEASE_URL)];
    let websiteRelease = null;
    let lastError = null;
    for (const url of candidates) {
      try {
        const response = await this.fetchImpl(url, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': USER_AGENT },
          signal: AbortSignal.timeout(API_TIMEOUT_MS)
        });
        if (!response.ok) throw new Error(`获取 Release 信息失败（HTTP ${response.status}）`);
        const release = await response.json();
        if (!isStableRelease(release)) throw new Error('Release 信息无效');
        if (url === WEBSITE_RELEASE_URL) {
          websiteRelease = release;
          continue;
        }
        if (websiteRelease && isNewerVersion(websiteRelease.tag_name, release.tag_name)) {
          throw new Error('发布源返回了较旧版本，继续核对最新版本');
        }
        const merged = withObjectStorageDownloads(withBlobDownloads(release, websiteRelease), websiteRelease, OBJECT_STORAGE_ORIGIN);
        return this.withMirroredMacPackage(merged, websiteRelease);
      } catch (error) {
        lastError = error;
      }
    }
    // A cached release can prove an update exists, but cannot prove we are current.
    if (websiteRelease && isNewerVersion(websiteRelease.tag_name, this.state.currentVersion)) {
      const merged = withObjectStorageDownloads(websiteRelease, websiteRelease, OBJECT_STORAGE_ORIGIN);
      return this.withMirroredMacPackage(merged, websiteRelease);
    }
    throw lastError ?? new Error('获取 Release 信息失败');
  }

  async withMirroredMacPackage(release, websiteRelease) {
    const tag = release.tag_name;
    if (this.platform !== 'darwin' || !['arm64', 'x64'].includes(this.arch) || !/^v\d+\.\d+\.\d+$/.test(tag)
      || !isNewerVersion(tag, this.state.currentVersion)) return release;
    const existing = pickAsset(release.assets, this.platform, this.arch);
    if (existing && !existing.storage_only) return release;

    const name = `The-Melody-of-Oblivion-Remake-macOS-${this.arch}.zip`;
    const assets = release.assets.filter(asset => asset?.name !== name);
    const fallback = { ...release, assets };
    if (!this.trustedKeys.length) return fallback;
    const pathname = `/releases/${tag}/${name}`;
    const urls = [`${OBJECT_STORAGE_ORIGIN}${pathname}`];
    if (websiteRelease?.tag_name === tag) {
      const candidates = websiteRelease.assets.filter(asset => asset?.name === name);
      const blobUrl = candidates.length === 1 ? candidates[0].browser_download_url : null;
      if (isPublicBlobUrl(blobUrl)) {
        const parsed = new URL(blobUrl);
        if (parsed.pathname === pathname && !parsed.search) urls.push(parsed.href);
      }
    }

    for (const url of urls) {
      try {
        const signature = await this.fetchSignedAsset(`${url}.sig`, { tag, name });
        const size = signature.size;
        const asset = { name, size, digest: `sha256:${signature.sha256}`, browser_download_url: url,
          [MIRRORED_PACKAGE_SOURCES]: [url, ...urls.filter(candidate => candidate !== url)] };
        this.verifiedSignatures.set(JSON.stringify([tag, name, size]), signature);
        return { ...release, assets: [...assets, asset] };
      } catch {
        // Try the other storage source when its counterpart cannot provide a usable signature.
      }
    }
    return fallback;
  }

  async fetchText(url, signal, validate = null, maxBytes = null) {
    const candidates = [url, ...mirrorUrls(url)];
    let lastError = null;
    for (const candidate of candidates) {
      throwIfAborted(signal);
      try {
        const response = await this.fetchImpl(candidate, {
          headers: { 'User-Agent': USER_AGENT },
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(API_TIMEOUT_MS)]) : AbortSignal.timeout(API_TIMEOUT_MS)
        });
        if (!response.ok) throw new Error(`下载校验文件失败（HTTP ${response.status}）`);
        const text = maxBytes ? await readBoundedText(response, maxBytes) : await response.text();
        if (validate && !validate(text)) throw new Error('下载文件校验失败');
        return text;
      } catch (error) {
        throwIfAborted(signal);
        lastError = error;
      }
    }
    throw lastError ?? new Error('下载校验文件失败');
  }

  releaseAsset(name) {
    return (Array.isArray(this.release?.assets) ? this.release.assets : [])
      .find((asset) => asset?.name === name) ?? null;
  }

  signatureFor(asset) {
    return this.verifiedSignatures.get(JSON.stringify([this.release?.tag_name, asset?.name, asset?.size])) ?? null;
  }

  verifyInstallSignature(record, filePath) {
    if (!this.trustedKeys.length) return;
    const evidence = record?.signature ?? this.signatureFor(this.releaseAsset(path.basename(filePath)));
    if (!evidence) throw signatureError('更新恢复记录缺少签名，请保留当前版本后重新下载更新');
    const verified = verifyAssetSignature(JSON.stringify(evidence), {
      tag: `v${String(record?.toVersion ?? this.state.availableVersion).replace(/^v/, '')}`,
      name: path.basename(filePath)
    }, this.trustedKeys);
    if (verified.sha256 !== (record?.sha256 ?? this.downloadedSha256)) throw signatureError('恢复记录与签名摘要不一致');
  }

  patchTargetId() {
    const platform = { win32: 'windows', darwin: 'macos', linux: 'linux' }[this.platform];
    const arch = this.arch === 'arm' ? 'armv7l' : this.arch;
    return platform && arch ? `${platform}-${arch}` : null;
  }

  patchCdnUrl(tag, name) {
    if (!/^v\d+\.\d+\.\d+$/.test(String(tag ?? '')) || typeof name !== 'string' || !name) return null;
    try {
      const base = new URL(OBJECT_STORAGE_ORIGIN);
      const url = new URL(`/patches/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`, base);
      return url.origin === base.origin && !url.username && !url.password && !url.port
        && !url.search && !url.hash ? url.href : null;
    } catch { return null; }
  }

  async fetchMirroredPatchSignature(name, signal, size) {
    const tag = this.release?.tag_name;
    const filename = `${name}.sig`;
    const url = `${OBJECT_STORAGE_ORIGIN}/releases/${encodeURIComponent(tag)}/${encodeURIComponent(filename)}`;
    if (!isTrustedObjectStorageUrl(url, OBJECT_STORAGE_ORIGIN, tag, filename)) return null;
    return this.fetchSignedAsset(url, { tag, name, size }, signal);
  }

  async fetchSignedAsset(url, expected, signal) {
    let signature;
    await this.fetchText(url, signal, text => {
      signature = verifyAssetSignature(text, expected, this.trustedKeys);
      return true;
    }, SIGNATURE_MAX_BYTES);
    return signature;
  }

  async fetchPatchManifest(signal) {
    const asset = this.releaseAsset(PATCH_MANIFEST_NAME);
    const cdnUrl = this.patchCdnUrl(this.release?.tag_name, PATCH_MANIFEST_NAME);
    let expected;
    let expectedSize;
    if (asset?.browser_download_url) {
      expected = this.trustedKeys.length ? await this.expectedSha256For(asset, signal)
        : /^sha256:([a-f\d]{64})$/i.exec(String(asset.digest ?? ''))?.[1]?.toLowerCase();
      if (!expected) {
        const sidecar = this.releaseAsset(`${PATCH_MANIFEST_NAME}.sha256`);
        if (!sidecar?.browser_download_url) return null;
        expected = parseSha256(await this.fetchText(sidecar.browser_download_url, signal));
      }
    } else if (cdnUrl && this.trustedKeys.length) {
      const signature = await this.fetchMirroredPatchSignature(PATCH_MANIFEST_NAME, signal);
      expected = signature?.sha256;
      expectedSize = signature?.size;
    }
    if (!expected) return null;
    const validate = (value) => {
      const size = Buffer.byteLength(value, 'utf8');
      return size <= PATCH_MANIFEST_MAX_BYTES && (expectedSize === undefined || size === expectedSize)
        && crypto.createHash('sha256').update(value).digest('hex') === expected;
    };
    let text;
    if (cdnUrl) {
      try { text = await this.fetchText(cdnUrl, signal, validate, PATCH_MANIFEST_MAX_BYTES); }
      catch (error) { throwIfAborted(signal); }
    }
    if (text === undefined) {
      if (!asset?.browser_download_url) return null;
      text = await this.fetchText(asset.browser_download_url, signal, validate, PATCH_MANIFEST_MAX_BYTES);
    }
    let value;
    try { value = JSON.parse(text); } catch { return null; }
    try {
      return readPatchManifest(value, {
        currentTag: this.state.currentVersion,
        targetTag: this.release?.tag_name
      });
    } catch { return null; }
  }

  macPatchBasePath(version, assetName) {
    if (this.platform !== 'darwin' || !this.app?.getPath) return null;
    const normalized = String(version ?? '').replace(/^v/i, '');
    if (!/^\d+\.\d+\.\d+$/.test(normalized) || typeof assetName !== 'string'
      || !assetName || assetName === '.' || assetName === '..'
      || /[\\/\u0000-\u001f]/.test(assetName)) return null;
    return path.join(this.app.getPath('userData'), 'update-base', normalized, assetName);
  }

  async loadMacPatchBase(asset, version) {
    if (this.platform !== 'darwin') return null;
    const basePath = this.macPatchBasePath(version, asset?.name);
    if (!basePath) return null;
    let metadata;
    try { metadata = JSON.parse(await this.fileSystem.readFile(`${basePath}.json`, 'utf8')); }
    catch { return null; }
    if (metadata?.schemaVersion !== 1 || metadata.asset !== asset.name
      || metadata.version !== String(version).replace(/^v/i, '')
      || !/^[a-f\d]{64}$/i.test(metadata.sha256 ?? '')
      || !Number.isSafeInteger(metadata.size) || metadata.size <= 0) return null;
    try {
      const stat = await this.fileSystem.stat(basePath);
      if (!stat.isFile() || stat.size !== metadata.size) return null;
      const sha256 = await this.hashFile(basePath);
      return sha256 === metadata.sha256.toLowerCase() ? { path: basePath, sha256, size: stat.size } : null;
    } catch { return null; }
  }

  async preserveMacPatchBase(asset, version, sourcePath, sha256) {
    if (this.platform !== 'darwin' || !sha256) return;
    const basePath = this.macPatchBasePath(version, asset?.name);
    if (!basePath) return;
    try {
      const stat = await this.fileSystem.stat(sourcePath);
      if (!stat.isFile() || stat.size !== Number(asset.size)) return;
      await this.fileSystem.mkdir(path.dirname(basePath), { recursive: true });
      const temporary = `${basePath}.${crypto.randomUUID()}.part`;
      try {
        await this.fileSystem.copyFile(sourcePath, temporary);
        await this.hashFile(temporary).then(hash => {
          if (hash !== sha256) throw new Error('增量基线复制校验失败');
        });
        await this.fileSystem.rename(temporary, basePath);
        const metadataPath = `${basePath}.json`;
        const metadataTemporary = `${metadataPath}.${crypto.randomUUID()}.tmp`;
        await this.fileSystem.writeFile(metadataTemporary, `${JSON.stringify({
          schemaVersion: 1, version: String(version).replace(/^v/i, ''), asset: asset.name,
          size: stat.size, sha256
        }, null, 2)}\n`, { mode: 0o600 });
        await this.fileSystem.rename(metadataTemporary, metadataPath);
      } finally {
        await this.fileSystem.rm(temporary, { force: true }).catch(() => {});
      }
      await this.cleanupMacPatchBases(String(version).replace(/^v/i, ''));
    } catch {
      // The cache is optional; a failed copy must never fail an otherwise valid update.
    }
  }

  async cleanupMacPatchBases(keepVersion) {
    if (this.platform !== 'darwin' || !this.app?.getPath) return;
    const root = path.join(this.app.getPath('userData'), 'update-base');
    const entries = await this.fileSystem.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name === keepVersion || !entry.isDirectory?.() || entry.isSymbolicLink?.()) continue;
      await this.fileSystem.rm(path.join(root, entry.name), { recursive: true, force: true }).catch(() => {});
    }
  }

  async currentPatchBase(asset) {
    if (this.platform === 'darwin') {
      return this.loadMacPatchBase(asset, this.state.currentVersion);
    }
    const target = this.getInstallationTarget();
    if (!target) return null;
    try {
      const stat = await this.fileSystem.stat(target);
      if (!stat.isFile()) return null;
      return { path: target, sha256: await this.hashFile(target), size: stat.size };
    } catch { return null; }
  }

  downloadContext(asset, id = crypto.randomUUID()) {
    const store = this.ensureStore();
    const managed = store ? transactionPaths(store.target, id, this.platform) : null;
    const directory = store
      ? (this.platform === 'darwin'
        ? path.join(path.dirname(store.filePath), 'packages', id)
        : managed.stagingRoot)
      : this.getUpdateDirectory();
    return { store, id, managed, directory, targetPath: path.join(directory, asset.name) };
  }

  downloadSessionPath(store) {
    return store ? path.join(path.dirname(store.filePath), `download-session-${store.key}.json`) : null;
  }

  async discardDownloadSession(sessionPath, store, saved) {
    try {
      if (saved?.key === store.key && typeof saved.assetName === 'string'
          && saved.assetName === path.basename(saved.assetName) && !/[\\/\0]/.test(saved.assetName)) {
        const context = this.downloadContext({ name: saved.assetName }, saved.id);
        // A crash after store.save(record) but before the resume hint is
        // removed must not delete the verified target referenced by the
        // prepared transaction. In that case only discard the hint.
        const referencedByTransaction = store.records.some((record) =>
          record.stagingRoot === context.directory
          || record.sourcePath === context.targetPath || record.downloadPath === context.targetPath);
        if (!referencedByTransaction && context.store === store
            && saved.directory === context.directory && saved.targetPath === context.targetPath) {
          await this.removeOwned(context.directory, { recursive: true, root: this.downloadRoot(store) });
        }
      }
    } catch { /* Fall through and at least invalidate the untrusted hint. */ }
    await this.fileSystem.rm(sessionPath, { force: true }).catch(() => {});
  }

  async loadDownloadSession(asset, expectedSha256) {
    const store = this.ensureStore();
    const sessionPath = this.downloadSessionPath(store);
    if (!sessionPath || !store.persistent || typeof this.fileSystem.readFile !== 'function') return null;
    let saved;
    try {
      saved = JSON.parse(await this.fileSystem.readFile(sessionPath, 'utf8'));
      if (saved?.schemaVersion !== 1 || saved.key !== store.key) return null;
      const size = Number(asset.size);
      const digest = String(expectedSha256).toLowerCase();
      const compatible = saved.platform === this.platform
          && saved.arch === this.arch && saved.tag === this.release?.tag_name && saved.assetName === asset.name
          && saved.size === size && saved.sha256 === digest && /^[a-f\d-]{36}$/i.test(saved.id ?? '');
      if (!compatible) {
        await this.discardDownloadSession(sessionPath, store, saved);
        return null;
      }
      const context = this.downloadContext(asset, saved.id);
      if (saved.directory !== context.directory || saved.targetPath !== context.targetPath) {
        await this.discardDownloadSession(sessionPath, store, saved);
        return null;
      }
      const count = Math.min(Math.max(1, 4), Math.ceil(size / (1024 * 1024)));
      const partialPath = `${context.targetPath}.part`;
      const identity = `${partialPath}:${size}:${digest}:${count}`;
      if (saved.resumeIdentity !== identity || !Array.isArray(saved.completed)
          || saved.completed.length > count
          || saved.completed.some(index => !Number.isInteger(index) || index < 0 || index >= count)
          || new Set(saved.completed).size !== saved.completed.length) {
        await this.discardDownloadSession(sessionPath, store, saved);
        return null;
      }
      const stat = await this.fileSystem.stat(partialPath);
      if (!stat.isFile() || stat.size !== size) {
        await this.discardDownloadSession(sessionPath, store, saved);
        return null;
      }
      return { context, resumeState: { identity, completed: new Set(saved.completed) } };
    } catch {
      // Missing, malformed or stale resume hints are discarded. Segment bytes
      // are never trusted as authentic until the complete file passes its
      // signature-derived SHA-256 check again.
      if (saved?.key === store.key) await this.discardDownloadSession(sessionPath, store, saved);
      return null;
    }
  }

  async writeDownloadSession(sessionPath, descriptor) {
    if (!sessionPath || typeof this.fileSystem.writeFile !== 'function') return;
    await this.fileSystem.mkdir(path.dirname(sessionPath), { recursive: true, mode: 0o700 });
    const temporary = `${sessionPath}.${crypto.randomUUID()}.tmp`;
    try {
      await this.fileSystem.writeFile(temporary, `${JSON.stringify(descriptor, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      await this.fileSystem.rename(temporary, sessionPath);
    } finally {
      await this.fileSystem.rm(temporary, { force: true }).catch(() => {});
    }
  }

  async prepareDownloadDirectory({ store, directory }) {
    if (store) await assertManagedAncestors(this.fileSystem, directory, this.downloadRoot(store));
    await this.fileSystem.mkdir(directory, { recursive: true });
  }

  downloadRoot(store) {
    return path.dirname(this.platform === 'darwin' ? store.filePath : store.target);
  }

  async tryDeltaDownload(asset, signal) {
    let manifest;
    try { manifest = await this.fetchPatchManifest(signal); }
    catch (error) {
      throwIfAborted(signal);
      return null;
    }
    if (!manifest) return null;
    const patch = selectPatch(manifest, {
      from: this.state.currentVersion, assetName: asset.name, target: this.patchTargetId()
    });
    if (!patch) return null;
    let expectedSha256;
    try { expectedSha256 = await this.expectedSha256For(asset, signal); }
    catch (error) {
      throwIfAborted(signal);
      return null;
    }
    if (expectedSha256 !== patch.toSha256 || Number(asset.size) !== patch.toSize) return null;
    const patchAsset = this.releaseAsset(patch.name);
    const patchUrl = patchAsset?.browser_download_url;
    const cdnPatchUrl = this.patchCdnUrl(this.release?.tag_name, patch.name);
    if (!patchUrl && (!cdnPatchUrl || !this.trustedKeys.length)) return null;
    if (this.trustedKeys.length) {
      try {
        const signedDigest = patchUrl ? await this.expectedSha256For(patchAsset, signal)
          : (await this.fetchMirroredPatchSignature(patch.name, signal, patch.size))?.sha256;
        if (signedDigest !== patch.sha256) return null;
      } catch {
        throwIfAborted(signal);
        return null;
      }
    }
    const releasedSize = Number(patchAsset?.size);
    if (Number.isSafeInteger(releasedSize) && releasedSize !== patch.size) return null;
    const releasedDigest = /^sha256:([a-f\d]{64})$/i.exec(String(patchAsset?.digest ?? ''))?.[1]?.toLowerCase();
    if (releasedDigest && releasedDigest !== patch.sha256) return null;
    const base = await this.currentPatchBase(asset);
    if (!base || base.sha256 !== patch.fromSha256) return null;

    const context = this.downloadContext(asset);
    const { store, id, managed, directory, targetPath } = context;
    const temporaryPatch = store ? `${targetPath}.patch.part` : `${targetPath}.${id}.patch.part`;
    const outputPath = store ? targetPath : `${targetPath}.${id}.part`;
    let directoryReady = false;
    let prepared = false;
    this.setState({ status: 'downloading', progress: 0, manualInstallReason: null, recovery: null,
      message: '正在下载增量补丁 0%' });
    try {
      await this.prepareDownloadDirectory(context);
      directoryReady = true;
      await this.assertEnoughStorage(directory, Number(asset.size) + patch.size
        + await this.additionalInstallReserve(asset.size));
      throwIfAborted(signal);
      await this.downloadUpdateFile(cdnPatchUrl ?? patchUrl, patch.name, temporaryPatch, (value) => {
        if (signal.aborted) return;
        const downloaded = percent(value);
        this.setState({ status: 'downloading', progress: downloaded, message: `正在下载增量补丁 ${downloaded}%` });
      }, patchUrl, signal, {
        expectedSize: patch.size, sha256: patch.sha256, segmentThresholdBytes: 1024 * 1024,
        verify: async () => {
          const actual = await this.hashFile(temporaryPatch, signal);
          if (actual !== patch.sha256) {
            throw Object.assign(new Error('增量补丁校验失败'), { code: 'UPDATE_HASH_MISMATCH' });
          }
        }
      });
      throwIfAborted(signal);
      const patchData = await this.fileSystem.readFile(temporaryPatch);
      const removePatch = () => this.fileSystem.rm(temporaryPatch, { force: true });
      await (store ? store.retryFileAccess(removePatch) : removePatch());
      this.setState({ status: 'verifying', progress: 100, message: '正在应用增量补丁…' });
      const result = await applyDeltaPatch({
        oldPath: base.path, patchData, destPath: outputPath,
        expectedSize: asset.size, expectedSha256: expectedSha256, signal,
        onBytes: (bytes) => {
          if (signal.aborted) return;
          const applied = percent(bytes / Math.max(1, asset.size) * 100);
          this.setState({ status: 'verifying', progress: applied, message: `正在应用增量补丁 ${applied}%` });
        }
      });
      const actualSha256 = await this.verifyDownloadedFile(asset, outputPath, signal, expectedSha256);
      if (actualSha256 !== result.sha256) throw new Error('增量补丁输出 SHA-256 不一致');
      if (this.platform === 'linux') await this.fileSystem.chmod(outputPath, 0o755);
      if (this.platform === 'darwin') {
        await this.preserveMacPatchBase(asset, this.release?.tag_name ?? this.state.availableVersion,
          outputPath, actualSha256);
      }
      throwIfAborted(signal);
      if (store) {
        const record = {
          id, platform: this.platform, arch: this.arch, fromVersion: this.state.currentVersion,
          toVersion: this.state.availableVersion, targetPath: store.target, ...managed,
          phase: 'prepared', createdAt: new Date().toISOString(), error: '',
          sourcePath: targetPath, downloadPath: targetPath, sha256: actualSha256,
          signature: this.signatureFor(asset)
        };
        await store.save(record);
        this.transaction = record;
      } else await this.fileSystem.rename(outputPath, targetPath);
      prepared = true;
      this.updateFilePath = targetPath;
      this.downloadedSha256 = actualSha256;
      this.setState({
        status: 'downloaded', progress: 100,
        installAction: this.platform === 'darwin' && !store ? 'open-folder' : 'relaunch',
        message: this.platform === 'darwin' && !store
          ? '增量更新已下载，请解压压缩包并替换旧版本'
          : '增量更新已就绪，重启启动器即可完成更新'
      });
      this.onUpdateReady?.(this.state.availableVersion, this.state.installAction);
      return this.publicState();
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        if (this.transaction?.sha256) {
          this.setState({ status: 'downloaded', progress: 100, installAction: 'relaunch',
            message: '更新已就绪，安装准备已取消' });
        } else {
          this.setState({ status: 'available', progress: 0, message: '更新下载已取消，可重新下载' });
        }
        return this.publicState();
      }
      return null;
    } finally {
      if (directoryReady && !prepared) {
        if (store) await this.removeOwned(directory, { recursive: true, root: this.downloadRoot(store) });
        else {
          await this.fileSystem.rm(temporaryPatch, { force: true }).catch(() => {});
          await this.fileSystem.rm(outputPath, { force: true }).catch(() => {});
        }
      }
    }
  }

  getUpdateDirectory() {
    if (this.platform === 'win32') {
      return this.env.PORTABLE_EXECUTABLE_DIR || path.dirname(process.execPath);
    }
    if (this.platform === 'linux') {
      return this.env.APPIMAGE ? path.dirname(this.env.APPIMAGE) : path.dirname(process.execPath);
    }
    return this.app.getPath('downloads');
  }

  async assertEnoughStorage(directory, size) {
    if (!this.fileSystem.statfs) return;
    const required = BigInt(Math.max(0, Number(size) || 0)) + 64n * 1024n * 1024n;
    const stats = await this.fileSystem.statfs(directory, { bigint: true });
    const available = stats.bavail * stats.bsize;
    if (available < required) {
      const error = new Error(`存储空间不足，无法下载更新（可用 ${formatBytes(available)}，需要 ${formatBytes(required)}）`);
      error.code = 'ENOSPC';
      throw error;
    }
  }

  async additionalInstallReserve(assetSize) {
    const bytes = Number(assetSize);
    if (!Number.isFinite(bytes) || bytes <= 0) return 0;
    if (this.platform === 'linux') {
      // The Linux transaction keeps the running AppImage and a full backup
      // copy while the verified new file is staged on the same volume.
      const target = this.getInstallationTarget();
      return target ? Number(await this.fileSystem.stat(target).then(stat => stat.size, () => 0)) || 0 : 0;
    }
    if (this.platform === 'darwin') {
      // Keep room for the verified ZIP baseline plus a conservative extracted
      // .app estimate; the final size is not known before ditto runs.
      return Math.ceil(bytes * 3);
    }
    return 0;
  }

  checksumAssetFor(updateAsset) {
    const name = String(updateAsset?.name ?? '');
    const candidates = [
      `${name}.sha256`,
      `${name}.sha256.txt`,
      `${name}.sha256sum`,
      `${name}.sha256sum.txt`
    ].map((candidate) => candidate.toLowerCase());
    const assets = Array.isArray(this.release?.assets) ? this.release.assets : [];
    return assets.find((asset) => (
      typeof asset?.name === 'string'
      && candidates.includes(asset.name.toLowerCase())
      && typeof asset?.browser_download_url === 'string'
    )) ?? null;
  }

  async expectedSha256For(updateAsset, signal) {
    if (this.trustedKeys.length) {
      const key = JSON.stringify([this.release?.tag_name, updateAsset?.name, updateAsset?.size]);
      let verified = this.verifiedSignatures.get(key);
      if (!verified) {
        const signature = this.releaseAsset(`${updateAsset?.name}.sig`);
        if (!signature?.browser_download_url) throw signatureError('发布版本缺少独立签名，请从官方发布页核对');
        const expected = { tag: this.release?.tag_name, name: updateAsset?.name, size: Number(updateAsset?.size) };
        if (signature.object_storage_verified === true && isTrustedObjectStorageUrl(signature.object_storage_download_url,
          OBJECT_STORAGE_ORIGIN, this.release?.tag_name ?? '', signature.name)) {
          try { verified = await this.fetchSignedAsset(signature.object_storage_download_url, expected, signal); }
          catch { throwIfAborted(signal); }
        }
        verified ??= await this.fetchSignedAsset(signature.browser_download_url, expected, signal);
        this.verifiedSignatures.set(key, verified);
      }
      return verified.sha256;
    }
    let expectedSha256 = /^sha256:([a-f0-9]{64})$/i.exec(String(updateAsset?.digest ?? ''))?.[1]?.toLowerCase();
    if (!expectedSha256) {
      const checksumAsset = this.checksumAssetFor(updateAsset);
      if (!checksumAsset) throw new Error('更新包校验失败：发布版本缺少 SHA-256 校验信息，请从发布页手动下载');
      expectedSha256 = parseSha256(await this.fetchText(checksumAsset.browser_download_url, signal));
    }
    if (!expectedSha256) throw new Error('更新包校验失败：校验文件内容无效');
    return expectedSha256;
  }

  async verifyDownloadedFile(updateAsset, filePath, signal, expectedSha256) {
    throwIfAborted(signal);
    const expectedSize = Number(updateAsset?.size) || 0;
    if (this.fileSystem.stat && expectedSize > 0) {
      const stat = await this.fileSystem.stat(filePath);
      const actual = Number(stat?.size) || 0;
      if (actual !== expectedSize) throw Object.assign(new Error(`更新包校验失败：文件大小不匹配（期望 ${formatBytes(expectedSize)}，实际 ${formatBytes(actual)}）`), { code: 'UPDATE_SIZE_MISMATCH' });
    }

    expectedSha256 ??= await this.expectedSha256For(updateAsset, signal);
    const actualSha256 = await this.hashFile(filePath, signal);
    throwIfAborted(signal);
    if (expectedSha256 !== actualSha256) throw Object.assign(new Error('更新包校验失败：SHA-256 不匹配，请重试下载'), { code: 'UPDATE_HASH_MISMATCH' });
    return actualSha256;
  }

  async check({ autoDownload = true } = {}) {
    if (!this.app.isPackaged) {
      return this.setState({ status: 'unavailable', message: '开发模式不检查更新' });
    }
    await this.initialize();
    if (this.state.recovery || ['checking', 'downloading', 'verifying', 'downloaded', 'preparing', 'installing'].includes(this.state.status)) return this.publicState();
    this.setState({ status: 'checking', progress: 0, message: '正在检查启动器更新…' });
    try {
      const release = await this.fetchLatestRelease();
      const latest = String(release?.tag_name ?? '').trim();
      if (!latest) throw new Error('Release 信息缺少版本标签');
      this.release = release;
      // 发布源的 tag 比本机旧有两种完全不同的情况：
      // 1. 本机运行的版本比公开版本更新（预发布、本地构建、或发布页尚未更新）。
      //    这时本机就是最新的，应报「已是最新」，而不是报「发布源返回了较旧版本」
      //    让用户以为获取启动器版本失败。
      // 2. 多个发布源互相矛盾（官网缓存比 GitHub 旧），说明本次结果不可信，
      //    这一种仍按失败处理，由 fetchLatestRelease 的重试与回退解决。
      // fetchLatestRelease 已经在多源不一致时抛错，所以走到这里的旧 tag 属于
      // 情况 1。
      if (!isNewerVersion(latest, this.state.currentVersion)) {
        const ahead = isNewerVersion(this.state.currentVersion, latest);
        this.setState({
          status: 'current',
          availableVersion: null,
          progress: 100,
          message: ahead
            ? `已是最新版本 ${this.state.currentVersion}（公开版本为 ${latest.replace(/^v/i, '')}）`
            : `已是最新版本 ${this.state.currentVersion}`
        });
      } else {
        const version = latest.replace(/^v/i, '');
        if (!pickAsset(release.assets, this.platform, this.arch)) {
          throw new Error('Release 中未找到适用于当前系统且签名有效的更新文件，请稍后重试');
        }
        this.setState({
          status: 'available',
          availableVersion: version,
          progress: 0,
          message: `发现新版本 ${version}`
        });
        if (this.notifiedVersion !== version) {
          this.notifiedVersion = version;
          this.onUpdateAvailable?.(version, release?.html_url ?? null, autoDownload);
        }
        if (autoDownload) await this.download();
      }
    } catch (error) {
      const message = isNetworkError(error)
        ? '网络异常，无法检查更新，请检查网络连接'
        : `更新检查失败：${errorMessage(error)}`;
      this.setState({ status: 'error', message });
    }
    return this.publicState();
  }

  downloadCandidates(assetUrl, assetName, githubDownloadUrl = null, objectStorageVerified = false, mirroredUrls = null) {
    if (mirroredUrls) {
      const strict = mirroredUrls.map(url => ({ url, enforceMinSpeed: true }));
      const fallback = mirroredUrls.map(url => ({ url, enforceMinSpeed: false }));
      return [...strict, ...fallback];
    }
    // Send delta patches straight to their sources. The package proxy only
    // knows the eight installer names.
    if (/\.patch$/i.test(String(assetName ?? ''))) {
      const candidates = [];
      const seen = new Set();
      const push = (url, strict) => {
        if (typeof url !== 'string' || !url || seen.has(url)) return;
        seen.add(url);
        candidates.push({ url, enforceMinSpeed: strict });
      };
      // Prefer the immutable R2 mirror, then GitHub and its mirrors.
      push(assetUrl, true);
      if (isGithubUrl(githubDownloadUrl)) {
        for (const url of mirrorUrls(githubDownloadUrl)) push(url, true);
      }
      if (githubDownloadUrl && githubDownloadUrl !== assetUrl) push(githubDownloadUrl, true);
      if (isGithubUrl(assetUrl)) {
        for (const url of mirrorUrls(assetUrl)) push(url, true);
      }
      const fallbackUrl = isGithubUrl(githubDownloadUrl) ? githubDownloadUrl : (assetUrl || githubDownloadUrl);
      if (fallbackUrl) candidates.push({ url: fallbackUrl, enforceMinSpeed: false });
      return candidates;
    }
    const blob = isPublicBlobUrl(assetUrl);
    const objectStorage = objectStorageVerified && isTrustedObjectStorageUrl(assetUrl, OBJECT_STORAGE_ORIGIN,
      this.release?.tag_name ?? '', assetName);
    const tag = this.release?.tag_name ?? '';
    // 旧 CDN 清单可能包含真人授权地址；只有明确验证的新 R2 直链参与后台更新。
    const protectedCdn = isProtectedCdnUrl(assetUrl, tag, assetName);
    if (!blob && !objectStorage && !protectedCdn && !isGithubUrl(assetUrl)) return [{ url: assetUrl, enforceMinSpeed: false }];
    const githubUrl = blob || objectStorage || protectedCdn
      ? isGithubUrl(githubDownloadUrl)
        ? githubDownloadUrl
        : `https://github.com/leiming2333/The-Melody-of-Oblivion-Remake/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`
      : assetUrl;
    if (objectStorage) {
      return [
        { url: assetUrl, enforceMinSpeed: true },
        ...mirrorUrls(githubUrl).map((url) => ({ url, enforceMinSpeed: true })),
        { url: githubUrl, enforceMinSpeed: true },
        { url: githubUrl, enforceMinSpeed: false }
      ];
    }
    const websiteUrl = new URL('/api/download', WEBSITE_ORIGIN);
    websiteUrl.searchParams.set('tag', tag);
    websiteUrl.searchParams.set('asset', assetName);
    websiteUrl.searchParams.set('source', 'blob');
    return [
      { url: blob ? assetUrl : websiteUrl.href, enforceMinSpeed: true },
      ...mirrorUrls(githubUrl).map((url) => ({ url, enforceMinSpeed: true })),
      { url: githubUrl, enforceMinSpeed: true },
      // 所有镜像均不可用时，最后回退官方直连并放宽限速
      { url: githubUrl, enforceMinSpeed: false }
    ];
  }

  async downloadUpdateFile(assetUrl, assetName, targetPath, onProgress, githubDownloadUrl = null, signal,
    { expectedSize, sha256, verify, objectStorageVerified = false, segmentThresholdBytes, mirroredUrls,
      resumeState: suppliedResumeState, onResumeState } = {}) {
    const initialCandidates = this.downloadCandidates(assetUrl, assetName, githubDownloadUrl, objectStorageVerified, mirroredUrls);
    const rankedCandidates = this.rankCandidates
      ? await this.rankCandidates(initialCandidates, { expectedSize, signal }) : initialCandidates;
    const candidates = [...rankedCandidates];
    let resumeState = suppliedResumeState ?? {};
    let lastError = null;
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      const reusedRanges = resumeState.completed instanceof Set && resumeState.completed.size > 0;
      throwIfAborted(signal);
      try {
        onProgress?.(0);
        await this.downloadFile(candidate.url, targetPath, onProgress, {
          enforceMinSpeed: candidate.enforceMinSpeed,
          minSpeedBytesPerSecond: candidate.minSpeedBytesPerSecond,
          expectedSize, sha256, resumeState, signal, segmentThresholdBytes, onResumeState
        });
        await verify?.();
        return candidate.url;
      } catch (error) {
        throwIfAborted(signal);
        if (isAbortError(error)) throw error;
        if (['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'ENOTDIR', 'EISDIR', 'EMFILE', 'ENFILE', 'EIO'].includes(errorCode(error))) throw error;
        if (['UPDATE_SIZE_MISMATCH', 'UPDATE_HASH_MISMATCH'].includes(errorCode(error))) {
          resumeState = {};
          await this.fileSystem.rm(targetPath, { force: true });
          // A healthy source may have inherited a corrupt range from its predecessor.
          // Give it one complete transfer before blaming this source for mixed bytes.
          if (reusedRanges) candidates.splice(index + 1, 0, candidate);
        }
        lastError = error;
      }
    }
    throw lastError ?? new Error('下载更新失败');
  }

  async download() {
    if (!this.app.isPackaged) return this.publicState();
    if (this.operationPromise) return this.publicState();
    if (this.state.status !== 'available') throw new Error('当前没有可下载的启动器更新');
    const asset = pickAsset(this.release?.assets, this.platform, this.arch);
    if (!asset) throw new Error('Release 中未找到适合当前系统的更新文件');
    return this.withOperation(async (signal) => {
      const delta = await this.tryDeltaDownload(asset, signal);
      return delta ?? this.performDownload(asset, signal);
    });
  }

  async performDownload(asset, signal) {
    let expectedSha256;
    try {
      expectedSha256 = await this.expectedSha256For(asset, signal);
    } catch (error) {
      throwIfAborted(signal);
      throw error;
    }
    const resumed = await this.loadDownloadSession(asset, expectedSha256);
    const context = resumed?.context ?? this.downloadContext(asset);
    const { store, id, managed, directory, targetPath } = context;
    const temporaryPath = `${targetPath}.part`;
    const sessionPath = store ? this.downloadSessionPath(store) : null;
    const resumeState = resumed?.resumeState ?? {};
    let sessionWrites = Promise.resolve();
    let sessionTouched = Boolean(resumed);
    const saveResumeState = (state) => {
      if (!sessionPath) return Promise.resolve();
      sessionTouched = true;
      const descriptor = { schemaVersion: 1, key: store.key, platform: this.platform, arch: this.arch,
        tag: this.release?.tag_name, assetName: asset.name, size: Number(asset.size), sha256: expectedSha256,
        id, directory, targetPath, resumeIdentity: state.identity ?? null,
        completed: [...(state.completed ?? [])].sort((left, right) => left - right) };
      sessionWrites = sessionWrites.catch(() => {})
        .then(() => this.writeDownloadSession(sessionPath, descriptor)).catch(() => {});
      return sessionWrites;
    };
    const clearResumeState = async () => {
      if (!sessionTouched) return;
      await sessionWrites.catch(() => {});
      if (sessionPath) await this.fileSystem.rm(sessionPath, { force: true }).catch(() => {});
    };
    let directoryReady = false;
    let prepared = false;
    this.setState({ status: 'downloading', progress: 0, manualInstallReason: null,
      recovery: null, message: '正在后台下载更新 0%' });
    try {
      await this.prepareDownloadDirectory(context);
      directoryReady = true;
      await this.assertEnoughStorage(directory, Number(asset.size) + await this.additionalInstallReserve(asset.size));
      throwIfAborted(signal);
      await saveResumeState(resumeState);
      let sha256;
      if (this.rankCandidates) this.setState({ message: '正在测速并选择更新下载线路…' });
      const primaryUrl = isTrustedObjectStorageUrl(asset.object_storage_download_url, OBJECT_STORAGE_ORIGIN,
        this.release?.tag_name ?? '', asset.name)
        && asset.object_storage_verified === true
        ? asset.object_storage_download_url : asset.browser_download_url;
      await this.downloadUpdateFile(primaryUrl, asset.name, temporaryPath, (value) => {
        if (signal.aborted) return;
        const downloaded = percent(value);
        this.setState({
          status: 'downloading',
          progress: downloaded,
          message: `正在后台下载更新 ${downloaded}%`
        });
      }, asset.github_download_url, signal, {
        expectedSize: Number(asset.size), sha256: expectedSha256,
        objectStorageVerified: asset.object_storage_verified === true,
        mirroredUrls: asset[MIRRORED_PACKAGE_SOURCES],
        resumeState,
        onResumeState: saveResumeState,
        verify: async () => {
          this.setState({ status: 'verifying', progress: 100, message: '正在校验更新包…' });
          sha256 = await this.verifyDownloadedFile(asset, temporaryPath, signal, expectedSha256);
        }
      });
      throwIfAborted(signal);
      if (this.platform === 'linux') await this.fileSystem.chmod(temporaryPath, 0o755);
      if (this.platform === 'darwin') {
        await this.preserveMacPatchBase(asset, this.release?.tag_name ?? this.state.availableVersion,
          temporaryPath, sha256);
      }
      throwIfAborted(signal);
      await this.fileSystem.rename(temporaryPath, targetPath);
      if (store) {
        const record = { id, platform: this.platform, arch: this.arch, fromVersion: this.state.currentVersion,
          toVersion: this.state.availableVersion, targetPath: store.target, ...managed,
          phase: 'prepared', createdAt: new Date().toISOString(), error: '',
          sourcePath: targetPath, downloadPath: targetPath, sha256,
          signature: this.signatureFor(asset) };
        await store.save(record);
        this.transaction = record;
      }
      prepared = true;
      this.updateFilePath = targetPath;
      this.downloadedSha256 = sha256;
      this.setState({
        status: 'downloaded',
        progress: 100,
        installAction: this.platform === 'darwin' && !store ? 'open-folder' : 'relaunch',
        message: this.platform === 'darwin' && !store
          ? '新版本已下载，请解压压缩包并替换旧版本'
          : '新版本已就绪，重启启动器即可完成更新'
      });
      this.onUpdateReady?.(this.state.availableVersion, this.state.installAction);
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        this.setState({ status: 'available', progress: 0, message: '更新下载已取消，可重新下载' });
        return this.publicState();
      }
      const code = errorCode(error);
      const message = String(errorMessage(error));
      const friendly = message.startsWith('更新包校验失败')
        ? message
        : code === 'ENOSPC'
          ? '存储空间不足，无法下载更新'
          : ['EACCES', 'EPERM', 'EROFS'].includes(code)
            ? '没有写入权限，无法保存更新文件'
            : ['SLOW_SOURCE', 'STALL_SOURCE', 'CONNECT_TIMEOUT'].includes(code)
              ? '所有下载源均不可用或速度过慢，请检查网络后重试'
              : isNetworkError(error)
                ? '网络异常，无法下载更新，请检查网络连接'
                : message.startsWith('下载更新失败')
                  ? message
                  : `更新下载失败：${message}`;
      this.setState({ status: 'error', errorCode: code || 'UPDATE_DOWNLOAD_FAILED', message: friendly });
    } finally {
      if (directoryReady && !prepared) {
        if (store) await this.removeOwned(directory, { recursive: true, root: this.downloadRoot(store) });
        else await this.fileSystem.rm?.(temporaryPath, { force: true }).catch(() => {});
      }
      // Once a prepared transaction references the verified target, the resume
      // hint is obsolete. On failure/cancel the staging directory is removed.
      await clearResumeState();
    }
    return this.publicState();
  }

  async finalizeDownload(targetPath) {
    if (this.platform !== 'linux') return targetPath;
    await this.fileSystem.chmod(targetPath, 0o755);
    const currentAppImage = this.env.APPIMAGE;
    if (!currentAppImage) return targetPath;
    if (path.resolve(targetPath) === path.resolve(currentAppImage)) {
      throw new Error('更新包必须位于独立暂存路径');
    }
    const backupPath = `${currentAppImage}.old`;
    let preservedBackup = backupPath;
    try {
      await this.fileSystem.copyFile(currentAppImage, preservedBackup, fsConstants.COPYFILE_EXCL);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      preservedBackup = `${backupPath}-${crypto.randomUUID()}`;
      await this.fileSystem.copyFile(currentAppImage, preservedBackup, fsConstants.COPYFILE_EXCL);
    }
    // Linux rename atomically replaces the pathname; failure leaves the old executable intact.
    // Keep the backup and the verified staged package if committing fails.
    await this.fileSystem.rename(targetPath, currentAppImage);
    return currentAppImage;
  }

  async install() {
    if (this.operationPromise) return this.publicState();
    if (this.state.status !== 'downloaded') throw new Error('更新尚未下载完成');
    if (!this.updateFilePath) throw new Error('更新文件路径无效，请重新下载更新');
    if (this.state.installAction === 'open-folder') {
      this.shell?.showItemInFolder?.(this.updateFilePath);
      return { installing: true };
    }
    return this.withOperation((signal) => this.performInstall(signal));
  }

  async performInstall(signal, { rollback = false } = {}) {
    const record = this.transaction;
    let child = null;
    this.setState({ status: 'preparing', message: rollback ? '正在准备恢复上一版本…' : '正在准备安装更新…' });
    try {
      throwIfAborted(signal);
      if (!record) {
        if (!rollback) this.verifyInstallSignature(null, this.updateFilePath);
        await this.fileSystem.stat?.(this.updateFilePath);
        if (this.downloadedSha256 && await this.hashFile(this.updateFilePath, signal) !== this.downloadedSha256) {
          throw new Error('更新包校验失败：安装前 SHA-256 不匹配');
        }
        if (this.platform === 'win32') {
          if (this.startLegacyHelper) child = await this.startLegacyHelper({ sourcePath: this.updateFilePath, signal });
          else {
            const { launchScript } = require('./windows-replacement');
            child = await startWindowsHelper({ directory: path.dirname(this.updateFilePath), fileSystem: this.fileSystem,
              spawnProcess: this.spawnProcess, signal, makeScript: (options) => launchScript(this.updateFilePath, this.parentPid, options) });
          }
        } else await this.app.relaunch?.();
      } else {
        if (!this.store.valid(record)) throw new Error('更新恢复路径无效');
        await assertManagedAncestors(this.fileSystem, record.targetPath, path.dirname(record.targetPath));
        const targetStat = await this.fileSystem.lstat?.(record.targetPath);
        if (targetStat?.isSymbolicLink()) throw new Error('当前启动器路径不能是符号链接');
        if (this.platform !== 'darwin') record.backupSha256 = await this.hashFile(record.targetPath, signal);
        const packagePath = rollback ? record.sourcePath : (record.downloadPath || record.sourcePath);
        if (!rollback) this.verifyInstallSignature(record, packagePath);
        await assertManagedAncestors(this.fileSystem, packagePath, this.platform === 'darwin' && !record.rollbackOf
          ? path.dirname(this.store.filePath) : path.dirname(record.targetPath));
        const file = await this.fileSystem.lstat?.(packagePath);
        if (file?.isSymbolicLink()) throw new Error('更新文件不能是符号链接');
        if (!rollback && await this.hashFile(packagePath, signal) !== record.sha256) throw new Error('更新包校验失败：安装前 SHA-256 不匹配');
        throwIfAborted(signal);
        if (this.platform === 'darwin' && !rollback) {
          const { prepareMacUpdate } = require('./macos-preparation');
          record.sourcePath = await prepareMacUpdate({ record, fileSystem: this.fileSystem,
            runCommand: this.runCommand, arch: this.arch, signal });
          await this.store.save(record);
        }
        throwIfAborted(signal);
        await this.store.save(record);
        if (this.platform === 'linux') {
          this.setState({ canCancel: false, status: 'installing', message: '正在替换启动器…' });
          record.phase = 'applying';
          await this.store.save(record);
          await this.fileSystem.copyFile(record.targetPath, record.backupPath, fsConstants.COPYFILE_EXCL);
          try { await this.fileSystem.rename(record.sourcePath, record.targetPath); }
          catch (error) { record.phase = 'failed'; record.error = error.message; await this.store.save(record); throw error; }
          record.phase = rollback ? 'rolled-back' : 'awaiting-health';
          await this.store.save(record);
          this.updateFilePath = record.targetPath;
          await this.app.relaunch?.();
        } else {
          child = await this.startHelper({ record, store: this.store, platform: this.platform,
            spawnProcess: this.spawnProcess, parentPid: this.parentPid, signal, rollback });
        }
      }
      throwIfAborted(signal);
      this.setState({ status: 'installing', canCancel: false, message: rollback ? '正在恢复上一版本…' : '正在退出并安装更新…' });
      await this.app.quit?.();
      return { installing: true };
    } catch (error) {
      child?.kill?.();
      if (signal.aborted || isAbortError(error)) {
        this.setState({ status: 'downloaded', canCancel: false, message: '更新安装准备已取消，可稍后继续' });
      } else if (error.code === 'MANUAL_INSTALL_REQUIRED') {
        this.setState({ status: 'downloaded', installAction: 'open-folder', canCancel: false,
          manualInstallReason: error.message, message: error.message });
      } else {
        if (record && !['applying', 'awaiting-health', 'rolled-back'].includes(record.phase)) {
          record.phase = 'failed'; record.error = error.message;
          await this.store.save(record).catch(() => {});
        }
        this.setState({ status: 'error', canCancel: false, errorCode: error.code || 'UPDATE_INSTALL_FAILED',
          message: `更新安装失败：${error.message}`, recovery: record ? this.recoveryFor(record) : null });
      }
      return this.publicState();
    }
  }

  async confirmHealthy() {
    if (!this.app.isPackaged) return this.publicState();
    await this.initialize();
    const store = this.ensureStore();
    if (!store) return this.publicState();
    await store.load();
    const record = store.latest();
    if (!record || !['awaiting-health', 'confirmed'].includes(record.phase)
      || record.toVersion !== this.state.currentVersion || record.arch !== this.arch
      || identity(record.targetPath, this.platform) !== identity(this.getInstallationTarget(), this.platform)) return this.publicState();
    if (this.platform !== 'darwin' && await this.hashFile(record.targetPath) !== record.sha256) {
      return this.setState({ status: 'error', recovery: this.recoveryFor(record), message: '当前启动器文件与更新记录不符，已保留恢复备份' });
    }
    const alreadyConfirmed = record.phase === 'confirmed';
    if (!alreadyConfirmed) {
      record.phase = 'confirmed'; record.confirmedAt = new Date().toISOString(); record.error = '';
      await store.save(record);
    }
    const backup = await this.archiveBackup(store, record);
    await this.cleanupConfirmed(store, record);
    if (alreadyConfirmed) return this.publicState();
    this.transaction = null;
    this.updateFilePath = null;
    this.setState({ status: 'current', recovery: null, availableVersion: null, installAction: null,
      rollbackAvailable: Boolean(backup), rollbackVersion: record.fromVersion,
      message: `已完成更新 ${this.state.currentVersion}` });
    return this.publicState();
  }

  async backupExists(record, backupPath) {
    try {
      await assertManagedAncestors(this.fileSystem, backupPath, path.dirname(record.targetPath));
      const stat = await this.fileSystem.lstat(backupPath);
      return this.platform === 'darwin' ? stat.isDirectory() : stat.isFile();
    } catch { return false; }
  }

  async findBackup(record) {
    const archived = archivedBackupPath(record.targetPath, record.id, this.platform);
    if (await this.backupExists(record, archived)) return archived;
    return await this.backupExists(record, record.backupPath) ? record.backupPath : null;
  }

  async backupMatches(record, backupPath) {
    return this.platform === 'darwin' || (record.backupSha256
      && await this.hashFile(backupPath).then((hash) => hash === record.backupSha256, () => false));
  }

  async archiveBackup(store, record) {
    const current = await this.findBackup(record);
    if (current !== record.backupPath || !await this.backupMatches(record, current)) return current;
    const archived = archivedBackupPath(record.targetPath, record.id, this.platform);
    try {
      await assertManagedAncestors(this.fileSystem, archived, path.dirname(record.targetPath));
      const occupied = await this.fileSystem.lstat(archived).then(() => true, (error) => {
        if (error.code !== 'ENOENT') throw error;
        return false;
      });
      if (occupied) return current;
      await this.fileSystem.mkdir(path.dirname(archived), { recursive: true });
      // Both paths are on the installation volume. The journal retains its old
      // path format for launchers that may still read it after a rollback.
      await store.retryFileAccess(() => this.fileSystem.rename(current, archived));
      return archived;
    } catch { return current; }
  }

  async removeOwned(targetPath, { recursive = false, root = path.dirname(this.store.target) } = {}) {
    if (!this.fileSystem.lstat) return;
    const inspect = async (entryPath) => {
      const stat = await this.fileSystem.lstat(entryPath);
      if (stat.isSymbolicLink()) {
        if (this.platform !== 'darwin') throw new Error('受管路径包含符号链接，已跳过清理');
        const resolvedRoot = await this.fileSystem.realpath(targetPath);
        const resolved = await this.fileSystem.realpath(entryPath);
        if (!resolved.startsWith(`${resolvedRoot}${path.sep}`)) throw new Error('受管路径包含外部链接');
        return;
      }
      if (stat.isDirectory()) {
        for (const entry of await this.fileSystem.readdir(entryPath)) await inspect(path.join(entryPath, entry));
      }
    };
    try {
      await assertManagedAncestors(this.fileSystem, targetPath, root);
      await inspect(targetPath);
      await this.store.retryFileAccess(() => this.fileSystem.rm(targetPath, { recursive, force: true }));
    } catch {
      // Locked or unrecognized paths are retried after a later healthy startup.
    }
  }

  async cleanupConfirmed(store, current) {
    for (const record of store.records) {
      if (!store.valid(record) || !['confirmed', 'rolled-back', 'abandoned', 'failed'].includes(record.phase)) continue;
      if (record.id !== current.id) {
        for (const backupPath of [record.backupPath, archivedBackupPath(record.targetPath, record.id, this.platform)]) {
          if (await this.backupExists(record, backupPath) && await this.backupMatches(record, backupPath)) {
            await this.removeOwned(backupPath, { recursive: this.platform === 'darwin' });
          }
        }
      }
      await this.cleanupStaging(record);
    }
  }

  async cleanupStaging(record) {
    await this.removeOwned(record.stagingRoot, { recursive: true });
    if (this.platform === 'darwin' && record.downloadPath && !record.rollbackOf) {
      await this.removeOwned(path.dirname(record.downloadPath), { recursive: true, root: this.downloadRoot(this.store) });
    }
  }

  async recover(action) {
    await this.initialize();
    if (this.operationPromise) return this.publicState();
    const store = this.ensureStore();
    if (!store) throw new Error('当前安装没有更新恢复记录');
    await store.load();
    const record = store.latest();
    if (!record) throw new Error('当前没有可恢复的更新');
    await assertManagedAncestors(this.fileSystem, record.targetPath, path.dirname(record.targetPath));
    this.transaction = record;
    if (action === 'keep-current') {
      if (record.toVersion === this.state.currentVersion && record.phase === 'awaiting-health') return this.confirmHealthy();
      record.phase = 'abandoned'; record.error = '';
      await store.save(record);
      await this.cleanupStaging(record);
      this.transaction = null;
      this.updateFilePath = null;
      return this.setState({ status: 'idle', recovery: null, installAction: null, message: '已保留当前版本，可重新检查更新' });
    }
    if (action === 'retry') {
      if (record.phase !== 'prepared') {
        const replacement = { ...record, id: crypto.randomUUID(), phase: 'prepared', error: '', createdAt: new Date().toISOString() };
        Object.assign(replacement, transactionPaths(record.targetPath, replacement.id, this.platform));
        const source = record.downloadPath || record.sourcePath;
        const directory = this.platform === 'darwin'
          ? path.join(path.dirname(store.filePath), 'packages', replacement.id) : replacement.stagingRoot;
        await assertManagedAncestors(this.fileSystem, source, this.platform === 'darwin' && !record.rollbackOf
          ? path.dirname(store.filePath) : path.dirname(record.targetPath));
        await assertManagedAncestors(this.fileSystem, directory, this.platform === 'darwin'
          ? path.dirname(store.filePath) : path.dirname(record.targetPath));
        await this.fileSystem.mkdir(directory, { recursive: true });
        replacement.sourcePath = path.join(directory, path.basename(source));
        replacement.downloadPath = replacement.sourcePath;
        await this.fileSystem.copyFile(source, replacement.sourcePath, fsConstants.COPYFILE_EXCL);
        await store.save(replacement);
        this.transaction = replacement;
      }
      this.updateFilePath = this.transaction.downloadPath || this.transaction.sourcePath;
      this.setState({ status: 'downloaded', installAction: 'relaunch', recovery: null });
      return this.install();
    }
    if (action !== 'rollback') throw new Error('更新恢复操作无效');
    if (!this.recoveryFor(record).actions.includes('rollback')) {
      throw new Error('当前更新阶段不能回滚，请先完成或保留当前恢复操作');
    }
    const backupPath = await this.findBackup(record);
    if (!backupPath) throw new Error('上一版本备份无效');
    if (record.backupSha256 && !await this.backupMatches(record, backupPath)) {
      throw new Error('上一版本备份内容已发生变化，无法自动恢复');
    }
    const restored = { ...record, id: crypto.randomUUID(), rollbackOf: record.id, fromVersion: this.state.currentVersion,
      toVersion: record.fromVersion, phase: 'prepared', createdAt: new Date().toISOString(), error: '' };
    Object.assign(restored, transactionPaths(record.targetPath, restored.id, this.platform));
    await assertManagedAncestors(this.fileSystem, restored.stagingRoot, path.dirname(record.targetPath));
    await this.fileSystem.mkdir(restored.stagingRoot, { recursive: true });
    restored.sourcePath = path.join(restored.stagingRoot, path.basename(record.targetPath));
    if (this.platform === 'darwin') await this.fileSystem.cp(backupPath, restored.sourcePath, { recursive: true, dereference: false });
    else await this.fileSystem.copyFile(backupPath, restored.sourcePath, fsConstants.COPYFILE_EXCL);
    restored.downloadPath = restored.sourcePath;
    restored.sha256 = this.platform === 'darwin' ? record.sha256 : await this.hashFile(restored.sourcePath);
    await store.save(restored);
    this.transaction = restored;
    return this.withOperation((signal) => this.performInstall(signal, { rollback: true }));
  }
}

module.exports = {
  GITHUB_MIRRORS,
  UPDATE_CHANNEL,
  UpdateManager,
  downloadToFile,
  isNewerVersion,
  normalizeVersion,
  percent,
  pickAsset
};
