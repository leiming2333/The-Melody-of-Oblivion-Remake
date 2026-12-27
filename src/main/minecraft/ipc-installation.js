const { createTaskError } = require('../../shared/task-errors');

// Minecraft 版本、Java 运行时、加载器与 Fabric API 的浏览和安装。
// 这里只承载 handler 实现；通道名、注册方式（handle/handleTask）与注册顺序
// 仍由 ipc.js 统一决定，因此注册时机与拆分前一致。
function createInstallationHandlers(context) {
  const {
    applyDownloadSettings, bindDirectory, runDownloadTask, taskGroupBusy, withFileMutation,
    assertExpectedDirectory, activeDownloads, gameProcesses, createFabricApiCatalog
  } = context;
  // 每个工厂实例各自缓存一次，和仍在同一个闭包里的语义一致。
  let fabricApiCatalog;

  return {
    listVersions: async (scope, _event, options = {}) => {
      const { services } = await applyDownloadSettings(scope);
      return services.downloader.listVersions({ force: options.force === true });
    },

    listLocalVersions: async (scope) => {
      const { services } = await bindDirectory(scope);
      return services.versionManager.listLocalProfiles();
    },

    getJavaRequirement: async (scope, _event, targetId) => {
      const { services } = await bindDirectory(scope);
      return services.versionManager.getJavaRequirement(targetId);
    },

    detectJava: async (scope, _event, options = {}) => {
      const { services } = await applyDownloadSettings(scope);
      return services.javaRuntime.detect(options);
    },

    downloadJava: (scope, event, majorVersion, options = {}) => (
      runDownloadTask(scope, event, 'java-runtime', async (signal, report, task) => {
        const { settings, services } = await applyDownloadSettings(scope, task);
        const runtime = services.javaRuntime;
        runtime.segmentConcurrency = Math.min(12, Math.max(4, Math.floor(settings.downloadConcurrency / 2)));
        const javaPath = await runtime.ensureInstalled(majorVersion, report, signal);
        return { javaPath, majorVersion };
      }, options)
    ),

    cancelJavaDownload: async (_scope, event) => {
      const task = [...activeDownloads.values()].find((entry) => entry.senderId === event.sender.id
        && entry.kind === 'java-runtime');
      const controller = task?.controller;
      if (!controller || controller.signal.aborted) return { cancelled: 0 };
      controller.abort();
      return { cancelled: 1 };
    },

    downloadVersion: (scope, event, versionId, options = {}) => (
      runDownloadTask(scope, event, 'vanilla', async (signal, report, task) => {
        const { services } = await applyDownloadSettings(scope, task);
        return services.downloader.installVersion(versionId, report, { signal });
      }, options)
    ),

    listLoaders: async (scope, _event, request = {}) => {
      const { services } = await applyDownloadSettings(scope);
      return services.loaderManager.listLoaderVersions(
        request.gameVersion,
        request.loaderType,
        { force: request.force === true }
      );
    },

    listFabricApiVersions: (_scope, _event, gameVersion, options = {}) => {
      fabricApiCatalog ??= createFabricApiCatalog();
      return fabricApiCatalog.listVersions(gameVersion, { force: options.force === true });
    },

    installFabricApi: (scope, event, request = {}) => (
      runDownloadTask(scope, event, 'fabric-api', async (signal, report, task) => {
        const { settings, directory, services: selectedServices } = await applyDownloadSettings(scope, task);
        assertExpectedDirectory(directory, request.expectedGameDirectory, '游戏目录已改变，请重新选择版本后安装');
        if (gameProcesses.isBusy(directory)) {
          throw createTaskError('GAME_RUNNING', '请先关闭当前目录中运行的游戏，再安装 Fabric API');
        }
        report({ phase: 'preparing', message: '正在核对已安装 Fabric 和游戏版本…' });
        const { profiles } = await selectedServices.versionManager.listLocalProfiles();
        if (signal.aborted) throw createTaskError('TASK_CANCELLED', '下载已取消');
        const byId = new Map(profiles.filter((profile) => !profile.isInstance).map((profile) => [profile.profileId, profile]));
        const profile = byId.get(request.profileId);
        if (!profile?.valid || !profile.complete || profile.loaderType !== 'fabric') {
          throw createTaskError('FABRIC_API_INCOMPATIBLE', '请先选择完整安装的 Fabric 游戏版本，再添加 Fabric API');
        }
        const visited = new Set();
        let base = profile;
        while (base?.inheritsFrom && !visited.has(base.profileId)) {
          visited.add(base.profileId);
          base = byId.get(base.inheritsFrom);
        }
        if (!base?.valid || base.inheritsFrom || base.profileId !== request.gameVersion) {
          throw createTaskError('FABRIC_API_INCOMPATIBLE', '所选 Minecraft 版本与已安装 Fabric 不匹配，请重新选择');
        }
        const instanceDirectory = await selectedServices.versionManager.resolveModDirectory(profile.profileId, settings.isolateProfiles);
        if (signal.aborted) throw createTaskError('TASK_CANCELLED', '下载已取消');
        const fabricApi = await selectedServices.fabricApiManager.installVersion({
          gameVersion: base.profileId, versionId: request.fabricApiVersionId, instanceDirectory
        }, (progress) => report({ ...progress, phase: progress.phase === 'complete' ? 'fabric-api-ready' : progress.phase }), { signal });
        report({ phase: 'complete', message: 'Fabric API 安装完成', profileId: profile.profileId,
          gameDirectory: directory, cancellable: false });
        return { profileId: profile.profileId, fabricApi };
      }, request)
    ),

    installLoader: (scope, event, request = {}) => (
      runDownloadTask(scope, event, 'loader', async (signal, report, task) => {
        const withFabricApi = request.fabricApiVersionId != null;
        if (withFabricApi && request.loaderType !== 'fabric') {
          throw createTaskError('FABRIC_API_INCOMPATIBLE', 'Fabric API 只能随 Fabric 加载器安装');
        }
        const { settings, directory, services: selectedServices } = await applyDownloadSettings(scope, task);
        assertExpectedDirectory(directory, request.expectedGameDirectory, '游戏目录已改变，请重新选择版本后安装');
        if (request.forceReinstall === true && gameProcesses.isBusy(directory)) {
          throw createTaskError('GAME_RUNNING', '请先关闭当前目录中运行的游戏，再重新安装');
        }
        if (withFabricApi) {
          if (gameProcesses.isBusy(directory)) {
            throw createTaskError('GAME_RUNNING', '请先关闭当前目录中运行的游戏，再安装 Fabric API');
          }
          report({ phase: 'preparing', message: '正在核对 Fabric API 版本兼容性…' });
          await selectedServices.fabricApiManager.resolveVersion(request.gameVersion, request.fabricApiVersionId, { signal });
          if (signal.aborted) throw createTaskError('TASK_CANCELLED', '下载已取消');
        }
        const result = await selectedServices.loaderInstaller.installLoader(request, (progress) => report({
          ...progress, phase: withFabricApi && progress.phase === 'complete' ? 'loader-ready' : progress.phase
        }), { signal });
        if (!withFabricApi) return result;
        if (signal.aborted) throw createTaskError('TASK_CANCELLED', '下载已取消');
        const { profileGameDirectory } = require('./launch-target');
        const instanceDirectory = settings.isolateProfiles !== false
          ? profileGameDirectory(directory, result.profileId) : directory;
        const fabricApi = await selectedServices.fabricApiManager.installVersion({
          gameVersion: request.gameVersion, versionId: request.fabricApiVersionId, instanceDirectory
        }, report, { signal });
        report({ phase: 'complete', message: 'Fabric 和 Fabric API 安装完成',
          profileId: result.profileId, gameDirectory: directory });
        return { ...result, fabricApi };
      }, request)
    ),

    cancelDownload: async (_scope, event, options = {}) => {
      let cancelled = 0;
      let committing = false;
      for (const task of activeDownloads.values()) {
        if (task.senderId === event.sender.id && task.kind !== 'java-runtime'
            && (!options.taskId || task.taskId === options.taskId)
            && !task.controller.signal.aborted) {
          if (!task.cancellable) { committing = true; continue; }
          task.controller.abort();
          cancelled += 1;
        }
      }
      return committing ? { cancelled, committing: true } : { cancelled };
    },

    verifyVersion: async (scope, event, versionId) => {
      if (taskGroupBusy('installation')) {
        throw new Error('请先等待下载完成或取消下载，再检测游戏文件');
      }
      const { services } = await applyDownloadSettings(scope);
      return services.downloader.verifyVersion(versionId, (progress) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('minecraft:verify-progress', progress);
        }
      });
    },

    repairVersion: (scope, event, targetId, options = {}) => (
      runDownloadTask(scope, event, 'repair-version', async (signal, report, task) => {
        const { directory, services } = await applyDownloadSettings(scope, task);
        const downloader = services.downloader;
        assertExpectedDirectory(directory, options.expectedGameDirectory, '游戏目录已改变，请重新选择版本后修复');
        if (gameProcesses.isBusy(directory)) throw new Error('请先关闭当前目录中运行的游戏，再补全游戏文件');
        const { resolveLaunchTarget } = require('./launch-target');
        const instance = await resolveLaunchTarget(directory, String(targetId ?? ''));
        return downloader.repairVersion(instance?.profileId ?? targetId, report, { signal });
      }, options)
    ),

    deleteVersion: (scope, _event, profileId, options = {}) => (
      withFileMutation('请先等待当前安装或删除完成，再删除游戏版本', async () => {
        const { directory, services } = await bindDirectory(scope);
        assertExpectedDirectory(directory, options.expectedGameDirectory, '游戏目录已改变，请重新选择版本后删除');
        if (gameProcesses.isBusy(directory)) throw new Error('请先关闭当前目录中运行的游戏，再删除游戏版本');
        return services.versionManager.deleteProfile(profileId);
      })
    )
  };
}

module.exports = { createInstallationHandlers };
