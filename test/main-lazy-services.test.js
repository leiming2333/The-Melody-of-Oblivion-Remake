const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createLazyServices } = require('../src/main/lazy-services');
const { registerAccountIpc } = require('../src/main/accounts/ipc');
const { registerSettingsIpc } = require('../src/main/settings/ipc');
const { registerMinecraftIpc } = require('../src/main/minecraft/ipc');
const { registerUpdateIpc } = require('../src/main/updater/ipc');

test('IPC registration leaves every business implementation unloaded', () => {
  execFileSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const handlers = new Map();
    const ipcMain = { handle: (name, fn) => { assert.ok(!handlers.has(name)); handlers.set(name, fn); } };
    const unexpected = () => { throw new Error('service requested during registration'); };
    const options = { ipcMain, getAccountStore: unexpected, getSettingsStore: unexpected,
      getMicrosoftAuth: unexpected, getYggdrasilAuth: unexpected, getJavaProbeCache: unexpected, getUpdateManager: unexpected };
    require('./src/main/accounts/ipc').registerAccountIpc(options);
    require('./src/main/settings/ipc').registerSettingsIpc(options);
    require('./src/main/minecraft/ipc').registerMinecraftIpc(options);
    const { registerUpdateIpc } = require('./src/main/updater/ipc');
    registerUpdateIpc(options);
    const count = handlers.size;
    registerUpdateIpc(options);
    assert.equal(handlers.size, count);
    for (const name of ['accounts/microsoft-auth', 'accounts/account-store', 'accounts/yggdrasil-auth', 'settings/settings-store',
      'updater/update-manager', 'minecraft/java-probe-cache', 'minecraft/java-runtime',
      'minecraft/version-metadata', 'minecraft/launch-target', 'minecraft/version-manager',
      'minecraft/downloader', 'minecraft/modpack-manager', 'minecraft/loader-manager',
      'minecraft/managed-java-runtime', 'minecraft/launch-core']) {
      assert.equal(require.cache[require.resolve('./src/main/' + name)], undefined, name);
    }
  `], { cwd: path.resolve(__dirname, '..'), timeout: 30000 });
});

test('account requests share a lazy store, retry failures, and resolve auth only for login', async () => {
  const created = [];
  let failed = false;
  const state = { currentId: 'offline' };
  const registry = createLazyServices({
    store: () => {
      created.push('store');
      if (!failed) { failed = true; throw new Error('retry'); }
      return { getState: async () => state };
    },
    auth: () => {
      created.push('auth');
      return { login: async () => ({ state: { currentId: 'littleskin:profile' } }) };
    }
  });
  const handlers = new Map();
  registerAccountIpc({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    getAccountStore: () => registry.store, getYggdrasilAuth: () => registry.auth });
  assert.deepEqual(created, []);
  assert.throws(() => handlers.get('accounts:get-state')(), /retry/);
  assert.equal(await handlers.get('accounts:get-state')(), state);
  assert.equal(await handlers.get('accounts:get-state')(), state);
  assert.deepEqual(created, ['store', 'store']);
  const sender = new EventEmitter();
  sender.id = 7;
  await handlers.get('accounts:login-littleskin')({ sender }, 'user', 'password');
  assert.equal(handlers.has('accounts:select-littleskin-profile'), false);
  sender.emit('destroyed');
  assert.deepEqual(created, ['store', 'store', 'auth']);
});

test('lazy service load callback runs once after successful instantiation', () => {
  const loaded = [];
  let calls = 0;
  const registry = createLazyServices({ store: () => ({ id: ++calls }) }, {
    onLoaded: (name) => loaded.push(name)
  });
  assert.deepEqual(loaded, []);
  const instance = registry.store;
  assert.equal(registry.store, instance);
  assert.equal(calls, 1);
  assert.deepEqual(loaded, ['store']);
});

test('an expired Microsoft refresh signs out the active account before launch', async () => {
  const handlers = new Map();
  const calls = [];
  const account = { id: 'microsoft:expired', type: 'microsoft' };
  registerMinecraftIpc({
    app: { isPackaged: false, getAppPath: () => path.join(os.tmpdir(), 'melody-expired-auth-fixture'),
      getPath: () => os.tmpdir() },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    getAccountStore: () => ({
      getCurrentAccount: async () => account,
      signOut: async (id) => calls.push(['signOut', id])
    }),
    getMicrosoftAuth: () => ({
      ensureAccount: async () => { throw Object.assign(new Error('expired'), { code: 'MICROSOFT_AUTH_EXPIRED' }); }
    })
  });
  const sender = { isDestroyed: () => false, send() {} };
  const result = await handlers.get('minecraft:launch-version')({ sender }, '1.21.1');
  assert.equal(result.__launcherTaskError.code, 'MICROSOFT_AUTH_EXPIRED');
  assert.match(result.__launcherTaskError.message, /已自动退出/);
  assert.deepEqual(calls, [['signOut', account.id]]);
});

test('settings and update IPC resolve services on demand and preserve current update policy', async () => {
  const handlers = new Map();
  const calls = [];
  let policy = 'notify';
  const store = { getState: async () => ({ launcherUpdatePolicy: policy }), update: async (patch) => patch };
  const manager = { settingsStore: store, publicState: () => ({ status: 'idle' }),
    check: async (options) => options, download: async () => 'download', install: async () => 'install' };
  const options = { ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    getSettingsStore: () => { calls.push('settings'); return store; },
    getJavaProbeCache: () => { throw new Error('unexpected Java request'); },
    getUpdateManager: () => { calls.push('update'); return manager; } };
  registerSettingsIpc(options);
  registerUpdateIpc(options);
  assert.deepEqual(calls, []);
  assert.deepEqual(await handlers.get('settings:update')({}, { memoryMb: 4096 }), { memoryMb: 4096 });
  assert.deepEqual(await handlers.get('settings:get-state')(), { launcherUpdatePolicy: 'notify' });
  assert.deepEqual(await handlers.get('updater:get-state')(), { status: 'idle' });
  assert.deepEqual(await handlers.get('updater:check')(), { autoDownload: false });
  policy = 'auto';
  assert.deepEqual(await handlers.get('updater:check')(), { autoDownload: true });
  assert.equal(await handlers.get('updater:download')(), 'download');
  assert.equal(await handlers.get('updater:install')(), 'install');
});

test('main creates a window with all IPC registered before loading business services', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-main-lazy-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'settings.json'), JSON.stringify({ launcherUpdatePolicy: 'off' }));
  execFileSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const { EventEmitter } = require('node:events');
    const path = require('node:path');
    const Module = require('node:module');
    const load = Module._load;
    const handlers = new Map();
    const app = new EventEmitter();
    const isWindows = process.platform === 'win32';
    const appId = require('./package.json').build.appId;
    const portableExe = path.join(process.argv[1], 'Launcher with spaces.exe');
    process.env.PORTABLE_EXECUTABLE_FILE = portableExe;
    let processAppId;
    Object.assign(app, { whenReady: () => Promise.resolve(), getPath: () => process.argv[1],
      getAppPath: () => process.cwd(), setAppUserModelId: (id) => { processAppId = id; },
      requestSingleInstanceLock: () => true, isPackaged: isWindows });
    const expectedIcon = 'app-icon.' + (process.platform === 'win32' ? 'ico' : process.platform === 'darwin' ? 'icns' : 'png');
    const shouldReapplyIcon = process.platform !== 'darwin';
    // The window icon must be a file that actually ships: the shared PNG lives in
    // assets/, not beside the renderer, so a path-only assertion would miss it.
    const assertIconShips = (icon) => {
      assert.ok(icon.endsWith(expectedIcon), icon);
      assert.equal(require('node:fs').existsSync(icon), true, 'missing window icon ' + icon);
    };
    let created = false;
    const iconUpdates = [];
    const taskbarUpdates = [];
    class BrowserWindow extends EventEmitter {
      constructor(options) {
        super();
        this.webContents = new EventEmitter();
        this.webContents.getURL = () => '';
        this.webContents.setWindowOpenHandler = () => {};
        created = true;
        assertIconShips(options.icon);
        assert.equal(processAppId, isWindows ? appId : undefined);
        this.setIcon = (icon) => { assertIconShips(icon); iconUpdates.push(icon); };
        this.setAppDetails = (details) => taskbarUpdates.push(['details', details]);
        this.setSkipTaskbar = (skip) => taskbarUpdates.push(['skip', skip]);
        this.show = () => { taskbarUpdates.push(['show']); this.emit('show'); };
        for (const name of ['startup:prepare', 'accounts:get-state', 'settings:get-state', 'minecraft:detect-java', 'updater:get-state'])
          assert.ok(handlers.has(name), name);
        for (const name of ['accounts/account-store', 'accounts/yggdrasil-auth', 'settings/settings-store',
          'updater/update-manager', 'minecraft/java-runtime', 'minecraft/java-probe-cache'])
          assert.equal(require.cache[require.resolve('./src/main/' + name)], undefined, name);
      }
      loadURL() { setImmediate(() => this.emit('ready-to-show')); }
    }
    Module._load = function(name, ...args) {
      if (name === 'electron') return { app, BrowserWindow,
        ipcMain: { on() {}, handle: (name, fn) => handlers.set(name, fn) } };
      return load.call(this, name, ...args);
    };
    require('./src/main/main');
    setImmediate(() => setImmediate(() => {
      assert.equal(created, true);
      assert.equal(iconUpdates.length, shouldReapplyIcon ? 2 : 0);
      for (const icon of iconUpdates) assert.ok(icon.endsWith(expectedIcon));
      assert.deepEqual(taskbarUpdates, isWindows ? [
        ['details', { appId, appIconPath: portableExe, relaunchCommand: '"' + portableExe + '"',
          relaunchDisplayName: '忘却的旋律启动器' }],
        ['show'], ['skip', false]
      ] : [['show']]);
      for (const name of ['accounts/account-store', 'settings/settings-store', 'updater/update-manager',
        'minecraft/java-runtime', 'minecraft/java-probe-cache', 'startup-preparation'])
        assert.equal(require.cache[require.resolve('./src/main/' + name)], undefined, name);
    }));
  `, directory], { cwd: path.resolve(__dirname, '..'), timeout: 30000 });
});

test('startup IPC waits for the visible preparation page, preserves failures, and allows retry', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-main-prepare-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  execFileSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const path = require('node:path');
    const { pathToFileURL } = require('node:url');
    const { EventEmitter } = require('node:events');
    const Module = require('node:module');
    const load = Module._load;
    const handlers = new Map();
    const app = new EventEmitter();
    const expectedUrl = pathToFileURL(path.join(process.cwd(), 'src/renderer/index.html')).href;
    Object.assign(app, { whenReady: () => Promise.resolve(), getPath: () => process.argv[1],
      getAppPath: () => process.cwd(), setAppUserModelId() {}, requestSingleInstanceLock: () => true, isPackaged: false });
    let window, loaded = 0, attempts = 0;
    const messages = [];
    class BrowserWindow extends EventEmitter {
      constructor() {
        super(); window = this; this.webContents = new EventEmitter();
        this.webContents.setWindowOpenHandler = () => {};
        Object.assign(this.webContents, { mainFrame: { url: expectedUrl }, getURL: () => expectedUrl,
          isDestroyed: () => false, send: (name, value) => messages.push({ name, value }) });
        this.setIcon = () => {}; this.show = () => this.emit('show');
        this.setSkipTaskbar = () => {};
      }
      loadURL(url) { assert.equal(url, expectedUrl); }
      static fromWebContents(sender) { return sender === window.webContents ? window : null; }
    }
    Module._load = function(name, ...args) {
      if (name === 'electron') return { app, BrowserWindow,
        ipcMain: { on() {}, handle: (name, fn) => handlers.set(name, fn) } };
      if (name === './startup-preparation') {
        loaded++;
        return { createStartupPreparation: (options) => {
          assert.equal(options.app, app);
          assert.equal(options.getSettingsStore, undefined); assert.equal(options.getAccountStore, undefined);
          return { prepare: async progress => {
            attempts++; progress({ phase: 'checking-resources', message: '正在检查启动器文件', progress: 10 });
            if (attempts === 1) throw Object.assign(new Error('资源不可读'), { code: 'EACCES' });
            return { ready: true };
          } };
        } };
      }
      return load.call(this, name, ...args);
    };
    require('./src/main/main');
    setImmediate(async () => {
      const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
      assert.equal(await handlers.get('startup:renderer-ready')(event), false);
      const first = handlers.get('startup:prepare')(event);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(loaded, 0); assert.equal(attempts, 0);
      window.emit('ready-to-show');
      const failure = await first;
      assert.equal(failure.__launcherTaskError.code, 'EACCES');
      assert.equal(failure.__launcherTaskError.message, '资源不可读');
      assert.equal(failure.__launcherTaskError.retryable, true);
      assert.equal(await handlers.get('startup:renderer-ready')(event), false);
      const result = await handlers.get('startup:prepare')(event);
      assert.equal(result.ready, true); assert.equal(attempts, 2); assert.equal(loaded, 1);
      assert.equal(messages.length, 2); assert.equal(messages[0].name, 'startup:progress');
      assert.equal(messages[0].value.phase, 'checking-resources');
      const invalid = await handlers.get('startup:prepare')({ sender: window.webContents, senderFrame: {} });
      assert.ok(invalid.__launcherTaskError); assert.equal(attempts, 2);
    });
  `, directory], { cwd: path.resolve(__dirname, '..'), timeout: 30000 });
});

test('preload exposes startup preparation and removes progress subscriptions', async () => {
  const vm = require('node:vm');
  const source = await fs.readFile(path.join(__dirname, '../src/preload/preload.js'), 'utf8');
  const ipcRenderer = new EventEmitter();
  const invocations = [];
  ipcRenderer.invoke = async channel => { invocations.push(channel); return { ready: true }; };
  let environment;
  vm.runInNewContext(source, { require: name => {
    assert.equal(name, 'electron');
    return { ipcRenderer, webUtils: {}, contextBridge: { exposeInMainWorld: (_name, value) => { environment = value; } } };
  } });
  assert.equal((await environment.startup.prepare()).ready, true);
  assert.deepEqual(invocations, ['startup:prepare']);
  const progress = [];
  const unsubscribe = environment.startup.onProgress(value => progress.push(value));
  const event = { phase: 'ready', progress: 100 };
  ipcRenderer.emit('startup:progress', {}, event);
  unsubscribe();
  ipcRenderer.emit('startup:progress', {}, { progress: 0 });
  assert.deepEqual(progress, [event]);
  assert.equal(ipcRenderer.listenerCount('startup:progress'), 0);
});
