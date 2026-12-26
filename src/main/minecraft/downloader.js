// 下载模块对外入口：公开导出与 MinecraftDownloader（安装、补全、校验、版本列表）。
// 实现按域拆分在同目录的 downloader-*.js，本文件只做组合、编排与再导出。
const fsPromises = require('node:fs/promises');
const { SOURCES } = require('./source-manager');
const { validateProfileId } = require('./profile-id');
const { validateVersionMetadata, validateAssetIndex, verifyJsonBytes } = require('./metadata-schema');
const { fileMatches } = require('./file-integrity');
const { createAbortError, throwIfAborted } = require('./download-cancellation');
const { readVersionMetadata } = require('./version-metadata');
const { INSTALLATION_MARKER_FILE, hasInstallationMarker, installationMarkerPath, safePath } = require('./installation-files');
const {
  DEFAULT_FILE_CONCURRENCY, DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_SEGMENT_CONCURRENCY, DEFAULT_SLOW_GRACE_MS,
  DEFAULT_SLOW_MINIMUM_SIZE, DEFAULT_SLOW_THRESHOLD_BYTES_PER_SECOND, SEGMENT_THRESHOLD_BYTES,
  SLOW_THRESHOLD_CONCURRENCY_FLOOR_BYTES_PER_SECOND, runPool, slowThresholdFor
} = require('./downloader-utils');
const {
  MIRROR_ATTEMPT_CONCURRENCY, MIRROR_QUARANTINE_FAILURES, MIRROR_QUARANTINE_MS, MIRROR_SEGMENT_CONCURRENCY,
  mirrorHostname, resetMirrorDownloadState, sourceDetailsFromUrl
} = require('./downloader-mirror');
const { createDownloadSegments } = require('./downloader-range');
const { createDownloadProgressTracker, downloadFile } = require('./downloader-queue');
const {
  hasValidInstallationMarker, metadataDocument, writeBytesAtomic, writeInstallationMarker, writeJsonAtomic
} = require('./downloader-integrity');
const {
  assetTasks, deduplicateTasks, isLibraryAllowed, libraryTasks, mavenPathFromName, materializeLegacyAssets
} = require('./downloader-tasks');

class MinecraftDownloader {
  constructor({
    gameDirectory,
    sourceManager,
    concurrency = DEFAULT_FILE_CONCURRENCY,
    segmentConcurrency = DEFAULT_SEGMENT_CONCURRENCY
  }) {
    this.gameDirectory = gameDirectory;
    this.sourceManager = sourceManager;
    this.concurrency = concurrency;
    this.segmentConcurrency = segmentConcurrency;
  }

  // 单个文件瞬时失败（镜像限流、线路偶发慢速）不应让整个包含数千文件的安装作废；
  // 先收齐失败项继续下载其余文件，结束后统一重试一轮，仍失败的才终止安装。
  async runDownloadPool(downloadTasks, progressTracker, onProgress, { signal } = {}) {
    const attemptTask = async (task, poolSignal) => {
      const result = await downloadFile({
        ...task,
        signal: poolSignal,
        segmentConcurrency: this.segmentConcurrency,
        // 慢速判定按实际并发缩放：所有文件共享同一条出口带宽，
        // 单连接分到的速率约为总带宽 / 并发数。
        concurrency: Math.min(this.concurrency, Math.max(downloadTasks.length, 1)),
        ...progressTracker.hooks(task)
      });
      progressTracker.complete(
        task,
        result,
        result.segmented ? `${task.label} · ${result.segments} 段并行` : task.label
      );
    };

    const failures = [];
    await runPool(downloadTasks, this.concurrency, async (task, _index, poolSignal) => {
      try {
        await attemptTask(task, poolSignal);
      } catch (error) {
        throwIfAborted(poolSignal);
        failures.push({ task, error });
      }
    }, signal);

    if (failures.length === 0) return;
    throwIfAborted(signal);
    onProgress?.({
      phase: 'downloading',
      message: `${failures.length} 个文件下载失败，正在重试…`,
      ...progressTracker.snapshot()
    });
    const finalFailures = [];
    await runPool(failures.map((entry) => entry.task), this.concurrency,
      async (task, _index, poolSignal) => {
        try {
          await attemptTask(task, poolSignal);
        } catch (error) {
          throwIfAborted(poolSignal);
          finalFailures.push(`${task.label}：${error.message}`);
        }
      }, signal);
    if (finalFailures.length > 0) {
      throw new Error(`共 ${finalFailures.length} 个文件重试后仍然下载失败\n${finalFailures.join('\n')}`);
    }
  }

  async listVersions({ force = false } = {}) {
    const { manifest, source } = await this.sourceManager.getVersionManifest({ force });
    let localVersionIds = new Set();
    try {
      const versionEntries = await fsPromises.readdir(
        safePath(this.gameDirectory, 'versions'),
        { withFileTypes: true }
      );
      localVersionIds = new Set(
        versionEntries
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      );
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const versions = await Promise.all(manifest.versions.map(async (version) => {
      const localFilesPresent = localVersionIds.has(version.id);
      return {
        id: version.id,
        type: version.type,
        releaseTime: version.releaseTime,
        installed: localFilesPresent
          ? await hasInstallationMarker(this.gameDirectory, version.id)
          : false,
        localFilesPresent
      };
    }));

    return {
      latest: manifest.latest,
      source: {
        id: source.id,
        label: source.label,
        latency: source.latency
      },
      gameDirectory: this.gameDirectory,
      versions
    };
  }

  async verifyVersion(versionId, onProgress = () => {}, { signal } = {}) {
    throwIfAborted(signal);
    versionId = validateProfileId(versionId);

    let metadata;
    try {
      metadata = await readVersionMetadata(this.gameDirectory, versionId);
    } catch (error) {
      throwIfAborted(signal);
      await fsPromises.rm(installationMarkerPath(this.gameDirectory, versionId), { force: true });
      return {
        versionId,
        complete: false,
        checkedFiles: 1,
        totalFiles: 1,
        missingCount: 1,
        missingFiles: [`版本配置文件：${error.message}`]
      };
    }

    const requiredTasks = metadata.metadataChain.map((entry) => ({
      label: `版本配置文件 ${entry.profileId}`,
      destination: entry.metadataPath
    }));
    const clientJarId = metadata.clientJarId;
    const clientDestination = safePath(this.gameDirectory, 'versions', clientJarId, `${clientJarId}.jar`);
    if (metadata.clientDownload) {
      requiredTasks.push({
        label: `Minecraft ${versionId} 客户端`,
        destination: clientDestination,
        sha1: metadata.clientDownload.sha1,
        size: metadata.clientDownload.size
      });
    } else {
      requiredTasks.push({
        label: `Minecraft ${versionId} 客户端`,
        destination: clientDestination
      });
    }

    const logFile = metadata.logging?.client?.file;
    if (logFile?.id) {
      requiredTasks.push({
        label: '日志配置',
        destination: safePath(this.gameDirectory, 'assets', 'log_configs', logFile.id),
        sha1: logFile.sha1,
        size: logFile.size
      });
    }
    requiredTasks.push(...libraryTasks(metadata, this.gameDirectory, this.sourceManager, 'official'));

    let assetIndexInvalid = false;
    const assetIndexId = metadata.assetIndex?.id ?? metadata.assets;
    if (assetIndexId) {
      const assetIndexPath = safePath(
        this.gameDirectory,
        'assets',
        'indexes',
        `${assetIndexId}.json`
      );
      requiredTasks.push({ label: '资源索引', destination: assetIndexPath,
        sha1: metadata.assetIndex?.sha1, size: metadata.assetIndex?.size });
      try {
        const bytes = await fsPromises.readFile(assetIndexPath);
        verifyJsonBytes(bytes, metadata.assetIndex ?? {}, '资源索引');
        const assetIndex = validateAssetIndex(JSON.parse(bytes.toString('utf8')));
        requiredTasks.push(...assetTasks(
          assetIndex,
          this.gameDirectory,
          this.sourceManager,
          'official'
        ));
      } catch {
        assetIndexInvalid = true;
      }
    }

    const verificationTasks = deduplicateTasks(requiredTasks);
    const missing = assetIndexInvalid ? ['资源索引损坏或缺失'] : [];
    let checkedFiles = 0;
    let lastProgressAt = 0;
    onProgress({ versionId, checkedFiles, totalFiles: verificationTasks.length });
    await runPool(verificationTasks, Math.min(8, this.concurrency), async (task, _index, poolSignal) => {
      throwIfAborted(poolSignal);
      if (!(await fileMatches(task.destination, { ...task, signal: poolSignal }))) {
        if (!(assetIndexInvalid && task.label === '资源索引')) missing.push(task.label);
      }
      checkedFiles += 1;
      if (Date.now() - lastProgressAt >= 180 || checkedFiles === verificationTasks.length) {
        lastProgressAt = Date.now();
        onProgress({ versionId, checkedFiles, totalFiles: verificationTasks.length });
      }
    }, signal);

    const complete = missing.length === 0;
    if (complete) {
      await writeInstallationMarker(this.gameDirectory, versionId, verificationTasks, { coversInheritance: true });
    } else {
      await fsPromises.rm(installationMarkerPath(this.gameDirectory, versionId), { force: true });
    }
    return {
      versionId,
      complete,
      checkedFiles,
      totalFiles: verificationTasks.length,
      missingCount: missing.length,
      missingFiles: missing.slice(0, 50)
    };
  }

  async repairVersion(profileId, onProgress = () => {}, { signal } = {}) {
    throwIfAborted(signal);
    profileId = validateProfileId(profileId);
    onProgress({ phase: 'preparing', versionId: profileId, message: '正在读取本地版本配置…' });
    let metadata;
    try {
      metadata = await readVersionMetadata(this.gameDirectory, profileId);
    } catch (cause) {
      throwIfAborted(signal);
      throw Object.assign(new Error(`启动配置缺失或损坏，无法安全补全，请重新安装该版本：${cause.message}`, { cause }),
        { code: 'GAME_METADATA_INVALID', phase: 'preparing', retryable: false });
    }
    await fsPromises.rm(installationMarkerPath(this.gameDirectory, profileId), { force: true });
    const preferredSourceId = this.sourceManager.downloadPreference === 'bmclapi' ? 'bmclapi' : 'official';
    const tasks = [];
    const clientJarId = metadata.clientJarId;
    const client = metadata.clientDownload;
    const clientTask = { label: `Minecraft ${clientJarId} 客户端`,
      destination: safePath(this.gameDirectory, 'versions', clientJarId, `${clientJarId}.jar`),
      sha1: client?.sha1, size: client?.size };
    if (client?.url) {
      tasks.push({ ...clientTask, urls: this.sourceManager.getCandidateUrls('client',
        { versionId: clientJarId, originalUrl: client.url }, preferredSourceId) });
    } else if (!(await fileMatches(clientTask.destination, { ...clientTask, signal }))) {
      throw Object.assign(new Error(`客户端 ${clientJarId} 缺少可信下载地址，请重新安装该版本`),
        { code: 'GAME_REPAIR_UNAVAILABLE', phase: 'preparing', retryable: false });
    }
    tasks.push(...libraryTasks(metadata, this.gameDirectory, this.sourceManager, preferredSourceId));
    const logging = metadata.logging?.client?.file;
    if (logging?.id) {
      const task = { label: '日志配置', destination: safePath(this.gameDirectory, 'assets', 'log_configs', logging.id),
        sha1: logging.sha1, size: logging.size };
      if (logging.url) {
        tasks.push({ ...task, urls: this.sourceManager.getCandidateUrls('logging',
          { originalUrl: logging.url }, preferredSourceId) });
      } else if (!(await fileMatches(task.destination, { ...task, signal }))) {
        throw Object.assign(new Error('日志配置缺少可信下载地址，请重新安装该版本'),
          { code: 'GAME_REPAIR_UNAVAILABLE', phase: 'preparing', retryable: false });
      }
    }

    const assetIndexId = metadata.assetIndex?.id ?? metadata.assets;
    let assetIndex = { objects: {} };
    if (assetIndexId) {
      const indexPath = safePath(this.gameDirectory, 'assets', 'indexes', `${assetIndexId}.json`);
      try {
        const bytes = await fsPromises.readFile(indexPath);
        verifyJsonBytes(bytes, metadata.assetIndex ?? {}, '资源索引');
        assetIndex = validateAssetIndex(JSON.parse(bytes.toString('utf8')));
      } catch (cause) {
        throwIfAborted(signal);
        if (cause.code && !['ENOENT', 'INVALID_MINECRAFT_METADATA'].includes(cause.code)) throw cause;
        if (!metadata.assetIndex?.url) {
          throw Object.assign(new Error('资源索引缺失或损坏，且缺少可信下载地址，请重新安装该版本', { cause }),
            { code: 'GAME_REPAIR_UNAVAILABLE', phase: 'preparing', retryable: false });
        }
        onProgress({ phase: 'preparing', versionId: profileId, message: '正在重新获取资源索引…' });
        const result = await this.sourceManager.fetchJsonFromSources('asset-index',
          { originalUrl: metadata.assetIndex.url }, preferredSourceId,
          { signal, sha1: metadata.assetIndex.sha1, size: metadata.assetIndex.size, validate: validateAssetIndex });
        throwIfAborted(signal);
        const document = metadataDocument(result, metadata.assetIndex, validateAssetIndex, '资源索引');
        await writeBytesAtomic(indexPath, document.bytes);
        assetIndex = document.data;
      }
      tasks.push(...assetTasks(assetIndex, this.gameDirectory, this.sourceManager, preferredSourceId));
    }

    const downloadTasks = deduplicateTasks(tasks);
    const tracker = createDownloadProgressTracker({ tasks: downloadTasks, onProgress,
      phase: 'downloading', baseProgress: { versionId: profileId }, initialSourceId: preferredSourceId });
    tracker.start(`正在检查并补全 ${downloadTasks.length} 个游戏文件`);
    await this.runDownloadPool(downloadTasks, tracker, onProgress, { signal });
    if (assetIndexId) await materializeLegacyAssets(assetIndex, assetIndexId, this.gameDirectory, signal);
    const verification = await this.verifyVersion(profileId, (progress) => onProgress({
      ...progress, phase: 'verifying', message: '正在验证补全后的游戏文件…'
    }), { signal });
    if (!verification.complete) {
      throw Object.assign(new Error(`补全后仍有游戏文件缺失或损坏：${verification.missingFiles.join('、')}`),
        { code: 'GAME_FILES_INCOMPLETE', phase: 'verifying', retryable: true, details: verification });
    }
    const progress = tracker.snapshot();
    onProgress({ phase: 'complete', versionId: profileId, message: `${profileId} 游戏文件补全完成`,
      completedFiles: progress.totalFiles, totalFiles: progress.totalFiles,
      completedBytes: progress.totalBytes, totalBytes: progress.totalBytes });
    return { ...verification, profileId, gameDirectory: this.gameDirectory, repaired: true };
  }

  async installVersion(versionId, onProgress = () => {}, { signal } = {}) {
    throwIfAborted(signal);
    versionId = validateProfileId(versionId);

    onProgress({ phase: 'preparing', message: '正在获取版本清单…', versionId });
    const { manifest, source } = await this.sourceManager.getVersionManifest({ signal });
    throwIfAborted(signal);
    const versionEntry = manifest.versions.find((version) => version.id === versionId);
    if (!versionEntry) {
      throw new Error(`未找到 Minecraft ${versionId}`);
    }

    onProgress({
      phase: 'preparing',
      message: '正在获取版本信息…',
      versionId,
      source: source.id
    });
    const metadataResult = await this.sourceManager.fetchJsonFromSources(
      'version-json',
      { versionId, originalUrl: versionEntry.url },
      source.id,
      { signal, sha1: versionEntry.sha1, size: versionEntry.size,
        validate: (value) => validateVersionMetadata(value, versionId) }
    );
    throwIfAborted(signal);
    const metadataDocumentResult = metadataDocument(metadataResult, versionEntry,
      (value) => validateVersionMetadata(value, versionId), '版本配置');
    const metadata = metadataDocumentResult.data;
    let downloadSource = metadataResult.source;
    if (metadata.downloads?.client?.url) {
      onProgress({
        phase: 'preparing',
        message: this.sourceManager.downloadPreference === 'auto'
          ? '正在测试可用线路的真实下载速度…'
          : '正在准备下载…',
        versionId,
        source: this.sourceManager.downloadPreference,
        sourceLabel: this.sourceManager.downloadPreference === 'auto'
          ? '自动选择'
          : SOURCES[this.sourceManager.downloadPreference]?.label
      });
      downloadSource = await this.sourceManager.selectDownloadSource({
        versionId,
        originalUrl: metadata.downloads.client.url,
        signal
      });
    }
    const preferredSourceId = downloadSource.id;
    onProgress({ phase: 'preparing', message: `已选择 ${downloadSource.label ?? preferredSourceId} 下载源`,
      versionId, sourceLabel: downloadSource.label, sourceThroughput: downloadSource.throughput,
      sourcePreference: this.sourceManager.downloadPreference });
    const versionRoot = safePath(this.gameDirectory, 'versions', versionId);
    await writeBytesAtomic(safePath(versionRoot, `${versionId}.json`), metadataDocumentResult.bytes);

    let assetIndex = { objects: {} };
    let assetIndexId = metadata.assetIndex?.id ?? metadata.assets;
    if (metadata.assetIndex?.url && assetIndexId) {
      onProgress({ phase: 'preparing', message: '正在获取资源索引…', versionId });
      const assetIndexResult = await this.sourceManager.fetchJsonFromSources(
        'asset-index',
        { originalUrl: metadata.assetIndex.url },
        preferredSourceId,
        { signal, sha1: metadata.assetIndex.sha1, size: metadata.assetIndex.size,
          validate: validateAssetIndex }
      );
      throwIfAborted(signal);
      const assetDocument = metadataDocument(assetIndexResult, metadata.assetIndex, validateAssetIndex, '资源索引');
      assetIndex = assetDocument.data;
      await writeBytesAtomic(
        safePath(this.gameDirectory, 'assets', 'indexes', `${assetIndexId}.json`),
        assetDocument.bytes
      );
    }

    const tasks = [];
    if (metadata.downloads?.client?.url) {
      tasks.push({
        label: `Minecraft ${versionId} 客户端`,
        destination: safePath(versionRoot, `${versionId}.jar`),
        urls: this.sourceManager.getCandidateUrls(
          'client',
          { versionId, originalUrl: metadata.downloads.client.url },
          preferredSourceId
        ),
        sha1: metadata.downloads.client.sha1,
        size: metadata.downloads.client.size
      });
    }

    const logFile = metadata.logging?.client?.file;
    if (logFile?.url && logFile.id) {
      tasks.push({
        label: '日志配置',
        destination: safePath(this.gameDirectory, 'assets', 'log_configs', logFile.id),
        urls: this.sourceManager.getCandidateUrls(
          'logging',
          { originalUrl: logFile.url },
          preferredSourceId
        ),
        sha1: logFile.sha1,
        size: logFile.size
      });
    }

    tasks.push(...libraryTasks(metadata, this.gameDirectory, this.sourceManager, preferredSourceId));
    let assetSourceId = preferredSourceId;
    // Client files and assets use different CDN routes. Measure a real asset
    // rather than applying the client benchmark to thousands of resource files.
    const assetSample = Object.values(assetIndex.objects ?? {}).reduce((largest, asset) =>
      asset.size >= SEGMENT_THRESHOLD_BYTES && (!largest || asset.size > largest.size) ? asset : largest, undefined);
    if (this.sourceManager.downloadPreference === 'auto' && assetSample
        && typeof this.sourceManager.selectAssetSource === 'function') {
      onProgress({ phase: 'benchmarking', message: '正在测试资源文件下载线路…', versionId });
      const assetSource = await this.sourceManager.selectAssetSource({ hash: assetSample.hash, signal });
      throwIfAborted(signal);
      assetSourceId = assetSource.id;
      onProgress({ phase: 'preparing', message: `资源文件使用 ${assetSource.label ?? assetSourceId} 下载`,
        versionId, source: assetSourceId, sourceLabel: assetSource.label,
        sourceThroughput: assetSource.throughput, sourcePreference: 'auto' });
    }
    tasks.push(...assetTasks(assetIndex, this.gameDirectory, this.sourceManager, assetSourceId));

    const downloadTasks = deduplicateTasks(tasks);
    const progressTracker = createDownloadProgressTracker({
      tasks: downloadTasks,
      onProgress,
      phase: 'downloading',
      baseProgress: { versionId },
      initialSourceId: preferredSourceId
    });
    progressTracker.start(
      `准备下载 ${downloadTasks.length} 个文件（${this.concurrency} 路并发）`
    );

    await this.runDownloadPool(downloadTasks, progressTracker, onProgress, { signal });

    if (assetIndexId) {
      await materializeLegacyAssets(assetIndex, assetIndexId, this.gameDirectory, signal);
    }

    const markerTasks = [
      { label: '版本配置文件', destination: safePath(versionRoot, `${versionId}.json`),
        sha1: versionEntry.sha1, size: metadataDocumentResult.bytes.length },
      ...downloadTasks
    ];
    if (assetIndexId) {
      markerTasks.push({
        label: '资源索引',
        destination: safePath(this.gameDirectory, 'assets', 'indexes', `${assetIndexId}.json`),
        sha1: metadata.assetIndex?.sha1, size: metadata.assetIndex?.size
      });
    }
    await writeInstallationMarker(this.gameDirectory, versionId, markerTasks);

    const progress = progressTracker.snapshot();
    const result = {
      versionId,
      source: preferredSourceId,
      sourceLabel: downloadSource.label,
      gameDirectory: this.gameDirectory,
      totalFiles: downloadTasks.length,
      totalBytes: progress.totalBytes,
      totalBytesKnown: progress.totalBytesKnown
    };
    onProgress({
      phase: 'complete',
      message: `${versionId} 安装完成`,
      completedFiles: progress.totalFiles,
      completedBytes: progress.totalBytes,
      ...result
    });
    return result;
  }
}

module.exports = {
  DEFAULT_FILE_CONCURRENCY,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_SEGMENT_CONCURRENCY,
  DEFAULT_SLOW_GRACE_MS,
  DEFAULT_SLOW_MINIMUM_SIZE,
  DEFAULT_SLOW_THRESHOLD_BYTES_PER_SECOND,
  SLOW_THRESHOLD_CONCURRENCY_FLOOR_BYTES_PER_SECOND,
  slowThresholdFor,
  INSTALLATION_MARKER_FILE,
  MIRROR_ATTEMPT_CONCURRENCY,
  MIRROR_QUARANTINE_FAILURES,
  MIRROR_QUARANTINE_MS,
  MIRROR_SEGMENT_CONCURRENCY,
  MinecraftDownloader,
  SEGMENT_THRESHOLD_BYTES,
  createAbortError,
  createDownloadSegments,
  createDownloadProgressTracker,
  deduplicateTasks,
  downloadFile,
  fileMatches,
  hasValidInstallationMarker,
  hasInstallationMarker,
  isLibraryAllowed,
  libraryTasks,
  mavenPathFromName,
  mirrorHostname,
  resetMirrorDownloadState,
  runPool,
  safePath,
  sourceDetailsFromUrl,
  throwIfAborted,
  writeInstallationMarker,
  writeJsonAtomic
};
