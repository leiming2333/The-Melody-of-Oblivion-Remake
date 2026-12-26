const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createTaskError, registerTaskHandler } = require('../../shared/task-errors');

function systemGameDirectory(app, platform = process.platform) {
  if (platform === 'win32') return path.join(app.getPath('appData'), '.minecraft');
  if (platform === 'darwin') {
    return path.join(app.getPath('home'), 'Library', 'Application Support', 'minecraft');
  }
  return path.join(app.getPath('home'), '.minecraft');
}

function launcherDirectory(app, {
  env = process.env,
  platform = process.platform
} = {}) {
  if (env.PORTABLE_EXECUTABLE_DIR) return path.resolve(env.PORTABLE_EXECUTABLE_DIR);
  if (platform === 'linux' && env.APPIMAGE) return path.dirname(path.resolve(env.APPIMAGE));
  if (!app.isPackaged) return path.resolve(app.getAppPath());
  if (platform === 'darwin') {
    return path.resolve(path.dirname(app.getPath('exe')), '..', '..', '..');
  }
  return path.dirname(path.resolve(app.getPath('exe')));
}

function resolveGameDirectory(app, mode, options) {
  return mode === 'system'
    ? systemGameDirectory(app, options?.platform)
    : path.join(launcherDirectory(app, options), '.minecraft');
}

function assertExpectedDirectory(directory, expected, message) {
  if (expected && (typeof expected !== 'string' || path.relative(directory, expected) !== '')) {
    throw createTaskError('GAME_DIRECTORY_CHANGED', message);
  }
}

function registerMinecraftIpc({
  app,
  ipcMain,
  shell,
  dialog,
  BrowserWindow,
  settingsStore,
  accountStore,
  microsoftAuth,
  yggdrasilAuth,
  javaProbeCache,
  getSettingsStore = () => settingsStore,
  getAccountStore = () => accountStore,
  getMicrosoftAuth = () => microsoftAuth,
  getYggdrasilAuth = () => yggdrasilAuth,
  getJavaProbeCache = () => javaProbeCache,
  createServices = (options) => require('./background-services').createBackgroundMinecraftServices(options),
  createFabricApiCatalog = () => require('./background-services').createFabricApiCatalog()
}) {
  const activeDownloads = new Map();
  let fileMutationActive = false;
  const gameProcesses = new (require('./game-process-registry').GameProcessRegistry)();
  // Keep the launcher hidden until every game started from it has exited. A
  // launcher can be rebound to another game directory while an older game is
  // still running, so this state cannot live in a directory-scoped service.
  const hiddenGameKeys = new Set();
  let currentBinding;

  function disposeIfUnused(binding) {
    if (binding && binding !== currentBinding && binding.requests === 0) {
      void binding.services.dispose?.();
    }
  }

  function withDirectoryBinding(handler) {
    return async (event, ...args) => {
      const request = {};
      try {
        return await handler(request, event, ...args);
      } finally {
        const { binding } = request;
        request.binding = undefined;
        if (binding) {
          binding.requests -= 1;
          disposeIfUnused(binding);
        }
      }
    };
  }

  function handle(channel, handler) {
    ipcMain.handle(channel, withDirectoryBinding(handler));
  }

  function handleTask(channel, handler) {
    registerTaskHandler(ipcMain, channel, withDirectoryBinding(handler));
  }

  async function bindDirectory(request, settings, preparingTask) {
    const settingsStore = getSettingsStore();
    const currentSettings = settings ?? (settingsStore
      ? await settingsStore.getState()
      : { gameDirectoryMode: 'local' });
    const directory = resolveGameDirectory(app, currentSettings.gameDirectoryMode);
    if (preparingTask?.controller.signal.aborted) throw createTaskError('TASK_CANCELLED', '下载已取消');
    if (currentBinding?.directory !== directory) {
      if ([...activeDownloads.values()].some((task) => task !== preparingTask && !task.preparing)) {
        throw new Error('请先等待下载完成或取消下载，再切换游戏目录');
      }
      const config = { ...currentSettings };
      const services = createServices({ app, directory, config, shell, getJavaProbeCache, launcherRoot: launcherDirectory(app),
        createLauncher: (registry, launchOptions = {}) => {
          const { MinecraftLauncher } = require('./launch-core');
          return new MinecraftLauncher({ gameDirectory: directory, javaRuntime: registry.javaRuntime,
            activeGames: gameProcesses.forDirectory(directory),
            verifyFiles: (profileId, onProgress) => registry.downloader.verifyVersion(profileId, onProgress),
            ...(registry.javaRuntime.inspect ? { inspectJava: (executable) => registry.javaRuntime.inspect(executable) } : {}),
            ...launchOptions });
        }
      });
      const previous = currentBinding;
      for (const [ownerId, entry] of recoveryOwners) {
        entry.manager?.releaseOwnerSessions?.(ownerId);
        entry.sender.removeListener('destroyed', entry.listener);
      }
      recoveryOwners.clear();
      currentBinding = { directory, services, config, requests: 0 };
      disposeIfUnused(previous);
      // 启动器自用的缓存/实例/运行时目录默认隐藏，避免和存档、mods 混在一起。
      // 这是显示层优化，失败不能影响目录绑定与后续安装。
      void require('./hidden-directories').hideLauncherInternalDirectories(directory)
        .catch(() => {});
    }
    const binding = currentBinding;
    request.binding = binding;
    binding.requests += 1;
    if (preparingTask) Object.assign(preparingTask, { directory, preparing: false });
    return { binding, settings: currentSettings, directory, services: binding.services };
  }

  async function applyDownloadSettings(request, task) {
    const settingsStore = getSettingsStore();
    const settings = settingsStore
      ? await settingsStore.getState()
      : { gameDirectoryMode: 'local', downloadConcurrency: 32, downloadSource: 'auto' };
    const selection = await bindDirectory(request, settings, task);
    const { binding, services } = selection;
    Object.assign(binding.config, settings);
    const sourceManager = services.peek('sourceManager');
    sourceManager?.setDownloadPreference(settings.downloadSource);
    const concurrency = settings.downloadConcurrency;
    const segmentConcurrency = Math.min(12, Math.max(4, Math.floor(concurrency / 2)));
    for (const name of ['downloader', 'loaderManager', 'loaderInstaller', 'modpackManager', 'fabricApiManager']) {
      const manager = services.peek(name);
      if (manager) Object.assign(manager, { concurrency, segmentConcurrency });
    }
    const loaderManager = services.peek('loaderManager');
    if (loaderManager) loaderManager.javaPath = settings.javaPath;
    const loaderInstaller = services.peek('loaderInstaller');
    if (loaderInstaller) Object.assign(loaderInstaller, { javaPath: settings.javaPath, downloadSource: settings.downloadSource });
    return selection;
  }

  const recoveryOwners = new Map();
  function recoveryOutcome(sender, result, binding) {
    if (binding !== currentBinding || sender.isDestroyed?.()) {
      if (result?.status === 'waiting-for-files') binding.services.peek('modpackManager')?.releaseOwnerSessions?.(sender.id);
      return result;
    }
    const old = recoveryOwners.get(sender.id);
    if (result?.status === 'waiting-for-files' && !old) {
      const manager = binding.services.peek('modpackManager');
      const listener = () => {
        manager?.releaseOwnerSessions?.(sender.id);
        recoveryOwners.delete(sender.id);
      };
      sender.once('destroyed', listener);
      recoveryOwners.set(sender.id, { sender, listener, manager });
    } else if (result?.status !== 'waiting-for-files' && old) {
      sender.removeListener('destroyed', old.listener);
      recoveryOwners.delete(sender.id);
    }
    return result;
  }
  async function runDownloadTask(request, event, kind, runner, options = {}) {
    const taskId = typeof options.taskId === 'string' && /^[\w-]{1,100}$/.test(options.taskId)
      ? options.taskId : randomUUID();
    const registryId = `${event.sender.id}:${kind}:${taskId}`;
    const javaTask = kind === 'java-runtime';
    const group = taskGroup(kind);
    if (taskGroupBusy(group)) {
      throw createTaskError('TASK_BUSY', javaTask ? 'Java 运行环境正在下载中' : '请先等待当前安装完成或取消');
    }
    const controller = new AbortController();
    const task = { controller, senderId: event.sender.id, taskId, kind, group, preparing: true, cancellable: true };
    const abortWhenDestroyed = () => {
      controller.abort();
      request.binding?.services.peek('modpackManager')?.releaseOwnerSessions?.(event.sender.id);
    };
    activeDownloads.set(registryId, task);
    event.sender.once('destroyed', abortWhenDestroyed);
    const report = (progress) => {
      task.phase = progress.phase;
      if (progress.cancellable === false) task.cancellable = false;
      if (!event.sender.isDestroyed()) event.sender.send(javaTask
        ? 'minecraft:java-download-progress' : 'minecraft:download-progress', {
        ...progress, taskId, cancellable: task.cancellable
      });
    };
    try {
      report({ phase: 'preparing', message: '正在准备任务…' });
      return await runner(controller.signal, report, task);
    } catch (error) {
      if (controller.signal.aborted || error.name === 'AbortError') {
        throw createTaskError('TASK_CANCELLED', '下载已取消', { phase: task.phase });
      }
      if (!error.phase) error.phase = task.phase;
      throw error;
    } finally {
      event.sender.removeListener('destroyed', abortWhenDestroyed);
      activeDownloads.delete(registryId);
    }
  }

  function taskGroup(kind) {
    if (kind === 'java-runtime') return 'java';
    if (kind === 'inspect-modpack') return 'inspection';
    // Game writers still share libraries and profile files, so retain their
    // exclusion while independent read-only and Java modules continue working.
    return 'installation';
  }

  function taskGroupBusy(group) {
    if (group === 'installation' && fileMutationActive) return true;
    return [...activeDownloads.values()].some((task) => task.group === group);
  }

  async function withFileMutation(busyMessage, mutate) {
    if (taskGroupBusy('installation')) throw new Error(busyMessage);
    fileMutationActive = true;
    try {
      return await mutate();
    } finally {
      fileMutationActive = false;
    }
  }


  handle('minecraft:list-versions', async (scope, _event, options = {}) => {
    const { services } = await applyDownloadSettings(scope);
    return services.downloader.listVersions({ force: options.force === true });
  });

  handle('minecraft:list-local-versions', async (scope) => {
    const { services } = await bindDirectory(scope);
    return services.versionManager.listLocalProfiles();
  });

  handle('minecraft:get-java-requirement', async (scope, _event, targetId) => {
    const { services } = await bindDirectory(scope);
    return services.versionManager.getJavaRequirement(targetId);
  });

  handleTask('minecraft:detect-java', async (scope, _event, options = {}) => {
    const { services } = await applyDownloadSettings(scope);
    return services.javaRuntime.detect(options);
  });

  handleTask('minecraft:download-java', (scope, event, majorVersion, options = {}) => (
    runDownloadTask(scope, event, 'java-runtime', async (signal, report, task) => {
      const { settings, services } = await applyDownloadSettings(scope, task);
      const runtime = services.javaRuntime;
      runtime.segmentConcurrency = Math.min(12, Math.max(4, Math.floor(settings.downloadConcurrency / 2)));
      const javaPath = await runtime.ensureInstalled(majorVersion, report, signal);
      return { javaPath, majorVersion };
    }, options)
  ));

  handle('minecraft:cancel-java-download', async (_scope, event) => {
    const task = [...activeDownloads.values()].find((entry) => entry.senderId === event.sender.id
      && entry.kind === 'java-runtime');
    const controller = task?.controller;
    if (!controller || controller.signal.aborted) return { cancelled: 0 };
    controller.abort();
    return { cancelled: 1 };
  });

  handleTask('minecraft:inspect-modpack', (scope, event, filePath, options = {}) => (
    runDownloadTask(scope, event, 'inspect-modpack', async (signal, _report, task) => {
      const { services } = await applyDownloadSettings(scope, task);
      return services.modpackManager.inspect(filePath, { signal });
    }, options)
  ));

  handleTask('minecraft:choose-modpack', async (scope, event, options = {}) => {
    if (!dialog) throw createTaskError('FILE_DIALOG_UNAVAILABLE', '文件选择服务不可用', { retryable: false });
    const selection = await dialog.showOpenDialog(BrowserWindow?.fromWebContents?.(event.sender), {
      title: '选择整合包文件', properties: ['openFile'],
      filters: [{ name: 'Minecraft 整合包', extensions: ['mrpack', 'zip'] }]
    });
    if (selection.canceled || !selection.filePaths?.length) return { canceled: true };
    const filePath = selection.filePaths[0];
    if (!/\.(?:mrpack|zip)$/i.test(filePath)) {
      throw createTaskError('MODPACK_ARCHIVE_INVALID', '请选择 .mrpack 或 .zip 整合包', { retryable: false });
    }
    const { services } = await applyDownloadSettings(scope);
    const info = await services.modpackManager.inspect(filePath, { signal: options.signal });
    return { canceled: false, filePath, info };
  });

  handleTask('minecraft:get-modpack-recovery', async (scope, event) => {
    const { services, binding } = await applyDownloadSettings(scope);
    const result = await services.modpackManager.claimRecoverySession(event.sender.id);
    return recoveryOutcome(event.sender, result, binding);
  });

  handleTask('minecraft:install-modpack', (scope, event, filePath, options = {}) => (
    runDownloadTask(scope, event, 'modpack', async (signal, report, task) => {
      const { services, binding } = await applyDownloadSettings(scope, task);
      const manager = services.modpackManager;
      await manager.discardOwnerSessions?.(event.sender.id);
      const result = await manager.install(filePath, report, {
        signal, installOptionalFiles: options.installOptionalFiles === true, ownerId: event.sender.id
      });
      return recoveryOutcome(event.sender, result, binding);
    }, options)
  ));

  handleTask('minecraft:resume-modpack', (scope, event, sessionId, options = {}) => (
    runDownloadTask(scope, event, 'modpack', async (signal, report, task) => {
      const { services, binding } = await applyDownloadSettings(scope, task);
      const result = await services.modpackManager.resume(sessionId, report, { signal, ownerId: event.sender.id });
      return recoveryOutcome(event.sender, result, binding);
    }, options)
  ));

  handleTask('minecraft:select-missing-modpack-file', (scope, event, sessionId, identity, options = {}) => (
    runDownloadTask(scope, event, 'modpack-file', async (signal, _report, task) => {
      const { services } = await applyDownloadSettings(scope, task);
      const manager = services.modpackManager;
      await manager.getRecoveryState(sessionId, { ownerId: event.sender.id });
      if (!dialog) throw new Error('文件选择服务不可用');
      const selection = await dialog.showOpenDialog(BrowserWindow?.fromWebContents?.(event.sender), {
        title: '选择下载的整合包文件', properties: ['openFile'],
        filters: [{ name: '整合包文件', extensions: ['jar', 'zip'] }, { name: '所有文件', extensions: ['*'] }]
      });
      if (signal.aborted) throw createTaskError('TASK_CANCELLED', '下载已取消');
      if (selection.canceled || !selection.filePaths.length) return { canceled: true };
      return manager.importMissingFile(sessionId, {
        projectId: identity?.projectId, fileId: identity?.fileId, filePath: selection.filePaths[0]
      }, { signal, ownerId: event.sender.id });
    }, options)
  ));

  handleTask('minecraft:discard-modpack-session', async (scope, event, sessionId) => {
    const { services, binding } = await bindDirectory(scope);
    const result = await services.modpackManager.discardSession(sessionId, { ownerId: event.sender.id });
    recoveryOutcome(event.sender, null, binding);
    return result;
  });

  handleTask('minecraft:download-version', (scope, event, versionId, options = {}) => (
    runDownloadTask(scope, event, 'vanilla', async (signal, report, task) => {
      const { services } = await applyDownloadSettings(scope, task);
      return services.downloader.installVersion(versionId, report, { signal });
    }, options)
  ));

  handle('minecraft:list-loaders', async (scope, _event, request = {}) => {
    const { services } = await applyDownloadSettings(scope);
    return services.loaderManager.listLoaderVersions(
      request.gameVersion,
      request.loaderType,
      { force: request.force === true }
    );
  });

  let fabricApiCatalog;
  handleTask('minecraft:list-fabric-api-versions', (_scope, _event, gameVersion, options = {}) => {
    fabricApiCatalog ??= createFabricApiCatalog();
    return fabricApiCatalog.listVersions(gameVersion, { force: options.force === true });
  });

  handleTask('minecraft:install-fabric-api', (scope, event, request = {}) => (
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
  ));

  handleTask('minecraft:install-loader', (scope, event, request = {}) => (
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
  ));

  handle('minecraft:cancel-download', async (_scope, event, options = {}) => {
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
  });

  handle('minecraft:verify-version', async (scope, event, versionId) => {
    if (taskGroupBusy('installation')) {
      throw new Error('请先等待下载完成或取消下载，再检测游戏文件');
    }
    const { services } = await applyDownloadSettings(scope);
    return services.downloader.verifyVersion(versionId, (progress) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('minecraft:verify-progress', progress);
      }
    });
  });

  handleTask('minecraft:repair-version', (scope, event, targetId, options = {}) => (
    runDownloadTask(scope, event, 'repair-version', async (signal, report, task) => {
      const { directory, services } = await applyDownloadSettings(scope, task);
      const downloader = services.downloader;
      assertExpectedDirectory(directory, options.expectedGameDirectory, '游戏目录已改变，请重新选择版本后修复');
      if (gameProcesses.isBusy(directory)) throw new Error('请先关闭当前目录中运行的游戏，再补全游戏文件');
      const { resolveLaunchTarget } = require('./launch-target');
      const instance = await resolveLaunchTarget(directory, String(targetId ?? ''));
      return downloader.repairVersion(instance?.profileId ?? targetId, report, { signal });
    }, options)
  ));

  handle('minecraft:delete-version', (scope, _event, profileId, options = {}) => (
    withFileMutation('请先等待当前安装或删除完成，再删除游戏版本', async () => {
      const { directory, services } = await bindDirectory(scope);
      assertExpectedDirectory(directory, options.expectedGameDirectory, '游戏目录已改变，请重新选择版本后删除');
      if (gameProcesses.isBusy(directory)) throw new Error('请先关闭当前目录中运行的游戏，再删除游戏版本');
      return services.versionManager.deleteProfile(profileId);
    })
  ));

  handleTask('minecraft:launch-version', async (scope, event, profileId) => {
    if (taskGroupBusy('installation')) {
      throw new Error('请先等待下载完成或取消下载，再启动游戏');
    }
    const settingsStore = getSettingsStore();
    const settings = settingsStore
      ? await settingsStore.getState()
      : { gameDirectoryMode: 'local', memoryMb: 4096 };
    const { directory: launchDirectory, services: launchServices } = await bindDirectory(scope, settings);
    if (taskGroupBusy('installation')) throw new Error('请先等待安装、删除或 Mod 修改完成，再启动游戏');
    const requestedTargetId = String(profileId ?? '');
    const directoryGames = gameProcesses.forDirectory(launchDirectory);
    const preparingKey = `preparing:${requestedTargetId}`;
    if ([directoryGames.get(requestedTargetId), directoryGames.get(preparingKey)]
      .some((game) => game && game.exitCode == null)) {
      throw new Error(`${requestedTargetId} 已经在运行中或正在准备启动`);
    }
    const reservation = { exitCode: null, preparing: true };
    directoryGames.set(preparingKey, reservation);
    const sendStatus = (status) => {
      const statusWithDirectory = { ...status, gameDirectory: launchDirectory };
      const senderDestroyed = event.sender.isDestroyed();
      if (!senderDestroyed) event.sender.send('minecraft:launch-status', statusWithDirectory);

      const launcherWindow = senderDestroyed ? undefined : BrowserWindow?.fromWebContents?.(event.sender);
      const gameKey = `${launchDirectory}\u0000${status.targetId ?? status.profileId ?? requestedTargetId}`;
      if (status.phase === 'running') {
        const wasHidden = hiddenGameKeys.size > 0;
        hiddenGameKeys.add(gameKey);
        if (!wasHidden && launcherWindow && !launcherWindow.isDestroyed?.()) launcherWindow.hide?.();
      } else if (status.phase === 'exited' || status.phase === 'failed') {
        const wasRunning = hiddenGameKeys.delete(gameKey);
        if (wasRunning && hiddenGameKeys.size === 0 && launcherWindow && !launcherWindow.isDestroyed?.()) {
          if (launcherWindow.isMinimized?.()) launcherWindow.restore?.();
          launcherWindow.show?.();
        }
      }
    };
    try {
      sendStatus({ phase: 'preparing', profileId: requestedTargetId, targetId: requestedTargetId });
      const accountStore = getAccountStore();
      let currentAccount = accountStore ? await accountStore.getCurrentAccount() : undefined;
      if (currentAccount?.type === 'microsoft') {
        const auth = getMicrosoftAuth();
        if (!auth) throw new Error('Microsoft 登录服务不可用，请重新登录');
        try {
          currentAccount = await auth.ensureAccount(currentAccount);
        } catch (error) {
          if (error.code !== 'MICROSOFT_AUTH_EXPIRED') throw error;
          await accountStore.signOut(currentAccount.id);
          throw createTaskError('MICROSOFT_AUTH_EXPIRED', 'Microsoft 登录已过期，已自动退出，请重新登录');
        }
      }
      if (currentAccount?.type === 'yggdrasil') {
        const yggdrasilAuth = getYggdrasilAuth();
        if (yggdrasilAuth) {
          try {
            currentAccount = await yggdrasilAuth.ensureAccount(currentAccount);
          } catch (error) {
            if (error.code !== 'YGGDRASIL_AUTH_EXPIRED') throw error;
            await accountStore.signOut(currentAccount.id);
            throw createTaskError('YGGDRASIL_AUTH_EXPIRED', 'LittleSkin 登录已过期，已退出当前账户并清除登录凭据，请重新登录');
          }
        }
      }
      if (taskGroupBusy('installation')) throw new Error('请先等待下载完成或取消下载，再启动游戏');
      const { resolveLaunchTarget, profileGameDirectory } = require('./launch-target');
      const instance = await resolveLaunchTarget(launchDirectory, requestedTargetId);
      const authlibInjectorPath = currentAccount?.type === 'yggdrasil'
        ? await launchServices.authlibInjector.ensureInstalled((progress) => sendStatus({
            phase: 'authlib-injector',
            profileId: instance?.profileId ?? requestedTargetId,
            targetId: requestedTargetId,
            ...progress
          }))
        : undefined;
      return await launchServices.launcher.launch({
        profileId: instance?.profileId ?? requestedTargetId,
        targetId: requestedTargetId,
        instanceDirectory: instance?.instanceDirectory ?? (settings.isolateProfiles !== false
          ? profileGameDirectory(launchDirectory, requestedTargetId) : undefined),
        account: currentAccount,
        memoryMb: settings.memoryMb,
        javaPath: settings.javaPath,
        javaRuntimes: settings.javaRuntimes ?? [],
        authlibInjector: authlibInjectorPath
          ? { path: authlibInjectorPath, server: 'littleskin.cn' }
          : undefined
      }, sendStatus);
    } catch (error) {
      sendStatus({
        phase: 'failed',
        profileId: String(profileId ?? ''),
        targetId: String(profileId ?? ''),
        message: error.message
      });
      throw error;
    } finally {
      if (directoryGames.get(preparingKey) === reservation) directoryGames.delete(preparingKey);
    }
  });

  async function resolveModDirectory(selection, targetId) {
    return selection.services.versionManager.resolveModDirectory(targetId, selection.settings.isolateProfiles);
  }

  async function mutateMods(selection, targetId, mutate) {
    const busyMessage = '请先关闭游戏并等待安装完成，再修改 Mod';
    if (gameProcesses.isBusy(selection.directory)) throw new Error(busyMessage);
    return withFileMutation(busyMessage, async () => {
      const directory = await resolveModDirectory(selection, targetId);
      return mutate(selection.services.modManager, directory);
    });
  }

  handle('minecraft:list-mods', async (scope, _event, targetId) => {
    const selection = await bindDirectory(scope);
    return selection.services.modManager.list(await resolveModDirectory(selection, targetId));
  });
  handle('minecraft:set-mod-enabled', async (scope, _event, targetId, name, enabled) => {
    const selection = await bindDirectory(scope);
    return mutateMods(selection, targetId, (manager, directory) => manager.setEnabled(directory, name, enabled));
  });
  handle('minecraft:import-mod-file', async (scope, _event, targetId, filePath) => {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !/\.jar$/i.test(filePath)) {
      throw new Error('请拖入有效的 .jar Mod 文件');
    }
    const selection = await bindDirectory(scope);
    return mutateMods(selection, targetId, (manager, directory) => manager.importFile(directory, filePath));
  });
  handle('minecraft:import-mod', async (scope, event, targetId) => {
    if (!dialog) throw new Error('文件选择服务不可用');
    const selection = await bindDirectory(scope);
    const pick = await dialog.showOpenDialog(BrowserWindow?.fromWebContents(event.sender), {
      title: '导入当前实例的 Mod', properties: ['openFile'], filters: [{ name: 'Java Mod', extensions: ['jar'] }]
    });
    if (pick.canceled || !pick.filePaths.length) return { canceled: true };
    if (selection.binding !== currentBinding) {
      throw createTaskError('GAME_DIRECTORY_CHANGED', '游戏目录已改变，请重新选择实例后导入');
    }
    const mods = await mutateMods(selection, targetId, (manager, directory) => manager.importFile(directory, pick.filePaths[0]));
    return { canceled: false, mods };
  });

  handle('minecraft:open-directory', async (scope, _event, targetId) => {
    const selection = await bindDirectory(scope);
    const directory = targetId ? await resolveModDirectory(selection, targetId) : selection.directory;
    await fs.mkdir(directory, { recursive: true });
    const error = await shell.openPath(directory);
    if (error) throw new Error(error);
    return directory;
  });
}

module.exports = {
  launcherDirectory,
  registerMinecraftIpc,
  resolveGameDirectory,
  systemGameDirectory
};
