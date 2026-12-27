(function exposeUiModules(root) {
  // 设置面板与 Java 环境：设置表单回填、壁纸场景、Java 路径列表、系统检测与就绪预检。
  // 可变状态（设置快照与 Java 选择）通过 state 的读写器与 renderer.js 共享同一份；
  // 就绪预检（refreshJavaReadiness）与手动选择路径（chooseJavaPath）仍由页面持有，
  // 以回调注入，避免本模块反向依赖启动流程。
  function createSettingsPanel(context) {
    const { state, settingsApi, minecraft, showToast, showProblem, refreshJavaReadiness,
      chooseJavaPath, JAVA_CHECK_SKIP_KEY, localGameDirectoryHint, document,
      microsoftClientIdInput, wallpaperSelect, isolateProfilesCheck, gameDirectoryModeSelect,
      gameDirectoryHint, downloadSourceSelect, downloadConcurrencySelect, memoryRange,
      memoryValue, autoUpdateCheck, launcherUpdatePolicySelect, sourceHint, javaSelect,
      javaBrowseButton, javaRedetectButton, javaDownloadPanel, javaDownloadButton,
      wallpaperSlides, launcherApp } = context;

    function applySettingsToForm() {
      microsoftClientIdInput.value = state.launcherSettings.microsoftClientId ?? '';
      wallpaperSelect.value = String(state.launcherSettings.wallpaperIndex ?? 3);
      selectWallpaper(Number(wallpaperSelect.value));
      state.selectedJavaPath = state.launcherSettings.javaPath ?? '';
      state.savedJavaRuntimes = (state.launcherSettings.javaRuntimes ?? []).map((entry) => ({ ...entry }));
      state.selectedJavaMajorVersion = state.savedJavaRuntimes
        .find((entry) => entry.path === state.selectedJavaPath)?.majorVersion;
      if (state.selectedJavaPath) rememberJavaPath(state.selectedJavaPath, state.selectedJavaMajorVersion);
      for (const entry of state.autoJavaDetection?.runtimes ?? []) rememberJavaPath(entry.path, entry.majorVersion);
      if (state.autoJavaDetection?.path) rememberJavaPath(state.autoJavaDetection.path, state.autoJavaDetection.majorVersion);
      renderJavaPathSetting();
      isolateProfilesCheck.checked = state.launcherSettings.isolateProfiles !== false;
      gameDirectoryModeSelect.value = state.launcherSettings.gameDirectoryMode ?? 'local';
      gameDirectoryHint.textContent = gameDirectoryModeSelect.value === 'local'
        ? localGameDirectoryHint
        : '使用操作系统的 Minecraft 默认游戏目录。';
      downloadSourceSelect.value = state.launcherSettings.downloadSource;
      downloadConcurrencySelect.value = String(state.launcherSettings.downloadConcurrency);
      memoryRange.value = String(state.launcherSettings.memoryMb);
      memoryValue.value = `${state.launcherSettings.memoryMb} MB`;
      autoUpdateCheck.checked = state.launcherSettings.autoUpdate;
      const policyOptions = ['auto', 'notify', 'off'];
      launcherUpdatePolicySelect.value = policyOptions.includes(state.launcherSettings.launcherUpdatePolicy)
        ? state.launcherSettings.launcherUpdatePolicy
        : 'auto';
      sourceHint.textContent = `${state.launcherSettings.downloadConcurrency} 路并发下载`;
      refreshJavaReadiness();
    }

    function javaOptionLabel(majorVersion, javaPath, suffix = '') {
      const versionLabel = Number.isInteger(majorVersion) ? `Java ${majorVersion} · ` : '';
      return `${versionLabel}${javaPath}${suffix}`;
    }

    function renderJavaPathSetting() {
      const hasCustomPath = Boolean(state.selectedJavaPath);
      javaBrowseButton.textContent = hasCustomPath ? '更换' : '选择';
      javaSelect.replaceChildren(new Option('按游戏版本自动选择 Java', 'auto'));
      for (const entry of state.savedJavaRuntimes) {
        javaSelect.add(new Option(javaOptionLabel(entry.majorVersion, entry.path), entry.path));
      }
      javaSelect.add(new Option('添加 Java 路径…', 'custom'));
      javaSelect.value = hasCustomPath ? state.selectedJavaPath : 'auto';
      javaSelect.title = hasCustomPath
        ? state.selectedJavaPath
        : state.autoJavaDetection?.path ?? '';
    }

    function rememberJavaPath(javaPath, majorVersion) {
      if (!javaPath) return;
      const entry = state.savedJavaRuntimes.find((runtime) => runtime.path === javaPath);
      if (entry) {
        if (Number.isInteger(majorVersion)) entry.majorVersion = majorVersion;
      } else {
        state.savedJavaRuntimes.push({ path: javaPath, ...(Number.isInteger(majorVersion) ? { majorVersion } : {}) });
      }
    }

    function applyAutoJavaDetection(result) {
      if (!result?.available || !result.path) {
        state.autoJavaDetection = null;
        return false;
      }
      state.autoJavaDetection = { path: result.path, majorVersion: result.majorVersion, runtimes: result.runtimes ?? [] };
      for (const entry of state.autoJavaDetection.runtimes) rememberJavaPath(entry.path, entry.majorVersion);
      rememberJavaPath(result.path, result.majorVersion);
      renderJavaPathSetting();
      state.javaEnvironmentKnown = true;
      refreshJavaReadiness();
      return true;
    }

    // 系统级 Java 检测只发起一次，多处共享结果
    function detectSystemJava(force = false) {
      if (force) state.autoJavaDetectionPromise = null;
      if (!state.autoJavaDetectionPromise) {
        state.autoJavaDetectionPromise = (minecraft?.detectJava
          ? minecraft.detectJava({ force })
          : settingsApi.detectJava({ force }))
          .catch(() => null)
          .finally(() => { state.javaEnvironmentKnown = true; });
      }
      return state.autoJavaDetectionPromise;
    }

    // 自动模式下后台检测一次，让设置页直接显示实际使用的 Java 路径
    async function refreshAutoJavaDetection() {
      if (!settingsApi?.detectJava) return null;
      const result = await detectSystemJava();
      if (result?.available && result.path) {
        applyAutoJavaDetection(result);
      }
      return result;
    }

    function setJavaDownloadPanelOpen(open) {
      javaDownloadPanel.hidden = !open;
      javaDownloadButton.setAttribute('aria-expanded', String(open));
    }

    function selectWallpaper(index) {

      const selectedSlide = wallpaperSlides[index];
      if (selectedSlide) {
        const sceneUrl = new URL(selectedSlide.getAttribute('src'), document.baseURI).href;
        launcherApp.style.setProperty('--launcher-dialog-scene', `url("${sceneUrl}")`);
      }

      wallpaperSlides.forEach((slide, slideIndex) => {
        slide.classList.toggle('is-active', slideIndex === index);
      });

    }

    javaSelect.addEventListener('change', async () => {
      if (javaSelect.value === 'auto') {
        state.selectedJavaPath = '';
        state.selectedJavaMajorVersion = undefined;
        renderJavaPathSetting();
        return;
      }
      if (javaSelect.value === 'custom') {
        if (!await chooseJavaPath()) renderJavaPathSetting();
        return;
      }
      state.selectedJavaPath = javaSelect.value;
      state.selectedJavaMajorVersion = state.savedJavaRuntimes
        .find((entry) => entry.path === state.selectedJavaPath)?.majorVersion;
      renderJavaPathSetting();
    });

    javaBrowseButton.addEventListener('click', () => {
      void chooseJavaPath();
    });

    javaRedetectButton.addEventListener('click', async () => {
      if (!settingsApi?.detectJava) return;
      javaRedetectButton.disabled = true;
      showToast('正在重新检测 Java…');
      state.autoJavaDetectionPromise = null;
      try {
        const result = await detectSystemJava(true);
        if (result?.available) {
          window.localStorage.setItem(JAVA_CHECK_SKIP_KEY, '1');
          state.selectedJavaPath = '';
          state.selectedJavaMajorVersion = undefined;
          applyAutoJavaDetection(result);
          showToast(`已检测到 Java ${result.majorVersion}`);
        } else {
          state.autoJavaDetection = null;
          renderJavaPathSetting();
          state.javaEnvironmentKnown = true;
          refreshJavaReadiness();
          window.localStorage.removeItem(JAVA_CHECK_SKIP_KEY);
          showToast('未检测到 Java，可手动选择路径或安装后重新检测');
        }
      } catch (error) {
        showProblem(error);
      } finally {
        javaRedetectButton.disabled = false;
      }
    });

    return { applySettingsToForm, renderJavaPathSetting, rememberJavaPath, applyAutoJavaDetection,
      detectSystemJava, refreshAutoJavaDetection, setJavaDownloadPanelOpen, selectWallpaper };
  }

  const exported = { createSettingsPanel };
  if (typeof module === 'object' && module.exports) module.exports = exported;
  else Object.assign(root.launcherUiModules ??= {}, exported);
})(globalThis);
