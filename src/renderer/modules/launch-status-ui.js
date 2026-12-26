(function exposeUiModules(root) {
  // 首页启动状态：启动按钮可用性/文案，以及游戏进程状态回报（运行、校验、退出与异常退出）。
  // 活动进程集合、Java 就绪状态与任务标记都通过 state 的读写器访问同一份数据；
  // gameProcessKey 由 renderer.js 注入，保证进程键在两侧完全一致。
  function createLaunchStatusUi(context) {
    const { state, minecraft, versionSelect, launchButton, launchLabel, launchHint, gameStatus,
      statusBadge, gameProcessKey, showToast, showProblem } = context;

    function updateLaunchButtonState() {
      const selectedProfile = versionSelect.value;
      if (state.launchRequestActive || state.javaFixActive) return;
      if (state.versionDeleteActive) {
        launchButton.disabled = true;
        launchButton.classList.remove('is-launching');
        launchLabel.textContent = '正在删除版本';
        launchHint.textContent = '等待系统回收站完成';
        return;
      }
      if (selectedProfile && state.activeGameProfiles.has(gameProcessKey(selectedProfile))) {
        launchButton.disabled = true;
        launchButton.classList.remove('is-launching');
        launchLabel.textContent = '游戏运行中';
        launchHint.textContent = '等待游戏进程退出';
        return;
      }
      launchButton.disabled = false;
      launchButton.classList.remove('is-launching');
      launchLabel.textContent = '启动游戏';
      if (!selectedProfile) {
        launchHint.textContent = '请先选择已安装版本';
        return;
      }
      if (state.javaReadiness?.status === 'ready') {
        launchHint.textContent = `Java ${state.javaReadiness.majorVersion} 已就绪`;
      } else if (state.javaReadiness?.status === 'missing') {
        launchHint.textContent = `缺少 Java ${state.javaReadiness.majorVersion} · 可一键下载并启动`;
      } else if (state.javaReadiness?.status === 'absent') {
        launchHint.textContent = '未检测到 Java · 可一键下载并启动';
      } else {
        launchHint.textContent = '准备进入方块世界';
      }
    }

    if (minecraft?.onLaunchStatus) {
      minecraft.onLaunchStatus((status) => {
        const launchTargetId = status.targetId ?? status.profileId;
        const processKey = gameProcessKey(launchTargetId, status.gameDirectory ?? state.currentGameDirectory);
        if (status.phase === 'running') state.activeGameProfiles.add(processKey);
        if (status.phase === 'exited') state.activeGameProfiles.delete(processKey);
        if (status.gameDirectory && gameProcessKey('', status.gameDirectory) !== gameProcessKey('')) return;
        if (status.phase === 'running') {
          if (versionSelect.value === launchTargetId) {
            gameStatus.textContent = `${launchTargetId} 正在运行`;
            gameStatus.title = status.logPath ? `游戏日志：${status.logPath}` : '';
            statusBadge.textContent = 'RUNNING';
          }
        } else if (status.phase === 'verifying' || status.phase === 'java' || status.phase === 'launching') {
          if (versionSelect.value === launchTargetId) {
            gameStatus.textContent = status.message ?? `使用 Java ${status.requiredJavaVersion} 启动游戏`;
            gameStatus.title = status.javaPath ?? '';
          }
        } else if (status.phase === 'authlib-injector') {
          if (versionSelect.value === launchTargetId) {
            gameStatus.textContent = status.message ?? '正在准备 LittleSkin 登录组件';
            statusBadge.textContent = 'YGGDRASIL';
            launchHint.textContent = '校验 authlib-injector';
          }
        } else if (status.phase === 'exited') {
          if (versionSelect.value === launchTargetId) {
            const normalExit = status.code === 0;
            gameStatus.textContent = normalExit
              ? `${launchTargetId} 已退出`
              : `${launchTargetId} 异常退出（${status.code ?? status.signal ?? '未知'}）`;
            gameStatus.title = status.logPath ? `游戏日志：${status.logPath}` : '';
            statusBadge.textContent = normalExit ? 'READY' : 'ERROR';
            if (normalExit) showToast('游戏已退出');
            else {
              const detail = status.logError
                ? `游戏日志保存失败（${status.logError}）`
                : status.logPath ? `游戏日志：${status.logPath}` : '游戏日志不可用';
              showProblem(new Error(`${gameStatus.textContent}\n${detail}`), '游戏异常退出');
            }
          }
        }
        updateLaunchButtonState();
      });
    }

    return { updateLaunchButtonState };
  }

  const exported = { createLaunchStatusUi };
  if (typeof module === 'object' && module.exports) module.exports = exported;
  else Object.assign(root.launcherUiModules ??= {}, exported);
})(globalThis);
