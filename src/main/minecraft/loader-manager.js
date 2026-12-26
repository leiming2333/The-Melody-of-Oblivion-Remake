const fs = require('node:fs/promises');
const {
  DEFAULT_FILE_CONCURRENCY,
  DEFAULT_SEGMENT_CONCURRENCY,
  createDownloadProgressTracker,
  deduplicateTasks,
  downloadFile,
  hasInstallationMarker,
  libraryTasks,
  runPool,
  safePath,
  throwIfAborted,
  writeInstallationMarker,
  writeJsonAtomic
} = require('./downloader');
const { runJavaInstaller } = require('./java-runtime');
const { ManagedJavaRuntime } = require('./managed-java-runtime');
const { createGameLog } = require('./game-log');
const { ensureLauncherProfiles, fetchTrustedInstallerChecksum, verifyInstallerChecksum } = require('./installer-support');
const { installerLibraryTasks } = require('./installer-dependencies');
const { downloadInstaller } = require('./installer-download');
const { detectLoaderType, readProfileMetadata } = require('./version-manager');
const { readInstallationMarkerState } = require('./installation-files');

const catalog = require('./loader-catalog');
const { MinecraftLoaderCatalog, loaderArtifact, loaderProfileCandidates,
  isNeoForgeUnsupportedGameVersion, validateGameVersion, validateLoaderType } = catalog;

class MinecraftLoaderManager extends MinecraftLoaderCatalog {
  constructor({
    gameDirectory,
    sourceManager,
    downloader,
    javaRuntime,
    runInstaller = runJavaInstaller,
    fetchInstallerChecksum = fetchTrustedInstallerChecksum,
    concurrency = DEFAULT_FILE_CONCURRENCY,
    segmentConcurrency = DEFAULT_SEGMENT_CONCURRENCY
  }) {
    super({ gameDirectory, sourceManager });
    this.downloader = downloader;
    this.javaRuntime = javaRuntime ?? new ManagedJavaRuntime({ gameDirectory });
    this.runInstaller = runInstaller;
    this.fetchInstallerChecksum = fetchInstallerChecksum;
    this.concurrency = concurrency;
    this.segmentConcurrency = segmentConcurrency;
    this.javaPath = '';
  }

  async installFabric(gameVersion, loaderVersion, preferredSourceId, onProgress, signal, loaderType = 'fabric') {
    const name = loaderType === 'quilt' ? 'Quilt' : 'Fabric';
    throwIfAborted(signal);
    onProgress({ phase: 'preparing', message: `正在获取 ${name} 启动配置…`, versionId: gameVersion });
    const fetched = await this.fetchMetadata(
      this.metaCandidates(loaderType, `/versions/loader/${encodeURIComponent(gameVersion)}/${encodeURIComponent(loaderVersion)}/profile/json`, preferredSourceId),
      (response) => response.json(),
      signal
    );
    const profile = fetched.data;
    if (!/^[0-9A-Za-z._+-]{1,120}$/.test(profile.id) || profile.inheritsFrom !== gameVersion) {
      throw new Error(`${name} 返回了无效的启动配置`);
    }

    const profileRoot = safePath(this.gameDirectory, 'versions', profile.id);
    await writeJsonAtomic(safePath(profileRoot, `${profile.id}.json`), profile);
    throwIfAborted(signal);
    const tasks = deduplicateTasks(
      libraryTasks(profile, this.gameDirectory, this.sourceManager, fetched.source.id)
    );
    const progressTracker = createDownloadProgressTracker({
      tasks,
      onProgress,
      phase: 'downloading-loader',
      baseProgress: { versionId: profile.id, loaderType },
      initialSourceId: preferredSourceId
    });
    progressTracker.start(`准备下载 ${tasks.length} 个 ${name} 文件（${this.concurrency} 路并发）`);
    await runPool(tasks, this.concurrency, async (task, _index, poolSignal) => {
      const downloaded = await downloadFile({
        ...task,
        signal: poolSignal,
        segmentConcurrency: this.segmentConcurrency,
        concurrency: Math.min(this.concurrency, Math.max(tasks.length, 1)),
        ...progressTracker.hooks(task)
      });
      progressTracker.complete(
        task,
        downloaded,
        downloaded.segmented
          ? `${task.label} · ${downloaded.segments} 段并行`
          : task.label
      );
    }, signal);

    await writeInstallationMarker(this.gameDirectory, profile.id, [
      { label: `${name} 启动配置`, destination: safePath(profileRoot, `${profile.id}.json`) },
      ...tasks
    ]);

    const { totalBytes, totalBytesKnown } = progressTracker.snapshot();
    return { profileId: profile.id, source: fetched.source.id, totalFiles: tasks.length, totalBytes, totalBytesKnown };
  }

  async installWithInstaller(
    gameVersion,
    loaderType,
    loaderVersion,
    preferredSourceId,
    javaPath,
    onProgress,
    signal
  ) {
    throwIfAborted(signal);
    const log = await createGameLog(this.gameDirectory, `${loaderType} installer ${gameVersion}/${loaderVersion}`);
    let outcome = 'Installer completed';
    try {
      const result = await this.installVerifiedInstaller(
        gameVersion, loaderType, loaderVersion, preferredSourceId, javaPath, onProgress, signal, log
      );
      return { ...result, logPath: log.filePath };
    } catch (error) {
      outcome = `Installer failed: ${error.message}`;
      error.details = { ...error.details, logPath: log.filePath, loaderType, gameVersion, loaderVersion,
        ...(error.exitCode === undefined ? {} : { exitCode: error.exitCode }) };
      if (error.name !== 'AbortError') error.message = `${error.message}\n安装日志：${log.filePath}`;
      throw error;
    } finally {
      await log.close(outcome);
    }
  }

  async installVerifiedInstaller(
    gameVersion, loaderType, loaderVersion, preferredSourceId, javaPath, onProgress, signal, log
  ) {
    throwIfAborted(signal);
    const artifact = loaderArtifact(loaderType, gameVersion, loaderVersion);
    const { installerPath, checksum, source, verification } = await downloadInstaller({
      artifact, gameDirectory: this.gameDirectory, loaderType, loaderVersion,
      preferredSourceId, sourceManager: this.sourceManager,
      fetchInstallerChecksum: this.fetchInstallerChecksum,
      segmentConcurrency: this.segmentConcurrency, onProgress, signal, log
    });
    onProgress({ phase: 'preparing-loader', loaderType, message: '正在读取加载器依赖清单…', logPath: log.filePath });
    const dependencyTasks = await installerLibraryTasks(
      installerPath, this.gameDirectory, this.sourceManager, preferredSourceId, signal
    );
    log.append(`[launcher] Preparing ${dependencyTasks.length} installer libraries with download source fallback`);
    const dependencyProgress = createDownloadProgressTracker({
      tasks: dependencyTasks,
      onProgress,
      phase: 'downloading-loader',
      baseProgress: { loaderType, logPath: log.filePath },
      initialSourceId: preferredSourceId
    });
    dependencyProgress.start(`正在检查并下载 ${dependencyTasks.length} 个加载器依赖文件…`);
    await runPool(dependencyTasks, this.concurrency, async (task, _index, poolSignal) => {
      const downloaded = await downloadFile({
        ...task,
        signal: poolSignal,
        segmentConcurrency: this.segmentConcurrency,
        concurrency: Math.min(this.concurrency, Math.max(dependencyTasks.length, 1)),
        ...dependencyProgress.hooks(task)
      });
      dependencyProgress.complete(task, downloaded);
    }, signal);
    onProgress({
      phase: 'installing-loader',
      message: '正在查找 Java 运行环境…',
      loaderType,
      completedFiles: 1,
      totalFiles: 2
    });
    const baseMetadata = JSON.parse(await fs.readFile(
      safePath(this.gameDirectory, 'versions', gameVersion, `${gameVersion}.json`),
      'utf8'
    ));
    const requiredJavaVersion = baseMetadata.javaVersion?.majorVersion ?? 8;
    const javaExecutable = await this.javaRuntime.resolve(
      javaPath,
      requiredJavaVersion,
      (progress) => onProgress({ ...progress, phase: 'installing-loader', loaderType, logPath: log.filePath,
        completedFiles: 1, totalFiles: 2 }),
      signal
    );
    throwIfAborted(signal);
    await ensureLauncherProfiles(this.gameDirectory, signal);
    // Check again immediately before executing, including reused cached JARs.
    await verifyInstallerChecksum(installerPath, checksum, signal);
    log.append(`[launcher] Java: ${javaExecutable}; loader: ${loaderType} ${loaderVersion}; Minecraft: ${gameVersion}`);
    onProgress({ phase: 'installing-loader', loaderType, message: '依赖文件已就绪，正在运行加载器安装器…',
      completedFiles: 1, totalFiles: 2, logPath: log.filePath });
    let lastMessageAt = 0;
    const installerStartedAt = Date.now();
    let latestInstallerMessage = '加载器安装器正在处理文件';
    const heartbeat = setInterval(() => {
      if (signal?.aborted || Date.now() - lastMessageAt < 5000) return;
      try {
        onProgress({ phase: 'installing-loader', loaderType, completedFiles: 1, totalFiles: 2,
          logPath: log.filePath, elapsedSeconds: Math.floor((Date.now() - installerStartedAt) / 1000),
          message: `${latestInstallerMessage}（已运行 ${Math.floor((Date.now() - installerStartedAt) / 1000)} 秒）` });
      } catch { /* An unavailable progress listener must not orphan the Java process. */ }
    }, 5000);
    heartbeat.unref?.();
    try {
      await this.runInstaller({
        javaExecutable,
        installerPath,
        gameDirectory: this.gameDirectory,
        signal,
        onLog: (channel, chunk) => log.write(channel, chunk),
        onOutput: (line) => {
          latestInstallerMessage = line;
          if (Date.now() - lastMessageAt < 250) return;
          lastMessageAt = Date.now();
          onProgress({
            phase: 'installing-loader',
            message: line,
            loaderType,
            logPath: log.filePath,
            completedFiles: 1,
            totalFiles: 2
          });
        }
      });
    } finally {
      clearInterval(heartbeat);
    }

    const installedIds = await this.installedProfileIds({ requireMarker: false });
    const profileId = this.findProfileId(installedIds, loaderType, gameVersion, loaderVersion);
    if (!profileId) {
      throw new Error('安装器已结束，但没有找到生成的游戏版本配置');
    }
    await writeInstallationMarker(this.gameDirectory, profileId, [{
      label: `${loaderType} 启动配置`,
      destination: safePath(this.gameDirectory, 'versions', profileId, `${profileId}.json`)
    }]);
    return { profileId, source, verification, totalFiles: 2 };
  }

  async installLoader(
    { gameVersion, loaderType, loaderVersion, javaPath, forceReinstall = false },
    onProgress = () => {},
    { signal } = {}
  ) {
    throwIfAborted(signal);
    validateGameVersion(gameVersion);
    validateLoaderType(loaderType);

    if (loaderType === 'vanilla') {
      const result = await this.downloader.installVersion(gameVersion, onProgress, { signal });
      return { ...result, loaderType, loaderVersion: gameVersion, profileId: gameVersion };
    }
    if (!/^[0-9A-Za-z._+-]{1,100}$/.test(loaderVersion ?? '')) {
      throw new Error('加载器版本号格式无效');
    }

    // A complete profile already owns this exact game/loader combination.
    // Return it without querying metadata, downloading files, or starting Java
    // again. Incomplete profiles are deliberately excluded so repair remains
    // available through the normal installation path.
    let existingProfileId;
    if (forceReinstall !== true && !(loaderType === 'neoforge' && isNeoForgeUnsupportedGameVersion(gameVersion))) {
      const versionsRoot = safePath(this.gameDirectory, 'versions');
      for (const profileId of loaderProfileCandidates(loaderType, gameVersion, loaderVersion)) {
        const marker = await readInstallationMarkerState(this.gameDirectory, profileId);
        if (!marker.complete) continue;
        const profile = await readProfileMetadata(versionsRoot, profileId);
        if (profile?.inheritsFrom !== gameVersion || detectLoaderType(profile, profileId) !== loaderType) continue;
        if (!(await readProfileMetadata(versionsRoot, gameVersion))) continue;
        if (!marker.coversInheritance && !(await hasInstallationMarker(this.gameDirectory, gameVersion))) continue;
        existingProfileId = profileId;
        break;
      }
      throwIfAborted(signal);
    }
    if (existingProfileId) {
      const complete = {
        gameVersion,
        loaderType,
        loaderVersion,
        profileId: existingProfileId,
        gameDirectory: this.gameDirectory,
        source: 'local',
        verification: 'existing',
        alreadyInstalled: true,
        totalFiles: 0
      };
      onProgress({ phase: 'complete', message: `${loaderType === 'fabric' ? 'Fabric' : loaderType === 'quilt' ? 'Quilt' : loaderType === 'forge' ? 'Forge' : 'NeoForge'} ${loaderVersion} 已安装`,
        completedFiles: 0, totalFiles: 0, ...complete });
      return complete;
    }

    const { source } = await this.validateLoaderVersion(gameVersion, loaderType, loaderVersion, signal);
    throwIfAborted(signal);
    onProgress({
      phase: 'preparing',
      message: `正在准备 Minecraft ${gameVersion} 原版基础文件…`,
      versionId: gameVersion,
      loaderType
    });
    const baseInstall = await this.downloader.installVersion(gameVersion, (progress) => onProgress({
      ...progress,
      loaderType,
      phase: progress.phase === 'complete'
        ? 'base-ready'
        : progress.phase === 'downloading' ? 'downloading-base' : 'preparing-base'
    }), { signal });
    const preferredDownloadSourceId = baseInstall.source ?? source.id;

    const result = ['fabric', 'quilt'].includes(loaderType)
      ? await this.installFabric(
        gameVersion,
        loaderVersion,
        preferredDownloadSourceId,
        onProgress,
        signal,
        loaderType
      )
      : await this.installWithInstaller(
        gameVersion,
        loaderType,
        loaderVersion,
        preferredDownloadSourceId,
        javaPath ?? this.javaPath,
        onProgress,
        signal
      );

    throwIfAborted(signal);
    this.cache.delete(`${loaderType}:${gameVersion}`);
    const complete = {
      ...result,
      gameVersion,
      loaderType,
      loaderVersion,
      gameDirectory: this.gameDirectory
    };
    onProgress({
      phase: 'complete',
      message: `${loaderType === 'fabric' ? 'Fabric' : loaderType === 'quilt' ? 'Quilt' : loaderType === 'forge' ? 'Forge' : 'NeoForge'} ${loaderVersion} 安装完成`,
      completedFiles: result.totalFiles,
      totalFiles: result.totalFiles,
      ...complete
    });
    return complete;
  }
}

module.exports = {
  FABRIC_META_BASES: catalog.FABRIC_META_BASES,
  FORGE_METADATA_PATH: catalog.FORGE_METADATA_PATH,
  LOADER_METADATA_TIMEOUT_MS: catalog.LOADER_METADATA_TIMEOUT_MS,
  LOADER_TYPES: catalog.LOADER_TYPES,
  MinecraftLoaderManager,
  NEOFORGE_METADATA_PATH: catalog.NEOFORGE_METADATA_PATH,
  forgeLoaderVersions: catalog.forgeLoaderVersions,
  forgeLoaderVersionsFromBmclapi: catalog.forgeLoaderVersionsFromBmclapi,
  fetchFastest: catalog.fetchFastest,
  loaderArtifact,
  loaderProfileCandidates,
  neoForgeLoaderVersions: catalog.neoForgeLoaderVersions,
  isNeoForgeUnsupportedGameVersion: catalog.isNeoForgeUnsupportedGameVersion,
  neoForgeVersionPrefix: catalog.neoForgeVersionPrefix,
  parseMavenVersions: catalog.parseMavenVersions
};
