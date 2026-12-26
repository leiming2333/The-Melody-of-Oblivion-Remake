function taskApi(api) {
  if (!api) return api;
  return Object.fromEntries(Object.entries(api).map(([name, value]) => [name,
    typeof value !== 'function' ? value : (...args) => {
      const result = value(...args);
      if (!result || typeof result.then !== 'function') return result;
      return result.then((payload) => {
        if (!payload?.__launcherTaskError) return payload;
        const detail = payload.__launcherTaskError;
        throw Object.assign(new Error(detail.message), detail);
      });
    }
  ]));
}

const bridgeEnvironment = window.launcherEnvironment;
const environment = bridgeEnvironment ? { ...bridgeEnvironment,
  minecraft: taskApi(bridgeEnvironment.minecraft), updater: taskApi(bridgeEnvironment.updater),
  startup: taskApi(bridgeEnvironment.startup) } : undefined;
const localGameDirectoryHint = '游戏文件将生成在启动器所在目录的 .minecraft 文件夹中。';
const windowControls = environment?.windowControls;
const minecraft = environment?.minecraft;
const accountsApi = environment?.accounts;
const settingsApi = environment?.settings;
const updaterApi = environment?.updater;
const filesApi = environment?.files;

// 禁止复制文字：屏蔽右键菜单、复制、剪切（输入框除外）
document.addEventListener('contextmenu', (event) => {
  const tag = event.target?.tagName;
  if (tag !== 'INPUT' && tag !== 'TEXTAREA') event.preventDefault();
});
document.addEventListener('copy', (event) => {
  const tag = event.target?.tagName;
  if (tag !== 'INPUT' && tag !== 'TEXTAREA') event.preventDefault();
});
document.addEventListener('cut', (event) => {
  const tag = event.target?.tagName;
  if (tag !== 'INPUT' && tag !== 'TEXTAREA') event.preventDefault();
});
document.addEventListener('selectstart', (event) => {
  const tag = event.target?.tagName;
  if (tag !== 'INPUT' && tag !== 'TEXTAREA') event.preventDefault();
});

const launchButton = document.querySelector('#launchButton');
const launchLabel = document.querySelector('#launchLabel');
const launchHint = document.querySelector('#launchHint');
const homeStatus = document.querySelector('#homeStatus');
const gameStatus = document.querySelector('#gameStatus');
const statusBadge = document.querySelector('#statusBadge');
const accountButton = document.querySelector('#accountButton');
const playerAvatar = document.querySelector('#playerAvatar');
const accountName = document.querySelector('#accountName');
const accountType = document.querySelector('#accountType');
const accountDialog = document.querySelector('#accountDialog');
const accountList = document.querySelector('#accountList');
const accountEmpty = document.querySelector('#accountEmpty');
const offlineNameInput = document.querySelector('#offlineNameInput');
const offlineSkinModelInputs = [...document.querySelectorAll('input[name="offlineSkinModel"]')];
const addOfflineButton = document.querySelector('#addOfflineButton');
const accountFormHint = document.querySelector('#accountFormHint');
const microsoftLoginButton = document.querySelector('#microsoftLoginButton');
const microsoftDevicePanel = document.querySelector('#microsoftDevicePanel');
const microsoftDeviceCode = document.querySelector('#microsoftDeviceCode');
const microsoftCopyCodeButton = document.querySelector('#microsoftCopyCodeButton');
const microsoftLoginHint = document.querySelector('#microsoftLoginHint');
const microsoftCancelLoginButton = document.querySelector('#microsoftCancelLoginButton');
const littleSkinUsernameInput = document.querySelector('#littleSkinUsernameInput');
const littleSkinPasswordInput = document.querySelector('#littleSkinPasswordInput');
const littleSkinLoginButton = document.querySelector('#littleSkinLoginButton');
const littleSkinLoginHint = document.querySelector('#littleSkinLoginHint');
const versionSelect = document.querySelector('#versionSelect');
const versionDialog = document.querySelector('#versionDialog');
const versionCloseButtons = [...versionDialog.querySelectorAll('[value="cancel"]')];
const versionCatalog = document.querySelector('#versionCatalog');
const versionCatalogCards = document.querySelector('#versionCatalogCards');
const versionSearch = document.querySelector('#versionSearch');
const versionTypeFilter = document.querySelector('#versionTypeFilter');
const loaderTypeSelect = document.querySelector('#loaderTypeSelect');
const loaderVersionSelect = document.querySelector('#loaderVersionSelect');
const versionEmpty = document.querySelector('#versionEmpty');
const versionSelectionSummary = document.querySelector('#versionSelectionSummary');
const addFabricApiButton = document.querySelector('#addFabricApiButton');
const refreshVersionsButton = document.querySelector('#refreshVersionsButton');
const deleteVersionButton = document.querySelector('#deleteVersionButton');
const clearVersionSelectionButton = document.querySelector('#clearVersionSelectionButton');
const downloadVersionButton = document.querySelector('#downloadVersionButton');
const useVersionButton = document.querySelector('#useVersionButton');
const cancelDownloadButton = document.querySelector('#cancelDownloadButton');
const retryTaskButton = document.querySelector('#retryTaskButton');
const downloadStatus = document.querySelector('#downloadStatus');
const downloadMessage = document.querySelector('#downloadMessage');
const downloadStage = document.querySelector('#downloadStage');
const downloadPercent = document.querySelector('#downloadPercent');
const downloadProgress = document.querySelector('#downloadProgress');
const downloadSpeed = document.querySelector('#downloadSpeed');
const downloadEta = document.querySelector('#downloadEta');
const downloadSize = document.querySelector('#downloadSize');
const downloadFiles = document.querySelector('#downloadFiles');
const settingsDialog = document.querySelector('#settingsDialog');
const microsoftClientIdInput = document.querySelector('#microsoftClientIdInput');
const launcherApp = document.querySelector('.launcher-app');
const javaSelect = document.querySelector('#javaSelect');
const javaBrowseButton = document.querySelector('#javaBrowseButton');
const javaRedetectButton = document.querySelector('#javaRedetectButton');
const javaDownloadButton = document.querySelector('#javaDownloadButton');
const javaDownloadPanel = document.querySelector('#javaDownloadPanel');
const javaDownloadVersionSelect = document.querySelector('#javaDownloadVersionSelect');
const javaDownloadStartButton = document.querySelector('#javaDownloadStartButton');
const javaDownloadCancelButton = document.querySelector('#javaDownloadCancelButton');
const javaDownloadHint = document.querySelector('#javaDownloadHint');
const javaDownloadProgress = document.querySelector('#javaDownloadProgress');
const javaDownloadPercent = document.querySelector('#javaDownloadPercent');
const gameDirectoryModeSelect = document.querySelector('#gameDirectoryModeSelect');
const isolateProfilesCheck = document.querySelector('#isolateProfilesCheck');
const gameDirectoryHint = document.querySelector('#gameDirectoryHint');
const memoryRange = document.querySelector('#memoryRange');
const memoryValue = document.querySelector('#memoryValue');
const downloadConcurrencySelect = document.querySelector('#downloadConcurrencySelect');
const downloadSourceSelect = document.querySelector('#downloadSourceSelect');
const autoUpdateCheck = document.querySelector('#autoUpdateCheck');
const launcherUpdatePolicySelect = document.querySelector('#launcherUpdatePolicySelect');
const launcherUpdateStatus = document.querySelector('#launcherUpdateStatus');
const launcherUpdateProgress = document.querySelector('#launcherUpdateProgress');
const launcherUpdateButton = document.querySelector('#launcherUpdateButton');
const launcherUpdateCancelButton = document.querySelector('#launcherUpdateCancelButton');
const launcherUpdateRecovery = document.querySelector('#launcherUpdateRecovery');
const launcherUpdateRecoveryMessage = document.querySelector('#launcherUpdateRecoveryMessage');
const launcherUpdateRollbackButton = document.querySelector('#launcherUpdateRollbackButton');
const launcherUpdateRetryButton = document.querySelector('#launcherUpdateRetryButton');
const launcherUpdateKeepButton = document.querySelector('#launcherUpdateKeepButton');
const launcherVersionMeta = document.querySelector('#launcherVersionMeta');
const updateStatusBadge = document.querySelector('#updateStatusBadge');
const updateBadgeRefresh = document.querySelector('#updateBadgeRefresh');
const updateBadgeCheck = document.querySelector('#updateBadgeCheck');
const updateBadgeDownload = document.querySelector('#updateBadgeDownload');
const updateBadgeError = document.querySelector('#updateBadgeError');
const updateStatusBadgeSvg = updateStatusBadge.querySelector('svg');
const sourceHint = document.querySelector('#sourceHint');
const toast = document.querySelector('#toast');
const modpackDropOverlay = document.querySelector('#modpackDropOverlay');
const wallpaperSlides = [...document.querySelectorAll('.background-slide')];
const wallpaperSelect = document.querySelector('#wallpaperSelect');

// 提示条与问题对话框已拆到 modules/feedback.js；「下载 Java 并启动」通过回调注入，
// 避免模块反向依赖本文件的启动流程。
const { showToast, delay, readableError, showProblem } =
  window.launcherUiModules.createFeedback({ toast, onJavaFix: (majorVersion) => downloadJavaAndLaunch(majorVersion) });

let localProfiles = [];
let localProfilesLoaded = false;
let localProfilesLoadingPromise;
let localProfilesLoadToken = 0;
let remoteVersions = [];
let filteredVersions = [];
let versionCatalogLoaded = false;
let versionCatalogLoading = false;
let versionCatalogLoadToken = 0;
let versionDownloadActive = false;
let fabricApiConfirmationActive = false;
let fabricApiConfirmationToken = 0;
let fabricApiUiModule;
let fabricApiUi;
let lastDownloadFailed = false;
let versionDeleteActive = false;
let versionVerifyActive = false;
let launchRequestActive = false;
let downloadCancelRequested = false;
let activeTaskId = '';
let downloadCancellable = true;
let javaDownloadTaskId = '';
let activeDownloadLabel = '';
let lastDownloadProgress = null;
let modImportActive = false;
let loaderVersions = [];
let loaderCatalogLoading = false;
let loaderLoadToken = 0;
const activeGameProfiles = new Set();
let currentGameDirectory = '';
function gameProcessKey(targetId, directory = currentGameDirectory) {
  let normalized = String(directory).replaceAll('\\', '/').replace(/\/+$/, '');
  if (/^(?:[a-z]:|\/\/)/i.test(normalized)) normalized = normalized.toLowerCase();
  return JSON.stringify([normalized, targetId]);
}
const reportedRecoveryFiles = new Set();
function notifyStorageRecovery(state) {
  const recovery = state?.recovery;
  if (!recovery || reportedRecoveryFiles.has(recovery.filePath)) return;
  reportedRecoveryFiles.add(recovery.filePath);
  globalThis.window?.launcherEnvironment?.diagnostics?.reportError?.(
    `配置已从备份恢复：${recovery.filePath}\n备份：${recovery.backupPath}\n损坏副本：${recovery.quarantinePath ?? '原文件缺失'}`
  );
  showToast('检测到配置损坏，已从上次备份恢复；损坏原件已保留。请核对账户和启动设置。', true);
}
let accountState = { currentId: null, current: null, accounts: [] };
let launcherSettings = {
  wallpaperIndex: 3,
  javaPath: '',
  gameDirectoryMode: 'local',
  downloadSource: 'auto',
  downloadConcurrency: 16,
  memoryMb: 4096,
  autoUpdate: true,
  launcherUpdatePolicy: 'auto'
};
let launcherSettingsLoaded = false;
let launcherSettingsLoadingPromise;
let selectedJavaPath = '';
let selectedJavaMajorVersion;
let savedJavaRuntimes = [];
let autoJavaDetection = null;
let autoJavaDetectionPromise = null;
let javaEnvironmentKnown = false;
let javaReadiness = { status: 'idle' };
let javaDownloadActive = false;
let javaRequirementRequest = 0;
let javaFixActive = false;
let javaFixMajorVersion;
let javaFixTaskId = '';
let javaFixCancelRequested = false;
let microsoftLoginSessionId;
let microsoftLoginActive = false;
let microsoftLoginRequestId = 0;
let littleSkinLoginActive = false;
let launcherUpdateUiModule;
async function withLauncherUpdateUi(callback) {
  try {
    launcherUpdateUiModule ??= import('./modules/launcher-update-ui.mjs').then(({ createLauncherUpdateUi }) => (
      createLauncherUpdateUi({ updaterApi, renderProgressBar, showToast, showProblem,
        elements: { launcherUpdateStatus, launcherVersionMeta, updateStatusBadge, updateStatusBadgeSvg,
          updateBadgeRefresh, updateBadgeCheck, updateBadgeDownload, updateBadgeError,
          launcherUpdateProgress, launcherUpdateButton, settingsDialog, launcherUpdateCancelButton,
          launcherUpdateRecovery, launcherUpdateRecoveryMessage, launcherUpdateRollbackButton,
          launcherUpdateRetryButton, launcherUpdateKeepButton },
        ensureSettingsOpen
      })
    )).catch((error) => {
      launcherUpdateUiModule = undefined;
      throw error;
    });
    return await callback(await launcherUpdateUiModule);
  } catch (error) {
    showToast('更新界面加载失败：' + readableError(error), true);
  }
}

function renderLauncherUpdate(state) {
  return withLauncherUpdateUi((ui) => ui.render(state));
}

function handleLauncherUpdate() {
  return withLauncherUpdateUi((ui) => ui.handle());
}

function openLauncherUpdateSettings() {
  return withLauncherUpdateUi((ui) => ui.openSettings());
}

function handleLauncherUpdateFromBadge() {
  return withLauncherUpdateUi((ui) => ui.handleFromBadge());
}

const loaderNames = Object.freeze({
  vanilla: '原版',
  fabric: 'Fabric',
  quilt: 'Quilt',
  forge: 'Forge',
  neoforge: 'NeoForge',
  custom: '自定义'
});

// 版本目录的离线预览数据与版本类型文案已拆到 modules/version-preview-data.js；
// 这里按页面加载顺序取同一份纯函数，注入给版本管理界面。
const { versionTypeName, fallbackVersionResult, fallbackLocalVersionResult, fallbackLoaderResult } =
  window.launcherUiModules;

const skinModelNames = Object.freeze({
  steve: '史蒂夫',
  alex: '艾利克斯'
});

// Mojang 1.21.8 客户端内置的原始默认皮肤。内置数据可以在离线状态下正常显示。
const defaultSkinUrls = Object.freeze({
  steve: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAAAdVBMVEUAAAAKvLwAzMwmGgokGAgrHg0zJBE/KhW3g2uzeV5SPYn///+qclmbY0mQWT8Af38AaGhVVVWUYD52SzOBUzmPXj5JJRBCHQp3QjVqQDA0JRIoKCg3Nzc/Pz9KSko6MYlBNZtGOqUDenoFiIgElZUApKQAr6/wvakZAAAAAXRSTlMAQObYZgAAAolJREFUeNrt1l1rHucZReFrj/whu5hSCCQtlOTE/f+/Jz4q9Cu0YIhLcFVpVg+FsOCVehi8jmZgWOzZz33DM4CXlum3gH95GgeAzQZVeL4gTm6Cbp4vqFkD8HwBazPY8wWbMq9utu3mNZ5fotVezbzOE3kBEFbaZuc8kb00NTMUbWJp678Xf2GV7RRtx1TDQQ6XBNvsmL2+2vHq1TftmMPIyAWujtN2cl274ua2jpVpZneXEjjo7XW1q53V9ds4ODO5xIuhvGHvfLI3aixauig415uuO2+vl9+cncfsFw25zL650fXn687jqnXuP68/X3+eV3zE7y6u9eB73MlfAcfbTf3yR8CfAX+if8S/H5/EAbAxj5LN48tULvEBOh8V1AageMTXe2YHAOwHbZxrzPkSR3+ffr8TR2JDzE/4Fj8CDgEwDsW+q+9GsR07hhg2CsALBgMo2v5wNxXnQXMeGQVW7gUAyKI2m6KDsJ8Au3++F5RZO+kKNQjQcLLWgjwUjBXLltFgWWMUUlviocBgNoxNGgMjSxiYAA7zgLFo2hgIENiDU8gQCzDOmViGFAsEuBcQSDCothhpJaDRA8E5fHqH2nTbYm5fHLo1V0u3B7DAuheoeScRYabjjjuzs17cHVaTrTXmK78m9swP34d9oK/dfeXSIH2PW/MXwPvxN/bJlxw8zlYAcEyeI6gNgA/O8P8neN8xe1IHP2gTzegjvhUDfuRygmwEs2GE4mkCDIAzm2R4yAuPsIdR9k8AvMc+3L9+2UEjo4WP0FpgP19O0MzCsqxIoMsdDBvYcQyGmO0ZJRoYCKjLJWY0BAhYwGUBCgkh8MRdOKt+ruqMwAB2OcEX94U1TPbYJP0PkyyAI1S6cSIAAAAASUVORK5CYII=',
  alex: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAAAZlBMVEUAAAD////v2r/r0LDvu7HfxKLUt4/zqFiUyJKMvorrmD+GuYTljT97snjegS5xq26UlmuAglpvb29lZWV8Vz51UDhYWFhyTjZPT09sRi5kQSwjYiQrVChcOyc/Pz82NjYYOBYoKCgm8xoJAAAAAXRSTlMAQObYZgAAAwZJREFUeNrtlu1W6jAQRWtjWiaZtCC9/YgC8v4vec9Mg6Uur6b8ve6S0Lo8O2NYmClusOMGF7Nr8HKu2IoDTYPk44K6lvBciePNAm7mlTGz3G2voAaYZg9vFzCCjtnZqoHjAYHDJjAM1tqqgmR7Bahf9tFaA6zND6JwXRpxxosZIkz4uQzOWFmTrJPOUgdjOP1hzu7flmNrJe4wtCBoMgR1LVE1mNIYNbAurpafN5N5Xto8vZbl65PhWg0aRiU/C2Rpa0x5w/LHnjQwZVTgGk755+eyNMbWXDeukQIwMjaRm6qyJjmMtTAi1ziHF0OQQwsul+u1SJBnZsTbRJEgIqzxD8H1erksAt80MLTtCawFpvpScDqtKzhUYpA8yKgAv7Wq4GCripmT4PsKPFGIQxdjbFsPCPiDsbY6tAvBU2K+KRZiCHHquimC0ylGCoH8vjSmVEG4xb0Mmb2MYmGYpgH5boBA7iAIPuxL5CUtT0Q72u0wy6SDioVOosh3k5ggQIZgQB4iDITlOqwoFiaJwzJAcMJARhOShUCX3AGjWMWYYqHv+zghHntwPPaoWQJh58mLRe5FUSpQ6BenWDgi1B81rCAki0oIgiDvQRRlMkh+JdDgi2b78zieEUKEWglRG4gQp+8EEupTeOz78f39/U32n1oKb3iAQ642CWQfPlWAUAr3MtoQ2jck4XmTe7wL7ykPrFkJRkm9HCUuopF8CN6TXsGTEAjvt2+7Gu4Fl/N5xN+PMs6XCwZJLv4BER480MzHFsyfwi9ZpDNSYH7IIKcDPKB4iHSwPk7tVo974ZDYZ1VQ/PKfg9Nsddg6ouWfyCMNh2OqzBbBCdxXUDMq2Cq4r6CmDRVEoRvm4z4Q8OwowdmCbgDThEq8Jwg8pb4gSzANU5cY4l1ngCtDMM0NR4yYwfS5LzgoewXPXwuQ1bZDsIJJ2OJHPvcL49wQJEyGQI+5pV/o9Sj8IKcCSd31C5sFEhrv+gVrzAbBul9QINiwB+t+QdHWLBmyPgXtF8CtX5CO4LsK/gL4WlU0/HKH/gAAAABJRU5ErkJggg=='
});

const selectedGameStorageKey = 'melody.selected-game-target';
const JAVA_CHECK_SKIP_KEY = 'melody.java-check-skip';

// —— 账户界面模块装配（modules/account-panel.js）——
// accountState 通过 state 的读写器与模块共享同一份，避免解构出状态副本；页面元素与账户
// 皮肤数据表按引用注入，模块负责账户名片、账户操作与离线账户，本文件只保留接线。
const accountPanel = window.launcherUiModules.createAccountPanel({
  state: {
    get accountState() { return accountState; },
    set accountState(value) { accountState = value; }
  },
  accountsApi, defaultSkinUrls, skinModelNames, loadAccountState, refreshMicrosoftConfiguration,
  importAccountUi: () => import('./modules/account-ui.mjs'),
  showToast, showProblem, readableError,
  playerAvatar, accountName, accountType, accountDialog, accountList, accountEmpty,
  offlineNameInput, offlineSkinModelInputs, addOfflineButton, accountFormHint,
  microsoftDeviceCode, microsoftCopyCodeButton, microsoftLoginButton
});
const { updateAccountCard, renderAccountList, refreshCurrentOnlineSkin, openAccountManagement,
  copyMicrosoftDeviceCode } = accountPanel;

// —— 设置与 Java 模块装配（modules/settings-panel.js）——
// 设置快照与 Java 选择仍保存在本文件的 let 绑定里，模块通过 state 的读写器写回同一份；
// 就绪预检 refreshJavaReadiness 与手动选择路径 chooseJavaPath 留在页面层，按回调注入。
const settingsPanel = window.launcherUiModules.createSettingsPanel({
  state: {
    get launcherSettings() { return launcherSettings; },
    set launcherSettings(value) { launcherSettings = value; },
    get selectedJavaPath() { return selectedJavaPath; },
    set selectedJavaPath(value) { selectedJavaPath = value; },
    get selectedJavaMajorVersion() { return selectedJavaMajorVersion; },
    set selectedJavaMajorVersion(value) { selectedJavaMajorVersion = value; },
    get savedJavaRuntimes() { return savedJavaRuntimes; },
    set savedJavaRuntimes(value) { savedJavaRuntimes = value; },
    get autoJavaDetection() { return autoJavaDetection; },
    set autoJavaDetection(value) { autoJavaDetection = value; },
    get autoJavaDetectionPromise() { return autoJavaDetectionPromise; },
    set autoJavaDetectionPromise(value) { autoJavaDetectionPromise = value; },
    get javaEnvironmentKnown() { return javaEnvironmentKnown; },
    set javaEnvironmentKnown(value) { javaEnvironmentKnown = value; }
  },
  settingsApi, minecraft, showToast, showProblem, refreshJavaReadiness, chooseJavaPath,
  JAVA_CHECK_SKIP_KEY, localGameDirectoryHint, document,
  microsoftClientIdInput, wallpaperSelect, isolateProfilesCheck, gameDirectoryModeSelect,
  gameDirectoryHint, downloadSourceSelect, downloadConcurrencySelect, memoryRange, memoryValue,
  autoUpdateCheck, launcherUpdatePolicySelect, sourceHint, javaSelect, javaBrowseButton,
  javaRedetectButton, javaDownloadPanel, javaDownloadButton, wallpaperSlides, launcherApp
});
const { renderJavaPathSetting, rememberJavaPath, applyAutoJavaDetection, refreshAutoJavaDetection,
  setJavaDownloadPanelOpen, selectWallpaper } = settingsPanel;

function rememberSelectedGame(targetId) {
  try {
    if (targetId) window.localStorage.setItem(selectedGameStorageKey, targetId);
    else window.localStorage.removeItem(selectedGameStorageKey);
  } catch {}
}

function rememberedSelectedGame() {
  try {
    return window.localStorage.getItem(selectedGameStorageKey) ?? '';
  } catch {
    return '';
  }
}

function renderProgressBar(element, completed, total, complete = false) {
  element.max = 100;
  if (complete) {
    element.value = 100;
    return 100;
  }
  if (!Number.isFinite(completed) || !Number.isFinite(total) || total <= 0) {
    element.removeAttribute('value');
    return null;
  }
  const percent = Math.max(0, Math.min(99, Math.floor(completed / total * 100)));
  element.value = percent;
  return percent;
}

async function loadAccountState({ strict = false } = {}) {
  try {
    if (accountsApi) {
      accountState = await accountsApi.getState();
      notifyStorageRecovery(accountState);
    }
    updateAccountCard();
    renderAccountList();
    void refreshCurrentOnlineSkin();
  } catch (error) {
    if (strict) throw error;
    accountName.textContent = '账户读取失败，点击管理重试';
    showToast(`账户读取失败：${readableError(error)}`);
  } finally {
    accountName.classList.remove('startup-placeholder');
    accountName.setAttribute('aria-busy', 'false');
  }
}

// 设置表单回填在 modules/settings-panel.js；保留同名入口以维持既有接线与测试锚点。
function applySettingsToForm() {
  return settingsPanel.applySettingsToForm();
}

// 首页 Java 就绪预检：结合所选版本的 Java 需求与已检测到的运行环境
function selectedProfileJavaRequirement() {
  const targetId = versionSelect.value;
  if (!targetId) return undefined;
  const profile = localProfiles.find((entry) => (entry.targetId ?? entry.profileId) === targetId);
  const majorVersion = Number(profile?.requiredJavaVersion);
  return Number.isInteger(majorVersion) && majorVersion > 0 ? majorVersion : undefined;
}

function availableJavaMajors() {
  return new Set([
    ...(autoJavaDetection?.runtimes ?? []).map((entry) => entry.majorVersion),
    ...savedJavaRuntimes.map((entry) => entry.majorVersion)
  ].filter((majorVersion) => Number.isInteger(majorVersion)));
}

function refreshJavaReadiness() {
  const required = selectedProfileJavaRequirement();
  if (!Number.isInteger(required)) {
    javaReadiness = { status: 'idle' };
  } else if (availableJavaMajors().has(required)) {
    javaReadiness = { status: 'ready', majorVersion: required };
  } else if (javaEnvironmentKnown) {
    // 检测完成前不预告缺失，避免检测结果未到时误报
    javaReadiness = availableJavaMajors().size > 0
      ? { status: 'missing', majorVersion: required }
      : { status: 'absent', majorVersion: required };
  } else {
    javaReadiness = { status: 'idle' };
  }
  updateLaunchButtonState();
}

async function chooseJavaPath() {
  if (!settingsApi?.selectJava) {
    showToast('当前环境不支持选择 Java 路径');
    return false;
  }
  javaBrowseButton.disabled = true;
  try {
    const selection = await settingsApi.selectJava();
    if (selection.canceled) return false;
    selectedJavaPath = selection.javaPath;
    selectedJavaMajorVersion = selection.majorVersion;
    rememberJavaPath(selectedJavaPath, selectedJavaMajorVersion);
    renderJavaPathSetting();
    javaEnvironmentKnown = true;
    refreshJavaReadiness();
    showToast(`已选择 Java ${selection.majorVersion}`);
    return true;
  } catch (error) {
    showProblem(error);
    return false;
  } finally {
    javaBrowseButton.disabled = false;
  }
}

async function loadLauncherSettings({ strict = false, detectJava = true } = {}) {
  try {
    if (!launcherSettingsLoaded) {
      launcherSettingsLoadingPromise ??= Promise.resolve().then(async () => {
        if (settingsApi) launcherSettings = await settingsApi.getState();
        notifyStorageRecovery(launcherSettings);
        applySettingsToForm();
        launcherSettingsLoaded = true;
      }).finally(() => { launcherSettingsLoadingPromise = undefined; });
      await launcherSettingsLoadingPromise;
    }
    if (detectJava) void refreshAutoJavaDetection();
    return true;
  } catch (error) {
    if (strict) throw error;
    showToast(`设置读取失败：${readableError(error)}`);
    return false;
  } finally {
    sourceHint.classList.remove('startup-placeholder');
    sourceHint.setAttribute('aria-busy', 'false');
  }
}

// 离线账户的校验与保存在 modules/account-panel.js；这里保留同名入口供离线表单接线。
async function addOfflineAccount() {
  return accountPanel.addOfflineAccount();
}

async function prepareJavaDownloadSelection(requiredMajorVersion) {
  if (javaDownloadActive || javaFixActive) return;
  const request = ++javaRequirementRequest;
  javaDownloadVersionSelect.value = '21';
  javaDownloadHint.textContent = '';
  javaDownloadPercent.textContent = '';
  try {
    const requirement = Number.isInteger(requiredMajorVersion)
      ? { majorVersion: requiredMajorVersion }
      : versionSelect.value && minecraft?.getJavaRequirement
        ? await minecraft.getJavaRequirement(versionSelect.value)
        : null;
    if (request !== javaRequirementRequest || javaDownloadActive || javaFixActive) return;
    if (requirement) {
      if ([8, 16, 17, 21, 25].includes(requirement.majorVersion)) {
        javaDownloadVersionSelect.value = String(requirement.majorVersion);
      }
      javaDownloadHint.textContent = `当前游戏需要 Java ${requirement.majorVersion}`;
    }
  } catch (error) {
    if (request === javaRequirementRequest && !javaDownloadActive && !javaFixActive) javaDownloadHint.textContent = readableError(error);
  }
}

async function ensureSettingsOpen() {
  if (settingsDialog.open) return true;
  // Share the initial read so a late response cannot replace an editable draft.
  if (!launcherSettingsLoaded && !await loadLauncherSettings()) return false;
  if (!settingsDialog.open) {
    applySettingsToForm();
    settingsDialog.returnValue = '';
    settingsDialog.showModal();
    void refreshMicrosoftConfiguration();
  }
  return true;
}

async function openJavaSettings(requiredMajorVersion) {
  if (!await ensureSettingsOpen()) return;
  setJavaDownloadPanelOpen(true);
  await prepareJavaDownloadSelection(requiredMajorVersion);
  javaDownloadPanel.scrollIntoView({ block: 'nearest' });
}

function renderJavaDownloadState() {
  const busy = javaDownloadActive || javaFixActive;
  javaDownloadVersionSelect.disabled = busy;
  javaDownloadStartButton.disabled = busy;
  javaDownloadStartButton.textContent = busy ? '下载中' : '下载';
  javaDownloadCancelButton.hidden = !busy;
  gameDirectoryModeSelect.disabled = busy;
  settingsDialog.querySelector('[value="save"]').disabled = busy;
}

javaDownloadButton.addEventListener('click', () => {
  setJavaDownloadPanelOpen(javaDownloadPanel.hidden);
  if (!javaDownloadPanel.hidden && !javaDownloadActive && !javaFixActive) void prepareJavaDownloadSelection();
});

javaDownloadVersionSelect.addEventListener('change', () => {
  javaRequirementRequest += 1;
});

minecraft?.onJavaDownloadProgress?.((progress) => {
  if (javaFixActive) {
    // 一键修复同步首页提示，详细进度和取消操作保留在 Java 设置中。
    if (progress.taskId && progress.taskId !== javaFixTaskId) return;
    if (progress.message) gameStatus.textContent = progress.message;
    const percent = Number.isFinite(progress.receivedBytes) && Number.isFinite(progress.totalBytes)
      && progress.totalBytes > 0
      ? Math.max(0, Math.min(99, Math.floor(progress.receivedBytes / progress.totalBytes * 100)))
      : null;
    launchHint.textContent = `Java ${javaFixMajorVersion} · ${percent === null ? '下载中' : `${percent}%`}`;
  }
  if (!javaDownloadActive && !javaFixActive) return;
  if (progress.taskId && progress.taskId !== (javaFixActive ? javaFixTaskId : javaDownloadTaskId)) return;
  if (progress.cancellable === false) javaDownloadCancelButton.disabled = true;
  javaDownloadHint.textContent = progress.message ?? '正在准备 Java 运行环境';
  const percent = renderProgressBar(javaDownloadProgress, progress.receivedBytes, progress.totalBytes);
  javaDownloadPercent.textContent = percent === null ? '—' : `${percent}%`;
  javaDownloadProgress.hidden = false;
  if (Number.isFinite(progress.receivedBytes)) {
    javaDownloadHint.textContent += ` · ${(progress.receivedBytes / 1048576).toFixed(1)} MB`;
  }
});

javaDownloadStartButton.addEventListener('click', async () => {
  if (javaDownloadActive || javaFixActive) return;
  if (!minecraft?.downloadJava) {
    showToast('当前环境不支持下载 Java');
    return;
  }
  if (gameDirectoryModeSelect.value !== launcherSettings.gameDirectoryMode) {
    showToast('请先保存游戏目录设置，再下载 Java');
    return;
  }
  javaRequirementRequest += 1;
  const majorVersion = Number(javaDownloadVersionSelect.value);
  javaDownloadActive = true;
  javaDownloadTaskId = crypto.randomUUID();
  javaDownloadCancelButton.disabled = false;
  javaDownloadProgress.hidden = false;
  javaDownloadProgress.removeAttribute('value');
  javaDownloadPercent.textContent = '—';
  javaDownloadHint.textContent = `正在准备 Java ${majorVersion}`;
  renderJavaDownloadState();
  try {
    const result = await minecraft.downloadJava(majorVersion, { taskId: javaDownloadTaskId });
    autoJavaDetectionPromise = null;
    rememberJavaPath(result.javaPath, majorVersion);
    renderJavaPathSetting();
    if (!selectedJavaPath) applyAutoJavaDetection({ available: true, path: result.javaPath, majorVersion });
    javaEnvironmentKnown = true;
    refreshJavaReadiness();
    javaDownloadProgress.value = 100;
    javaDownloadPercent.textContent = '100%';
    javaDownloadHint.textContent = `Java ${majorVersion} 已安装`;
    window.localStorage.setItem(JAVA_CHECK_SKIP_KEY, '1');
    showToast(`Java ${majorVersion} 运行环境已就绪`);
  } catch (error) {
    javaDownloadProgress.hidden = true;
    javaDownloadPercent.textContent = '';
    javaDownloadHint.textContent = readableError(error);
    const cancelled = error?.code === 'TASK_CANCELLED' || error?.name === 'AbortError' || javaDownloadHint.textContent === '下载已取消';
    showToast(cancelled ? javaDownloadHint.textContent : `下载失败：${javaDownloadHint.textContent}`, !cancelled);
    if (!cancelled) showProblem(error, 'Java 下载未完成', { domain: 'java' });
  } finally {
    javaDownloadActive = false;
    javaDownloadTaskId = '';
    renderJavaDownloadState();
  }
});

javaDownloadCancelButton.addEventListener('click', async () => {
  if (javaFixActive) {
    await cancelJavaFixDownload();
    return;
  }
  if (!javaDownloadActive) return;
  javaDownloadCancelButton.disabled = true;
  try {
    await minecraft.cancelJavaDownload();
    if (javaDownloadActive) javaDownloadHint.textContent = '正在取消下载';
  } catch (error) {
    javaDownloadCancelButton.disabled = false;
    showProblem(error);
  }
});

let microsoftClientUiModule;
let microsoftClientConfigurationRequest = 0;
async function refreshMicrosoftConfiguration() {
  if (!accountsApi?.getMicrosoftConfiguration) return;
  const request = ++microsoftClientConfigurationRequest;
  try {
    microsoftClientUiModule ??= import('./modules/microsoft-client-ui.mjs').catch((error) => {
      microsoftClientUiModule = undefined;
      throw error;
    });
    const [configuration, ui] = await Promise.all([accountsApi.getMicrosoftConfiguration(), microsoftClientUiModule]);
    if (request !== microsoftClientConfigurationRequest) return;
    ui.renderMicrosoftClientConfiguration({ input: microsoftClientIdInput,
      statuses: [document.querySelector('#microsoftClientStatus'), document.querySelector('#microsoftClientSettingsStatus')] }, configuration);
  } catch (error) {
    if (request !== microsoftClientConfigurationRequest) return;
    for (const selector of ['#microsoftClientStatus', '#microsoftClientSettingsStatus']) {
      document.querySelector(selector).textContent = `登录配置读取失败：${readableError(error)}`;
    }
  }
}

function setMicrosoftLoginBusy(active) {
  microsoftLoginActive = active;
  microsoftLoginButton.disabled = active;
  microsoftCancelLoginButton.disabled = !active;
}

async function beginMicrosoftLogin({ reauthenticating = false } = {}) {
  if (microsoftLoginActive) return;
  if (!accountsApi?.beginMicrosoft || !accountsApi?.completeMicrosoft) {
    showToast('请在 Electron 启动器中使用 Microsoft 登录');
    return;
  }

  const requestId = ++microsoftLoginRequestId;
  setMicrosoftLoginBusy(true);
  microsoftDevicePanel.hidden = false;
  microsoftDeviceCode.textContent = '正在连接…';
  microsoftLoginHint.textContent = reauthenticating
    ? 'Microsoft 登录已过期，已自动退出。正在申请新的登录代码…'
    : '正在向 Microsoft 申请登录代码';
  try {
    const session = await accountsApi.beginMicrosoft();
    if (requestId !== microsoftLoginRequestId) {
      await accountsApi.cancelMicrosoft?.(session.sessionId);
      return;
    }
    microsoftLoginSessionId = session.sessionId;
    microsoftDeviceCode.textContent = session.userCode;
    const copied = await copyMicrosoftDeviceCode(session.userCode, false);
    microsoftLoginHint.textContent = copied
      ? '代码已复制；授权页面完成后会自动登录'
      : '授权页面已打开，完成后会自动登录';
    const completedState = await accountsApi.completeMicrosoft(session.sessionId);
    if (requestId !== microsoftLoginRequestId) return;
    accountState = completedState;
    updateAccountCard();
    renderAccountList();
    microsoftDevicePanel.hidden = true;
    showToast(`Microsoft 登录成功：${accountState.current?.name ?? 'Minecraft 玩家'}`);
  } catch (error) {
    if (requestId !== microsoftLoginRequestId) return;
    const message = readableError(error);
    if (!message.includes('登录已取消')) {
      microsoftLoginHint.textContent = message;
      showProblem(error, 'Microsoft 登录失败');
    }
  } finally {
    if (requestId === microsoftLoginRequestId) {
      microsoftLoginSessionId = undefined;
      setMicrosoftLoginBusy(false);
    }
  }
}

async function reauthenticateExpiredMicrosoft() {
  openAccountManagement();
  await beginMicrosoftLogin({ reauthenticating: true });
}

async function cancelMicrosoftLogin() {
  ++microsoftLoginRequestId;
  const sessionId = microsoftLoginSessionId;
  microsoftLoginSessionId = undefined;
  if (sessionId) await accountsApi?.cancelMicrosoft?.(sessionId);
  microsoftDevicePanel.hidden = true;
  setMicrosoftLoginBusy(false);
  showToast('Microsoft 登录已取消');
}

// 启动失败后的一键修复：下载游戏所需 Java 并自动重试启动
async function downloadJavaAndLaunch(majorVersion) {
  if (!minecraft?.downloadJava) {
    void openJavaSettings(majorVersion);
    return;
  }
  if (javaFixActive || javaDownloadActive || launchRequestActive
      || versionDownloadActive || modImportActive) {
    showToast('请先等待当前任务完成');
    return;
  }
  javaFixActive = true;
  javaRequirementRequest += 1;
  javaFixMajorVersion = majorVersion;
  javaFixTaskId = crypto.randomUUID();
  javaFixCancelRequested = false;
  launchButton.disabled = true;
  launchLabel.textContent = '正在下载 Java';
  launchHint.textContent = `正在下载 Java ${majorVersion}`;
  gameStatus.textContent = `正在准备 Java ${majorVersion} 运行环境`;
  statusBadge.textContent = 'JAVA';
  javaDownloadCancelButton.disabled = false;
  javaDownloadVersionSelect.value = String(majorVersion);
  javaDownloadProgress.hidden = false;
  javaDownloadProgress.removeAttribute('value');
  javaDownloadPercent.textContent = '—';
  javaDownloadHint.textContent = `正在准备 Java ${majorVersion}`;
  renderJavaDownloadState();
  let launchAfterFix = false;
  try {
    const result = await minecraft.downloadJava(majorVersion, { taskId: javaFixTaskId });
    autoJavaDetectionPromise = null;
    rememberJavaPath(result.javaPath, majorVersion);
    renderJavaPathSetting();
    if (!selectedJavaPath) applyAutoJavaDetection({ available: true, path: result.javaPath, majorVersion });
    javaEnvironmentKnown = true;
    refreshJavaReadiness();
    window.localStorage.setItem(JAVA_CHECK_SKIP_KEY, '1');
    showToast(`Java ${majorVersion} 已就绪，正在启动游戏`);
    gameStatus.textContent = `Java ${majorVersion} 已就绪，正在启动游戏`;
    javaDownloadProgress.value = 100;
    javaDownloadPercent.textContent = '100%';
    javaDownloadHint.textContent = `Java ${majorVersion} 已安装`;
    launchAfterFix = true;
  } catch (error) {
    const cancelled = error?.code === 'TASK_CANCELLED' || error?.name === 'AbortError';
    javaDownloadProgress.hidden = true;
    javaDownloadPercent.textContent = '';
    javaDownloadHint.textContent = cancelled ? '下载已取消' : readableError(error);
    showToast(cancelled ? '已取消 Java 下载，可再次启动游戏重试' : `Java 下载未完成：${readableError(error)}`, !cancelled);
    if (!cancelled) {
      showProblem(error, 'Java 下载未完成', { domain: 'java', retry: () => downloadJavaAndLaunch(majorVersion) });
    }
  } finally {
    javaFixActive = false;
    javaFixTaskId = '';
    javaFixMajorVersion = undefined;
    javaFixCancelRequested = false;
    javaDownloadCancelButton.disabled = false;
    statusBadge.textContent = 'READY';
    renderJavaDownloadState();
    updateLaunchButtonState();
  }
  if (launchAfterFix) await launchSelectedVersion();
}

async function cancelJavaFixDownload() {
  if (!javaFixActive || javaFixCancelRequested || javaDownloadCancelButton.disabled) return;
  javaFixCancelRequested = true;
  javaDownloadCancelButton.disabled = true;
  launchHint.textContent = '正在取消 Java 下载…';
  try {
    await minecraft.cancelJavaDownload();
  } catch (error) {
    javaFixCancelRequested = false;
    javaDownloadCancelButton.disabled = false;
    showProblem(error);
  }
}

function setLittleSkinLoginBusy(active) {
  littleSkinLoginActive = active;
  littleSkinLoginButton.disabled = active;
  littleSkinUsernameInput.disabled = active;
  littleSkinPasswordInput.disabled = active;
  littleSkinLoginButton.textContent = active ? '正在登录…' : '登录并同步';
}

async function beginLittleSkinLogin() {
  if (littleSkinLoginActive) return;
  if (!accountsApi?.loginLittleSkin) {
    showToast('请在 Electron 启动器中使用 LittleSkin 登录');
    return;
  }

  const username = littleSkinUsernameInput.value.trim();
  const password = littleSkinPasswordInput.value;
  if (!username || !password) {
    littleSkinLoginHint.textContent = '请输入 LittleSkin 邮箱（或角色名）和密码。';
    littleSkinLoginHint.classList.add('is-error');
    return;
  }

  setLittleSkinLoginBusy(true);
  littleSkinLoginHint.classList.remove('is-error');
  littleSkinLoginHint.textContent = '正在验证账户并同步角色材质…';
  try {
    const result = await accountsApi.loginLittleSkin(username, password);
    littleSkinPasswordInput.value = '';
    accountState = result.state;
    updateAccountCard();
    renderAccountList();
    littleSkinLoginHint.textContent = `已同步角色：${accountState.current?.name ?? 'LittleSkin 玩家'}`;
    showToast(`LittleSkin 登录成功：${accountState.current?.name ?? 'Minecraft 玩家'}`);
  } catch (error) {
    const message = readableError(error);
    littleSkinLoginHint.textContent = message;
    littleSkinLoginHint.classList.add('is-error');
    showProblem(error, 'LittleSkin 登录失败');
  } finally {
    setLittleSkinLoginBusy(false);
  }
}

let downloadUiController;
function getDownloadUi() {
  downloadUiController ??= window.launcherUiModules.createModuleController({
    create: () => {
      const create = window.launcherUiModules.createDownloadUi;
      if (!create) throw new Error('任务进度界面组件缺失，请重新下载完整启动器');
      return create({ state: {
      get activeTaskId() { return activeTaskId; }, set activeTaskId(value) { activeTaskId = value; },
      get lastDownloadProgress() { return lastDownloadProgress; }, set lastDownloadProgress(value) { lastDownloadProgress = value; },
      get versionDownloadActive() { return versionDownloadActive; }, set versionDownloadActive(value) { versionDownloadActive = value; },
      get downloadCancellable() { return downloadCancellable; }, set downloadCancellable(value) { downloadCancellable = value; },
      get downloadCancelRequested() { return downloadCancelRequested; }, set downloadCancelRequested(value) { downloadCancelRequested = value; },
      get activeDownloadLabel() { return activeDownloadLabel; }, set activeDownloadLabel(value) { activeDownloadLabel = value; },
      get launcherSettings() { return launcherSettings; }, set launcherSettings(value) { launcherSettings = value; }
    }, sourceHint, cancelDownloadButton, downloadStatus, downloadMessage, downloadStage, downloadProgress, downloadPercent, gameStatus, statusBadge, downloadSpeed, downloadEta, downloadSize, downloadFiles, renderProgressBar });
    },
    onError: (error) => showToast('任务进度：' + readableError(error), true)
  });
  return downloadUiController;
}

function updateDownloadProgress(progress) {
  return getDownloadUi().invoke('updateDownloadProgress', [progress]);
}

let versionCatalogUiController;
function getVersionCatalogUi() {
  versionCatalogUiController ??= window.launcherUiModules.createModuleController({
    create: () => {
      const create = window.launcherUiModules.createVersionCatalogUi;
      if (!create) throw new Error('版本管理界面组件缺失，请重新下载完整启动器');
      return create({ state: {
      get localProfiles() { return localProfiles; }, set localProfiles(value) { localProfiles = value; },
      get localProfilesLoaded() { return localProfilesLoaded; }, set localProfilesLoaded(value) { localProfilesLoaded = value; },
      get localProfilesLoadingPromise() { return localProfilesLoadingPromise; }, set localProfilesLoadingPromise(value) { localProfilesLoadingPromise = value; },
      get localProfilesLoadToken() { return localProfilesLoadToken; }, set localProfilesLoadToken(value) { localProfilesLoadToken = value; },
      get remoteVersions() { return remoteVersions; }, set remoteVersions(value) { remoteVersions = value; },
      get filteredVersions() { return filteredVersions; }, set filteredVersions(value) { filteredVersions = value; },
      get versionCatalogLoaded() { return versionCatalogLoaded; }, set versionCatalogLoaded(value) { versionCatalogLoaded = value; },
      get versionCatalogLoading() { return versionCatalogLoading; }, set versionCatalogLoading(value) { versionCatalogLoading = value; },
      get versionCatalogLoadToken() { return versionCatalogLoadToken; }, set versionCatalogLoadToken(value) { versionCatalogLoadToken = value; },
      get loaderVersions() { return loaderVersions; }, set loaderVersions(value) { loaderVersions = value; },
      get loaderCatalogLoading() { return loaderCatalogLoading; }, set loaderCatalogLoading(value) { loaderCatalogLoading = value; },
      get loaderLoadToken() { return loaderLoadToken; }, set loaderLoadToken(value) { loaderLoadToken = value; },
      get currentGameDirectory() { return currentGameDirectory; }, set currentGameDirectory(value) { currentGameDirectory = value; },
      get versionDownloadActive() { return versionDownloadActive; }, set versionDownloadActive(value) { versionDownloadActive = value; },
      get launchRequestActive() { return launchRequestActive; }, set launchRequestActive(value) { launchRequestActive = value; },
      get javaFixActive() { return javaFixActive; }, set javaFixActive(value) { javaFixActive = value; },
      get fabricApiConfirmationActive() { return fabricApiConfirmationActive; }, set fabricApiConfirmationActive(value) { fabricApiConfirmationActive = value; },
      get versionDeleteActive() { return versionDeleteActive; }, set versionDeleteActive(value) { versionDeleteActive = value; },
      get versionVerifyActive() { return versionVerifyActive; }, set versionVerifyActive(value) { versionVerifyActive = value; },
      get lastDownloadFailed() { return lastDownloadFailed; }, set lastDownloadFailed(value) { lastDownloadFailed = value; }
    },
        document, minecraft, delay, fallbackLocalVersionResult, fallbackLoaderResult, fallbackVersionResult, loaderNames, versionSelect, versionCatalog, versionCatalogCards, loaderTypeSelect, loaderVersionSelect, versionSearch, versionTypeFilter, versionEmpty, versionSelectionSummary, addFabricApiButton, refreshVersionsButton, downloadVersionButton, useVersionButton, deleteVersionButton, clearVersionSelectionButton, gameStatus, statusBadge, activeGameProfiles, rememberedSelectedGame, rememberSelectedGame, gameProcessKey, updateLaunchButtonState, refreshJavaReadiness, versionTypeName, readableError, showToast, cancelFabricApiConfirmation,
        beginRequest: (key) => getVersionCatalogUi().beginRequest(key),
        cancelRequest: (key) => getVersionCatalogUi().cancel(key),
        renderProfiles: () => renderLocalProfileOptions(),
        refreshLocalProfiles: (force) => loadLocalProfiles(force)
      });
    },
    onError: (error) => showToast('版本管理：' + readableError(error), true)
  });
  return versionCatalogUiController;
}

function selectedRemoteVersion() {
  return getVersionCatalogUi().invoke('selectedRemoteVersion');
}

function renderLocalProfileOptions() {
  return getVersionCatalogUi().invoke('renderLocalProfileOptions');
}

async function loadLocalProfiles(force = false) {
  return getVersionCatalogUi().invokeAsync('loadLocalProfiles', [force]);
}

function selectedLoaderVersion() {
  return getVersionCatalogUi().invoke('selectedLoaderVersion');
}

function renderLoaderCatalog(preferredVersion) {
  return getVersionCatalogUi().invoke('renderLoaderCatalog', [preferredVersion]);
}

async function loadLoaderCatalog(force = false) {
  return getVersionCatalogUi().invokeAsync('loadLoaderCatalog', [force]);
}

function updateVersionAction() {
  return getVersionCatalogUi().invoke('updateVersionAction');
}

function renderVersionCatalog(preferredId) {
  return getVersionCatalogUi().invoke('renderVersionCatalog', [preferredId]);
}

function invalidateVersionCatalogForDirectoryChange() {
  return getVersionCatalogUi().invoke('invalidateVersionCatalogForDirectoryChange');
}

async function reloadLocalProfilesForDirectoryChange() {
  return getVersionCatalogUi().invokeAsync('reloadLocalProfilesForDirectoryChange');
}

async function loadVersionCatalog(force = false) {
  return getVersionCatalogUi().invokeAsync('loadVersionCatalog', [force]);
}

function useVersion(profileId, displayName = profileId) {
  let option = [...versionSelect.options].find((item) => item.value === profileId);
  if (!option) {
    option = document.createElement('option');
    option.value = profileId;
    versionSelect.append(option);
  }
  option.textContent = String(displayName).replace(/^Minecraft\s+/i, '');
  versionSelect.value = profileId;
  rememberSelectedGame(profileId);
  gameStatus.textContent = `已选择 ${displayName}`;
  statusBadge.textContent = 'SELECTED';
  updateLaunchButtonState();
  updateVersionAction();
  refreshJavaReadiness();
  showToast(`已切换到 ${displayName}`);
}

function clearVersionSelection() {
  if (!versionSelect.value || versionDownloadActive || versionDeleteActive || launchRequestActive) return;
  versionSelect.value = '';
  rememberSelectedGame('');
  gameStatus.textContent = '请选择游戏版本';
  statusBadge.textContent = 'READY';
  updateLaunchButtonState();
  updateVersionAction();
  refreshJavaReadiness();
  showToast('已取消当前游戏版本选择');
}

function cancelFabricApiConfirmation() {
  fabricApiConfirmationToken += 1;
  fabricApiConfirmationActive = false;
  fabricApiUi?.cancel();
  updateVersionAction();
}

async function requestFabricApiChoice(gameVersion, loaderVersion, token, options = {}) {
  fabricApiUiModule ??= import('./modules/fabric-api-ui.mjs').then(({ createFabricApiUi }) => {
    const dialog = document.querySelector('#fabricApiDialog');
    fabricApiUi = createFabricApiUi({ minecraft, readableError, elements: {
      dialog,
      title: document.querySelector('#fabricApiTitle'),
      description: document.querySelector('#fabricApiDescription'),
      includeSetting: document.querySelector('#fabricApiIncludeSetting'),
      target: document.querySelector('#fabricApiTarget'),
      includeApi: document.querySelector('#fabricApiInclude'),
      versionSelect: document.querySelector('#fabricApiVersionSelect'),
      status: document.querySelector('#fabricApiStatus'),
      retryButton: document.querySelector('#fabricApiRetryButton'),
      installButton: document.querySelector('#fabricApiInstallButton'),
      skipButton: document.querySelector('#fabricApiSkipButton'),
      cancelButtons: [...dialog.querySelectorAll('[data-fabric-api-cancel]')]
    } });
    return fabricApiUi;
  }).catch((error) => { fabricApiUiModule = undefined; throw error; });
  const ui = await fabricApiUiModule;
  if (token !== fabricApiConfirmationToken) return null;
  return ui.confirm({ gameVersion, loaderVersion, apiOnly: options.apiOnly === true });
}

async function installSelectedVersion() {
  const loader = selectedLoaderVersion();
  if (loader?.localUseOnly) return useSelectedInstalledVersion();
  return installVersionSelection({ forceReinstall: loader?.installed === true });
}

function useSelectedInstalledVersion() {
  const version = selectedRemoteVersion();
  const loader = selectedLoaderVersion();
  if (!version || !loader?.installed || versionDownloadActive || fabricApiConfirmationActive
    || versionDeleteActive || versionVerifyActive) return;
  const loaderType = loaderTypeSelect.value;
  const label = loaderType === 'vanilla' ? `Minecraft ${version.id}`
    : `Minecraft ${version.id} · ${loaderNames[loaderType]} ${loader.version}`;
  useVersion(loader.profileId ?? version.id, label);
  versionDialog.close();
}

async function addSelectedFabricApi() {
  if (loaderTypeSelect.value !== 'fabric') return;
  return installVersionSelection({ apiOnly: selectedLoaderVersion()?.installed === true });
}

function startInstallTask(label) {
  versionDownloadActive = true;
  activeTaskId = crypto.randomUUID();
  activeDownloadLabel = label;
  downloadCancellable = true;
  downloadCancelRequested = false;
  lastDownloadProgress = null;
  return activeTaskId;
}

function finishInstallTask(taskId) {
  if (taskId !== activeTaskId) return;
  versionDownloadActive = false;
  activeTaskId = '';
  downloadCancellable = true;
  downloadCancelRequested = false;
}

async function installVersionSelection({ apiOnly = false, forceReinstall = false } = {}) {
  const version = selectedRemoteVersion();
  const loaderType = loaderTypeSelect.value;
  const loader = selectedLoaderVersion();
  if (!version || !loader || versionDownloadActive || fabricApiConfirmationActive
    || versionDeleteActive || versionVerifyActive) {
    return;
  }
  if (apiOnly && (loaderType !== 'fabric' || !loader.installed || !loader.profileId)) return;

  const loaderLabel = loaderType === 'vanilla'
    ? `Minecraft ${version.id}`
    : `Minecraft ${version.id} · ${loaderNames[loaderType]} ${loader.version}`;

  const expectedGameDirectory = typeof currentGameDirectory === 'string' ? currentGameDirectory : '';
  const expectedProfileId = loader.profileId;
  const repairExisting = !apiOnly && expectedProfileId && (version.localOnly || loader.localOnly) && minecraft?.repairVersion;
  const retry = () => {
    if (selectedRemoteVersion()?.id !== version.id || loaderTypeSelect.value !== loaderType
      || selectedLoaderVersion()?.version !== loader.version || selectedLoaderVersion()?.profileId !== expectedProfileId
      || currentGameDirectory !== expectedGameDirectory) return;
    return installVersionSelection({ apiOnly, forceReinstall });
  };
  const directoryMode = typeof launcherSettings === 'object' ? launcherSettings.gameDirectoryMode : undefined;
  const isolateProfiles = typeof launcherSettings === 'object' ? launcherSettings.isolateProfiles : undefined;
  let fabricApiVersionId;
  if (loaderType === 'fabric' && !repairExisting) {
    const token = ++fabricApiConfirmationToken;
    fabricApiConfirmationActive = true;
    updateVersionAction();
    try {
      const choice = await requestFabricApiChoice(version.id, loader.version, token, { apiOnly });
      if (!choice || token !== fabricApiConfirmationToken || versionDownloadActive
        || selectedRemoteVersion()?.id !== version.id || loaderTypeSelect.value !== loaderType
        || selectedLoaderVersion()?.version !== loader.version
        || ((apiOnly || forceReinstall) && selectedLoaderVersion()?.profileId !== expectedProfileId)
        || currentGameDirectory !== expectedGameDirectory || launcherSettings.gameDirectoryMode !== directoryMode
        || launcherSettings.isolateProfiles !== isolateProfiles) return;
      fabricApiVersionId = choice.fabricApiVersionId;
      if (apiOnly && !fabricApiVersionId) return;
    } catch (error) {
      if (token === fabricApiConfirmationToken) showProblem(error, 'Fabric 安装尚未开始',
        { retry });
      return;
    } finally {
      if (token === fabricApiConfirmationToken) {
        fabricApiConfirmationActive = false;
        updateVersionAction();
      }
    }
  }

  const taskId = startInstallTask(apiOnly ? `Minecraft ${version.id} · Fabric API` : loaderLabel);
  lastDownloadFailed = false;
  updateVersionAction();
  homeStatus.hidden = false;
  versionCatalog.disabled = true;
  versionSearch.disabled = true;
  versionTypeFilter.disabled = true;
  refreshVersionsButton.disabled = true;
  deleteVersionButton.disabled = true;
  downloadVersionButton.disabled = true;
  cancelDownloadButton.hidden = false;
  cancelDownloadButton.disabled = false;
  downloadStatus.hidden = false;
  updateDownloadProgress({ taskId, phase: 'preparing', message: `正在准备 ${activeDownloadLabel}…` });
  gameStatus.textContent = `正在安装 ${activeDownloadLabel}`;
  statusBadge.textContent = 'DOWNLOAD';

  try {
    let result;
    if (apiOnly) {
      if (!minecraft?.installFabricApi) throw new Error('当前环境不支持单独添加 Fabric API，请重新打开启动器');
      result = await minecraft.installFabricApi({ taskId, gameVersion: version.id,
        profileId: loader.profileId, fabricApiVersionId,
        ...(expectedGameDirectory ? { expectedGameDirectory } : {}) });
    } else if (repairExisting) {
      result = await minecraft.repairVersion(expectedProfileId, { taskId,
        ...(expectedGameDirectory ? { expectedGameDirectory } : {}) });
    } else if (minecraft?.installLoader) {
      result = await minecraft.installLoader({
        taskId,
        gameVersion: version.id,
        loaderType,
        loaderVersion: loader.version,
        ...(forceReinstall ? { forceReinstall: true } : {}),
        ...(expectedGameDirectory ? { expectedGameDirectory } : {}),
        ...(loaderType === 'fabric' ? { fabricApiVersionId } : {})
      });
    } else {
      for (let completedFiles = 0; completedFiles <= 20; completedFiles += 1) {
        if (downloadCancelRequested) throw new Error('下载已取消');
        updateDownloadProgress({
          taskId,
          phase: completedFiles === 20 ? 'complete' : 'downloading',
          message: `正在下载预览文件 ${completedFiles}/20`,
          completedFiles,
          totalFiles: 20
        });
        await delay(35);
      }
      result = { profileId: loaderType === 'vanilla' ? version.id : `${version.id}-${loaderType}-${loader.version}` };
    }

    if (!apiOnly && (!repairExisting || loaderType === 'vanilla')) {
      version.installed = true;
      version.complete = true;
      version.localFilesPresent = true;
    }
    loader.installed = true;
    loader.repair = false;
    loader.profileId = result.profileId;
    renderVersionCatalog(version.id);
    renderLoaderCatalog();
    useVersion(result.profileId ?? version.id, loaderLabel);
    const apiLabel = result.fabricApi?.version ? ` + Fabric API ${result.fabricApi.version}` : '';
    updateDownloadProgress({ taskId, phase: 'complete', message: apiOnly
      ? `Fabric API ${result.fabricApi?.version ?? ''} 已添加到 Minecraft ${version.id}`
      : repairExisting ? `${loaderLabel} 文件校验与补齐完成` : `${loaderLabel}${apiLabel} 安装完成` });
    if (result.fabricApi?.cleanupWarning) showToast(result.fabricApi.cleanupWarning, true);
    statusBadge.textContent = 'READY';
    if (!apiOnly && minecraft?.listLocalVersions) {
      void loadLocalProfiles(true).then(() => {
        if (!versionDownloadActive && currentGameDirectory === expectedGameDirectory) renderVersionCatalog();
      }).catch((error) => showToast(`已安装版本读取失败：${readableError(error)}`, true));
    }
  } catch (error) {
    const message = readableError(error);
    const cancelled = error?.code === 'TASK_CANCELLED' || error?.name === 'AbortError' || message === '下载已取消';
    updateDownloadProgress({ taskId, phase: cancelled ? 'cancelled' : 'failed',
      message: cancelled ? '下载已取消，已校验文件可在下次安装时复用'
        : `下载失败：${message}。${apiOnly ? '可点击「添加 Fabric API」重试。' : '可重新点击「重试」再次下载。'}` });
    if (!downloadProgress.hasAttribute('value')) downloadProgress.value = 0;
    downloadStage.textContent = cancelled ? '已取消' : '下载失败';
    downloadPercent.textContent = cancelled ? '—' : downloadPercent.textContent;
    statusBadge.textContent = cancelled ? 'READY' : 'ERROR';
    gameStatus.textContent = cancelled ? '下载已取消' : '下载失败，可重试';
    if (!cancelled) {
      lastDownloadFailed = true;
      showToast(`下载失败：${message}，可${apiOnly ? '重新添加 Fabric API' : '点击「重试」重新下载'}`, true);
      showProblem(error, apiOnly ? 'Fabric API 添加未完成' : '游戏安装未完成',
        { retry });
    } else {
      showToast('已取消下载，可重新安装');
    }
  } finally {
    finishInstallTask(taskId);
    homeStatus.hidden = false;
    cancelDownloadButton.hidden = true;
    cancelDownloadButton.disabled = false;
    versionCatalog.disabled = false;
    versionSearch.disabled = false;
    versionTypeFilter.disabled = false;
    refreshVersionsButton.disabled = false;
    versionCloseButtons.forEach((button) => { button.disabled = false; });
    updateVersionAction();
  }
}

async function deleteSelectedVersion() {
  const version = selectedRemoteVersion();
  const loaderType = loaderTypeSelect.value;
  const loader = selectedLoaderVersion();
  const profileId = loader?.profileId;
  if (!version || !loader?.installed || !profileId || versionDownloadActive || versionDeleteActive) {
    return;
  }

  const displayName = loaderType === 'vanilla'
    ? `Minecraft ${version.id}`
    : `Minecraft ${version.id} · ${loaderNames[loaderType]} ${loader.version}`;
  const confirmed = window.confirm(
    `确定删除 ${displayName}？\n\n版本目录会移到系统回收站，共享依赖库和资源不会删除。`
  );
  if (!confirmed) return;

  const expectedGameDirectory = currentGameDirectory;
  versionDeleteActive = true;
  // Reads begun before recycling describe the old disk state. They must not
  // reinsert the deleted profile or keep the next local scan waiting on them.
  localProfilesLoadToken += 1;
  localProfilesLoadingPromise = undefined;
  localProfilesLoaded = false;
  versionSelect.classList?.remove('startup-placeholder');
  versionSelect.setAttribute?.('aria-busy', 'false');
  versionCatalogLoadToken += 1;
  versionCatalogLoading = false;
  loaderLoadToken += 1;
  loaderCatalogLoading = false;
  for (const key of ['local-profiles', 'versions', 'loaders']) getVersionCatalogUi().cancel(key);
  updateVersionAction();
  updateLaunchButtonState();
  versionEmpty.textContent = `正在删除 ${displayName}…`;

  let reloadLoadersAfterDelete = false;
  try {
    if (minecraft?.deleteVersion) {
      await minecraft.deleteVersion(profileId, { expectedGameDirectory });
    } else {
      await delay(180);
    }

    if (currentGameDirectory !== expectedGameDirectory) {
      showToast(`${displayName} 已移到系统回收站`);
      return;
    }
    reloadLoadersAfterDelete = getVersionCatalogUi().invoke('applyProfileDeletion', [profileId, version.id, loader.version]);
    gameStatus.textContent = `${displayName} 已删除`;
    statusBadge.textContent = 'READY';
    showToast('版本已移到系统回收站');
  } catch (error) {
    const message = readableError(error);
    if (currentGameDirectory === expectedGameDirectory) versionEmpty.textContent = `删除失败：${message}`;
    showToast(message);
  } finally {
    versionDeleteActive = false;
    updateVersionAction();
    updateLaunchButtonState();
    refreshJavaReadiness();
    if (reloadLoadersAfterDelete && currentGameDirectory === expectedGameDirectory) void loadLoaderCatalog();
  }
}

wallpaperSelect.addEventListener('change', () => selectWallpaper(Number(wallpaperSelect.value)));

document.querySelector('#minimizeButton').addEventListener('click', () => {
  windowControls?.minimize();
});

document.querySelector('#closeButton').addEventListener('click', () => {
  windowControls?.close();
});

accountButton.addEventListener('click', openAccountManagement);
document.querySelector('#microsoftUseOfflineButton').addEventListener('click', () => {
  offlineNameInput.scrollIntoView({ block: 'nearest' });
  offlineNameInput.focus();
});
document.querySelector('#microsoftUseLittleSkinButton').addEventListener('click', () => {
  littleSkinUsernameInput.scrollIntoView({ block: 'nearest' });
  littleSkinUsernameInput.focus();
});
document.querySelector('#problemAccountButton').addEventListener('click', () => {
  document.querySelector('#problemDialog').close();
  openAccountManagement();
});

document.querySelector('#problemSettingsButton').addEventListener('click', () => {
  document.querySelector('#problemDialog').close();
  void openJavaSettings();
});
document.querySelector('#problemCopyButton').addEventListener('click', async () => {
  try {
    await environment?.diagnostics?.copyError?.(document.querySelector('#problemError').textContent);
    showToast('已复制脱敏后的错误详情');
  } catch (error) { showToast(`复制失败：${readableError(error)}`, true); }
});
document.querySelector('#problemExportReportButton').addEventListener('click', async (event) => {
  if (!environment?.diagnostics?.exportReport) {
    showToast('当前环境不支持导出诊断报告', true);
    return;
  }
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const result = await environment.diagnostics.exportReport(document.querySelector('#problemError').textContent);
    if (!result.canceled) showToast(`诊断报告已保存：${result.filePath}`);
  } catch (error) {
    showToast(`导出失败：${readableError(error)}`, true);
  } finally { button.disabled = false; }
});

function openActiveTask() {
  if (!versionDialog.open) versionDialog.showModal();
  downloadStatus.scrollIntoView?.({ block: 'nearest' });
}
retryTaskButton.addEventListener('click', () => { void withModpackUi((ui) => ui.retry()); });
document.querySelector('#chooseModpackButton')?.addEventListener('click', () => {
  void withModpackUi((ui) => ui.chooseAndInstall());
});

addOfflineButton.addEventListener('click', addOfflineAccount);
offlineNameInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    addOfflineAccount();
  }
});

littleSkinLoginButton.addEventListener('click', beginLittleSkinLogin);
microsoftLoginButton.addEventListener('click', beginMicrosoftLogin);
microsoftCopyCodeButton.addEventListener('click', () => copyMicrosoftDeviceCode());
microsoftCancelLoginButton.addEventListener('click', cancelMicrosoftLogin);
accountsApi?.onMicrosoftProgress?.((progress) => {
  if (!microsoftLoginActive || progress?.sessionId !== microsoftLoginSessionId) return;
  if (progress.message) microsoftLoginHint.textContent = progress.message;
});
document.querySelector('#settingsButton').addEventListener('click', async () => {
  if (!await ensureSettingsOpen()) return;
  void prepareJavaDownloadSelection();
});

updateStatusBadge.addEventListener('click', () => {
  void handleLauncherUpdateFromBadge();
});

updateStatusBadge.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    void handleLauncherUpdateFromBadge();
  }
});

launcherUpdateButton.addEventListener('click', handleLauncherUpdate);
updaterApi?.onState?.((state) => renderLauncherUpdate(state));
updaterApi?.onRequestShowSettings?.(() => {
  void openLauncherUpdateSettings();
});

document.querySelector('#versionButton').addEventListener('click', () => {
  versionDialog.showModal();
  if (!versionCatalogLoaded) {
    loadVersionCatalog();
  }
  // 下载进行中时，恢复对话框内的进度显示
  if (versionDownloadActive && lastDownloadProgress) {
    updateDownloadProgress(lastDownloadProgress);
  }
});

settingsDialog.addEventListener('close', async () => {
  const saveRequested = settingsDialog.returnValue === 'save';
  settingsDialog.returnValue = '';
  if (saveRequested) {
    try {
      const previousDirectoryMode = launcherSettings.gameDirectoryMode ?? 'local';
      const previousIsolation = launcherSettings.isolateProfiles;
      const patch = {
        wallpaperIndex: Number(wallpaperSelect.value),
        javaPath: selectedJavaPath,
        javaRuntimes: savedJavaRuntimes,
        gameDirectoryMode: gameDirectoryModeSelect.value,
        isolateProfiles: isolateProfilesCheck.checked,
        downloadSource: downloadSourceSelect.value,
        downloadConcurrency: Number(downloadConcurrencySelect.value),
        memoryMb: Number(memoryRange.value),
        autoUpdate: autoUpdateCheck.checked,
        microsoftClientId: microsoftClientIdInput.value.trim(),
        launcherUpdatePolicy: launcherUpdatePolicySelect.value
      };
      launcherSettings = settingsApi ? await settingsApi.update(patch) : patch;
      applySettingsToForm();
      void refreshMicrosoftConfiguration();
      if (launcherSettings.isolateProfiles !== previousIsolation) cancelFabricApiConfirmation();
      if (launcherSettings.gameDirectoryMode !== previousDirectoryMode) {
        autoJavaDetection = null;
        autoJavaDetectionPromise = null;
        renderJavaPathSetting();
        void refreshAutoJavaDetection();
        invalidateVersionCatalogForDirectoryChange();
        if (modpackUiModule) void withModpackUi((ui) => ui.directoryChanged());
        void reloadLocalProfilesForDirectoryChange().catch((error) => {
          showToast(`游戏列表读取失败，可在「切换版本」中重试：${readableError(error)}`, true);
        });
      }
      const sourceLabel = {
        auto: '自动选择',
        bmclapi: 'BMCLAPI',
        official: 'Mojang 官方'
      }[launcherSettings.downloadSource];
      const directoryLabel = launcherSettings.gameDirectoryMode === 'local' ? '本地目录' : '系统目录';
      showToast(`设置已保存：${directoryLabel} · ${sourceLabel} · ${launcherSettings.downloadConcurrency} 路线程`);
    } catch (error) {
      applySettingsToForm();
      showToast(`设置保存失败：${readableError(error)}`);
    }
  } else {
    applySettingsToForm();
  }
});

gameDirectoryModeSelect.addEventListener('change', () => {
  gameDirectoryHint.textContent = gameDirectoryModeSelect.value === 'local'
    ? localGameDirectoryHint
    : '使用操作系统的 Minecraft 默认游戏目录。';
});

// 赞助支持链接交给系统浏览器打开，避免替换掉启动器窗口内的界面。
document.addEventListener('click', (event) => {
  const link = event.target?.closest?.('.sponsor-support-setting a[href]');
  if (!link) return;
  event.preventDefault();
  void environment?.shell?.openExternal(link.href);
});

versionDialog.addEventListener('cancel', () => {
  if (versionDownloadActive) {
    // 不阻止关闭：下载在后台继续，可通过「切换版本」返回查看进度
    showToast('下载将在后台继续，点击「切换版本」可返回查看');
    return;
  }
  if (versionDeleteActive) {
    showToast('版本正在移到系统回收站，完成后会自动更新列表');
  }
});
versionDialog.addEventListener('close', cancelFabricApiConfirmation);

memoryRange.addEventListener('input', () => {
  memoryValue.value = `${memoryRange.value} MB`;
});

function resetVersionDownloadFeedback() {
  if (versionDownloadActive) return;
  const showingFailure = statusBadge.textContent === 'ERROR' && gameStatus.textContent === '下载失败，可重试';
  const showingCancellation = statusBadge.textContent === 'READY' && gameStatus.textContent === '下载已取消';
  lastDownloadFailed = false;
  lastDownloadProgress = null;
  activeDownloadLabel = '';
  downloadStatus.hidden = true;
  downloadMessage.textContent = '';
  if (showingFailure || showingCancellation) {
    const version = selectedRemoteVersion();
    gameStatus.textContent = version ? `已选择 Minecraft ${version.id} 的安装选项` : '请选择游戏版本';
    statusBadge.textContent = 'READY';
  }
}

function filterVersionCatalog() {
  const previousVersion = versionCatalog.value;
  renderVersionCatalog();
  if (versionCatalog.value !== previousVersion) {
    cancelFabricApiConfirmation();
    resetVersionDownloadFeedback();
    loadLoaderCatalog();
  }
}

versionSearch.addEventListener('input', filterVersionCatalog);
versionTypeFilter.addEventListener('change', filterVersionCatalog);
versionCatalog.addEventListener('change', () => { cancelFabricApiConfirmation(); resetVersionDownloadFeedback(); loadLoaderCatalog(); });
loaderTypeSelect.addEventListener('change', () => { cancelFabricApiConfirmation(); resetVersionDownloadFeedback(); loadLoaderCatalog(); });
loaderVersionSelect.addEventListener('change', () => { cancelFabricApiConfirmation(); resetVersionDownloadFeedback(); updateVersionAction(); });
refreshVersionsButton.addEventListener('click', () => loadVersionCatalog(true));
deleteVersionButton.addEventListener('click', deleteSelectedVersion);
clearVersionSelectionButton.addEventListener('click', clearVersionSelection);
downloadVersionButton.addEventListener('click', installSelectedVersion);
useVersionButton.addEventListener('click', useSelectedInstalledVersion);
addFabricApiButton.addEventListener('click', addSelectedFabricApi);
cancelDownloadButton.addEventListener('click', async () => {
  if (!versionDownloadActive || downloadCancelRequested || !downloadCancellable) return;
  const taskId = activeTaskId;
  const currentTask = () => versionDownloadActive && activeTaskId === taskId;
  const previousMessage = downloadMessage.textContent;
  const previousBadge = statusBadge.textContent;
  downloadCancelRequested = true;
  cancelDownloadButton.disabled = true;
  downloadMessage.textContent = '正在取消下载并清理临时文件…';
  statusBadge.textContent = 'CANCEL';
  try {
    const result = await minecraft?.cancelDownload?.({ taskId });
    if (!currentTask()) return;
    if (result?.committing || result?.cancelled === 0) {
      downloadCancelRequested = false;
      downloadCancellable = !result.committing;
      cancelDownloadButton.disabled = Boolean(result.committing);
      downloadMessage.textContent = result.committing ? '正在保存实例，完成后即可使用' : '任务正在结束，请稍候…';
    }
  } catch (error) {
    if (!currentTask()) return;
    downloadCancelRequested = false;
    cancelDownloadButton.disabled = false;
    downloadMessage.textContent = previousMessage;
    statusBadge.textContent = previousBadge;
    showProblem(error);
  }
});

if (minecraft?.onDownloadProgress) {
  minecraft.onDownloadProgress(updateDownloadProgress);
}

if (minecraft?.onVerifyProgress) {
  minecraft.onVerifyProgress((progress) => {
    if (!versionVerifyActive) return;
    const total = progress.totalFiles ?? 0;
    const checked = progress.checkedFiles ?? 0;
    const percent = total > 0 ? Math.round((checked / total) * 100) : 0;
    versionEmpty.textContent = `正在检测文件 ${checked}/${total}（${percent}%）`;
  });
}

// —— 首页启动状态模块装配（modules/launch-status-ui.js）——
// 启动按钮文案与游戏进程回报由模块持有；活动进程集合、Java 就绪状态与任务标记通过
// state 的读写器访问同一份数据，gameProcessKey 与提示函数按引用注入。
const launchStatus = window.launcherUiModules.createLaunchStatusUi({
  state: {
    get launchRequestActive() { return launchRequestActive; },
    get javaFixActive() { return javaFixActive; },
    get versionDeleteActive() { return versionDeleteActive; },
    get activeGameProfiles() { return activeGameProfiles; },
    get javaReadiness() { return javaReadiness; },
    get currentGameDirectory() { return currentGameDirectory; }
  },
  minecraft, versionSelect, launchButton, launchLabel, launchHint, gameStatus, statusBadge,
  gameProcessKey, showToast, showProblem
});
const { updateLaunchButtonState } = launchStatus;

let modpackUiModule;
async function confirmModpack(info) {
  const dialog = document.querySelector('#modpackConfirmDialog');
  document.querySelector('#modpackConfirmTitle').textContent = info.name;
  const optionalCount = Number(info.optionalFileCount ?? 0);
  document.querySelector('#modpackConfirmSummary').textContent = [
    `${info.format === 'modrinth' ? 'Modrinth' : 'CurseForge'} · Minecraft ${info.gameVersion}`,
    `${loaderNames[info.loaderType] ?? info.loaderType} ${info.loaderVersion ?? ''}`,
    `必需文件 ${info.requiredFileCount ?? info.fileCount ?? 0} 个，可选文件 ${optionalCount} 个。`
  ].join('\n');
  const optionalFiles = document.querySelector('#modpackOptionalFiles');
  optionalFiles.checked = false;
  document.querySelector('#modpackOptionalSetting').hidden = optionalCount === 0;
  dialog.returnValue = '';
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'install'
      ? { installOptionalFiles: optionalCount > 0 && optionalFiles.checked } : null), { once: true });
    dialog.showModal();
  });
}

async function withModpackUi(callback) {
  try {
    modpackUiModule ??= import('./modules/modpack-ui.mjs').then(({ createModpackUi }) => createModpackUi({
      installTask: { isActive: () => versionDownloadActive, start: startInstallTask, finish: finishInstallTask },
      showToast, showProblem, minecraft, loaderNames, cancelDownloadButton, downloadStatus, gameStatus,
      statusBadge, updateDownloadProgress, updateVersionAction, delay, loadLocalProfiles,
      useVersion, readableError, confirmPack: confirmModpack,
      openTask: openActiveTask, openExternal: (url) => environment?.shell?.openExternal(url),
      updateTaskEntry: ({ retry }) => {
        retryTaskButton.hidden = !retry;
      }, elements: {
        recoveryPanel: document.querySelector('#modpackRecoveryPanel'),
        recoveryTitle: document.querySelector('#modpackRecoveryTitle'),
        missingFiles: document.querySelector('#modpackMissingFiles'),
        resumeButton: document.querySelector('#modpackResumeButton'),
        discardButton: document.querySelector('#modpackDiscardButton')
      }
    })).catch((error) => {
      modpackUiModule = undefined;
      throw error;
    });
    return await callback(await modpackUiModule);
  } catch (error) {
    showToast('整合包界面加载失败：' + readableError(error), true);
  }
}

async function installDroppedModpack(filePath) {
  return withModpackUi((ui) => ui.install(filePath));
}

// —— 拖入导入模块装配（modules/mod-import-ui.js）——
// 任务互斥标记与拖入提示都通过 state 读写器共享，「导入进行中」由模块写回同一份状态。
window.launcherUiModules.createModImportUi({
  state: {
    get modImportActive() { return modImportActive; },
    set modImportActive(value) { modImportActive = value; },
    get versionDownloadActive() { return versionDownloadActive; },
    get versionDeleteActive() { return versionDeleteActive; },
    get launchRequestActive() { return launchRequestActive; },
    get javaFixActive() { return javaFixActive; }
  },
  document, filesApi, minecraft, versionSelect, modpackDropOverlay,
  showToast, readableError, installDroppedModpack
});

launchButton.addEventListener('click', () => {
  void launchSelectedVersion();
});

async function repairSelectedVersion(profileId, directory = currentGameDirectory) {
  if (!minecraft?.repairVersion || launchRequestActive) return;
  if (gameProcessKey('', directory) !== gameProcessKey('')) {
    showToast('游戏目录已改变，请切回原目录后补全文件', true);
    return;
  }
  launchRequestActive = true;
  launchButton.disabled = true;
  launchLabel.textContent = '正在补全文件';
  launchHint.textContent = '保留存档、Mod 和实例配置';
  try {
    await minecraft.repairVersion(profileId);
    if (gameProcessKey('', directory) !== gameProcessKey('')) return;
    await loadLocalProfiles(true);
    if ([...versionSelect.options].some((option) => option.value === profileId)) versionSelect.value = profileId;
  } catch (error) {
    if (gameProcessKey('', directory) === gameProcessKey('')) {
      showProblem(error, '游戏文件补全失败', { retry: () => repairSelectedVersion(profileId, directory) });
    }
    return;
  } finally {
    launchRequestActive = false;
    updateLaunchButtonState();
  }
  if (versionSelect.value === profileId) await launchSelectedVersion();
}

async function launchSelectedVersion() {
  if (launchRequestActive || versionDeleteActive) return;
  if (!versionSelect.value) {
    gameStatus.textContent = '请先安装并选择游戏版本';
    statusBadge.textContent = 'READY';
    launchHint.textContent = '请先选择已安装版本';
    showToast('请先安装并选择一个完整的游戏版本', true);
    return;
  }
  if (!accountState.current) {
    gameStatus.textContent = '请先添加并选择游戏账户';
    statusBadge.textContent = 'READY';
    launchHint.textContent = '请先添加游戏账户';
    showToast('请先添加并选择一个游戏账户', true);
    return;
  }
  const profileId = versionSelect.value;
  const launchDirectory = currentGameDirectory;
  launchRequestActive = true;
  launchButton.disabled = true;
  launchButton.classList.add('is-launching');
  launchLabel.textContent = '正在准备';
  launchHint.textContent = '检查 Java 与游戏文件';
  gameStatus.textContent = `正在准备 ${profileId}`;
  statusBadge.textContent = 'STARTING';
  updateVersionAction();

  try {
    const result = minecraft?.launchVersion
      ? await minecraft.launchVersion(profileId)
      : await delay(300).then(() => {
        activeGameProfiles.add(gameProcessKey(profileId));
        gameStatus.textContent = `${profileId} 正在运行`;
        statusBadge.textContent = 'RUNNING';
        return { profileId, pid: 0 };
      });
    showToast(result.pid ? `游戏已启动（PID ${result.pid}）` : '游戏启动参数已生成');
  } catch (error) {
    if (error.code === 'MICROSOFT_AUTH_EXPIRED') {
      if (gameProcessKey('', launchDirectory) === gameProcessKey('')) {
        gameStatus.textContent = '请重新登录 Microsoft 账户';
        statusBadge.textContent = 'READY';
      }
      void reauthenticateExpiredMicrosoft();
      return;
    }
    if (gameProcessKey('', launchDirectory) !== gameProcessKey('')) return;
    const message = readableError(error);
    gameStatus.textContent = '游戏启动失败';
    statusBadge.textContent = 'ERROR';
    const requiredJava = message.match(/需要 Java (\d+)/);
    if (requiredJava && minecraft?.downloadJava) {
      // 缺少所需 Java：提供一键下载并自动重试，而不是只给一条错误信息
      showProblem(error, '游戏启动失败', { javaFix: Number(requiredJava[1]) });
    } else if (requiredJava) {
      showToast(message, true);
      void openJavaSettings(Number(requiredJava[1]));
    } else if ((error.code === 'GAME_FILES_INCOMPLETE' || /游戏文件不完整/.test(message)) && minecraft?.repairVersion) {
      showProblem(error, '游戏文件需要补全', {
        retryLabel: '补全文件并启动', retry: () => repairSelectedVersion(profileId, launchDirectory)
      });
    } else {
      showProblem(error, '游戏启动失败');
    }
  } finally {
    launchRequestActive = false;
    updateLaunchButtonState();
    updateVersionAction();
  }
}

versionSelect.addEventListener('change', () => {
  javaRequirementRequest += 1;
  if (settingsDialog.open && !javaDownloadPanel.hidden && !javaDownloadActive) {
    void prepareJavaDownloadSelection();
  }
  rememberSelectedGame(versionSelect.value);
  refreshJavaReadiness();
  if (versionSelect.value) {
    gameStatus.textContent = `已选择 Minecraft ${versionSelect.value}`;
    statusBadge.textContent = activeGameProfiles.has(gameProcessKey(versionSelect.value)) ? 'RUNNING' : 'SELECTED';
    showToast(`已选择 Minecraft ${versionSelect.value}`);
  } else {
    gameStatus.textContent = '请选择游戏版本';
    statusBadge.textContent = 'READY';
  }
  updateLaunchButtonState();
  updateVersionAction();
});

document.querySelector('#manageButton').addEventListener('click', async () => {
  try {
    if (minecraft) {
      await minecraft.openDirectory(versionSelect.value || undefined);
    } else {
      showToast('Electron 中将打开 .minecraft 游戏目录');
    }
  } catch (error) {
    showProblem(error);
  }
});

updateLaunchButtonState();

// —— 首次启动 Java 环境检测 ——
async function performJavaCheck() {
  if (!settingsApi?.detectJava) return;
  if (window.localStorage.getItem(JAVA_CHECK_SKIP_KEY) === '1') return;
  try {
    const result = await refreshAutoJavaDetection();
    if (result?.available) {
      window.localStorage.setItem(JAVA_CHECK_SKIP_KEY, '1');
      return;
    }
  } catch {
    // 检测失败时继续弹出引导，不阻断使用
  }
  showToast('未检测到 Java，可启动游戏后按提示一键下载；你可以继续使用启动器');
}

const startupScreen = document.querySelector('#startupScreen');
const startupTitle = document.querySelector('#startupTitle');
const startupMessage = document.querySelector('#startupMessage');
const startupProgress = document.querySelector('#startupProgress');
const startupRetryButton = document.querySelector('#startupRetryButton');
const startupSystemDirectoryButton = document.querySelector('#startupSystemDirectoryButton');
const startupErrorDetails = document.querySelector('#startupErrorDetails');
const startupError = document.querySelector('#startupError');
const launcherStage = document.querySelector('#launcherStage');
let startupPreparing = false;
let startupDirectoryChanging = false;

function renderStartupProgress(state) {
  startupMessage.textContent = state.phase === 'ready' ? '正在打开启动器…' : state.message;
  startupProgress.value = Math.min(95, Math.max(0, Number(state.progress) * 0.95 || 0));
}

async function prepareLauncher() {
  if (startupPreparing || startupDirectoryChanging || startupScreen.dataset.state === 'ready') return;
  startupPreparing = true;
  startupScreen.dataset.state = 'preparing';
  startupScreen.setAttribute('aria-busy', 'true');
  startupTitle.textContent = '正在准备启动器';
  startupMessage.textContent = '正在检查启动所需文件…';
  startupProgress.value = 0;
  startupRetryButton.hidden = true;
  startupSystemDirectoryButton.hidden = true;
  startupErrorDetails.hidden = true;
  startupErrorDetails.open = false;
  startupError.textContent = '';
  let stopProgress;
  try {
    stopProgress = environment?.startup?.onProgress?.(renderStartupProgress);
    if (environment) {
      if (!environment.startup?.prepare) throw new Error('启动准备组件缺失，请重新安装完整的启动器。');
      const result = await environment.startup.prepare();
      if (!result?.ready) throw new Error('启动准备尚未完成，请重试。');
      for (const error of result.moduleErrors ?? []) {
        showToast(`部分功能暂不可用：${error.message}`, true);
      }
    }
    startupMessage.textContent = '正在打开启动器…';
    startupProgress.value = 100;
    startupScreen.dataset.state = 'ready';
    startupScreen.setAttribute('aria-busy', 'false');
    startupScreen.hidden = true;
    launcherStage.inert = false;
    launcherStage.removeAttribute('aria-hidden');
    document.querySelector('.launcher-app').classList.remove('is-preparing');
    environment?.diagnostics?.markStartup('core-ready');
  } catch (error) {
    startupScreen.dataset.state = 'error';
    startupScreen.setAttribute('aria-busy', 'false');
    startupTitle.textContent = '启动器准备未完成';
    const canChangeDirectory = error.phase === 'preparing-directories'
      && error.details?.gameDirectoryMode === 'local' && Boolean(settingsApi?.update);
    startupMessage.textContent = canChangeDirectory ? '游戏目录无法写入，可以改用系统游戏目录。'
      : error.code === 'STARTUP_RESOURCE_MISSING' ? '请重新下载完整启动器，替换后重新准备。'
        : error.code === 'CONFIG_CORRUPT' ? '请根据错误详情恢复配置文件后重试。'
          : '请检查文件和目录权限，处理后重新准备。';
    startupError.textContent = readableError(error);
    startupErrorDetails.hidden = false;
    startupErrorDetails.open = true;
    startupRetryButton.hidden = false;
    startupSystemDirectoryButton.hidden = !canChangeDirectory;
    environment?.diagnostics?.reportError?.(`启动准备失败：${readableError(error)}`);
    return;
  } finally {
    stopProgress?.();
    startupPreparing = false;
  }
  // Each module owns its loading and failure state. Home remains usable even
  // when settings, account storage or game-directory scanning is unavailable.
  void Promise.resolve().then(() => environment?.diagnostics?.rendererReady?.()).catch((error) => {
    environment?.diagnostics?.reportError?.(`窗口健康确认失败：${readableError(error)}`);
  });
  const settingsReady = Promise.resolve().then(() => loadLauncherSettings({ strict: true, detectJava: false })).then(() => {
    environment?.diagnostics?.markStartup('settings-loaded');
  });
  void settingsReady.catch((error) => {
    showToast(`启动设置读取失败，可在设置中重试：${readableError(error)}`, true);
    environment?.diagnostics?.reportError?.(`设置模块读取失败：${readableError(error)}`);
  });
  void Promise.resolve().then(() => loadAccountState({ strict: true })).then(() => {
    environment?.diagnostics?.markStartup('accounts-loaded');
  }).catch((error) => {
    accountName.textContent = '账户读取失败，点击管理重试';
    showToast(`账户读取失败，点击管理可重试：${readableError(error)}`, true);
  });
  void Promise.resolve().then(() => loadLocalProfiles(true)).then(() => {
    environment?.diagnostics?.markStartup('profiles-loaded');
  }).catch((error) => {
    showToast(`游戏列表读取失败，可在「切换版本」中重试：${readableError(error)}`, true);
  });
  if (updaterApi?.getState) {
    void Promise.resolve().then(() => updaterApi.getState()).then(renderLauncherUpdate).catch((error) => {
      renderLauncherUpdate({ status: 'error', message: readableError(error), progress: 0 });
    });
  }
  void withModpackUi((ui) => ui.restore());
  // Java uses the saved path and runtimes; only its own initial check waits
  // for settings, while the other modules have already started.
  void settingsReady.then(async () => {
    try {
      await refreshAutoJavaDetection();
      environment?.diagnostics?.markStartup('java-detected');
      await performJavaCheck();
    } catch (error) {
      showToast(`Java 检测失败：${readableError(error)}`, true);
    }
  }, () => {});
}

startupRetryButton.addEventListener('click', () => { void prepareLauncher(); });
startupSystemDirectoryButton.addEventListener('click', async () => {
  if (startupPreparing || startupDirectoryChanging) return;
  startupDirectoryChanging = true;
  startupRetryButton.disabled = true;
  startupSystemDirectoryButton.disabled = true;
  try {
    await settingsApi.update({ gameDirectoryMode: 'system' });
  } catch (error) {
    startupError.textContent = readableError(error);
    return;
  } finally {
    startupDirectoryChanging = false;
    startupRetryButton.disabled = false;
    startupSystemDirectoryButton.disabled = false;
  }
  await prepareLauncher();
});

// Paint the preparation page before touching configuration and game directories.
requestAnimationFrame(() => requestAnimationFrame(async () => {
  environment?.diagnostics?.markStartup('renderer-painted');
  await environment?.diagnostics?.whenWindowShown?.();
  await prepareLauncher();
}));
