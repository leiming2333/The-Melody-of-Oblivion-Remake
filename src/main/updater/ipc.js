// Keep IPC registration independent of the update implementation.
const registrations = new WeakMap();
const { registerTaskHandler } = require('../../shared/task-errors');

function registerUpdateIpc({ ipcMain, getUpdateManager }) {
  if (registrations.has(ipcMain)) return;
  registerTaskHandler(ipcMain, 'updater:get-state', async () => {
    const manager = getUpdateManager();
    // initialize() 在读取事务记录失败时会抛错，但它抛出前已经把错误状态写进
    // state，其中包含 currentVersion。状态查询不该因此整体失败：否则界面拿不到
    // 版本号，只能显示成「Launcher」而看不到具体版本。
    try {
      await manager.initialize?.();
    } catch {
      // 事务记录损坏不影响读取当前版本与已知状态，交给界面显示 error。
    }
    return manager.publicState();
  });
  registerTaskHandler(ipcMain, 'updater:check', async () => {
    const manager = getUpdateManager();
    let settings;
    try { settings = await manager.settingsStore?.getState(); }
    catch { settings = { launcherUpdatePolicy: 'notify' }; }
    return manager.check({ autoDownload: settings ? settings.launcherUpdatePolicy === 'auto' : true });
  });
  registerTaskHandler(ipcMain, 'updater:download', () => getUpdateManager().download());
  registerTaskHandler(ipcMain, 'updater:install', () => getUpdateManager().install());
  registerTaskHandler(ipcMain, 'updater:cancel', () => getUpdateManager().cancel());
  registerTaskHandler(ipcMain, 'updater:recover', (_event, action) => getUpdateManager().recover(action));
  registrations.set(ipcMain, true);
}

module.exports = { registerUpdateIpc };
