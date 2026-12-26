'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {
  CONTRACT_ERROR_CODE,
  IPC_CONTRACTS,
  IPC_RENDERER_EVENTS,
  guardIpcContracts,
  validateIpcRequest
} = require('../src/shared/ipc-contract');
const { guardIpcMain } = require('../src/main/ipc-sender');
const { registerTaskHandler } = require('../src/shared/task-errors');

const root = path.resolve(__dirname, '..');

async function sourceFiles(directory, extensions = ['.js', '.cjs', '.mjs']) {
  const files = [];
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await sourceFiles(file, extensions));
    else if (extensions.includes(path.extname(entry.name))) files.push(file);
  }
  return files;
}

async function scanMainRegistrations() {
  const found = new Map();
  const add = (channel, kind) => {
    const current = found.get(channel) ?? new Set();
    current.add(kind);
    found.set(channel, current);
  };
  for (const file of await sourceFiles(path.join(root, 'src', 'main'))) {
    const source = await fs.readFile(file, 'utf8');
    for (const match of source.matchAll(
      /\bipcMain\.(handle|handleOnce|on|once|addListener|prependListener|prependOnceListener)\(\s*['"]([^'"]+)['"]/g
    )) {
      add(match[2], ['on', 'once', 'addListener', 'prependListener', 'prependOnceListener'].includes(match[1])
        ? 'send' : 'invoke');
    }
    for (const match of source.matchAll(/\bregisterTaskHandler\(\s*ipcMain\s*,\s*['"]([^'"]+)['"]/g)) {
      add(match[1], 'task');
    }
    // minecraft 的 IPC 注册集中在本目录的 ipc*.js 里（ipc.js 及其按域拆出的模块），
    // 这些文件用本地的 handle/handleTask 包装注册，需要额外扫描一层。
    const relative = path.relative(root, file);
    if (/^src[\\/]main[\\/]minecraft[\\/]ipc[\w-]*\.js$/.test(relative)) {
      for (const match of source.matchAll(/\b(handle|handleTask)\(\s*['"]([^'"]+)['"]/g)) {
        add(match[2], match[1] === 'handleTask' ? 'task' : 'invoke');
      }
    }
  }
  return found;
}

test('IPC contract table has unique, well-formed channels', () => {
  for (const [name, entry] of Object.entries(IPC_CONTRACTS)) {
    assert.equal(entry.name, name);
    assert.match(name, /^[a-z][a-z0-9-]*:[a-z0-9-]+$/);
    assert.ok(['invoke', 'task', 'send'].includes(entry.kind));
    assert.ok(Array.isArray(entry.args));
    for (const arg of entry.args) {
      assert.ok(['string', 'object', 'boolean', 'integer'].includes(arg.type));
      if (arg.values) assert.ok(Array.isArray(arg.values) && arg.values.length > 0);
    }
  }
  assert.equal(new Set(IPC_RENDERER_EVENTS).size, IPC_RENDERER_EVENTS.length);
  for (const event of IPC_RENDERER_EVENTS) assert.match(event, /^[a-z][a-z0-9-]*:[a-z0-9-]+$/);
});

test('every main-process channel registration matches the contract exactly', async () => {
  const registered = await scanMainRegistrations();
  assert.deepEqual([...registered.keys()].sort(), Object.keys(IPC_CONTRACTS).sort());
  for (const [channel, kinds] of registered) {
    const entry = IPC_CONTRACTS[channel];
    if (entry.kind === 'task') {
      assert.ok(kinds.has('task'), `${channel} must be registered as a task handler`);
    } else if (entry.kind === 'send') {
      assert.deepEqual([...kinds], ['send'], `${channel} must be a one-way send channel`);
    } else {
      assert.ok(kinds.has('invoke') && !kinds.has('task'), `${channel} must be an invoke channel`);
    }
  }
});

test('preload exposes exactly the declared invoke/send channels and renderer events', async () => {
  const source = await fs.readFile(path.join(root, 'src', 'preload', 'preload.js'), 'utf8');
  const invoked = new Map();
  const record = (channel, method) => {
    const methods = invoked.get(channel) ?? new Set();
    methods.add(method);
    invoked.set(channel, methods);
  };
  for (const match of source.matchAll(/ipcRenderer\.(invoke|send)\(\s*['"]([^'"]+)['"]/g)) {
    record(match[2], match[1]);
  }
  for (const match of source.matchAll(/\binvokeTask\(\s*['"]([^'"]+)['"]/g)) {
    record(match[1], 'invoke');
  }
  assert.deepEqual([...invoked.keys()].sort(), Object.keys(IPC_CONTRACTS).sort());
  for (const [channel, methods] of invoked) {
    const entry = IPC_CONTRACTS[channel];
    if (entry.kind === 'send') assert.deepEqual([...methods], ['send'], channel);
    else assert.ok(methods.has('invoke') && !methods.has('send'), channel);
  }
  const listened = new Set([...source.matchAll(/ipcRenderer\.on\(\s*['"]([^'"]+)['"]/g)].map((match) => match[1]));
  assert.deepEqual([...listened].sort(), [...IPC_RENDERER_EVENTS].sort());
});

test('renderer event channels are actually emitted from the main process', async () => {
  const mainFiles = await sourceFiles(path.join(root, 'src', 'main'));
  const sources = await Promise.all(mainFiles.map((file) => fs.readFile(file, 'utf8')));
  const joined = sources.join('\n');
  for (const event of IPC_RENDERER_EVENTS) {
    assert.ok(joined.includes(`'${event}'`) || joined.includes(`"${event}"`), `${event} is not emitted`);
  }
});

test('main.js installs sender and contract guards before any registration', async () => {
  const source = await fs.readFile(path.join(root, 'src', 'main', 'main.js'), 'utf8');
  const sender = source.indexOf('guardIpcMain(ipcMain, trustedSender)');
  const contracts = source.indexOf('guardIpcContracts(ipcMain)');
  const firstRegistration = source.search(/\bipcMain\.(handle|handleOnce|on|once|addListener)\(\s*['"]/);
  assert.ok(sender > 0, 'guardIpcMain call missing');
  assert.ok(contracts > 0, 'guardIpcContracts call missing');
  assert.ok(firstRegistration > 0, 'no main IPC registration found');
  assert.ok(sender < contracts, 'sender guard must be installed before the contract guard');
  assert.ok(contracts < firstRegistration, 'contract guard must be installed before IPC registrations');
  const registrations = source.match(/registerTaskHandler\(\s*ipcMain\s*,\s*['"]/g) ?? [];
  for (const registration of registrations) {
    assert.ok(source.indexOf(registration) > contracts);
  }
});

test('validateIpcRequest enforces types, bounds and safe plain objects', () => {
  assert.deepEqual(validateIpcRequest('minecraft:verify-version', ['1.20.1']), ['1.20.1']);
  for (const args of [[], [''], ['   '], [42], ['x'.repeat(257)], ['ok', 'extra']]) {
    assert.throws(() => validateIpcRequest('minecraft:verify-version', args), (error) => {
      assert.equal(error.code, CONTRACT_ERROR_CODE);
      return true;
    });
  }
  assert.doesNotThrow(() => validateIpcRequest('minecraft:list-versions', []));
  assert.doesNotThrow(() => validateIpcRequest('minecraft:list-versions', [{ force: true, nested: { list: [1, null, 'ok'] } }]));
  assert.throws(() => validateIpcRequest('minecraft:list-versions', [[1, 2, 3]]), { code: CONTRACT_ERROR_CODE });
  assert.throws(() => validateIpcRequest('minecraft:list-versions', [JSON.parse('{"__proto__":{"polluted":true}}')]),
    { code: CONTRACT_ERROR_CODE });
  assert.throws(() => validateIpcRequest('minecraft:list-versions', [new Date()]), { code: CONTRACT_ERROR_CODE });
  assert.throws(() => validateIpcRequest('minecraft:download-java', [1.5]), { code: CONTRACT_ERROR_CODE });
  assert.throws(() => validateIpcRequest('updater:recover', ['delete-everything']), { code: CONTRACT_ERROR_CODE });
  assert.throws(() => validateIpcRequest('missing:channel', []), { code: 'IPC_CHANNEL_UNREGISTERED' });
});

test('guardIpcContracts rejects unknown or mismatched registrations', () => {
  const makeIpc = () => ({
    handle() {}, handleOnce() {}, on() {}, once() {}, addListener() {}
  });
  const unknown = makeIpc();
  guardIpcContracts(unknown);
  assert.throws(() => unknown.handle('not:declared', () => {}), /未登记的 IPC 通道/);
  assert.throws(() => unknown.on('not:declared', () => {}), /未登记的 IPC 通道/);
  assert.throws(() => unknown.handle('window:close', () => {}), /注册方式与契约不符/);
  assert.throws(() => unknown.on('settings:update', () => {}), /注册方式与契约不符/);
});

test('guarded handlers validate arguments before service code and preserve sender envelopes', async () => {
  const invoked = new Map();
  const ipcMain = {
    handle: (channel, handler) => invoked.set(channel, handler),
    handleOnce: (channel, handler) => invoked.set(channel, handler),
    on: (channel, handler) => invoked.set(channel, handler),
    once: (channel, handler) => invoked.set(channel, handler),
    addListener: (channel, handler) => invoked.set(channel, handler)
  };
  const trusted = {
    sender: { mainFrame: null, isDestroyed: () => true, getURL: () => 'unused' },
    senderFrame: null
  };
  guardIpcMain(ipcMain, (event) => event === trusted);
  guardIpcContracts(ipcMain);

  let calls = 0;
  ipcMain.handle('minecraft:verify-version', (_event, value) => { calls += 1; return value; });
  registerTaskHandler(ipcMain, 'updater:check', () => { calls += 1; return 'checked'; });
  ipcMain.on('startup:stage', () => { calls += 1; });

  const verify = invoked.get('minecraft:verify-version');
  assert.equal(await verify(trusted, '1.20.1'), '1.20.1');
  assert.equal(calls, 1);
  await assert.rejects(verify(trusted, 123), { code: CONTRACT_ERROR_CODE });
  assert.equal(calls, 1);

  const unauthorizedTask = await invoked.get('updater:check')({ sender: { isDestroyed: () => false } });
  assert.equal(unauthorizedTask.__launcherTaskError.code, 'IPC_UNAUTHORIZED_SENDER');
  const invalidTask = await invoked.get('updater:check')(trusted, 'unexpected');
  assert.equal(invalidTask.__launcherTaskError.code, CONTRACT_ERROR_CODE);
  assert.equal(invalidTask.__launcherTaskError.phase, 'check');
  assert.equal(await invoked.get('updater:check')(trusted), 'checked');

  const before = calls;
  invoked.get('startup:stage')(trusted, 'not-a-stage');
  assert.equal(calls, before);
  invoked.get('startup:stage')(trusted, 'core-ready');
  assert.equal(calls, before + 1);
});

test('guardIpcContracts is idempotent', () => {
  const ipcMain = { handle() {}, on() {} };
  assert.equal(guardIpcContracts(ipcMain), ipcMain);
  const first = ipcMain.handle;
  guardIpcContracts(ipcMain);
  assert.equal(ipcMain.handle, first);
});
