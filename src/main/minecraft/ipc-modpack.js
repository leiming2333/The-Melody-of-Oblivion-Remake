const { createTaskError } = require('../../shared/task-errors');

// 整合包的检查、安装、断点续传与恢复会话。
// 这里只承载 handler 实现；通道名、注册方式（handleTask）与注册顺序仍由 ipc.js 决定。
function createModpackHandlers(context) {
  const {
    applyDownloadSettings, bindDirectory, runDownloadTask, recoveryOutcome, dialog, BrowserWindow
  } = context;

  return {
    inspectModpack: (scope, event, filePath, options = {}) => (
      runDownloadTask(scope, event, 'inspect-modpack', async (signal, _report, task) => {
        const { services } = await applyDownloadSettings(scope, task);
        return services.modpackManager.inspect(filePath, { signal });
      }, options)
    ),

    chooseModpack: async (scope, event, options = {}) => {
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
    },

    getModpackRecovery: async (scope, event) => {
      const { services, binding } = await applyDownloadSettings(scope);
      const result = await services.modpackManager.claimRecoverySession(event.sender.id);
      return recoveryOutcome(event.sender, result, binding);
    },

    installModpack: (scope, event, filePath, options = {}) => (
      runDownloadTask(scope, event, 'modpack', async (signal, report, task) => {
        const { services, binding } = await applyDownloadSettings(scope, task);
        const manager = services.modpackManager;
        await manager.discardOwnerSessions?.(event.sender.id);
        const result = await manager.install(filePath, report, {
          signal, installOptionalFiles: options.installOptionalFiles === true, ownerId: event.sender.id
        });
        return recoveryOutcome(event.sender, result, binding);
      }, options)
    ),

    resumeModpack: (scope, event, sessionId, options = {}) => (
      runDownloadTask(scope, event, 'modpack', async (signal, report, task) => {
        const { services, binding } = await applyDownloadSettings(scope, task);
        const result = await services.modpackManager.resume(sessionId, report, { signal, ownerId: event.sender.id });
        return recoveryOutcome(event.sender, result, binding);
      }, options)
    ),

    selectMissingModpackFile: (scope, event, sessionId, identity, options = {}) => (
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
    ),

    discardModpackSession: async (scope, event, sessionId) => {
      const { services, binding } = await bindDirectory(scope);
      const result = await services.modpackManager.discardSession(sessionId, { ownerId: event.sender.id });
      recoveryOutcome(event.sender, null, binding);
      return result;
    }
  };
}

module.exports = { createModpackHandlers };
