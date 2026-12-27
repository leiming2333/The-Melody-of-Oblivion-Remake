// 整合包安装编排：归档校验与解压、基础游戏与加载器安装、文件下载调度、覆盖文件复制
// 与实例提交。清单解析、受限文件补齐会话、下载缓存、归档与暂存目录各自独立成模块。
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const dns = require('node:dns/promises');
const net = require('node:net');
const crypto = require('node:crypto');
const streamFs = require('node:fs');
const { pipeline } = require('node:stream/promises');
const {
  createDownloadProgressTracker, runPool, safePath, throwIfAborted, writeJsonAtomic
} = require('./downloader');
const {
  MODPACK_EXTENSIONS, isBlockedAddress, isRemoteFailure, modpackError, safeDownloadUrl,
  safeRelativePath, archiveFingerprint, validateModpackFile
} = require('./modpack-common');
const { readModpackManifest, extractModpackArchive } = require('./modpack-archive');
const { downloadModpackFile, hasCachedModpackFile } = require('./modpack-download-cache');
const { STAGING_MARKER, createStagingDirectory, removeStagingDirectory,
  releaseStagingDirectory, cleanupStaleStaging } = require('./modpack-staging');
const { removeModpackTempDirectory, retryPendingModpackTempDirectories } =
  require('./modpack-temp-cleanup');
const { parseModrinthIndex } = require('./modpack-modrinth');
const {
  parseCurseForgeManifest, resolveCurseForgeFile, resolveCurseForgeMetadata
} = require('./modpack-curseforge');
const { recoverySessionMethods } = require('./modpack-recovery-session');
// 实例 ID 的格式约束只维护一份，避免与 launch-target 里的同名正则在两处漂移。
const { INSTANCE_ID_PATTERN } = require('./instance-id');

const ARCHIVE_CACHE_DIR = 'modpack-archives';

async function validatePublicDownloadUrl(value, lookupHost = defaultLookupHost) {
  const validated = safeDownloadUrl(value);
  const hostname = new URL(validated).hostname;
  if (net.isIP(hostname)) return validated;
  const addresses = await lookupHost(hostname);
  if (!Array.isArray(addresses) || addresses.length === 0
    || addresses.some(({ address }) => isBlockedAddress(address))) {
    throw new Error(`整合包下载地址解析到不安全的网络：${hostname}`);
  }
  return validated;
}

function defaultLookupHost(hostname) {
  return dns.lookup(hostname, { all: true, verbatim: true });
}

async function readJson(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) throw new Error(`整合包清单已损坏：${path.basename(filePath)}`);
    throw error;
  }
}

async function findPackRoot(extractedRoot) {
  if (
    await readJson(path.join(extractedRoot, 'modrinth.index.json'))
    || await readJson(path.join(extractedRoot, 'manifest.json'))
  ) return extractedRoot;
  const entries = await fs.readdir(extractedRoot, { withFileTypes: true });
  const directories = entries.filter((entry) => entry.isDirectory() && entry.name !== '__MACOSX');
  if (directories.length !== 1) return extractedRoot;
  return path.join(extractedRoot, directories[0].name);
}

async function parseExtractedPack(extractedRoot) {
  const packRoot = await findPackRoot(extractedRoot);
  const modrinth = await readJson(path.join(packRoot, 'modrinth.index.json'));
  if (modrinth) return { packRoot, pack: parseModrinthIndex(modrinth) };
  const curseForge = await readJson(path.join(packRoot, 'manifest.json'));
  if (curseForge) return { packRoot, pack: parseCurseForgeManifest(curseForge) };
  throw new Error('未找到 modrinth.index.json 或 CurseForge manifest.json');
}

function publicPackInfo(pack) {
  const requiredFileCount = pack.files.filter((file) => file.required !== false).length;
  return {
    format: pack.format,
    name: pack.name,
    version: pack.version,
    gameVersion: pack.gameVersion,
    loaderType: pack.loaderType,
    loaderVersion: pack.loaderVersion,
    fileCount: pack.files.length,
    requiredFileCount,
    optionalFileCount: pack.files.length - requiredFileCount
  };
}

function createInstanceId(name, now = Date.now()) {
  const slug = String(name ?? '')
    .normalize('NFKD')
    .replace(/[^0-9A-Za-z._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'modpack';
  return `${slug}-${now.toString(36)}`;
}

async function copyDirectoryContents(source, destination, { signal } = {}) {
  throwIfAborted(signal);
  let entries;
  try {
    entries = await fs.readdir(source, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  await fs.mkdir(destination, { recursive: true });
  for (const entry of entries) {
    throwIfAborted(signal);
    if (entry.name === STAGING_MARKER || entry.name === '.melody-instance.json') {
      throw modpackError('整合包覆盖文件包含启动器保留的配置名称', 'MODPACK_INVALID_METADATA', 'copying-overrides', false);
    }
    if (entry.isSymbolicLink()) throw new Error('整合包覆盖文件不能是链接');
    const target = safePath(destination, entry.name);
    const original = path.join(source, entry.name);
    if (entry.isDirectory()) await copyDirectoryContents(original, target, { signal });
    else if (entry.isFile()) {
      await pipeline(streamFs.createReadStream(original), streamFs.createWriteStream(target), { signal });
    } else throw new Error('整合包包含不支持的覆盖文件类型');
  }
}

class ModpackManager {
  constructor({ gameDirectory, loaderManager, concurrency = 16, segmentConcurrency = 8,
    lookupHost = defaultLookupHost, recoveryFile }) {
    this.gameDirectory = gameDirectory;
    this.loaderManager = loaderManager;
    this.concurrency = concurrency;
    this.segmentConcurrency = segmentConcurrency;
    this.lookupHost = lookupHost;
    this.sessions = new Map();
    this.recoveryFile = recoveryFile ?? safePath(gameDirectory, 'launcher-cache', 'modpack-recovery.json');
    // A verified copy keeps a pending recovery session usable after the user
    // moves, renames or deletes the archive they selected.
    this.archiveCacheDirectory = path.join(path.dirname(this.recoveryFile), ARCHIVE_CACHE_DIR);
    this.recoveryLoaded = null;
  }

  async withExtractedPack(filePath, operation, { signal, onProgress } = {}) {
    throwIfAborted(signal);
    const archivePath = validateModpackFile(filePath);
    const stat = await fs.stat(archivePath);
    if (!stat.isFile()) throw new Error('拖入的整合包文件无效');
    const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-modpack-'));
    try {
      onProgress?.({ phase: 'extracting', message: '正在检查并解压整合包…', cancellable: true });
      await extractModpackArchive(archivePath, temporaryRoot, { signal, onProgress });
      throwIfAborted(signal);
      const parsed = await parseExtractedPack(temporaryRoot);
      return await operation({ archivePath, ...parsed });
    } finally {
      // Cleanup runs on the exit path for every outcome, including abort. It
      // retries transient Windows sharing locks, never throws and never changes
      // the install result; a permanent failure stays queued for a later task.
      await removeModpackTempDirectory(temporaryRoot);
    }
  }

  async inspect(filePath, { signal } = {}) {
    const manifest = await readModpackManifest(validateModpackFile(filePath), {}, { signal });
    const pack = manifest.name === 'modrinth.index.json'
      ? parseModrinthIndex(manifest.value)
      : parseCurseForgeManifest(manifest.value);
    if (pack.loaderType !== 'vanilla' && typeof this.loaderManager?.validateLoaderVersion === 'function') {
      try {
        await this.loaderManager.validateLoaderVersion(pack.gameVersion, pack.loaderType, pack.loaderVersion, signal);
      } catch (error) {
        throwIfAborted(signal);
        throw modpackError(`整合包加载器兼容性检查失败：${error.message}`,
          'MODPACK_LOADER_INCOMPATIBLE', 'inspecting', isRemoteFailure(error), error);
      }
    }
    return publicPackInfo(pack);
  }

  async install(filePath, onProgress = () => {}, { signal, installOptionalFiles = false, ownerId } = {}) {
    throwIfAborted(signal);
    // Best-effort: retry extracted directories that a previous install could not
    // delete. Runs alongside the existing stale-staging sweep and is capped.
    await retryPendingModpackTempDirectories();
    await this.loadRecoverySessions();
    const archivePath = validateModpackFile(filePath);
    const session = { sessionId: crypto.randomUUID(), archivePath, ownerId: ownerId ?? null,
      gameDirectory: path.resolve(this.gameDirectory), fingerprint: await archiveFingerprint(archivePath, signal),
      installOptionalFiles, metadata: new Map(), missing: new Map(), busy: false, cancellable: true,
      waiting: false, updatedAt: new Date().toISOString() };
    for (const [id, previous] of this.sessions) {
      if (previous.ownerId === session.ownerId && !previous.busy) {
        this.sessions.delete(id);
        await this.releaseArchiveCache(previous);
      }
    }
    this.sessions.set(session.sessionId, session);
    return this.runSession(session, onProgress, signal, true);
  }

  async resume(sessionId, onProgress = () => {}, { signal, ownerId } = {}) {
    const session = this.getSession(sessionId, ownerId);
    return this.runSession(session, onProgress, signal);
  }

  async runSession(session, onProgress, signal, initial = false) {
    if (session.busy) throw modpackError('整合包任务正在处理中', 'TASK_BUSY', 'preparing');
    session.busy = true;
    session.cancellable = true;
    session.controller = new AbortController();
    const taskSignal = signal ? AbortSignal.any([signal, session.controller.signal]) : session.controller.signal;
    let phase = 'preparing';
    const progress = (value) => { phase = value.phase ?? phase; onProgress({ cancellable: session.cancellable, ...value }); };
    try {
      if (!initial) await this.verifySessionArchive(session, taskSignal);
      const cleanupWarnings = await cleanupStaleStaging(session.gameDirectory);
      const result = await this.performInstall(session, progress, taskSignal, cleanupWarnings);
      if (session.cancellable) throwIfAborted(taskSignal);
      if (result?.status === 'waiting-for-files') {
        session.waiting = true;
        session.updatedAt = new Date().toISOString();
        // Persisted sessions keep a verified archive copy so later resumes do
        // not depend on the original file staying where the user left it.
        await this.cacheSessionArchive(session).catch(() => {});
        await this.saveRecoverySessions();
      } else {
        await this.releaseArchiveCache(session);
        await this.saveRecoverySessions();
      }
      return result;
    } catch (error) {
      // A resumed task can fail or be cancelled after a manual file was
      // verified. Keep that recovery handle until explicitly discarded, unless
      // the archive/session is no longer trustworthy.
      if (initial || error.retryable === false) {
        this.sessions.delete(session.sessionId);
        await this.releaseArchiveCache(session);
        await this.saveRecoverySessions();
      }
      error.phase ??= phase;
      throw error;
    } finally {
      session.busy = false;
      session.controller = null;
      if (session.releaseWhenIdle) { session.ownerId = null; session.releaseWhenIdle = false; }
    }
  }

  async performInstall(session, onProgress, signal, cleanupWarnings) {
    const { installOptionalFiles } = session;
    return this.withExtractedPack(session.archivePath, async ({ archivePath, packRoot, pack }) => {
      session.name = pack.name;
      const refreshMetadata = new Set([...session.missing.entries()]
        .filter(([, missing]) => missing.reason !== 'restricted').map(([key]) => key));
      session.missing.clear();
      throwIfAborted(signal);
      onProgress({ phase: 'installing-base', message: `正在准备 Minecraft ${pack.gameVersion} 与加载器…` });
      let loaderResult;
      try {
        loaderResult = await this.loaderManager.installLoader({
          gameVersion: pack.gameVersion,
          loaderType: pack.loaderType,
          loaderVersion: pack.loaderVersion
        }, (progress) => onProgress({
          ...progress,
          phase: 'installing-base',
          message: progress.message,
          modpackName: pack.name
        }), { signal });
      } catch (error) {
        throwIfAborted(signal);
        throw modpackError(`基础游戏或加载器安装失败：${error.message}`,
          error.code ?? 'MODPACK_BASE_FAILED', 'installing-base', error.retryable !== false, error);
      }

      const instanceId = `${createInstanceId(pack.name)}-${crypto.randomBytes(4).toString('hex')}`;
      const instancesRoot = safePath(this.gameDirectory, 'melody-instances');
      const instanceDirectory = safePath(instancesRoot, instanceId);
      const stagingDirectory = await createStagingDirectory(session.gameDirectory, instanceId);
      const warnings = [...cleanupWarnings];
      let committed = false;
      const install = async () => {
        throwIfAborted(signal);

        let files = pack.files.filter((file) => file.required !== false || installOptionalFiles);
        if (pack.format === 'curseforge') {
          const selectedFiles = files;
          const resolved = new Array(selectedFiles.length);
          let completed = 0;
          onProgress({
            phase: 'resolving-files',
            message: `正在解析 ${selectedFiles.length} 个 CurseForge 文件…`,
            completedFiles: 0,
            totalFiles: selectedFiles.length
          });
          await runPool(selectedFiles, Math.min(this.concurrency, 8), async (entry, index, poolSignal) => {
            const key = `${entry.projectId}:${entry.fileId}`;
            try {
              let metadata = session.metadata.get(key);
              if (!metadata || !metadata.sha1 || refreshMetadata.has(key)) {
                metadata = await resolveCurseForgeMetadata(entry, poolSignal);
                session.metadata.set(key, metadata);
              }
              resolved[index] = metadata;
            } catch (error) {
              throwIfAborted(poolSignal);
              if (error.code !== 'MODPACK_METADATA_UNAVAILABLE' && !isRemoteFailure(error)
                  && !(entry.required === false && error.code === 'MODPACK_INVALID_METADATA')) throw error;
              const cached = session.metadata.get(key);
              if (entry.required !== false) {
                session.missing.set(key, { ...entry, ...(cached?.sha1 ? cached : {}), reason: 'metadata-unavailable' });
              } else {
                warnings.push(error.message);
              }
            }
            completed += 1;
            onProgress({
              phase: 'resolving-files',
              message: `正在解析 CurseForge 文件 ${completed}/${selectedFiles.length}`,
              completedFiles: completed,
              totalFiles: selectedFiles.length
            });
          }, signal);
          files = resolved.filter(Boolean);
        }

        const destinations = new Map();
        files = files.filter((file) => {
          const destinationKey = safeRelativePath(file.path).toLowerCase();
          const previous = destinations.get(destinationKey);
          if (!previous) { destinations.set(destinationKey, file); return true; }
          if (previous.sha1 && previous.sha1 === file.sha1) {
            previous.required = previous.required !== false || file.required !== false;
            return false;
          }
          throw modpackError('整合包有多个不同文件使用相同安装路径', 'MODPACK_INVALID_METADATA', 'resolving-files', false);
        });
        const tasks = files.map((file) => ({
          ...file,
          label: `整合包文件 ${file.path}`,
          destination: safePath(stagingDirectory, ...safeRelativePath(file.path).split('/')),
          urls: file.urls,
          sha1: file.sha1,
          size: file.size,
          validateRedirect: (url) => validatePublicDownloadUrl(url, this.lookupHost)
        }));
        const progressTracker = createDownloadProgressTracker({
          tasks,
          onProgress,
          phase: 'downloading-files',
          baseProgress: { modpackName: pack.name }
        });
        progressTracker.start(`准备下载 ${tasks.length} 个整合包文件`);
        const cacheRoot = safePath(this.gameDirectory, 'launcher-cache', 'modpack-files');
        await runPool(tasks, this.concurrency, async (task, _index, poolSignal) => {
          try {
            if (!task.urls.length && !(await hasCachedModpackFile({ ...task, signal: poolSignal }, cacheRoot))) {
              if (task.required === false) { warnings.push(`可选文件 ${task.fileName} 禁止自动下载，已跳过`); return; }
              session.missing.set(`${task.projectId}:${task.fileId}`, { ...task,
                reason: task.sha1 ? 'restricted' : 'metadata-unavailable' });
              return;
            }
            const result = await downloadModpackFile({
              ...task, signal: poolSignal, segmentConcurrency: this.segmentConcurrency,
              ...progressTracker.hooks(task)
            }, cacheRoot);
            progressTracker.complete(task, result);
          } catch (error) {
            throwIfAborted(poolSignal);
            if (!isRemoteFailure(error)) throw error;
            if (task.required === false) { warnings.push(`可选文件 ${task.path} 未能下载：${error.message}`); return; }
            if (pack.format !== 'curseforge') throw error;
            session.missing.set(`${task.projectId}:${task.fileId}`, { ...task, reason: 'download-failed' });
          }
        }, signal);

        throwIfAborted(signal);
        if (session.missing.size > 0) {
          onProgress({ phase: 'waiting-for-files', message: '请补齐缺失文件或重新查询后继续安装' });
          return this.getRecoveryState(session.sessionId, { ownerId: session.ownerId });
        }

        onProgress({ phase: 'copying-overrides', message: '正在复制整合包配置与覆盖文件…' });
        try {
          for (const overrideDirectory of pack.overrideDirectories) {
            throwIfAborted(signal);
            await copyDirectoryContents(
              safePath(packRoot, ...safeRelativePath(overrideDirectory).split('/')),
              stagingDirectory,
              { signal }
            );
          }
        } catch (error) {
          throwIfAborted(signal);
          throw modpackError(`覆盖文件复制失败：${error.message}`, error.code ?? 'MODPACK_COPY_FAILED', 'copying-overrides', true, error);
        }
        throwIfAborted(signal);

        const metadata = {
          schemaVersion: 1,
          instanceId,
          name: pack.name,
          packVersion: pack.version,
          format: pack.format,
          sourceFile: path.basename(archivePath),
          profileId: loaderResult.profileId,
          gameVersion: pack.gameVersion,
          loaderType: pack.loaderType,
          loaderVersion: pack.loaderVersion,
          fileCount: tasks.length,
          optionalFilesInstalled: installOptionalFiles,
          warnings,
          installedAt: new Date().toISOString()
        };
        try {
          await writeJsonAtomic(
            safePath(stagingDirectory, '.melody-instance.json'),
            metadata
          );
          throwIfAborted(signal);
          // From this synchronous boundary onward cancellation cannot undo the
          // atomic commit. Report the boundary before invoking renderer callbacks.
          session.cancellable = false;
          onProgress({ phase: 'committing-instance', message: '正在保存实例配置…', cancellable: false });
          await fs.rename(stagingDirectory, instanceDirectory);
          committed = true;
          releaseStagingDirectory(stagingDirectory);
          await fs.rm(path.join(instanceDirectory, STAGING_MARKER), { force: true }).catch(() => {});
        } catch (error) {
          if (session.cancellable !== false) throwIfAborted(signal);
          throw modpackError(`实例配置保存失败：${error.message}`, error.code ?? 'MODPACK_COMMIT_FAILED', 'committing-instance', true, error);
        }
        const result = {
          status: 'complete',
          ...publicPackInfo(pack),
          instanceId,
          targetId: `instance-${instanceId}`,
          profileId: loaderResult.profileId,
          warnings
        };
        onProgress({
          phase: 'complete',
          message: `${pack.name} 安装完成`,
          completedFiles: tasks.length,
          totalFiles: tasks.length,
          warnings,
          ...result
        });
        this.sessions.delete(session.sessionId);
        return result;
      };
      let primaryError;
      let outcome;
      try {
        outcome = await install();
      } catch (error) {
        primaryError = error;
      }
      if (!committed) {
        try { await removeStagingDirectory(session.gameDirectory, stagingDirectory); }
        catch (cleanupError) {
          if (primaryError) {
            primaryError.details = { ...primaryError.details,
              cleanupMessage: `临时文件清理失败，将在下次启动时重试：${cleanupError.message}` };
          }
          else primaryError = modpackError(`临时文件清理失败，将在下次启动时重试：${cleanupError.message}`,
            'MODPACK_CLEANUP_FAILED', 'cleanup', true, cleanupError);
        }
      }
      if (primaryError) throw primaryError;
      return outcome;
    }, { signal, onProgress });
  }

  async resolveLaunchTarget(targetId) {
    return require('./launch-target').resolveLaunchTarget(this.gameDirectory, targetId);
  }

}

// 受限文件补齐会话的方法按域维护在 modpack-recovery-session.js，此处以非枚举原型成员
// 安装，使 ModpackManager 的方法集合、arity 与属性描述符与拆分前完全一致。
for (const [name, method] of Object.entries(recoverySessionMethods)) {
  Object.defineProperty(ModpackManager.prototype, name, {
    value: method, writable: true, enumerable: false, configurable: true
  });
}

module.exports = {
  INSTANCE_ID_PATTERN,
  MODPACK_EXTENSIONS,
  ModpackManager,
  createInstanceId,
  parseCurseForgeManifest,
  parseExtractedPack,
  parseModrinthIndex,
  publicPackInfo,
  resolveCurseForgeFile,
  resolveCurseForgeMetadata,
  copyDirectoryContents,
  safeRelativePath,
  validatePublicDownloadUrl,
  validateModpackFile
};
