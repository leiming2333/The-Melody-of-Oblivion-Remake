export function createLauncherUpdateUi(context) {
  const { updaterApi, elements, renderProgressBar, showToast, showProblem,
    ensureSettingsOpen } = context;
  const { launcherUpdateStatus, launcherVersionMeta, updateStatusBadge, updateStatusBadgeSvg,
    updateBadgeRefresh, updateBadgeCheck, updateBadgeDownload, updateBadgeError,
    launcherUpdateProgress, launcherUpdateButton, settingsDialog } = elements;
  const { launcherUpdateCancelButton, launcherUpdateRecovery, launcherUpdateRecoveryMessage,
    launcherUpdateRollbackButton, launcherUpdateRetryButton, launcherUpdateKeepButton } = elements;
  let currentState = { status: 'idle', progress: 0, installAction: null, message: '尚未检查更新' };

  function render(state = currentState) {
    const downloadFailed = state.status === 'error'
      && ['downloading', 'verifying'].includes(currentState.status);
    currentState = state;
    launcherUpdateStatus.textContent = state.message ?? '尚未检查更新';
    if (state.currentVersion) launcherVersionMeta.textContent = `Launcher ${state.currentVersion}`;
    const hasUpdate = Boolean(state.availableVersion)
      || ['available', 'downloading', 'verifying', 'downloaded'].includes(state.status);
    const isCurrent = state.status === 'current';
    const hasError = state.status === 'error';
    const confirmedRollback = Boolean(state.rollbackAvailable && state.rollbackVersion)
      && !state.recovery && ['current', 'idle'].includes(state.status);
    updateStatusBadge.classList.toggle('has-update', hasUpdate);
    updateStatusBadge.classList.toggle('is-current', isCurrent);
    updateStatusBadge.classList.toggle('has-error', hasError);
    updateStatusBadge.title = state.message ?? '尚未检查更新';
    updateStatusBadge.setAttribute('aria-label', state.message ?? '检查启动器更新');
    updateBadgeRefresh.hidden = hasUpdate || isCurrent || hasError;
    updateBadgeCheck.hidden = !isCurrent;
    updateBadgeDownload.hidden = !hasUpdate;
    updateBadgeError.hidden = !hasError;
    if (updateStatusBadgeSvg) updateStatusBadge.classList.toggle('is-spinning', state.status === 'checking');
    launcherUpdateProgress.hidden = !['downloading', 'verifying', 'preparing', 'cancelling'].includes(state.status);
    const updatePercent = renderProgressBar(launcherUpdateProgress, state.progress, 100,
      state.status === 'downloaded');
    if (state.status === 'verifying') launcherUpdateProgress.removeAttribute('value');
    launcherUpdateButton.disabled = Boolean(state.recovery)
      || ['checking', 'downloading', 'verifying', 'preparing', 'installing', 'cancelling', 'unavailable'].includes(state.status);
    launcherUpdateButton.textContent = state.status === 'available'
      ? `下载 ${state.availableVersion ?? '更新'}`
      : state.status === 'downloaded'
        ? (state.installAction === 'open-folder' ? '打开下载位置' : '重启并安装')
        : state.status === 'checking'
          ? '正在检查…'
          : state.status === 'verifying'
            ? '正在校验…'
            : state.status === 'downloading'
              ? (updatePercent === null ? '下载中' : `${updatePercent}%`)
              : state.status === 'preparing' ? '准备安装…'
                : state.status === 'installing' ? '正在安装…'
                  : state.status === 'cancelling' ? '正在取消…'
                    : state.status === 'error' && state.availableVersion ? '重试下载' : '检查更新';
    if (launcherUpdateCancelButton) {
      launcherUpdateCancelButton.hidden = !state.canCancel && state.status !== 'cancelling';
      launcherUpdateCancelButton.disabled = state.status === 'cancelling';
      launcherUpdateCancelButton.textContent = state.status === 'cancelling' ? '正在取消…' : '取消';
    }
    if (launcherUpdateRecovery) {
      launcherUpdateRecovery.hidden = !state.recovery && !confirmedRollback;
      launcherUpdateRecoveryMessage.textContent = state.recovery?.message
        ?? (confirmedRollback
          ? `当前版本运行正常。可回滚到上一版本 ${state.rollbackVersion}；游戏数据与存档不会受影响。`
          : '');
      const actions = state.recovery?.actions ?? [];
      for (const [button, action] of [[launcherUpdateRetryButton, 'retry'],
        [launcherUpdateKeepButton, 'keep-current']]) {
        button.hidden = !actions.includes(action);
        button.disabled = ['preparing', 'installing', 'cancelling'].includes(state.status);
      }
      if (launcherUpdateRollbackButton) {
        launcherUpdateRollbackButton.hidden = !actions.includes('rollback') && !confirmedRollback;
        launcherUpdateRollbackButton.textContent = state.rollbackVersion
          ? `回滚到 ${state.rollbackVersion}` : '回滚到上一版';
        launcherUpdateRollbackButton.disabled = ['preparing', 'installing', 'cancelling'].includes(state.status);
      }
    }
    if (downloadFailed) {
      showToast(`下载失败：${state.message ?? '启动器更新下载失败'}`, true);
      showProblem({ message: state.message, code: state.errorCode }, '启动器更新未完成', { domain: 'update', retry: handle });
    }
  }

  async function handle() {
    try {
      if (currentState.status === 'available') render(await updaterApi.download());
      else if (currentState.status === 'downloaded') {
        const result = await updaterApi.install();
        if (result?.status) render(result);
      } else if (currentState.status === 'error' && currentState.availableVersion) {
        const checked = await updaterApi.check();
        render(checked);
        if (checked.status === 'available') render(await updaterApi.download());
      }
      else render(await updaterApi.check());
    } catch (error) {
      showProblem(error, '启动器更新未完成', { domain: 'update', retry: handle });
    }
  }

  async function openSettings() {
    await ensureSettingsOpen();
    settingsDialog.querySelector('.launcher-update-setting')?.scrollIntoView({ block: 'center' });
    launcherUpdateButton.focus();
  }

  async function handleFromBadge() {
    await openSettings();
    if (currentState.recovery) return;
    await handle();
  }

  async function cancel() {
    if (!currentState.canCancel) return;
    launcherUpdateCancelButton.disabled = true;
    try { render(await updaterApi.cancel()); }
    catch (error) {
      render(currentState);
      showProblem(error, '取消更新未完成', { domain: 'update' });
    }
  }

  async function recover(action) {
    if (!['retry', 'rollback', 'keep-current'].includes(action)) return;
    try {
      const result = await updaterApi.recover(action);
      if (result?.status) render(result);
    } catch (error) { showProblem(error, '更新恢复未完成', { domain: 'update' }); }
  }

  launcherUpdateCancelButton?.addEventListener('click', () => { void cancel(); });
  launcherUpdateRollbackButton?.addEventListener('click', () => { void recover('rollback'); });
  launcherUpdateRetryButton?.addEventListener('click', () => { void recover('retry'); });
  launcherUpdateKeepButton?.addEventListener('click', () => { void recover('keep-current'); });

  return { render, handle, openSettings, handleFromBadge, cancel, recover };
}
