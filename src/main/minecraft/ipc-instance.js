const fs = require('node:fs/promises');
const path = require('node:path');
const { createTaskError } = require('../../shared/task-errors');

// 游戏启动、实例 Mod 管理与目录打开。
// 这里只承载 handler 实现；通道名、注册方式与注册顺序仍由 ipc.js 决定。
function createInstanceHandlers(context) {
  const {
    bindDirectory, taskGroupBusy, withFileMutation, gameProcesses, hiddenGameKeys, dialog, shell,
    BrowserWindow, getSettingsStore, getAccountStore, getMicrosoftAuth, getYggdrasilAuth
  } = context;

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

  return {
    launchVersion: async (scope, event, profileId) => {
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
    },

    listMods: async (scope, _event, targetId) => {
      const selection = await bindDirectory(scope);
      return selection.services.modManager.list(await resolveModDirectory(selection, targetId));
    },

    setModEnabled: async (scope, _event, targetId, name, enabled) => {
      const selection = await bindDirectory(scope);
      return mutateMods(selection, targetId, (manager, directory) => manager.setEnabled(directory, name, enabled));
    },

    importModFile: async (scope, _event, targetId, filePath) => {
      if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !/\.jar$/i.test(filePath)) {
        throw new Error('请拖入有效的 .jar Mod 文件');
      }
      const selection = await bindDirectory(scope);
      return mutateMods(selection, targetId, (manager, directory) => manager.importFile(directory, filePath));
    },

    importMod: async (scope, event, targetId) => {
      if (!dialog) throw new Error('文件选择服务不可用');
      const selection = await bindDirectory(scope);
      const pick = await dialog.showOpenDialog(BrowserWindow?.fromWebContents(event.sender), {
        title: '导入当前实例的 Mod', properties: ['openFile'], filters: [{ name: 'Java Mod', extensions: ['jar'] }]
      });
      if (pick.canceled || !pick.filePaths.length) return { canceled: true };
      if (selection.binding !== context.currentBinding) {
        throw createTaskError('GAME_DIRECTORY_CHANGED', '游戏目录已改变，请重新选择实例后导入');
      }
      const mods = await mutateMods(selection, targetId, (manager, directory) => manager.importFile(directory, pick.filePaths[0]));
      return { canceled: false, mods };
    },

    openDirectory: async (scope, _event, targetId) => {
      const selection = await bindDirectory(scope);
      const directory = targetId ? await resolveModDirectory(selection, targetId) : selection.directory;
      await fs.mkdir(directory, { recursive: true });
      const error = await shell.openPath(directory);
      if (error) throw new Error(error);
      return directory;
    }
  };
}

module.exports = { createInstanceHandlers };
