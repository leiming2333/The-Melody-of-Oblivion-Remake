const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createModuleController } = require('../src/renderer/modules/module-controller');
const { createVersionCatalogUi } = require('../src/renderer/modules/version-catalog-ui');
const { createDownloadUi } = require('../src/renderer/modules/download-ui');

function installUiBoundaries(context) {
  context.microsoftClientIdInput ??= { value: '' };
  context.refreshMicrosoftConfiguration ??= async () => {};
  const selected = context.selectedRemoteVersion;
  context.launcherSettingsLoaded ??= false;
  context.launcherSettingsLoadingPromise ??= undefined;
  context.localProfiles ??= [];
  context.remoteVersions ??= [];
  context.filteredVersions ??= [];
  context.versionSearch ??= { value: '' };
  context.versionTypeFilter ??= { value: 'all' };
  context.loaderVersions ??= [];
  context.localProfilesLoadToken ??= 0;
  context.loaderLoadToken ??= 0;
  context.versionCatalogLoadToken ??= 0;
  context.versionDeleteActive ??= false;
  context.currentGameDirectory ??= 'C:\\game';
  context.localProfilesLoaded ??= false;
  context.activeGameProfiles ??= new Set();
  context.gameProcessKey ??= (profileId) => profileId;
  context.rememberedSelectedGame ??= () => '';
  let catalog, download;
  context.getVersionCatalogUi = () => catalog ??= createModuleController({ create: () => createVersionCatalogUi({
    ...context, state: context,
    beginRequest: (key) => catalog.beginRequest(key),
    cancelRequest: (key) => catalog.cancel(key),
    selectRemoteVersion: Object.hasOwn(context, 'gameVersion') ? () => context.gameVersion : selected,
    renderProfiles: () => context.renderLocalProfileOptions(),
    refreshLocalProfiles: (force) => context.loadLocalProfiles(force)
  }) });
  context.getDownloadUi = () => download ??= createModuleController({ create: () => createDownloadUi({ ...context, state: context }) });
}

function loadGameProcessKey(source, context) {
  context.currentGameDirectory ??= '';
  vm.runInContext(source.slice(source.indexOf('function gameProcessKey('),
    source.indexOf('const reportedRecoveryFiles =')), context);
}

// 提示与问题对话框已移到 modules/feedback.js；按页面加载同一份源码，
// 让测试覆盖真实模块而不是 renderer.js 里的函数切片。
function installFeedback(context) {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/modules/feedback.js'), 'utf8');
  vm.runInContext(source, context);
  const api = context.launcherUiModules.createFeedback({
    toast: context.toast ?? {},
    onJavaFix: (majorVersion) => context.downloadJavaAndLaunch?.(majorVersion)
  });
  context.showProblem = api.showProblem;
  context.problemGuidance = api.problemGuidance;
  context.readableError = api.readableError;
  context.delay = api.delay;
  context.showToast ??= api.showToast;
}

test('问题提示提供重新登录入口、保留错误信息并重置上次展开状态', () => {
  let shown = 0;
  const nodes = {
    '#problemDialog': { open: false, showModal() { this.open = true; shown++; } },
    '#problemTitle': {}, '#problemMessage': {}, '#problemAdvice': {},
    '#problemError': {}, '#problemDetails': {}, '#problemAccountButton': {}
  };
  const context = { document: { querySelector: (selector) => nodes[selector] } };
  installUiBoundaries(context);
  vm.createContext(context);
  installFeedback(context);
  const expired = "Error invoking remote method 'minecraft:launch-version': Error: AADSTS70000: The grant is expired. The user must sign in again.";
  context.showProblem({ message: expired }, '游戏启动失败');
  assert.equal(nodes['#problemTitle'].textContent, '需要重新登录');
  assert.match(nodes['#problemAdvice'].textContent, /无需先删除.*同步时间/);
  assert.equal(nodes['#problemAccountButton'].hidden, false);
  assert.equal(nodes['#problemError'].textContent, expired.replace(/^Error invoking remote method '[^']+': Error: /, ''));
  nodes['#problemDetails'].open = true;
  context.showProblem({ message: 'Microsoft 登录服务连接超时' });
  assert.equal(nodes['#problemTitle'].textContent, '无法连接服务');
  assert.equal(nodes['#problemAccountButton'].hidden, true);
  assert.equal(nodes['#problemDetails'].open, false);
  assert.equal(shown, 1);
  assert.equal(context.problemGuidance('Microsoft 登录代码已过期，请重新登录').title, '登录代码已过期');
  assert.equal(context.problemGuidance('此 Microsoft 账户未拥有 Minecraft Java 版').account, true);
  assert.equal(context.problemGuidance('Xbox 身份验证失败').account, undefined);
});

function loaderFixture() {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  const node = () => ({ children: [], append(child) { this.children.push(child); } });
  const select = {
    children: [], disabled: false,
    replaceChildren() { this.children = []; },
    append(child) { this.children.push(child); },
    get options() { return this.children.flatMap((child) => child.children.length ? child.children : [child]); },
    get value() { return (this.options.find((option) => option.selected) ?? this.options[0])?.value ?? ''; },
    set selectedIndex(index) { this.options.forEach((option, i) => { option.selected = i === index; }); }
  };
  let finish;
  const context = {
    document: { createElement: node },
    gameVersion: { id: '1.21.1', installed: false },
    loaderTypeSelect: { value: 'fabric' }, loaderVersionSelect: select,
    loaderVersions: [], loaderLoadToken: 0, loaderCatalogLoading: false,
    localProfiles: [], versionCatalogLoading: false,
    loaderNames: { fabric: 'Fabric', vanilla: 'Vanilla' },
    minecraft: { listLoaders: () => new Promise((resolve) => { finish = resolve; }) },
    selectedRemoteVersion: () => context.gameVersion,
    versionDownloadActive: false, fabricApiConfirmationActive: false, versionDeleteActive: false, versionVerifyActive: false,
    launchRequestActive: false, lastDownloadFailed: false,
    versionSelect: { value: '' }, versionEmpty: {},
    downloadVersionButton: {}, deleteVersionButton: {}, clearVersionSelectionButton: {},
    readableError: (error) => error.message, showToast() {}
  };
  installUiBoundaries(context);
  vm.createContext(context);
  vm.runInContext(source.slice(
    source.indexOf('function selectedLoaderVersion()'),
    source.indexOf('function renderVersionCatalog(')
  ), context);
  return { context, finish: (versions) => finish({ versions }) };
}

test('offline avatar follows the selected Steve or Alex skin', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  const context = { URL };
  installUiBoundaries(context);
  vm.createContext(context);
  // 皮肤头像逻辑已移到 modules/account-panel.js；改为加载真实模块（皮肤数据表仍在 renderer.js）。
  vm.runInContext(source.slice(
    source.indexOf('const defaultSkinUrls ='),
    source.indexOf('const selectedGameStorageKey =')
  ), context);
  const { createAccountPanel } = require('../src/renderer/modules/account-panel');
  context.applySkinAvatar = createAccountPanel({
    defaultSkinUrls: vm.runInContext('defaultSkinUrls', context)
  }).applySkinAvatar;
  const classes = new Set();
  const avatar = {
    style: {},
    classList: { toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name) }
  };
  context.avatar = avatar;
  context.account = { type: 'offline', skinModel: 'steve' };
  vm.runInContext('applySkinAvatar(avatar, account)', context);
  const steveImage = avatar.style.backgroundImage;
  assert.equal(classes.has('is-alex'), false);
  assert.equal(classes.has('has-player-skin'), true);

  context.account.skinModel = 'alex';
  vm.runInContext('applySkinAvatar(avatar, account)', context);
  assert.equal(classes.has('is-alex'), true);
  assert.notEqual(avatar.style.backgroundImage, steveImage);

  context.account.skinModel = 'steve';
  vm.runInContext('applySkinAvatar(avatar, account)', context);
  assert.equal(classes.has('is-alex'), false);
  assert.equal(avatar.style.backgroundImage, steveImage);

  context.account = null;
  vm.runInContext('applySkinAvatar(avatar, account)', context);
  assert.equal(avatar.style.backgroundImage, steveImage);

  context.account = { type: 'microsoft', skinModel: 'alex' };
  vm.runInContext('applySkinAvatar(avatar, account)', context);
  assert.equal(classes.has('is-alex'), true);
  assert.equal(classes.has('has-player-skin'), true);
  assert.notEqual(avatar.style.backgroundImage, steveImage);
});

test('canceling Microsoft login before a device code arrives discards that session', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  let resolveBegin;
  const calls = [];
  const context = {
    microsoftLoginButton: {},
    microsoftCancelLoginButton: {},
    microsoftDevicePanel: {},
    microsoftDeviceCode: {},
    microsoftLoginHint: {},
    accountsApi: {
      beginMicrosoft: () => new Promise((resolve) => { resolveBegin = resolve; }),
      completeMicrosoft: () => { calls.push('complete'); },
      cancelMicrosoft: async (id) => { calls.push(['cancel', id]); }
    },
    showToast: () => {}
  };
  installUiBoundaries(context);
  vm.createContext(context);
  vm.runInContext('let microsoftLoginSessionId; let microsoftLoginActive = false; let microsoftLoginRequestId = 0;', context);
  vm.runInContext(source.slice(
    source.indexOf('function setMicrosoftLoginBusy('),
    source.indexOf('function setLittleSkinLoginBusy(')
  ), context);
  const pending = vm.runInContext('beginMicrosoftLogin()', context);
  await vm.runInContext('cancelMicrosoftLogin()', context);
  resolveBegin({ sessionId: 'stale-session', userCode: 'ABCD-EFGH' });
  await pending;
  assert.deepEqual(calls, [['cancel', 'stale-session']]);
  assert.equal(context.microsoftDevicePanel.hidden, true);
  assert.equal(context.microsoftLoginButton.disabled, false);
});

test('switching back to vanilla during a loader request restores the action button', async () => {
  const { context, finish } = loaderFixture();
  const pending = context.loadLoaderCatalog();
  assert.equal(context.downloadVersionButton.disabled, true);
  context.loaderTypeSelect.value = 'vanilla';
  await context.loadLoaderCatalog();
  finish([{ version: '0.16.10' }]);
  await pending;
  assert.equal(context.loaderCatalogLoading, false);
  assert.equal(context.downloadVersionButton.disabled, false);
  assert.equal(context.loaderVersionSelect.value, '1.21.1');
});

test('clearing the game selection during a loader request clears the loading state', async () => {
  const { context, finish } = loaderFixture();
  const pending = context.loadLoaderCatalog();
  context.gameVersion = undefined;
  await context.loadLoaderCatalog();
  finish([{ version: '0.16.10' }]);
  await pending;
  assert.equal(context.loaderCatalogLoading, false);
  assert.equal(context.loaderVersions.length, 0);
  assert.equal(context.downloadVersionButton.disabled, true);
});

function startupFixture(overrides = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  const frames = [];
  const events = [];
  let showWindow;
  const nodes = Object.fromEntries([
    '#startupScreen', '#startupTitle', '#startupMessage', '#startupProgress', '#startupRetryButton', '#startupSystemDirectoryButton',
    '#startupErrorDetails', '#startupError', '#launcherStage', '.launcher-app'
  ].map((id) => [id, {
    dataset: { state: 'preparing' }, hidden: false, inert: true,
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; },
    addEventListener(name, callback) { this[name] = callback; },
    classList: { remove: (name) => events.push(`remove:${name}`) }
  }]));
  const context = {
    requestAnimationFrame: (callback) => frames.push(callback),
    document: { querySelector: (selector) => nodes[selector] },
    environment: { startup: {
      prepare: async () => { events.push('files-prepared'); return { ready: true }; },
      onProgress: () => () => events.push('unsubscribe-progress')
    }, diagnostics: {
      markStartup: (stage) => events.push(stage),
      whenWindowShown: () => new Promise((resolve) => { showWindow = resolve; }),
      rendererReady: async () => events.push('renderer-ready'),
      reportError: (message) => events.push(message)
    } },
    loadAccountState: async () => events.push('accounts-start'),
    loadLocalProfiles: async () => events.push('profiles-start'),
    loadLauncherSettings: async () => events.push('settings-start'),
    withModpackUi: async () => events.push('modpack-recovery-start'),
    refreshAutoJavaDetection: async () => { events.push('java-start'); return { available: false }; },
    settingsApi: { detectJava() {} },
    window: { localStorage: { getItem: () => null } },
    JAVA_CHECK_SKIP_KEY: 'java-skip',
    showToast: (text) => events.push(text),
    accountName: {},
    readableError: (error) => error.message,
    updaterApi: undefined,
    ...overrides
  };
  installUiBoundaries(context);
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('async function performJavaCheck()')), context);
  return { context, events, frames, nodes, showWindow: () => showWindow() };
}

test('startup paints preparation before file access and opens home while game profiles load independently', async () => {
  let finishFiles, finishProfiles;
  const f = startupFixture({ loadLocalProfiles: () => new Promise((resolve) => { finishProfiles = resolve; }) });
  f.context.environment.startup.prepare = () => new Promise((resolve) => { finishFiles = resolve; });
  assert.deepEqual(f.events, []);
  f.frames.shift()();
  assert.deepEqual(f.events, []);
  const painted = f.frames.shift()();
  assert.deepEqual(f.events, ['renderer-painted']);
  assert.equal(finishFiles, undefined, 'preparation must wait until the window is shown');
  f.showWindow();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.nodes['#launcherStage'].inert, true);
  finishFiles({ ready: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.nodes['#startupScreen'].hidden, true);
  assert.equal(f.nodes['#launcherStage'].inert, false);
  assert.equal(f.events.includes('renderer-ready'), true);
  assert.equal(f.events.includes('java-start'), true);
  finishProfiles();
  await painted;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.nodes['#startupScreen'].dataset.state, 'ready');
  assert.equal(f.nodes['#startupScreen'].hidden, true);
  assert.equal(f.nodes['#launcherStage'].inert, false);
  assert.equal(f.nodes['#startupProgress'].value, 100);
  assert.ok(f.events.indexOf('renderer-ready') < f.events.indexOf('profiles-loaded'));
  assert.ok(f.events.indexOf('core-ready') < f.events.indexOf('renderer-ready'));
  assert.ok(f.events.indexOf('core-ready') < f.events.indexOf('java-start'));
  assert.ok(f.events.some((event) => event.includes('未检测到 Java')));
  assert.ok(f.events.includes('java-detected'));
  assert.ok(f.events.includes('unsubscribe-progress'));
});

test('a missing application file leaves home blocked and retry enters home after the file is repaired', async () => {
  const f = startupFixture();
  f.context.environment.startup.prepare = async () => { throw new Error('启动器文件缺失：modpack-ui.mjs'); };
  await f.context.prepareLauncher();
  assert.equal(f.nodes['#startupScreen'].dataset.state, 'error');
  assert.equal(f.nodes['#startupScreen'].hidden, false);
  assert.equal(f.nodes['#launcherStage'].inert, true);
  assert.equal(f.nodes['#startupRetryButton'].hidden, false);
  assert.match(f.nodes['#startupError'].textContent, /modpack-ui.mjs/);
  assert.equal(f.events.includes('accounts-start'), false);
  assert.equal(f.events.includes('core-ready'), false);
  f.context.environment.startup.prepare = async () => ({ ready: true });
  await f.context.prepareLauncher();
  assert.equal(f.nodes['#startupScreen'].hidden, true);
  assert.equal(f.nodes['#startupError'].textContent, '');
  assert.equal(f.nodes['#startupRetryButton'].hidden, true);
  assert.equal(f.events.filter((event) => event === 'core-ready').length, 1);
});

test('settings, account and profile failures stay within their modules while home remains usable', async () => {
  for (const name of ['loadLauncherSettings']) {
    const f = startupFixture({ [name]: async () => { throw new Error(`${name} failed`); } });
    await f.context.prepareLauncher();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.nodes['#startupScreen'].dataset.state, 'ready', name);
    assert.equal(f.nodes['#launcherStage'].inert, false, name);
    assert.equal(f.events.includes('renderer-ready'), true, name);
    assert.equal(f.events.includes('core-ready'), true, name);
    assert.equal(f.events.includes('java-start'), false, name);
    assert.ok(f.events.some((event) => /设置读取失败.*failed/.test(event)), name);
  }
  for (const name of ['loadAccountState', 'loadLocalProfiles']) {
    const f = startupFixture({ [name]: async () => { throw new Error(`${name} failed`); } });
    await f.context.prepareLauncher();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.nodes['#startupScreen'].dataset.state, 'ready', name);
    assert.equal(f.nodes['#launcherStage'].inert, false, name);
    assert.equal(f.events.includes('core-ready'), true, name);
    assert.equal(f.events.includes('java-start'), true, name);
    assert.ok(f.events.some((event) => /可重试.*failed|重试.*failed/.test(event)), name);
  }
});

test('a stalled settings module leaves home and the other modules usable, then applies settings before Java starts', async () => {
  let finishSettings;
  const f = startupFixture({
    loadLauncherSettings: () => new Promise((resolve) => { finishSettings = resolve; }),
    updaterApi: { getState: async () => ({ status: 'idle' }) },
    renderLauncherUpdate: () => f.events.push('updater-rendered')
  });
  await f.context.prepareLauncher();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.nodes['#startupScreen'].hidden, true);
  assert.equal(f.nodes['#launcherStage'].inert, false);
  for (const event of ['renderer-ready', 'accounts-loaded', 'profiles-loaded', 'modpack-recovery-start', 'updater-rendered']) {
    assert.equal(f.events.includes(event), true, event);
  }
  assert.equal(f.events.includes('java-start'), false);
  finishSettings();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(f.events.indexOf('settings-loaded') < f.events.indexOf('java-start'));
  assert.equal(f.events.includes('java-detected'), true);
});

test('a stalled or failed window-health confirmation never blocks home or other modules', async () => {
  for (const rendererReady of [() => new Promise(() => {}), async () => { throw new Error('updater unavailable'); }]) {
    const f = startupFixture();
    f.context.environment.diagnostics.rendererReady = rendererReady;
    await f.context.prepareLauncher();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.nodes['#launcherStage'].inert, false);
    assert.equal(f.events.includes('accounts-loaded'), true);
    assert.equal(f.events.includes('profiles-loaded'), true);
    assert.equal(f.events.includes('java-detected'), true);
    assert.equal(f.nodes['#startupErrorDetails'].hidden, true);
  }
});

test('a stalled account module and optional resource failure leave the other modules usable', async () => {
  const f = startupFixture({ loadAccountState: () => new Promise(() => {}) });
  f.context.environment.startup.prepare = async () => ({ ready: true,
    moduleErrors: [{ module: 'modpack', message: '整合包界面缺失' }] });
  await f.context.prepareLauncher();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.nodes['#launcherStage'].inert, false);
  assert.equal(f.events.includes('profiles-loaded'), true);
  assert.equal(f.events.includes('java-start'), true);
  assert.equal(f.events.includes('accounts-loaded'), false);
  assert.ok(f.events.some((event) => event.includes('整合包界面缺失')));
});

test('a read-only local game directory can be changed to the system directory from the preparation page', async () => {
  const updates = [];
  const f = startupFixture({ settingsApi: { update: async (patch) => updates.push(patch.gameDirectoryMode) } });
  f.context.environment.startup.prepare = async () => {
    if (!updates.length) throw Object.assign(new Error('local directory is read only'), {
      code: 'EACCES', phase: 'preparing-directories', details: { gameDirectoryMode: 'local' }
    });
    return { ready: true };
  };
  await f.context.prepareLauncher();
  assert.equal(f.nodes['#startupSystemDirectoryButton'].hidden, false);
  assert.equal(f.nodes['#launcherStage'].inert, true);
  await f.nodes['#startupSystemDirectoryButton'].click();
  assert.deepEqual(updates, ['system']);
  assert.equal(f.nodes['#startupScreen'].hidden, true);
  assert.equal(f.nodes['#launcherStage'].inert, false);
});

test('duplicate preparation requests share the active attempt and completed startup is not rerun', async () => {
  let finish, calls = 0;
  const f = startupFixture();
  f.context.environment.startup.prepare = () => { calls++; return new Promise((resolve) => { finish = resolve; }); };
  const first = f.context.prepareLauncher();
  await f.context.prepareLauncher();
  assert.equal(calls, 1);
  finish({ ready: true });
  await first;
  await f.context.prepareLauncher();
  assert.equal(calls, 1);
});

test('initial HTML blocks home controls while displaying an accessible preparation page', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  assert.match(html, /class="launcher-app is-preparing"/);
  assert.match(html, /id="startupScreen"[^>]*data-state="preparing"[^>]*aria-busy="true"/);
  assert.match(html, /id="launcherStage"[^>]*\sinert\s+aria-hidden="true"/);
  assert.match(html, /id="startupMessage"[^>]*aria-live="polite"/);
});

test('startup reads propagate configuration errors while later manual refreshes can show a toast', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  for (const [name, api, end] of [
    ['loadAccountState', 'accountsApi', 'function applySettingsToForm()'],
    ['loadLauncherSettings', 'settingsApi', 'async function addOfflineAccount()']
  ]) {
    const notices = [];
    const placeholder = { classList: { remove() {} }, setAttribute() {} };
    const context = { [api]: { getState: async () => { throw new Error('配置读取失败'); } },
      accountName: placeholder, sourceHint: placeholder,
      readableError: (error) => error.message, showToast: (message) => notices.push(message) };
    installUiBoundaries(context);
  vm.createContext(context);
    vm.runInContext(source.slice(source.indexOf(`async function ${name}(`), source.indexOf(end)), context);
    await assert.rejects(context[name]({ strict: true }), /配置读取失败/);
    assert.deepEqual(notices, []);
    await context[name]();
    assert.equal(notices.length, 1);
  }
});

function settingsReadFixture(getState) {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  const notices = [], applied = [];
  const dialog = { open: false, showModal() { this.open = true; } };
  const context = {
    settingsApi: { getState }, settingsDialog: dialog,
    launcherSettings: { memoryMb: 4096 }, memoryRange: { value: '4096' },
    sourceHint: { classList: { remove() {} }, setAttribute() {} },
    applySettingsToForm() {
      applied.push(context.launcherSettings.memoryMb);
      context.memoryRange.value = String(context.launcherSettings.memoryMb);
    },
    notifyStorageRecovery() {}, refreshAutoJavaDetection() {},
    readableError: (error) => error.message, showToast: (message) => notices.push(message)
  };
  installUiBoundaries(context);
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('async function loadLauncherSettings('),
    source.indexOf('async function addOfflineAccount()')), context);
  vm.runInContext(source.slice(source.indexOf('async function ensureSettingsOpen()'),
    source.indexOf('async function openJavaSettings(')), context);
  return { context, dialog, notices, applied };
}

test('opening settings shares its pending authoritative read and never replaces an editable draft', async () => {
  let finish, reads = 0;
  const f = settingsReadFixture(() => { reads++; return new Promise((resolve) => { finish = resolve; }); });
  const startupRead = f.context.loadLauncherSettings({ strict: true, detectJava: false });
  const opening = f.context.ensureSettingsOpen();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1);
  assert.equal(f.dialog.open, false);
  assert.deepEqual(f.applied, []);
  finish({ memoryMb: 8192, javaPath: 'C:\\Java\\bin\\java.exe' });
  await startupRead;
  assert.equal(await opening, true);
  assert.equal(f.dialog.open, true);
  assert.equal(f.context.memoryRange.value, '8192');
  assert.ok(f.applied.every((value) => value === 8192));
  f.context.memoryRange.value = '6144';
  await f.context.loadLauncherSettings({ strict: true, detectJava: false });
  await f.context.ensureSettingsOpen();
  assert.equal(reads, 1);
  assert.equal(f.context.memoryRange.value, '6144');
});

test('a failed settings read keeps editing closed and opening again retries the read', async () => {
  let reads = 0;
  const f = settingsReadFixture(async () => {
    if (++reads === 1) throw new Error('settings unavailable');
    return { memoryMb: 8192 };
  });
  assert.equal(await f.context.ensureSettingsOpen(), false);
  assert.equal(f.dialog.open, false);
  assert.equal(f.context.launcherSettingsLoaded, false);
  assert.deepEqual(f.applied, []);
  assert.match(f.notices[0], /设置读取失败.*settings unavailable/);
  assert.equal(await f.context.ensureSettingsOpen(), true);
  assert.equal(f.dialog.open, true);
  assert.equal(f.context.memoryRange.value, '8192');
  assert.equal(reads, 2);
});

test('a game crash displays the saved diagnostic log while normal exit stays nonmodal', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  let receive;
  const problems = [];
  const toasts = [];
  const context = {
    minecraft: { onLaunchStatus: (callback) => { receive = callback; } },
    versionSelect: { value: 'game' }, launchRequestActive: false, javaFixActive: false,
    javaReadiness: { status: 'idle' },
    activeGameProfiles: new Set(), gameStatus: {}, statusBadge: {},
    launchButton: { classList: { remove() {} } }, launchLabel: {}, launchHint: {},
    showProblem: (error, title) => problems.push({ message: error.message, title }),
    showToast: (message) => toasts.push(message)
  };
  installUiBoundaries(context);
  vm.createContext(context);
  loadGameProcessKey(source, context);
  // 启动按钮状态与游戏进程回报已移到 modules/launch-status-ui.js；按真实模块加载。
  const { createLaunchStatusUi } = require('../src/renderer/modules/launch-status-ui');
  context.updateLaunchButtonState = createLaunchStatusUi({ ...context, state: context }).updateLaunchButtonState;
  receive({ phase: 'running', targetId: 'game', logPath: '/logs/game.log' });
  assert.equal(context.launchButton.disabled, true);
  receive({ phase: 'exited', targetId: 'game', code: 1, logPath: '/logs/game.log' });
  assert.match(problems[0].message, /异常退出.*1.*\n游戏日志：\/logs\/game.log/);
  assert.equal(context.launchButton.disabled, false);
  receive({ phase: 'exited', targetId: 'game', code: 0, logPath: '/logs/game.log' });
  assert.equal(problems.length, 1);
  assert.deepEqual(toasts, ['游戏已退出']);
  receive({ phase: 'exited', targetId: 'game', signal: 'SIGTERM', logError: 'EACCES' });
  assert.match(problems[1].message, /SIGTERM.*\n游戏日志保存失败（EACCES）/);

  context.currentGameDirectory = 'C:\\游戏 B';
  receive({ phase: 'running', targetId: 'game', gameDirectory: 'C:\\游戏 A' });
  assert.equal(context.activeGameProfiles.has(context.gameProcessKey('game', 'c:/游戏 a/')), true);
  context.updateLaunchButtonState();
  assert.equal(context.launchButton.disabled, false, 'another directory must remain launchable');
  receive({ phase: 'running', targetId: 'game', gameDirectory: 'C:\\游戏 B' });
  assert.equal(context.launchButton.disabled, true);
  const before = context.gameStatus.textContent;
  receive({ phase: 'exited', targetId: 'game', gameDirectory: 'C:\\游戏 A', code: 1 });
  assert.equal(context.gameStatus.textContent, before, 'another directory cannot overwrite the visible game status');
  assert.equal(problems.length, 2, 'another directory cannot open a crash dialog over the current game');
  assert.equal(context.activeGameProfiles.has(context.gameProcessKey('game', 'C:\\游戏 A')), false);
  assert.equal(context.launchButton.disabled, true);
});

test('recovered storage is reported once with backup locations and a visible notice', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  const errors = [];
  const toasts = [];
  const context = { window: { launcherEnvironment: { diagnostics: { reportError: (text) => errors.push(text) } } },
    showToast: (text) => toasts.push(text) };
  installUiBoundaries(context);
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('const reportedRecoveryFiles ='), source.indexOf('let accountState =')), context);
  const state = { recovery: { filePath: 'settings.json', backupPath: 'settings.json.bak', quarantinePath: 'settings.json.corrupt' } };
  context.notifyStorageRecovery(state);
  context.notifyStorageRecovery(state);
  context.notifyStorageRecovery({ accounts: [] });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /settings.json.bak.*\n.*settings.json.corrupt/);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0], /已从上次备份恢复/);
});

test('diagnostic export restores the button on success, cancellation and failure', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  let click;
  let result = { canceled: true };
  const messages = [];
  const button = { disabled: false, addEventListener(_event, callback) { click = callback; } };
  const context = {
    document: { querySelector: (selector) => selector === '#problemExportReportButton'
      ? button : { textContent: '错误代码：GAME_FILES_INCOMPLETE' } },
    environment: { diagnostics: { exportReport: async (message) => {
      assert.match(message, /GAME_FILES_INCOMPLETE/);
      if (result instanceof Error) throw result;
      return result;
    } } },
    showToast: (text) => messages.push(text), readableError: (error) => error.message
  };
  installUiBoundaries(context);
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf("document.querySelector('#problemExportReportButton')"),
    source.indexOf('function openActiveTask()')), context);
  await click({ currentTarget: button });
  assert.equal(messages.length, 0);
  result = { canceled: false, filePath: 'C:\\诊断报告.json' };
  await click({ currentTarget: button });
  assert.match(messages[0], /诊断报告已保存/);
  result = new Error('ENOSPC');
  await click({ currentTarget: button });
  assert.match(messages[1], /导出失败.*ENOSPC/);
  assert.equal(button.disabled, false);
});

test('saving once then reopening settings and pressing Esc never saves the new draft', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  let onClose;
  const updates = [];
  const dialog = {
    open: false, returnValue: 'save',
    showModal() { this.open = true; },
    addEventListener(_name, callback) { onClose = callback; },
    close(value) {
      if (value !== undefined) this.returnValue = value;
      this.open = false;
      return onClose();
    }
  };
  const context = {
    settingsDialog: dialog, launcherSettingsLoaded: true,
    launcherSettings: { memoryMb: 4096, gameDirectoryMode: 'local' },
    selectedJavaPath: '', savedJavaRuntimes: [],
    wallpaperSelect: { value: '3' }, gameDirectoryModeSelect: { value: 'local' },
    isolateProfilesCheck: { checked: true }, downloadSourceSelect: { value: 'auto' },
    downloadConcurrencySelect: { value: '16' }, memoryRange: { value: '4096' },
    autoUpdateCheck: { checked: true }, launcherUpdatePolicySelect: { value: 'off' },
    settingsApi: { update: async (patch) => { updates.push(patch); return patch; } },
    applySettingsToForm() { context.memoryRange.value = String(context.launcherSettings.memoryMb); },
    cancelFabricApiConfirmation() {},
    showToast() {}, readableError: (error) => error.message
  };
  installUiBoundaries(context);
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('async function ensureSettingsOpen()'),
    source.indexOf('async function openJavaSettings(')), context);
  vm.runInContext(source.slice(source.indexOf("settingsDialog.addEventListener('close'"),
    source.indexOf("gameDirectoryModeSelect.addEventListener('change'")), context);
  await context.ensureSettingsOpen();
  assert.equal(dialog.returnValue, '');
  context.memoryRange.value = '8192';
  await dialog.close('save');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].memoryMb, 8192);

  dialog.returnValue = 'save';
  await context.ensureSettingsOpen();
  assert.equal(dialog.returnValue, '');
  context.memoryRange.value = '6144';
  await context.ensureSettingsOpen();
  assert.equal(context.memoryRange.value, '6144');
  await dialog.close(); // Native Esc closes without replacing returnValue.
  assert.equal(updates.length, 1);
  assert.equal(context.memoryRange.value, '8192');
});

test('saving a directory change completes while its game-list refresh is still pending', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  let close, refreshStarted = false;
  const notices = [];
  const context = {
    settingsDialog: { returnValue: 'save', addEventListener(_name, callback) { close = callback; } },
    launcherSettings: { gameDirectoryMode: 'local', isolateProfiles: true },
    settingsApi: { update: async (patch) => patch },
    wallpaperSelect: { value: '3' }, gameDirectoryModeSelect: { value: 'system' },
    isolateProfilesCheck: { checked: true }, downloadSourceSelect: { value: 'auto' },
    downloadConcurrencySelect: { value: '16' }, memoryRange: { value: '4096' },
    autoUpdateCheck: { checked: true }, launcherUpdatePolicySelect: { value: 'off' },
    selectedJavaPath: '', savedJavaRuntimes: [], modpackUiModule: undefined,
    applySettingsToForm() {}, renderJavaPathSetting() {}, refreshAutoJavaDetection() {},
    invalidateVersionCatalogForDirectoryChange() {}, cancelFabricApiConfirmation() {},
    reloadLocalProfilesForDirectoryChange: () => { refreshStarted = true; return new Promise(() => {}); },
    showToast: (message) => notices.push(message), readableError: (error) => error.message
  };
  installUiBoundaries(context);
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf("settingsDialog.addEventListener('close'"),
    source.indexOf("gameDirectoryModeSelect.addEventListener('change'")), context);
  await close();
  assert.equal(refreshStarted, true);
  assert.equal(context.launcherSettings.gameDirectoryMode, 'system');
  assert.ok(notices.some((message) => message.includes('设置已保存')));
  assert.equal(notices.some((message) => message.includes('保存失败')), false);
});

test('switching directories starts a fresh scan immediately and ignores a later old-directory result', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  const scans = [];
  const context = {
    localProfiles: [], localProfilesLoaded: false, localProfilesLoadingPromise: undefined,
    localProfilesLoadToken: 0, currentGameDirectory: 'old',
    minecraft: { listLocalVersions: () => new Promise((resolve) => scans.push(resolve)) },
    versionSelect: { classList: { remove() {} }, setAttribute() {} },
    renderLocalProfileOptions() {}
  };
  installUiBoundaries(context);
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('async function loadLocalProfiles('),
    source.indexOf('function selectedLoaderVersion()')), context);
  vm.runInContext(source.slice(source.indexOf('async function reloadLocalProfilesForDirectoryChange('),
    source.indexOf('async function loadVersionCatalog(')), context);
  const old = context.loadLocalProfiles();
  const current = context.reloadLocalProfilesForDirectoryChange();
  assert.equal(scans.length, 2, 'the new scan must not wait for the previous directory');
  scans[1]({ gameDirectory: 'new', profiles: [{ profileId: 'new-profile' }] });
  await current;
  scans[0]({ gameDirectory: 'old', profiles: [{ profileId: 'old-profile' }] });
  await old;
  assert.equal(context.currentGameDirectory, 'new');
  assert.equal(context.localProfiles[0].profileId, 'new-profile');
});

function catalogFixture() {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  function select() {
    return {
      children: [], disabled: false,
      replaceChildren() { this.children = []; },
      append(child) {
        this.children.push(child);
        child.remove = () => { this.children = this.children.filter((item) => item !== child); };
      },
      get options() {
        const options = this.children.flatMap((child) => child.children.length ? child.children : [child]);
        options.forEach((option, index) => { option.index = index; });
        return options;
      },
      get selectedOptions() { return this.options.filter((option) => option.selected); },
      get value() { return this.selectedOptions[0]?.value ?? ''; },
      set value(value) { this.options.forEach((option) => { option.selected = option.value === value; }); },
      set selectedIndex(value) { this.options.forEach((option, index) => { option.selected = index === value; }); }
    };
  }
  const gameSelect = select();
  gameSelect.append({ children: [], selected: true, value: '1.21.1' });
  const context = {
    crypto: { randomUUID: () => 'test-task' },
    document: { createElement: () => ({ children: [], append(child) { this.children.push(child); } }) },
    localProfiles: [{ profileId: '1.21.1', type: 'release', valid: true, complete: true, loaderType: 'vanilla' }],
    localProfilesLoadToken: 0, localProfilesLoadingPromise: undefined,
    remoteVersions: [], filteredVersions: [], versionCatalogLoaded: false,
    versionCatalogLoading: false, versionCatalogLoadToken: 0,
    versionCatalog: select(), loaderVersionSelect: select(), versionSelect: gameSelect,
    versionSearch: { value: '' }, versionTypeFilter: { value: 'all' },
    loaderTypeSelect: { value: 'vanilla' }, refreshVersionsButton: {}, versionEmpty: {},
    loaderVersions: [], loaderLoadToken: 0, loaderCatalogLoading: false,
    loaderNames: { vanilla: '原版', fabric: 'Fabric' },
    versionDownloadActive: false, fabricApiConfirmationActive: false, fabricApiConfirmationToken: 0,
    versionDeleteActive: false, versionVerifyActive: false,
    launchRequestActive: false, lastDownloadFailed: false,
    downloadVersionButton: {}, useVersionButton: {}, deleteVersionButton: {}, clearVersionSelectionButton: {},
    gameStatus: {}, statusBadge: {}, versionDialog: { close() {} }, versionCloseButtons: [], deleted: [],
    versionTypeName: (type) => type, rememberSelectedGame(id) { context.rememberedGame = id; }, updateLaunchButtonState() {},
    refreshJavaReadiness() {},
    loadLocalProfiles: async () => {}, readableError: (error) => error.message,
    showToast() {}, window: { confirm: () => true },
    minecraft: {
      listVersions: async () => { throw new Error('offline'); },
      listLoaders: async () => { throw new Error('offline'); },
      deleteVersion: async (profileId) => { context.deleted.push(profileId); }
    }
  };
  installUiBoundaries(context);
  vm.createContext(context);
  for (const [start, end] of [
    ['function selectedRemoteVersion()', 'function renderLocalProfileOptions()'],
    ['function selectedLoaderVersion()', 'function renderVersionCatalog('],
    ['function renderVersionCatalog(', 'function invalidateVersionCatalogForDirectoryChange()'],
    ['async function loadVersionCatalog(', 'function clearVersionSelection()'],
    ['async function installSelectedVersion()', "wallpaperSelect.addEventListener('change'"]
  ]) vm.runInContext(source.slice(source.indexOf(start), source.indexOf(end)), context);
  return { context, source };
}

test('the first offline catalog load initializes use and delete for local vanilla and loader profiles', async () => {
  for (const type of ['vanilla', 'fabric']) {
    const { context } = catalogFixture();
    context.loaderTypeSelect.value = type;
    if (type === 'fabric') context.localProfiles.push({
      profileId: 'fabric-loader-0.16.10-1.21.1', inheritsFrom: '1.21.1',
      valid: true, complete: true, loaderType: 'fabric'
    });
    await context.loadVersionCatalog();
    assert.match(context.versionEmpty.textContent, /在线版本加载失败.*offline/);
    assert.equal(context.downloadVersionButton.disabled, false, type);
    assert.equal(context.deleteVersionButton.disabled, false, type);
    assert.equal(context.downloadVersionButton.textContent, '重新安装');
    const selected = context.selectedLoaderVersion();
    assert.equal(context.useVersionButton.hidden, false);
    context.useSelectedInstalledVersion();
    assert.equal(context.versionSelect.value, selected.profileId);
    assert.equal(context.statusBadge.textContent, 'SELECTED');
    const profileId = selected.profileId;
    await context.deleteSelectedVersion();
    assert.deepEqual(context.deleted, [profileId]);
    assert.equal(context.localProfiles.some((profile) => profile.profileId === profileId), false);
    assert.equal(context.deleteVersionButton.disabled, true);
    if (type === 'fabric') {
      assert.equal(context.selectedLoaderVersion(), undefined);
      assert.equal(context.downloadVersionButton.disabled, true);
    }
    await context.loadLoaderCatalog();
    assert.equal(context.deleteVersionButton.disabled, true);
  }
});

test('local loader actions survive a failed loader request and merge without duplicates when online returns', async () => {
  const { context } = catalogFixture();
  const profileId = 'fabric-loader-0.16.10-1.21.1';
  context.localProfiles.push({ profileId, inheritsFrom: '1.21.1',
    valid: true, complete: true, loaderType: 'fabric' });
  context.loaderTypeSelect.value = 'fabric';
  await context.loadVersionCatalog();
  await context.loadLoaderCatalog();
  assert.equal(context.downloadVersionButton.disabled, false);
  assert.equal(context.deleteVersionButton.disabled, false);
  context.minecraft.listLoaders = async () => ({ versions: [
    { version: '0.16.10', installed: false },
    { version: '0.16.11', installed: false }
  ] });
  await context.loadLoaderCatalog(true);
  assert.equal(context.loaderVersions.length, 2);
  assert.equal(context.selectedLoaderVersion().profileId, profileId);
  await context.deleteSelectedVersion();
  assert.equal(context.selectedLoaderVersion().version, '0.16.10');
  assert.equal(context.selectedLoaderVersion().installed, false);
  assert.equal(context.downloadVersionButton.disabled, false);
  assert.equal(context.downloadVersionButton.textContent, '安装 Fabric');
});

test('a slow recycle operation keeps the dialog closable and releases every action after failure', async () => {
  const { context, source } = catalogFixture();
  await context.loadVersionCatalog();
  let fail;
  context.minecraft.deleteVersion = () => new Promise((_resolve, reject) => { fail = reject; });
  context.versionCloseButtons.push({ disabled: false });
  const events = {};
  context.versionDialog.addEventListener = (name, handler) => { events[name] = handler; };
  context.cancelFabricApiConfirmation = () => {};
  vm.runInContext(source.slice(source.indexOf("versionDialog.addEventListener('cancel'"),
    source.indexOf("memoryRange.addEventListener('input'")), context);
  const pending = context.deleteSelectedVersion();
  assert.equal(context.versionDeleteActive, true);
  assert.equal(context.versionCloseButtons[0].disabled, false);
  assert.equal(context.versionCatalog.disabled, true);
  assert.equal(context.downloadVersionButton.disabled, true);
  let prevented = false;
  events.cancel({ preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  fail(new Error('回收站暂时不可用'));
  await pending;
  assert.equal(context.versionDeleteActive, false);
  assert.equal(context.versionCatalog.disabled, false);
  assert.equal(context.downloadVersionButton.disabled, false);
  assert.equal(context.deleteVersionButton.disabled, false);
  assert.equal(context.localProfiles.length, 1);
  assert.match(context.versionEmpty.textContent, /删除失败.*回收站/);
});

test('deletion discards old online and loader results and remembers a remaining game', async () => {
  const { context } = catalogFixture();
  const deletedId = 'fabric-loader-0.16.10-1.21.1';
  context.loaderTypeSelect.value = 'fabric';
  context.localProfiles.push({ profileId: deletedId, inheritsFrom: '1.21.1', valid: true,
    complete: true, loaderType: 'fabric' });
  await context.loadVersionCatalog();
  context.versionSelect.append({ children: [], value: deletedId });
  context.versionSelect.value = deletedId;
  let finishOnline, finishLoader;
  context.minecraft.listVersions = () => new Promise((resolve) => { finishOnline = resolve; });
  context.minecraft.listLoaders = () => new Promise((resolve) => { finishLoader = resolve; });
  const oldOnline = context.loadVersionCatalog(true);
  const oldLoader = context.loadLoaderCatalog(true);
  const oldLocalPromise = new Promise(() => {});
  context.localProfilesLoadingPromise = oldLocalPromise;
  await context.deleteSelectedVersion();
  assert.equal(context.localProfilesLoadingPromise, undefined);
  assert.equal(context.versionSelect.value, '1.21.1');
  assert.equal(context.selectedLoaderVersion(), undefined);
  finishLoader({ versions: [{ version: '0.16.10', installed: true, profileId: deletedId }] });
  finishOnline({ versions: [{ id: '1.21.1', type: 'release', installed: true }] });
  await Promise.all([oldOnline, oldLoader]);
  assert.equal(context.localProfiles.some((profile) => profile.profileId === deletedId), false);
  assert.equal(context.selectedLoaderVersion(), undefined);
  assert.equal(context.versionDeleteActive, false);
  assert.equal(context.versionCatalogLoading, false);
  assert.equal(context.loaderCatalogLoading, false);
  assert.equal(context.deleteVersionButton.disabled, true);
  assert.equal(context.rememberedGame, '1.21.1');
});

test('a delete result from the previous directory never removes the new directory profile', async () => {
  const { context } = catalogFixture();
  await context.loadVersionCatalog();
  let finish;
  context.minecraft.deleteVersion = (_id, options) => {
    assert.equal(options.expectedGameDirectory, 'C:\\game');
    return new Promise((resolve) => { finish = resolve; });
  };
  const pending = context.deleteSelectedVersion();
  context.currentGameDirectory = 'C:\\other-game';
  const newProfile = { profileId: '1.21.1', valid: true, complete: true, loaderType: 'vanilla' };
  context.localProfiles = [newProfile];
  context.gameStatus.textContent = '新目录';
  finish();
  await pending;
  assert.equal(context.localProfiles[0], newProfile);
  assert.equal(context.gameStatus.textContent, '新目录');
  assert.equal(context.versionDeleteActive, false);
});

test('refreshing after deletion cannot restore installed flags from the cached online catalog', async () => {
  const { context } = catalogFixture();
  context.minecraft.listVersions = async () => ({ versions: [{ id: '1.21.1', type: 'release', installed: true,
    localFilesPresent: true }] });
  await context.loadVersionCatalog();
  await context.deleteSelectedVersion();
  assert.equal(context.rememberedGame, '');
  let finish;
  context.minecraft.listVersions = () => new Promise((resolve) => { finish = resolve; });
  const refreshing = context.loadVersionCatalog(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.selectedRemoteVersion().installed, false);
  assert.equal(context.selectedRemoteVersion().localFilesPresent, false);
  assert.equal(context.deleteVersionButton.disabled, true);
  finish({ versions: [{ id: '1.21.1', type: 'release', installed: false }] });
  await refreshing;
  assert.equal(context.downloadVersionButton.textContent, '下载原版');
});

test('a scan begun while recycling is pending cannot restore the deleted profile', async () => {
  const { context } = catalogFixture();
  await context.loadVersionCatalog();
  let finishRecycle, finishScan;
  context.minecraft.deleteVersion = () => new Promise((resolve) => { finishRecycle = resolve; });
  context.minecraft.listLocalVersions = () => new Promise((resolve) => { finishScan = resolve; });
  context.versionSelect.classList = { remove() {} };
  context.versionSelect.setAttribute = () => {};
  const deleting = context.deleteSelectedVersion();
  const scanning = context.getVersionCatalogUi().invokeAsync('loadLocalProfiles', [true]);
  finishRecycle();
  await deleting;
  finishScan({ profiles: [{ profileId: '1.21.1', type: 'release', valid: true, complete: true, loaderType: 'vanilla' }] });
  await scanning;
  assert.deepEqual(Array.from(context.localProfiles), []);
  assert.equal(context.versionSelect.value, '');
  assert.equal(context.rememberedGame, '');
});

test('a pending local scan cannot delay the online catalog and a pending catalog cannot disable local versions', async () => {
  const { context: online } = catalogFixture();
  online.loadLocalProfiles = () => new Promise(() => {});
  online.minecraft.listVersions = async () => ({ versions: [{ id: '1.21.8', type: 'release' }] });
  await online.loadVersionCatalog();
  assert.equal(online.versionCatalogLoaded, true);
  assert.ok(online.remoteVersions.some((version) => version.id === '1.21.8'));

  const { context: local } = catalogFixture();
  let finish;
  local.minecraft.listVersions = () => new Promise((resolve) => { finish = resolve; });
  const pending = local.loadVersionCatalog();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(local.versionCatalogLoading, true);
  assert.equal(local.versionCatalog.disabled, false);
  assert.equal(local.downloadVersionButton.disabled, false);
  assert.equal(local.downloadVersionButton.textContent, '重新安装');
  finish({ versions: [] });
  await pending;
});

test('switching directories starts a new online catalog while the old request is still pending', async () => {
  const { context, source } = catalogFixture();
  const requests = [];
  context.cancelFabricApiConfirmation = () => {};
  context.minecraft.listVersions = () => new Promise((resolve) => requests.push(resolve));
  vm.runInContext(source.slice(source.indexOf('function invalidateVersionCatalogForDirectoryChange()'),
    source.indexOf('async function reloadLocalProfilesForDirectoryChange()')), context);

  const old = context.loadVersionCatalog();
  assert.equal(requests.length, 1);
  assert.equal(context.versionCatalogLoading, true);
  context.invalidateVersionCatalogForDirectoryChange();
  assert.equal(context.versionCatalogLoading, false);
  assert.equal(context.refreshVersionsButton.disabled, false);

  const current = context.loadVersionCatalog();
  assert.equal(requests.length, 2, 'the new directory must not wait for the old online request');
  assert.equal(context.versionCatalogLoading, true);
  requests[0]({ versions: [{ id: 'old-online-version', type: 'release' }] });
  await old;
  assert.equal(context.versionCatalogLoading, true, 'the old request must not unlock the current request');
  assert.equal(context.refreshVersionsButton.disabled, true);
  assert.equal(context.remoteVersions.some((version) => version.id === 'old-online-version'), false);

  requests[1]({ versions: [{ id: 'new-online-version', type: 'release' }] });
  await current;
  assert.equal(context.versionCatalogLoading, false);
  assert.equal(context.refreshVersionsButton.disabled, false);
  assert.equal(context.remoteVersions.some((version) => version.id === 'new-online-version'), true);
});

test('a new directory never reuses the old installed profiles or selection while its scan is pending', async () => {
  const { context, source } = catalogFixture();
  let launches = 0;
  Object.assign(context, {
    currentGameDirectory: 'C:\\old-game-directory',
    cancelFabricApiConfirmation() {}, launchHint: {},
    accountState: { current: { type: 'offline', name: 'Steve' } }
  });
  context.loadLocalProfiles = () => new Promise(() => {});
  context.minecraft.listVersions = async () => ({ versions: [{ id: '1.21.1', type: 'release', installed: false }] });
  context.minecraft.launchVersion = async () => { launches++; };
  vm.runInContext(source.slice(source.indexOf('function invalidateVersionCatalogForDirectoryChange()'),
    source.indexOf('async function reloadLocalProfilesForDirectoryChange()')), context);
  vm.runInContext(source.slice(source.indexOf('async function launchSelectedVersion()'),
    source.indexOf("versionSelect.addEventListener('change'")), context);

  context.invalidateVersionCatalogForDirectoryChange();
  assert.equal(context.currentGameDirectory, '');
  assert.equal(context.localProfiles.length, 0);
  assert.equal(context.versionSelect.value, '');
  await context.loadVersionCatalog();
  assert.equal(context.selectedRemoteVersion().installed, false);
  assert.equal(context.selectedLoaderVersion().installed, false);
  assert.equal(context.versionSelect.value, '');
  await context.launchSelectedVersion();
  assert.equal(launches, 0);
  assert.match(context.gameStatus.textContent, /请先安装并选择/);
});

test('an installed loader remains usable while its online catalog is stalled', async () => {
  const { context } = catalogFixture();
  context.localProfiles.push({ profileId: 'fabric-existing', inheritsFrom: '1.21.1',
    valid: true, complete: true, loaderType: 'fabric' });
  await context.loadVersionCatalog();
  context.loaderTypeSelect.value = 'fabric';
  let finish;
  context.minecraft.listLoaders = () => new Promise((resolve) => { finish = resolve; });
  const pending = context.loadLoaderCatalog();
  assert.equal(context.loaderCatalogLoading, true);
  assert.equal(context.loaderVersionSelect.disabled, false);
  assert.equal(context.downloadVersionButton.disabled, false);
  assert.equal(context.selectedLoaderVersion().profileId, 'fabric-existing');
  finish({ versions: [] });
  await pending;
});

async function installationFixture(loaderType = 'fabric') {
  const { context } = catalogFixture();
  await context.loadVersionCatalog();
  context.loaderTypeSelect.value = loaderType;
  context.loaderVersions = [{ version: '0.18.0', installed: false }];
  context.loaderNames = { vanilla: '原版', fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge', quilt: 'Quilt' };
  context.renderLoaderCatalog();
  const installed = [], confirmations = [], problems = [];
  Object.assign(context, {
    currentGameDirectory: 'C:\\游戏 文件\\.minecraft',
    launcherSettings: { gameDirectoryMode: 'local', isolateProfiles: true },
    crypto: { randomUUID: () => 'test-install-task' },
    requestFabricApiChoice: async (...args) => { confirmations.push(args); return { fabricApiVersionId: 'api-chosen' }; },
    updateDownloadProgress() {}, showProblem: (...args) => problems.push(args)
  });
  for (const name of ['homeStatus', 'cancelDownloadButton', 'downloadStatus', 'downloadMessage',
    'downloadStage', 'downloadPercent']) context[name] = {};
  context.downloadProgress = { hasAttribute: () => true };
  context.minecraft.installLoader = async (request) => {
    installed.push(request);
    return { profileId: `${loaderType}-profile` };
  };
  return { context, installed, confirmations, problems };
}

test('a locally installed version missing from the online catalog can be selected and reinstalled', async () => {
  for (const loaderType of ['vanilla', 'forge']) {
    const { context, installed, problems } = await installationFixture(loaderType);
    const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
    const profileId = loaderType === 'vanilla' ? '1.21.1' : '1.21.1-forge-52.1.0';
    if (loaderType === 'forge') context.localProfiles.push({ profileId, inheritsFrom: '1.21.1',
      type: 'release', valid: true, complete: true, loaderType });
    context.minecraft.listVersions = async () => ({ versions: [{ id: '1.21.8', type: 'release' }] });
    context.minecraft.listLoaders = async () => ({ versions: [] });
    await context.loadVersionCatalog(true);
    await context.loadLoaderCatalog();
    assert.equal(context.versionCatalog.value, '1.21.1');
    assert.equal(context.selectedLoaderVersion().profileId, profileId);
    assert.equal(context.downloadVersionButton.textContent, '重新安装');
    assert.equal(context.useVersionButton.hidden, false);

    let click;
    context.downloadVersionButton.addEventListener = (_event, handler) => { click = handler; };
    context.useVersionButton.addEventListener = () => {};
    vm.runInContext(source.slice(source.indexOf("downloadVersionButton.addEventListener('click'"),
      source.indexOf("addFabricApiButton.addEventListener('click'")), context);
    context.minecraft.installLoader = async (request) => {
      installed.push(request);
      if (installed.length === 1) throw new Error('temporary failure');
      return { profileId };
    };
    await click();
    assert.equal(context.downloadVersionButton.textContent, '重试');
    await problems[0][2].retry();
    assert.equal(installed.length, 2);
    assert.ok(installed.every((request) => request.forceReinstall && request.gameVersion === '1.21.1'
      && request.loaderType === loaderType));
    assert.equal(installed[0].loaderVersion, loaderType === 'vanilla' ? '1.21.1' : '52.1.0');
    assert.equal(context.versionSelect.value, profileId);

    const repairs = [];
    context.minecraft.repairVersion = async (id, options) => {
      repairs.push({ id, ...options });
      return { profileId: id };
    };
    await click();
    assert.deepEqual(repairs, [{ id: profileId, taskId: 'test-install-task',
      expectedGameDirectory: 'C:\\游戏 文件\\.minecraft' }]);
    assert.equal(installed.length, 2);

    context.localProfiles.find((profile) => profile.profileId === profileId).complete = false;
    await context.loadVersionCatalog(true);
    await context.loadLoaderCatalog();
    assert.equal(context.selectedLoaderVersion().installed, false);
    assert.equal(context.downloadVersionButton.disabled, false);
    await click();
    assert.equal(repairs.length, 2);
    assert.equal(repairs[1].id, profileId);
  }
});

test('new Fabric installation sends the chosen API or an explicit skip in the same bound-directory task', async () => {
  for (const selected of ['api-chosen', null]) {
    const { context, installed, confirmations } = await installationFixture();
    if (selected === null) context.requestFabricApiChoice = async () => ({ fabricApiVersionId: null });
    await context.installSelectedVersion();
    assert.equal(installed.length, 1);
    assert.equal(installed[0].fabricApiVersionId, selected);
    assert.equal(installed[0].expectedGameDirectory, 'C:\\游戏 文件\\.minecraft');
    assert.equal(installed[0].taskId, 'test-install-task');
    assert.equal(installed[0].loaderType, 'fabric');
    if (selected) assert.deepEqual(confirmations[0].slice(0, 2), ['1.21.1', '0.18.0']);
    assert.equal(context.fabricApiConfirmationActive, false);
    assert.equal(context.versionDownloadActive, false);
  }
});

async function installedFabricFixture() {
  const fixture = await installationFixture();
  const { context } = fixture;
  const loader = context.selectedLoaderVersion();
  loader.installed = true;
  loader.profileId = 'existing-fabric-profile';
  context.renderLoaderCatalog();
  const added = [], progress = [];
  context.minecraft.installFabricApi = async (request) => {
    added.push(request);
    return { profileId: request.profileId, fabricApi: { version: '0.123.0+1.21.1' } };
  };
  context.updateDownloadProgress = (value) => progress.push(value);
  return { ...fixture, added, progress };
}

for (const loaderType of ['vanilla', 'forge']) {
test(`switching versions after a failed ${loaderType} install clears its feedback and installs the new selection`, async () => {
  const { context, source } = catalogFixture();
  let taskNumber = 0;
  Object.assign(context, {
    currentGameDirectory: 'C:\\games\\.minecraft',
    launcherSettings: { gameDirectoryMode: 'local' },
    crypto: { randomUUID: () => `new-install-task-${++taskNumber}` },
    lastDownloadProgress: null, activeDownloadLabel: '',
    cancelFabricApiConfirmation() {}, showProblem() {}
  });
  for (const name of ['homeStatus', 'cancelDownloadButton', 'downloadStatus', 'downloadMessage',
    'downloadStage', 'downloadPercent']) context[name] = {};
  context.downloadProgress = { hasAttribute: () => true };
  const progress = [], installed = [], changes = {};
  context.updateDownloadProgress = (value) => { context.lastDownloadProgress = value; progress.push(value); };
  context.remoteVersions = [
    { id: '1.20.1', type: 'release', installed: false },
    { id: '1.21.1', type: 'release', installed: false }
  ];
  context.loaderNames.forge = 'Forge';
  context.loaderTypeSelect.value = loaderType;
  context.minecraft.listLoaders = async (gameVersion) => ({ versions: [
    { version: gameVersion === '1.20.1' ? '47.3.22' : '52.1.16', installed: false }
  ] });
  context.renderVersionCatalog('1.20.1');
  await context.loadLoaderCatalog();
  context.minecraft.installLoader = async (request) => {
    installed.push(request);
    if (installed.length === 1) throw Object.assign(new Error('official checksum timed out'), { code: 'NETWORK_ERROR' });
    assert.equal(context.lastDownloadProgress.phase, 'preparing');
    assert.equal(context.lastDownloadProgress.taskId, request.taskId);
    return { profileId: request.gameVersion };
  };
  await context.installSelectedVersion();
  assert.equal(context.versionDownloadActive, false);
  assert.equal(context.lastDownloadFailed, true);
  assert.equal(context.lastDownloadProgress.phase, 'failed');
  assert.equal(context.downloadStatus.hidden, false);

  for (const name of ['versionSearch', 'versionTypeFilter', 'versionCatalog', 'loaderTypeSelect', 'loaderVersionSelect']) {
    context[name].addEventListener = (event, handler) => { changes[`${name}:${event}`] = handler; };
  }
  vm.runInContext(source.slice(source.indexOf('function resetVersionDownloadFeedback()'),
    source.indexOf("refreshVersionsButton.addEventListener('click'")), context);
  context.versionCatalog.value = '1.21.1';
  await changes['versionCatalog:change']();
  assert.equal(context.downloadStatus.hidden, true);
  assert.equal(context.lastDownloadProgress, null);
  assert.equal(context.activeDownloadLabel, '');
  assert.equal(context.lastDownloadFailed, false);
  assert.equal(context.downloadVersionButton.textContent, loaderType === 'vanilla' ? '下载原版' : '安装 Forge');
  assert.equal(context.downloadVersionButton.disabled, false);
  await context.installSelectedVersion();
  assert.deepEqual(installed.map((request) => request.gameVersion), ['1.20.1', '1.21.1']);
  assert.deepEqual(installed.map((request) => request.loaderVersion),
    loaderType === 'vanilla' ? ['1.20.1', '1.21.1'] : ['47.3.22', '52.1.16']);
  assert.notEqual(installed[0].taskId, installed[1].taskId);
  assert.match(progress.at(-1).message, /1\.21\.1.*安装完成/);
});
}

test('changing loader options or filtered versions clears failed feedback while active tasks keep their progress', async () => {
  const { context, source } = catalogFixture();
  const changes = {};
  for (const name of ['versionSearch', 'versionTypeFilter', 'versionCatalog', 'loaderTypeSelect', 'loaderVersionSelect']) {
    context[name].addEventListener = (event, handler) => { changes[`${name}:${event}`] = handler; };
  }
  context.cancelFabricApiConfirmation = () => {};
  context.downloadStatus = { hidden: false };
  context.downloadMessage = {};
  context.remoteVersions = [{ id: '1.20.1', type: 'release' }, { id: '1.21.1', type: 'release' }];
  context.renderVersionCatalog('1.20.1');
  vm.runInContext(source.slice(source.indexOf('function resetVersionDownloadFeedback()'),
    source.indexOf("refreshVersionsButton.addEventListener('click'")), context);
  for (const event of ['loaderTypeSelect:change', 'loaderVersionSelect:change', 'versionSearch:input']) {
    context.lastDownloadFailed = true;
    context.activeDownloadLabel = 'Minecraft 1.20.1';
    context.lastDownloadProgress = { phase: 'failed', message: 'old installation' };
    context.downloadStatus.hidden = false;
    if (event === 'versionSearch:input') context.versionSearch.value = '1.21.1';
    await changes[event]();
    assert.equal(context.lastDownloadFailed, false, event);
    assert.equal(context.downloadStatus.hidden, true, event);
    assert.equal(context.lastDownloadProgress, null, event);
  }
  context.versionDownloadActive = true;
  const currentProgress = { taskId: 'active', phase: 'downloading' };
  context.lastDownloadProgress = currentProgress;
  context.downloadStatus.hidden = false;
  context.resetVersionDownloadFeedback();
  assert.equal(context.lastDownloadProgress, currentProgress);
  assert.equal(context.downloadStatus.hidden, false);
  context.versionDownloadActive = false;
  for (const [message, badge] of [['游戏运行中', 'RUNNING'], ['正在准备 Java', 'DOWNLOAD'], ['正在启动游戏', 'LAUNCH']]) {
    context.lastDownloadProgress = { phase: 'failed' };
    context.activeDownloadLabel = 'Old game';
    context.gameStatus.textContent = message;
    context.statusBadge.textContent = badge;
    context.resetVersionDownloadFeedback();
    assert.equal(context.gameStatus.textContent, message);
    assert.equal(context.statusBadge.textContent, badge);
  }
});

test('installed Fabric adds the selected API to its existing profile without reinstalling the loader', async () => {
  const { context, installed, confirmations, added, progress } = await installedFabricFixture();
  context.selectedRemoteVersion().installed = false;
  await context.addSelectedFabricApi();
  assert.equal(installed.length, 0);
  assert.equal(added.length, 1);
  assert.equal(added[0].profileId, 'existing-fabric-profile');
  assert.equal(added[0].gameVersion, '1.21.1');
  assert.equal(added[0].fabricApiVersionId, 'api-chosen');
  assert.equal(added[0].taskId, 'test-install-task');
  assert.equal(added[0].expectedGameDirectory, 'C:\\游戏 文件\\.minecraft');
  assert.equal(confirmations[0][3].apiOnly, true);
  assert.equal(context.selectedRemoteVersion().installed, false, 'adding a Mod does not certify base-game files');
  assert.equal(context.selectedLoaderVersion().profileId, 'existing-fabric-profile');
  assert.equal(progress.at(-1).phase, 'complete');
  assert.match(progress.at(-1).message, /Fabric API.*已添加/);
  assert.equal(context.fabricApiConfirmationActive, false);
  assert.equal(context.versionDownloadActive, false);
});

test('cancelling or skipping API-only confirmation starts no download and duplicate clicks share the prompt', async () => {
  for (const choice of [null, { fabricApiVersionId: null }]) {
    const { context, installed, added } = await installedFabricFixture();
    let finish, prompts = 0;
    context.requestFabricApiChoice = () => {
      prompts += 1;
      return new Promise((resolve) => { finish = resolve; });
    };
    const pending = context.addSelectedFabricApi();
    assert.equal(context.fabricApiConfirmationActive, true);
    await context.addSelectedFabricApi();
    assert.equal(prompts, 1);
    finish(choice);
    await pending;
    assert.equal(added.length, 0);
    assert.equal(installed.length, 0);
    assert.equal(context.fabricApiConfirmationActive, false);
    assert.equal(context.versionDownloadActive, false);
  }
});

test('retrying a failed Fabric API addition stays on the API-only path', async () => {
  const { context, installed, confirmations, added, problems } = await installedFabricFixture();
  const successfulAdd = context.minecraft.installFabricApi;
  let attempt = 0;
  context.minecraft.installFabricApi = async (request) => {
    if (++attempt === 1) throw new Error('API download interrupted');
    return successfulAdd(request);
  };
  await context.addSelectedFabricApi();
  assert.equal(problems.length, 1);
  assert.equal(problems[0][1], 'Fabric API 添加未完成');
  assert.equal(context.versionDownloadActive, false);
  await problems[0][2].retry();
  assert.equal(attempt, 2);
  assert.equal(added.length, 1);
  assert.equal(added[0].profileId, 'existing-fabric-profile');
  assert.equal(installed.length, 0);
  assert.equal(confirmations.length, 2);
  assert.ok(confirmations.every((call) => call[3].apiOnly === true));
});

test('API-only choices become invalid when the directory or selected game/profile changes', async () => {
  for (const change of [
    (context) => { context.currentGameDirectory = 'D:\\其他目录'; },
    (context) => { context.versionCatalog.value = 'another-game'; },
    (context) => { context.selectedLoaderVersion().profileId = 'another-fabric-profile'; },
    (context) => { context.launcherSettings.isolateProfiles = false; }
  ]) {
    const { context, installed, added } = await installedFabricFixture();
    let finish;
    context.requestFabricApiChoice = () => new Promise((resolve) => { finish = resolve; });
    const pending = context.addSelectedFabricApi();
    change(context);
    finish({ fabricApiVersionId: 'stale-api' });
    await pending;
    assert.equal(added.length, 0);
    assert.equal(installed.length, 0);
    assert.equal(context.fabricApiConfirmationActive, false);
    assert.equal(context.versionDownloadActive, false);
  }
});

test('a background loader installation retains progress when the version dialog reopens', async () => {
  const { context, source } = { ...await installationFixture('forge'), source: fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8') };
  let finish, shown = 0;
  context.minecraft.installLoader = () => new Promise((resolve) => { finish = resolve; });
  context.versionDialog = { open: false, showModal() { this.open = true; shown++; } };
  context.downloadStatus.scrollIntoView = () => {};
  vm.runInContext(source.slice(source.indexOf('function openActiveTask()'),
    source.indexOf("retryTaskButton.addEventListener('click'")), context);
  const pending = context.installSelectedVersion();
  assert.equal(context.versionDownloadActive, true);
  assert.equal(context.homeStatus.hidden, false);
  context.openActiveTask();
  assert.equal(shown, 1);
  assert.equal(context.activeTaskId, 'test-install-task');
  finish({ profileId: 'forge-profile' });
  await pending;
  assert.equal(context.versionDownloadActive, false);
});

test('cancelling Fabric confirmation starts no download and duplicate clicks share the pending choice', async () => {
  const { context, installed } = await installationFixture();
  let finish, prompts = 0;
  context.requestFabricApiChoice = () => { prompts += 1; return new Promise((resolve) => { finish = resolve; }); };
  const pending = context.installSelectedVersion();
  assert.equal(context.fabricApiConfirmationActive, true);
  assert.equal(context.downloadVersionButton.disabled, true);
  assert.equal(context.versionDownloadActive, false);
  await context.installSelectedVersion();
  assert.equal(prompts, 1);
  finish(null);
  await pending;
  assert.equal(installed.length, 0);
  assert.equal(context.fabricApiConfirmationActive, false);
  assert.equal(context.downloadVersionButton.disabled, false);
});

test('Fabric choices cannot start installation after the directory, target or settings change', async () => {
  for (const change of [
    (context) => { context.currentGameDirectory = 'D:\\其他目录'; },
    (context) => { context.launcherSettings.gameDirectoryMode = 'system'; },
    (context) => { context.launcherSettings.isolateProfiles = false; },
    (context) => { context.loaderTypeSelect.value = 'forge'; },
    (context) => { context.loaderVersionSelect.value = 'another-loader'; },
    (context) => { context.versionCatalog.value = 'another-game'; },
    (context) => { context.fabricApiConfirmationToken += 1; context.fabricApiConfirmationActive = false; }
  ]) {
    const { context, installed } = await installationFixture();
    let finish;
    context.requestFabricApiChoice = () => new Promise((resolve) => { finish = resolve; });
    const pending = context.installSelectedVersion();
    change(context);
    finish({ fabricApiVersionId: 'stale-choice' });
    await pending;
    assert.equal(installed.length, 0);
    assert.equal(context.fabricApiConfirmationActive, false);
  }
});

test('Fabric UI loading errors remain recoverable and other loaders never request the API prompt', async () => {
  const { context, installed, problems } = await installationFixture();
  context.requestFabricApiChoice = async () => { throw new Error('UI module unavailable'); };
  await context.installSelectedVersion();
  assert.equal(installed.length, 0);
  assert.equal(problems.length, 1);
  assert.match(problems[0][1], /安装尚未开始/);
  assert.equal(typeof problems[0][2].retry, 'function');
  assert.equal(context.fabricApiConfirmationActive, false);
  for (const type of ['vanilla', 'forge', 'neoforge', 'quilt']) {
    const fixture = await installationFixture(type);
    await fixture.context.installSelectedVersion();
    assert.equal(fixture.confirmations.length, 0, type);
    assert.equal(fixture.installed.length, 1, type);
    assert.equal(Object.hasOwn(fixture.installed[0], 'fabricApiVersionId'), false, type);
  }
});

function profileOptionsFixture({ profiles = [], remembered = '' } = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  const options = [];
  const versionSelect = {
    get options() { return options; },
    value: '',
    replaceChildren() { options.length = 0; },
    append(option) { options.push(option); }
  };
  const rememberedLog = [];
  const context = {
    document: { createElement: () => ({ value: '', textContent: '', disabled: false, hidden: false }) },
    localProfiles: profiles,
    versionSelect,
    gameStatus: {}, statusBadge: {},
    activeGameProfiles: new Set(), versionDownloadActive: false, launchRequestActive: false, javaFixActive: false,
    loaderNames: { vanilla: '原版', fabric: 'Fabric' },
    rememberedSelectedGame: () => remembered,
    rememberSelectedGame: (value) => rememberedLog.push(value),
    updateLaunchButtonState() {}, updateVersionAction() {},
    refreshJavaReadiness() {}
  };
  installUiBoundaries(context);
  vm.createContext(context);
  loadGameProcessKey(source, context);
  vm.runInContext(source.slice(
    source.indexOf('function renderLocalProfileOptions()'),
    source.indexOf('async function loadLocalProfiles(')
  ), context);
  return { context, rememberedLog };
}

test('an empty first-run profile list reports no selection instead of a blank chosen version', () => {
  const { context, rememberedLog } = profileOptionsFixture();
  context.renderLocalProfileOptions();
  assert.equal(context.versionSelect.value, '');
  assert.match(context.gameStatus.textContent, /尚无已安装游戏/);
  assert.equal(context.statusBadge.textContent, 'READY');
  assert.deepEqual(rememberedLog, ['']);
});

test('installed profiles still auto-select and honor a remembered selection', () => {
  const { context: auto } = profileOptionsFixture({ profiles: [
    { profileId: '1.21.1', valid: true, complete: true, loaderType: 'vanilla' },
    { profileId: 'fabric-loader-0.16.10-1.21.1', valid: true, complete: true, loaderType: 'fabric' }
  ] });
  auto.renderLocalProfileOptions();
  assert.equal(auto.versionSelect.value, '1.21.1');
  assert.equal(auto.gameStatus.textContent, '已选择 1.21.1');
  assert.equal(auto.statusBadge.textContent, 'SELECTED');

  const { context: remembered } = profileOptionsFixture({ profiles: [
    { profileId: '1.21.1', valid: true, complete: true, loaderType: 'vanilla' },
    { profileId: 'fabric-loader-0.16.10-1.21.1', valid: true, complete: true, loaderType: 'fabric' }
  ], remembered: 'fabric-loader-0.16.10-1.21.1' });
  remembered.renderLocalProfileOptions();
  assert.equal(remembered.versionSelect.value, 'fabric-loader-0.16.10-1.21.1');
  assert.match(remembered.gameStatus.textContent, /^已选择 fabric-loader/);
});

test('valid imported profiles stay selectable so launch can diagnose and repair missing files', () => {
  const { context } = profileOptionsFixture({ profiles: [
    { profileId: '中文 Forge 实例', valid: true, complete: false, loaderType: 'forge' },
    { profileId: 'broken-json', valid: false, complete: false }
  ] });
  context.renderLocalProfileOptions();
  assert.equal(context.versionSelect.value, '中文 Forge 实例');
  assert.equal(context.versionSelect.options.find((option) => option.value === '中文 Forge 实例').disabled, false);
  assert.match(context.versionSelect.options.find((option) => option.value === '中文 Forge 实例').textContent, /待验证或修复/);
  assert.equal(context.versionSelect.options.some((option) => option.value === 'broken-json' && !option.disabled), false);
});

test('a background profile scan preserves an active installation status', () => {
  const { context } = profileOptionsFixture();
  context.versionDownloadActive = true;
  context.gameStatus.textContent = '正在安装 Forge';
  context.statusBadge.textContent = 'DOWNLOAD';
  context.renderLocalProfileOptions();
  assert.equal(context.gameStatus.textContent, '正在安装 Forge');
  assert.equal(context.statusBadge.textContent, 'DOWNLOAD');
});

test('missing files offer repair and relaunch while a stale directory retry cannot repair another directory', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  const calls = [];
  const problems = [];
  let attempts = 0;
  const context = {
    currentGameDirectory: 'C:\\游戏 A', launchRequestActive: false,
    versionSelect: { value: '中文 Forge 实例', options: [{ value: '中文 Forge 实例' }] },
    accountState: { current: { type: 'offline', name: 'Steve' } },
    launchButton: { classList: { add() {} } },
    launchLabel: {}, launchHint: {}, gameStatus: {}, statusBadge: {},
    minecraft: {
      launchVersion: async (id) => {
        calls.push(['launch', id]);
        if (++attempts === 1) throw Object.assign(new Error('游戏文件不完整'), { code: 'GAME_FILES_INCOMPLETE' });
        return { pid: 123 };
      },
      repairVersion: async (id) => calls.push(['repair', id])
    },
    loadLocalProfiles: async () => calls.push(['reload']),
    updateLaunchButtonState() {}, updateVersionAction() {},
    readableError: (error) => error.message,
    showProblem: (_error, _title, options) => problems.push(options),
    showToast: (text) => calls.push(['toast', text])
  };
  installUiBoundaries(context);
  vm.createContext(context);
  loadGameProcessKey(source, context);
  vm.runInContext(source.slice(source.indexOf('async function repairSelectedVersion('),
    source.indexOf("versionSelect.addEventListener('change'")), context);
  await context.launchSelectedVersion();
  assert.equal(problems[0].retryLabel, '补全文件并启动');
  await problems[0].retry();
  assert.deepEqual(calls.slice(0, 4), [
    ['launch', '中文 Forge 实例'], ['repair', '中文 Forge 实例'], ['reload'], ['launch', '中文 Forge 实例']
  ]);
  assert.equal(context.launchRequestActive, false);
  context.currentGameDirectory = 'C:\\游戏 B';
  const repairCount = calls.filter(([kind]) => kind === 'repair').length;
  await problems[0].retry();
  assert.equal(calls.filter(([kind]) => kind === 'repair').length, repairCount);
  assert.match(calls.at(-1)[1], /目录已改变/);
});

test('launching without a version or account keeps a visible status instead of a fleeting toast', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  let handler;
  const toasts = [];
  const context = {
    launchRequestActive: false,
    launchButton: { addEventListener(_name, callback) { handler = callback; } },
    versionSelect: { value: '' },
    accountState: { current: null },
    gameStatus: {}, statusBadge: {}, launchHint: {},
    showToast: (message, isError) => toasts.push({ message, isError }),
    updateVersionAction() {}, updateLaunchButtonState() {}
  };
  installUiBoundaries(context);
  vm.createContext(context);
  vm.runInContext(source.slice(
    source.indexOf("launchButton.addEventListener('click'"),
    source.indexOf("versionSelect.addEventListener('change'")
  ), context);
  await handler();
  assert.equal(context.gameStatus.textContent, '请先安装并选择游戏版本');
  assert.equal(context.statusBadge.textContent, 'READY');
  assert.equal(context.launchHint.textContent, '请先选择已安装版本');
  assert.deepEqual(toasts, [{ message: '请先安装并选择一个完整的游戏版本', isError: true }]);

  context.versionSelect.value = '1.21.1';
  await handler();
  assert.equal(context.gameStatus.textContent, '请先添加并选择游戏账户');
  assert.equal(context.launchHint.textContent, '请先添加游戏账户');
  assert.deepEqual(toasts[1], { message: '请先添加并选择一个游戏账户', isError: true });
});

test('launch hint previews Java readiness for the selected version', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  const context = {
    versionSelect: { value: '1.21.1' }, launchRequestActive: false, javaFixActive: false,
    activeGameProfiles: new Set(),
    launchButton: { classList: { remove() {} } }, launchLabel: {}, launchHint: {},
    minecraft: undefined
  };
  installUiBoundaries(context);
  vm.createContext(context);
  loadGameProcessKey(source, context);
  // 启动按钮状态已移到 modules/launch-status-ui.js；按真实模块加载。
  const { createLaunchStatusUi } = require('../src/renderer/modules/launch-status-ui');
  context.updateLaunchButtonState = createLaunchStatusUi({ ...context, state: context }).updateLaunchButtonState;

  context.javaReadiness = { status: 'ready', majorVersion: 21 };
  context.updateLaunchButtonState();
  assert.equal(context.launchHint.textContent, 'Java 21 已就绪');

  context.javaReadiness = { status: 'missing', majorVersion: 17 };
  context.updateLaunchButtonState();
  assert.equal(context.launchHint.textContent, '缺少 Java 17 · 可一键下载并启动');

  context.javaReadiness = { status: 'absent', majorVersion: 17 };
  context.updateLaunchButtonState();
  assert.equal(context.launchHint.textContent, '未检测到 Java · 可一键下载并启动');

  context.javaReadiness = { status: 'idle' };
  context.updateLaunchButtonState();
  assert.equal(context.launchHint.textContent, '准备进入方块世界');

  context.versionSelect.value = '';
  context.updateLaunchButtonState();
  assert.equal(context.launchHint.textContent, '请先选择已安装版本');

  context.versionSelect.value = '1.21.1';
  context.javaFixActive = true;
  context.launchHint.textContent = 'Java 21 · 42%';
  context.updateLaunchButtonState();
  assert.equal(context.launchHint.textContent, 'Java 21 · 42%');
});

test('java readiness stays quiet until the environment detection has settled', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  const context = {
    versionSelect: { value: '1.21.1' },
    localProfiles: [{ profileId: '1.21.1', requiredJavaVersion: 21, valid: true, complete: true }],
    savedJavaRuntimes: [], autoJavaDetection: null, javaEnvironmentKnown: false,
    updateLaunchButtonState() {}
  };
  installUiBoundaries(context);
  vm.createContext(context);
  vm.runInContext(source.slice(
    source.indexOf('function selectedProfileJavaRequirement()'),
    source.indexOf('async function chooseJavaPath(')
  ), context);

  context.refreshJavaReadiness();
  assert.equal(context.javaReadiness.status, 'idle');

  context.javaEnvironmentKnown = true;
  context.refreshJavaReadiness();
  assert.equal(context.javaReadiness.status, 'absent');
  assert.equal(context.javaReadiness.majorVersion, 21);

  context.savedJavaRuntimes = [{ path: 'C:\\jdk8\\bin\\java.exe', majorVersion: 8 }];
  context.refreshJavaReadiness();
  assert.equal(context.javaReadiness.status, 'missing');
  assert.equal(context.javaReadiness.majorVersion, 21);

  context.autoJavaDetection = { path: 'C:\\jre21\\bin\\java.exe', majorVersion: 21,
    runtimes: [{ path: 'C:\\jre21\\bin\\java.exe', majorVersion: 21 }] };
  context.refreshJavaReadiness();
  assert.equal(context.javaReadiness.status, 'ready');

  context.versionSelect.value = '';
  context.refreshJavaReadiness();
  assert.equal(context.javaReadiness.status, 'idle');
});

test('problem dialog offers a one-click Java fix wired to the download flow', () => {
  const fixCalls = [];
  const nodes = {
    '#problemDialog': { open: false, showModal() { this.open = true; }, close() { this.open = false; } },
    '#problemTitle': {}, '#problemMessage': {}, '#problemAdvice': {},
    '#problemError': {}, '#problemDetails': {}, '#problemAccountButton': {},
    '#problemSettingsButton': {}, '#problemRetryButton': {},
    '#problemJavaFixButton': { hidden: true }
  };
  const context = {
    document: { querySelector: (selector) => nodes[selector] },
    downloadJavaAndLaunch: (majorVersion) => fixCalls.push(majorVersion)
  };
  installUiBoundaries(context);
  vm.createContext(context);
  installFeedback(context);

  context.showProblem(new Error('该游戏版本需要 Java 21，请在设置的 Java 环境旁下载对应运行环境'),
    '游戏启动失败', { javaFix: 21 });
  assert.equal(nodes['#problemJavaFixButton'].hidden, false);
  assert.equal(nodes['#problemJavaFixButton'].textContent, '下载 Java 21 并启动');
  assert.match(nodes['#problemAdvice'].textContent, /自动重试启动/);
  nodes['#problemJavaFixButton'].onclick();
  assert.deepEqual(fixCalls, [21]);
  assert.equal(nodes['#problemDialog'].open, false);

  context.showProblem(new Error('游戏文件校验失败'), '游戏启动失败');
  assert.equal(nodes['#problemJavaFixButton'].hidden, true);
  assert.equal(fixCalls.length, 1);
});

test('a launch failure caused by a missing Java offers the one-click fix dialog', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  let handler;
  const problems = [];
  const settingsOpened = [];
  const toasts = [];
  const context = {
    launchRequestActive: false,
    launchButton: { addEventListener(_name, callback) { handler = callback; }, classList: { add() {} } },
    versionSelect: { value: '1.21.1' },
    accountState: { current: { type: 'offline', name: 'Steve' } },
    gameStatus: {}, statusBadge: {}, launchLabel: {}, launchHint: {},
    activeGameProfiles: new Set(),
    minecraft: {
      downloadJava: async () => ({ javaPath: 'C:\\jre21\\bin\\java.exe' }),
      launchVersion: async () => {
        throw new Error('该游戏版本需要 Java 21，请在设置的 Java 环境旁下载对应运行环境');
      }
    },
    showToast: (message) => toasts.push(message),
    readableError: (error) => error.message,
    showProblem: (error, title, options) => problems.push({ message: error.message, title, options }),
    openJavaSettings: (majorVersion) => settingsOpened.push(majorVersion),
    updateVersionAction() {}, updateLaunchButtonState() {}
  };
  installUiBoundaries(context);
  vm.createContext(context);
  loadGameProcessKey(source, context);
  vm.runInContext(source.slice(
    source.indexOf("launchButton.addEventListener('click'"),
    source.indexOf("versionSelect.addEventListener('change'")
  ), context);

  await handler();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(problems.length, 1);
  assert.equal(problems[0].options.javaFix, 21);
  assert.deepEqual(settingsOpened, []);

  context.minecraft = { launchVersion: async () => {
    throw new Error('该游戏版本需要 Java 21，请在设置的 Java 环境旁下载对应运行环境');
  } };
  await handler();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(problems.length, 1);
  assert.equal(settingsOpened[0], 21);
  assert.match(toasts.at(-1), /需要 Java 21/);
});

test('an expired Microsoft launch opens account management and starts sign-in', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  const actions = [];
  const context = {
    launchRequestActive: false,
    launchButton: { addEventListener() {}, classList: { add() {} } },
    versionSelect: { value: '1.21.1' },
    accountState: { current: { type: 'microsoft' } },
    gameStatus: {}, statusBadge: {}, launchLabel: {}, launchHint: {},
    minecraft: { async launchVersion() {
      throw Object.assign(new Error('Renewal required'), { code: 'MICROSOFT_AUTH_EXPIRED' });
    } },
    openAccountManagement: () => actions.push('open account management'),
    beginMicrosoftLogin: ({ reauthenticating }) => actions.push(reauthenticating),
    updateVersionAction() {}, updateLaunchButtonState() {}
  };
  installUiBoundaries(context);
  vm.createContext(context);
  loadGameProcessKey(source, context);
  vm.runInContext(source.slice(source.indexOf('async function reauthenticateExpiredMicrosoft('),
    source.indexOf('async function cancelMicrosoftLogin(')), context);
  vm.runInContext(source.slice(source.indexOf('async function launchSelectedVersion('),
    source.indexOf("versionSelect.addEventListener('change'")), context);
  await context.launchSelectedVersion();
  assert.deepEqual(actions, ['open account management', true]);
  assert.match(context.gameStatus.textContent, /重新登录/);
  assert.equal(context.launchRequestActive, false);
});

function loadJavaDownloadState(source, context) {
  context.javaRequirementRequest ??= 0;
  context.versionSelect ??= { value: '1.21.1' };
  context.javaDownloadVersionSelect ??= {};
  context.javaDownloadStartButton ??= {};
  context.javaDownloadProgress ??= { removeAttribute() {} };
  context.javaDownloadPercent ??= {};
  context.javaDownloadHint ??= {};
  context.renderProgressBar ??= (_element, received, total) => total > 0 ? Math.round(received * 100 / total) : null;
  context.gameDirectoryModeSelect ??= {};
  const saveButton = {};
  context.settingsDialog ??= { querySelector: () => saveButton };
  vm.runInContext(source.slice(source.indexOf('async function prepareJavaDownloadSelection('),
    source.indexOf('async function ensureSettingsOpen()')), context);
  vm.runInContext(source.slice(source.indexOf('function renderJavaDownloadState()'),
    source.indexOf("javaDownloadButton.addEventListener('click'")), context);
}

test('one-click Java fix downloads the runtime and relaunches automatically', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  let resolveDownload, resolveRequirement, javaProgress, cancelRequests = 0, requirementRequests = 0;
  const launches = [];
  const toasts = [];
  const stored = {};
  const refreshCalls = [];
  const context = {
    minecraft: {
      downloadJava: () => new Promise((resolve) => { resolveDownload = resolve; }),
      getJavaRequirement: () => {
        requirementRequests++;
        return new Promise((resolve) => { resolveRequirement = resolve; });
      },
      cancelJavaDownload: async () => { cancelRequests++; return { cancelled: 1 }; },
      onJavaDownloadProgress: (listener) => { javaProgress = listener; }
    },
    launchButton: {}, launchLabel: {}, launchHint: {}, gameStatus: {}, statusBadge: {},
    javaDownloadCancelButton: {},
    javaFixActive: false, javaFixMajorVersion: undefined, javaFixTaskId: '',
    javaFixCancelRequested: false, javaDownloadActive: false, launchRequestActive: false,
    versionDownloadActive: false, modpackInstallActive: false, modImportActive: false,
    selectedJavaPath: '', savedJavaRuntimes: [], autoJavaDetectionPromise: null,
    javaEnvironmentKnown: false,
    crypto: { randomUUID: () => 'fix-task-1' },
    window: { localStorage: { setItem: (key, value) => { stored[key] = value; } } },
    JAVA_CHECK_SKIP_KEY: 'java-skip',
    rememberJavaPath() {}, renderJavaPathSetting() {}, renderJavaDownloadState() {},
    applyAutoJavaDetection() {}, refreshJavaReadiness: () => refreshCalls.push('readiness'),
    updateLaunchButtonState() { context.launchButton.disabled = false; },
    launchSelectedVersion: async () => launches.push('relaunch'),
    openJavaSettings() {},
    showToast: (message) => toasts.push(message),
    readableError: (error) => error.message,
    showProblem: () => { throw new Error('problem dialog must not appear on success'); }
  };
  installUiBoundaries(context);
  vm.createContext(context);
  loadJavaDownloadState(source, context);
  vm.runInContext(source.slice(
    source.indexOf('async function downloadJavaAndLaunch('),
    source.indexOf('function setLittleSkinLoginBusy(')
  ), context);
  vm.runInContext(source.slice(source.indexOf('minecraft?.onJavaDownloadProgress?.('),
    source.indexOf("javaDownloadStartButton.addEventListener('click'")), context);

  const selection = context.prepareJavaDownloadSelection();
  const pending = context.downloadJavaAndLaunch(21);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.javaFixActive, true);
  assert.equal(context.launchButton.disabled, true);
  assert.equal(context.launchLabel.textContent, '正在下载 Java');
  assert.equal(context.launchHint.textContent, '正在下载 Java 21');
  assert.equal(context.javaDownloadCancelButton.hidden, false);
  javaProgress({ taskId: 'old-java-task', receivedBytes: 10, totalBytes: 10, message: 'Old download' });
  assert.equal(context.javaDownloadPercent.textContent, '—');
  javaProgress({ taskId: 'fix-task-1', receivedBytes: 50, totalBytes: 100, message: 'Downloading Java' });
  assert.equal(context.javaDownloadPercent.textContent, '50%');
  assert.match(context.javaDownloadHint.textContent, /Downloading Java/);
  await context.prepareJavaDownloadSelection();
  assert.equal(requirementRequests, 1, 'opening settings during a repair must retain its progress');
  assert.equal(context.javaDownloadPercent.textContent, '50%');
  assert.match(context.javaDownloadHint.textContent, /Downloading Java/);
  javaProgress({ taskId: 'fix-task-1', cancellable: false, message: 'Installing Java' });
  assert.equal(context.javaDownloadCancelButton.disabled, true);
  await context.cancelJavaFixDownload();
  assert.equal(cancelRequests, 0, 'final installation remains non-cancellable');

  resolveDownload({ javaPath: 'C:\\jre21\\bin\\java.exe', majorVersion: 21 });
  await pending;
  assert.equal(context.javaFixActive, false);
  assert.equal(context.javaDownloadCancelButton.hidden, true);
  resolveRequirement({ majorVersion: 17 });
  await selection;
  assert.equal(context.javaDownloadVersionSelect.value, '21');
  assert.equal(context.javaDownloadPercent.textContent, '100%');
  assert.equal(context.javaDownloadHint.textContent, 'Java 21 已安装');
  assert.equal(context.launchButton.disabled, false);
  assert.equal(stored['java-skip'], '1');
  assert.equal(context.javaEnvironmentKnown, true);
  assert.deepEqual(refreshCalls, ['readiness']);
  assert.deepEqual(launches, ['relaunch']);
  assert.match(toasts.at(-1), /Java 21 已就绪，正在启动游戏/);
});

test('settings can cancel a one-click Java fix and keep the launcher usable without a problem dialog', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  let rejectDownload, cancelClick;
  const launches = [];
  const problems = [];
  const toasts = [];
  const context = {
    minecraft: {
      downloadJava: () => new Promise((_resolve, reject) => { rejectDownload = reject; }),
      cancelJavaDownload: async () => {
        rejectDownload(Object.assign(new Error('下载已取消'), { code: 'TASK_CANCELLED' }));
        return { cancelled: 1 };
      }
    },
    launchButton: {}, launchLabel: {}, launchHint: {}, gameStatus: {}, statusBadge: {},
    javaDownloadCancelButton: { addEventListener(_event, listener) { cancelClick = listener; } },
    javaFixActive: false, javaFixMajorVersion: undefined, javaFixTaskId: '',
    javaFixCancelRequested: false, javaDownloadActive: false, launchRequestActive: false,
    versionDownloadActive: false, modpackInstallActive: false, modImportActive: false,
    selectedJavaPath: '', savedJavaRuntimes: [], autoJavaDetectionPromise: null,
    javaEnvironmentKnown: true,
    crypto: { randomUUID: () => 'fix-task-2' },
    window: { localStorage: { setItem() {} } },
    JAVA_CHECK_SKIP_KEY: 'java-skip',
    rememberJavaPath() {}, renderJavaPathSetting() {}, renderJavaDownloadState() {},
    applyAutoJavaDetection() {}, refreshJavaReadiness() {},
    updateLaunchButtonState() { context.launchButton.disabled = false; },
    launchSelectedVersion: async () => launches.push('relaunch'),
    openJavaSettings() {},
    showToast: (message) => toasts.push(message),
    readableError: (error) => error.message,
    showProblem: (error, title) => problems.push({ error, title })
  };
  installUiBoundaries(context);
  vm.createContext(context);
  loadJavaDownloadState(source, context);
  vm.runInContext(source.slice(
    source.indexOf('async function downloadJavaAndLaunch('),
    source.indexOf('function setLittleSkinLoginBusy(')
  ), context);
  vm.runInContext(source.slice(source.indexOf("javaDownloadCancelButton.addEventListener('click'"),
    source.indexOf('let microsoftClientUiModule;')), context);

  const pending = context.downloadJavaAndLaunch(17);
  assert.equal(context.javaDownloadCancelButton.hidden, false);
  await cancelClick();
  await pending;
  assert.deepEqual(launches, []);
  assert.deepEqual(problems, []);
  assert.equal(context.javaFixActive, false);
  assert.equal(context.javaDownloadCancelButton.hidden, true);
  assert.equal(context.launchButton.disabled, false);
  assert.match(toasts.at(-1), /已取消 Java 下载/);
});
