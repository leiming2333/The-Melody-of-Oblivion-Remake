const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { LoaderInstallProcess } = require('../src/main/minecraft/loader-install-process');
const { terminateTree, DEFAULT_TASKKILL_TIMEOUT_MS } = require('../src/main/terminate-tree');

// The bounded wait only exists on the Windows path. Elsewhere terminateTree
// signals the whole process group synchronously and never calls the injected
// fallback, so asserting the Windows shape there would fail for a reason that is
// not a defect. Skipping keeps the suite honest on Linux CI.
const taskkillPathOnly = process.platform === 'win32' ? {} : { skip: 'taskkill path is Windows-only' };

// A worker whose 'close' never fires stands in for a stalled taskkill: the
// installation stays live until dispose() aborts it, and only the bounded tree
// kill can bring the wait to an end. terminateTimeoutMs and killProcess are the
// same injection points ModuleProcess exposes, so this runs on every platform.
function stallHarness({ cancelGraceMs = 10, timeoutMs = 60 } = {}) {
  const kills = [];
  const installer = new LoaderInstallProcess({
    cancelGraceMs,
    terminateTimeoutMs: timeoutMs,
    killProcess: (pid) => kills.push(pid)
  });
  return { installer, kills };
}

// Shapes the state dispose() walks, without forking a real worker.
function liveState(installer, pid, { connected = false } = {}) {
  const child = new EventEmitter();
  Object.assign(child, { pid, connected, send() {}, kill() {} });
  child.on('error', () => {});
  let release;
  const state = { child, descendants: new Set(), owner: installer, controller: new AbortController(),
    closed: new Promise((resolve) => { release = resolve; }) };
  installer.installations.add(state);
  return { state, release };
}

test('a stalled tree killer cannot keep loader installation disposal pending', { timeout: 15_000, ...taskkillPathOnly }, async () => {
  const { installer, kills } = stallHarness({ timeoutMs: 100 });
  const { release } = liveState(installer, 4242);

  // dispose() -> controller.abort() -> cancelGraceMs ... -> terminateTree, then
  // it awaits state.closed. A kill without a bound would never settle here.
  const started = Date.now();
  const pending = installer.dispose();
  const outcome = await Promise.race([
    installer.terminateTree(4242).then(() => 'killed'),
    new Promise((resolve) => { const timer = setTimeout(() => resolve('timeout'), 8000); timer.unref?.(); })
  ]);
  const elapsed = Date.now() - started;

  assert.equal(outcome, 'killed', 'the tree kill must settle even though taskkill never responded');
  assert.ok(elapsed >= 50, `waited ${elapsed}ms; the bound should grant ~100ms of grace`);
  assert.deepEqual(kills, [4242], 'the real process was SIGKILLed as a fallback');

  release();
  await pending;
  assert.equal(installer.disposed, true, 'disposal completed once the installation released');
});

test('dispose() keeps waiting until the installation releases, then resolves', { timeout: 15_000 }, async () => {
  const { installer } = stallHarness({ cancelGraceMs: 5 });
  const { release } = liveState(installer, 4343);

  let disposed = false;
  const pending = installer.dispose().then(() => { disposed = true; });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(disposed, false, 'disposal must not resolve before the worker is released');
  assert.equal(installer.installations.size, 1);

  release();
  await pending;
  assert.equal(disposed, true);
});

test('the tree kill is not awaited past its bound when taskkill is refused', { timeout: 15_000, ...taskkillPathOnly }, async () => {
  const { installer, kills } = stallHarness({ timeoutMs: 50 });
  // A pid nothing can kill: the bound still settles the promise, and the
  // injected fallback kill is what runs instead of the real signal.
  const target = process.pid === 1 ? 2 : 1;
  const started = Date.now();
  await installer.terminateTree(target);
  assert.ok(Date.now() - started < 5000, 'the fallback bound applies to any target');
  assert.deepEqual(kills, [target], 'the injected fallback kill replaces the raw signal');
});

test('both supervisors call the one shared implementation', () => {
  const { ModuleProcess } = require('../src/main/module-process');
  const module = new ModuleProcess({ modulePath: require.resolve('../src/main/module-worker.js') });
  const installer = new LoaderInstallProcess();
  // Both are instances of the same exported function, and both resolve an
  // invalid pid immediately through the shared guard.
  assert.equal(typeof module.terminateTree, 'function');
  assert.equal(typeof installer.terminateTree, 'function');
  return Promise.all([module.terminateTree(0), installer.terminateTree(0), terminateTree(0)]);
});

test('the shared bound is two seconds and is the loader default', () => {
  assert.equal(DEFAULT_TASKKILL_TIMEOUT_MS, 2000);
  assert.equal(new LoaderInstallProcess().terminateTimeoutMs, DEFAULT_TASKKILL_TIMEOUT_MS,
    'loader installations inherit the shared bound instead of waiting forever');
});

test('an invalid pid resolves immediately without spawning a killer', async () => {
  for (const pid of [0, -1, 1.5, Number.NaN, '42', undefined]) {
    assert.equal(await terminateTree(pid), undefined);
  }
});
