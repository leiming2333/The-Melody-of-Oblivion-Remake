// The legacy copy must finish before anything can read the new userData folder.
// These tests drive the real src/main/main.js with a stubbed electron module, so
// they fail if the migration stops being awaited before IPC registration: a
// store read inside the copy window used to throw USER_DATA_NOT_READY.
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

// src/main/main.js under a fake electron module. `body` is an async function
// body that may use handlers, flush(), captureLog() and userData/legacy.
const PRELUDE = `
  const assert = require('node:assert/strict');
  const fs = require('node:fs/promises');
  const { EventEmitter } = require('node:events');
  const path = require('node:path');
  const Module = require('node:module');
  const load = Module._load;
  const handlers = new Map();
  const app = new EventEmitter();
  const userData = process.argv[2];
  const legacy = path.join(path.dirname(userData), 'Melody of Oblivion Launcher');
  Object.assign(app, {
    whenReady: () => Promise.resolve(),
    getPath: (name) => (name === 'userData' ? userData : process.argv[1]),
    getAppPath: () => process.cwd(),
    getVersion: () => '2.7.0',
    setAppUserModelId() {},
    requestSingleInstanceLock: () => true,
    isPackaged: false
  });
  class BrowserWindow extends EventEmitter {
    constructor() { super(); this.webContents = new EventEmitter(); this.webContents.setWindowOpenHandler = () => {}; }
    loadURL() {} setIcon() {} show() { this.emit('show'); } setSkipTaskbar() {}
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
  }
  Module._load = function(name, ...args) {
    if (name === 'electron') {
      return { app, BrowserWindow, ipcMain: { on() {}, handle: (channel, fn) => handlers.set(channel, fn) },
        dialog: {}, shell: {}, clipboard: { writeText() {} }, Notification: function () {}, safeStorage: {} };
    }
    return load.call(this, name, ...args);
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  // Boot is asynchronous (app.whenReady, then the copy report), so wait for a
  // wall-clock tick instead of counting microtask turns.
  const settle = (ms = 200) => new Promise((resolve) => setTimeout(resolve, ms));
  const captureLog = () => {
    const lines = [];
    const original = console.log;
    console.log = (message) => lines.push(String(message));
    return { lines, restore: () => { console.log = original; } };
  };
  const mainPath = path.join(process.cwd(), 'src/main/main.js');
  const migrationPath = path.join(process.cwd(), 'src/main/user-data-migration.js');
`;

async function startMain(t, name, body) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), `melody-migration-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const userData = path.join(directory, 'MelodyLauncherRecreation');
  const script = `${PRELUDE}\nvoid (async () => {${body}\n})().catch((error) => { console.error(error); process.exit(1); });`;
  execFileSync(process.execPath, ['-e', script, path.join(directory, 'app'), userData],
    { cwd: root, timeout: 60000, stdio: 'inherit' });
  return { directory, userData };
}

test('the legacy copy finishes before any IPC channel can read the new folder', async (t) => {
  await startMain(t, 'ordering', `
  const migration = require(migrationPath);
  const original = migration.migrateLegacyUserData;
  let settled = 0;
  let channelsDuringCopy = -1;
  // Hold the settled promise open to reproduce the copy window that used to
  // make the first store read throw USER_DATA_NOT_READY. Only the channels
  // main.js registers at module load may exist while the copy is running.
  migration.migrateLegacyUserData = async (options) => {
    const report = await original(options);
    await new Promise((resolve) => setTimeout(resolve, 25));
    settled += 1;
    channelsDuringCopy = handlers.size;
    return report;
  };
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, 'settings.json'), '{"language":"zh-CN"}');
  await fs.writeFile(path.join(legacy, 'accounts.json'), '{"accounts":[]}');
  require(mainPath);
  await settle();
  assert.equal(settled, 1);
  // Every channel that can reach a store is registered after the copy.
  for (const channel of ['settings:get-state', 'accounts:get-state', 'startup:prepare'])
    assert.equal(channelsDuringCopy < handlers.size, true, channel);
  assert.equal(channelsDuringCopy, 6);
  for (const channel of ['settings:get-state', 'accounts:get-state', 'startup:prepare'])
    assert.equal(handlers.has(channel), true, channel);
  assert.equal(await fs.readFile(path.join(userData, 'settings.json'), 'utf8'), '{"language":"zh-CN"}');
  assert.equal(await fs.readFile(path.join(userData, 'accounts.json'), 'utf8'), '{"accounts":[]}');
  // The synchronous throw path and its unhandled error code are gone for good.
  const source = await fs.readFile(mainPath, 'utf8');
  assert.equal(source.includes('USER_DATA_NOT_READY'), false);
  assert.equal(source.includes('requireMigratedUserData'), false);
  assert.equal(source.includes('await settleUserDataMigration()'), true);
  `);
});

test('a failing migration still registers every IPC channel', async (t) => {
  await startMain(t, 'failure', `
  const migration = require(migrationPath);
  migration.migrateLegacyUserData = async () => { throw Object.assign(new Error('locked'), { code: 'EBUSY' }); };
  const log = captureLog();
  require(mainPath);
  await settle();
  log.restore();
  for (const channel of ['settings:get-state', 'accounts:get-state', 'startup:prepare'])
    assert.equal(handlers.has(channel), true, channel);
  // A failed copy is reported as a reason, never as a blocking startup error.
  assert.equal(log.lines.some((line) => line.startsWith('USER_DATA_MIGRATED')), false);
  `);
});

test('a successful migration still reports USER_DATA_MIGRATED', async (t) => {
  await startMain(t, 'reported', `
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, 'settings.json'), '{"language":"zh-CN"}');
  const log = captureLog();
  require(mainPath);
  await settle();
  log.restore();
  const line = log.lines.find((entry) => entry.startsWith('USER_DATA_MIGRATED'));
  assert.ok(line, 'USER_DATA_MIGRATED must still be logged');
  assert.deepEqual(JSON.parse(line.slice('USER_DATA_MIGRATED '.length)),
    { copied: ['settings.json'], from: 'legacy' });
  `);
});
