const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture(importModFile = async () => {}) {
  // 拖入导入已移到 modules/mod-import-ui.js，这里加载真实模块而不是 renderer.js 的文本切片。
  const moduleSource = fs.readFileSync(path.join(__dirname, '../src/renderer/modules/mod-import-ui.js'), 'utf8');
  let drop;
  const messages = [], packs = [];
  const context = {
    document: { addEventListener: (event, callback) => { if (event === 'drop') drop = callback; },
      querySelector: () => ({ hidden: true }) },
    modpackDropOverlay: {},
    filesApi: { getPath: file => file.path }, minecraft: { importModFile },
    versionSelect: { value: 'instance-selected' },
    versionDownloadActive: false, versionDeleteActive: false, modpackInstallActive: false, launchRequestActive: false,
    javaFixActive: false,
    showToast: message => messages.push(message), readableError: error => error.message,
    installDroppedModpack: async file => packs.push(file)
  };
  // 模块通过 state 的读写器共享 renderer.js 的同一份状态；这里用 getter 映射到测试可改的字段。
  context.state = {
    modImportActive: false,
    get versionDownloadActive() { return context.versionDownloadActive; },
    get versionDeleteActive() { return context.versionDeleteActive; },
    get launchRequestActive() { return context.launchRequestActive; },
    get javaFixActive() { return context.javaFixActive; }
  };
  vm.createContext(context);
  vm.runInContext(moduleSource, context);
  vm.runInContext('globalThis.launcherUiModules.createModImportUi(globalThis)', context);
  return { context, messages, packs, drop: paths => drop({ preventDefault() {}, dataTransfer: { files: paths.map(path => ({ path })) } }) };
}

test('dropping jars imports every file into the captured selected instance and reports partial errors', async () => {
  const calls = [];
  const f = fixture(async (target, file) => {
    calls.push([target, file]);
    f.context.versionSelect.value = 'other';
    if (file === 'duplicate.jar') throw new Error('同名 Mod 已存在');
  });
  await f.drop(['first.jar', 'duplicate.jar', 'third.JAR']);
  assert.deepEqual(calls, [['instance-selected', 'first.jar'], ['instance-selected', 'duplicate.jar'], ['instance-selected', 'third.JAR']]);
  assert.match(f.messages.at(-1), /已导入 2 个.*1 个失败.*同名/);
  assert.equal(f.context.modpackDropOverlay.hidden, true);
});

test('jar drops require a selected game, reject overlapping tasks, and preserve pack installation', async () => {
  let finish;
  const calls = [];
  const f = fixture(async (...args) => { calls.push(args); await new Promise(resolve => { finish = resolve; }); });
  f.context.versionSelect.value = '';
  await f.drop(['mod.jar']);
  assert.equal(calls.length, 0);
  assert.match(f.messages.at(-1), /先.*选择/);
  f.context.versionSelect.value = 'selected';
  const pending = f.drop(['mod.jar']);
  await f.drop(['second.jar']);
  assert.equal(calls.length, 1);
  assert.match(f.messages.at(-1), /等待当前任务/);
  finish();
  await pending;
  await f.drop(['pack.mrpack']);
  assert.deepEqual(f.packs, ['pack.mrpack']);
  await f.drop(['pack.zip', 'mod.jar']);
  assert.equal(f.packs.length, 1);
  await f.drop(['bad.exe']);
  assert.match(f.messages.at(-1), /请拖入 Mod/);
});

test('file drops cannot start imports before launcher preparation finishes', async () => {
  const calls = [];
  const f = fixture(async (...args) => calls.push(args));
  f.context.document.querySelector = () => ({ hidden: false });
  await f.drop(['mod.jar']);
  await f.drop(['pack.mrpack']);
  assert.deepEqual(calls, []);
  assert.deepEqual(f.packs, []);
});

test('recycling a version blocks Mod and modpack drops until the operation completes', async () => {
  const calls = [];
  const f = fixture(async (...args) => calls.push(args));
  f.context.versionDeleteActive = true;
  await f.drop(['mod.jar']);
  await f.drop(['pack.mrpack']);
  assert.deepEqual(calls, []);
  assert.deepEqual(f.packs, []);
  assert.match(f.messages.at(-1), /等待当前任务/);
  f.context.versionDeleteActive = false;
  await f.drop(['mod.jar']);
  assert.equal(calls.length, 1);
});
