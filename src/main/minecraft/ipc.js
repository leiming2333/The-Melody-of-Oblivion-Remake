const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createTaskError, registerTaskHandler } = require('../../shared/task-errors');
const { createInstallationHandlers } = require('./ipc-installation');
const { createInstanceHandlers } = require('./ipc-instance');
const { createModpackHandlers } = require('./ipc-modpack');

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

// Minecraft IPC 入口。目录绑定、任务登记、目录级互斥和启动器窗口状态这类
// 跨通道状态留在这里；单个通道的实现按域放在 ipc-installation / ipc-modpack /
// ipc-instance。通道名、注册方式与注册顺序仍然全部写在本文件末尾，注册时机
// 仍然是 registerMinecraftIpc 被调用时。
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

  // 各 ipc-*.js 的 handler 通过这个上下文取共享状态与公共流程。currentBinding
  // 是可重新绑定的闭包变量，因此用 getter 暴露，读取语义与拆分前一致。
  const context = {
    BrowserWindow,
    dialog,
    shell,
    getSettingsStore,
    getAccountStore,
    getMicrosoftAuth,
    getYggdrasilAuth,
    createFabricApiCatalog,
    activeDownloads,
    gameProcesses,
    hiddenGameKeys,
    get currentBinding() { return currentBinding; },
    assertExpectedDirectory,
    bindDirectory,
    applyDownloadSettings,
    runDownloadTask,
    taskGroupBusy,
    withFileMutation,
    recoveryOutcome
  };
  const installation = createInstallationHandlers(context);
  const modpack = createModpackHandlers(context);
  const instance = createInstanceHandlers(context);

  handle('minecraft:list-versions', installation.listVersions);
  handle('minecraft:list-local-versions', installation.listLocalVersions);
  handle('minecraft:get-java-requirement', installation.getJavaRequirement);
  handleTask('minecraft:detect-java', installation.detectJava);
  handleTask('minecraft:download-java', installation.downloadJava);
  handle('minecraft:cancel-java-download', installation.cancelJavaDownload);

  handleTask('minecraft:inspect-modpack', modpack.inspectModpack);
  handleTask('minecraft:choose-modpack', modpack.chooseModpack);
  handleTask('minecraft:get-modpack-recovery', modpack.getModpackRecovery);
  handleTask('minecraft:install-modpack', modpack.installModpack);
  handleTask('minecraft:resume-modpack', modpack.resumeModpack);
  handleTask('minecraft:select-missing-modpack-file', modpack.selectMissingModpackFile);
  handleTask('minecraft:discard-modpack-session', modpack.discardModpackSession);

  handleTask('minecraft:download-version', installation.downloadVersion);
  handle('minecraft:list-loaders', installation.listLoaders);
  handleTask('minecraft:list-fabric-api-versions', installation.listFabricApiVersions);
  handleTask('minecraft:install-fabric-api', installation.installFabricApi);
  handleTask('minecraft:install-loader', installation.installLoader);

  handle('minecraft:cancel-download', installation.cancelDownload);
  handle('minecraft:verify-version', installation.verifyVersion);
  handleTask('minecraft:repair-version', installation.repairVersion);
  handle('minecraft:delete-version', installation.deleteVersion);

  handleTask('minecraft:launch-version', instance.launchVersion);
  handle('minecraft:list-mods', instance.listMods);
  handle('minecraft:set-mod-enabled', instance.setModEnabled);
  handle('minecraft:import-mod-file', instance.importModFile);
  handle('minecraft:import-mod', instance.importMod);
  handle('minecraft:open-directory', instance.openDirectory);
}

module.exports = {
  launcherDirectory,
  registerMinecraftIpc,
  resolveGameDirectory,
  systemGameDirectory
};
