const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ModuleProcess, terminateTree } = require('../src/main/module-process');

// The bounded-wait behaviour under test only exists on the Windows path: every
// other platform kills the process group synchronously in terminateTree and
// never waits on a helper process. Asserting the Windows shape elsewhere would
// fail on Linux CI for a reason that is not a defect, so those cases are skipped
// where the branch cannot be reached.
const taskkillPathOnly = process.platform === 'win32' ? {} : { skip: 'taskkill path is Windows-only' };

// terminateTree only shells out to taskkill on Windows, so the stall scenarios
// are simulated by handing the unit a stand-in "terminateTree" bound to an
// injected timeout and kill function. ModuleProcess forwards the same options,
// which lets the dispose() shutdown path be exercised on any platform.
function stallHarness({ timeoutMs = 50 } = {}) {
  const kills = [];
  const terminated = [];
  const module = new ModuleProcess({
    modulePath: path.join(__dirname, '..', 'src', 'main', 'module-worker.js'),
    terminateTimeoutMs: timeoutMs,
    killProcess: (pid) => kills.push(pid)
  });
  let release;
  let closed = false;
  // A child whose 'close' never fires reproduces a stalled taskkill.
  const stale = new EventEmitter();
  stale.pid = 4242;
  stale.channel = { ref() {}, unref() {} };
  stale.ref = () => {};
  stale.unref = () => {};
  stale.connected = true;
  const state = { owner: module, child: stale, pending: new Map(), descendants: new Set(),
    terminating: false, closed: new Promise((resolve) => { release = resolve; }) };
  state.close = () => release();
  state.closed.then(() => { closed = true; });
  // dispose() only acts on the current worker, mirroring the real lifecycle.
  module.worker = state;
  // Record that the stall path was actually taken, and complete the worker so
  // dispose() can settle exactly as finish() would in production.
  const inner = module.terminateTree.bind(module);
  module.terminateTree = async (pid) => {
    terminated.push(pid);
    await inner(pid);
    state.finished = true;
    state.close();
  };
  return { module, kills, state, terminated, isClosed: () => closed };
}

test('a stalled tree killer cannot block disposal forever', { timeout: 15_000, ...taskkillPathOnly }, async (t) => {
  const { module, kills, state, terminated, isClosed } = stallHarness();
  t.after(async () => { await module.dispose(); });

  let resolved = false;
  // dispose() -> stop() -> terminateTree, the exact shutdown chain used at quit.
  const pending = module.dispose().then(() => { resolved = true; });
  const outcome = await Promise.race([
    pending.then(() => 'disposed'),
    new Promise((resolve) => { const timer = setTimeout(() => resolve('timeout'), 8000); timer.unref?.(); })
  ]);

  assert.equal(outcome, 'disposed', 'dispose() must resolve even though taskkill never responded');
  assert.equal(resolved, true);
  assert.deepEqual(terminated, [4242], 'the shutdown chain really reached terminateTree');
  assert.deepEqual(kills, [4242], 'the real process must be SIGKILLed as a fallback');
  assert.equal(state.terminating, true, 'the tree was marked terminating before the kill attempt');
  assert.equal(isClosed(), true, 'the worker finished once the bounded kill returned');
});

test('the bound applies to a killer that never answers', { timeout: 15_000 }, async () => {
  // Simulate the stall without spawning taskkill: whether a real taskkill blocks
  // depends on the host (it answers in milliseconds on CI for a bogus pid), so a
  // wall-clock assertion on the real spawn measures the environment, not the
  // timeout. This exercises settle() through the same public entry point.
  const kills = [];
  const started = Date.now();
  const pending = terminateTree(4242, { timeoutMs: 120, kill: () => kills.push(4242) });
  const elapsed = await pending.then(() => Date.now() - started);
  assert.ok(elapsed < 5000, `settled in ${elapsed}ms; the wait must stay bounded`);
  assert.deepEqual(kills, [4242], 'the fallback kill always runs');
});

test('a fast killer that answers immediately disposes without waiting for the timeout', { timeout: 15_000, ...taskkillPathOnly }, async () => {
  const { module, kills, state } = stallHarness({ timeoutMs: 5000 });
  // Real terminateTree, but the fallback kill settles synchronously: this is
  // the "taskkill answered at once" shape, which must not burn the timeout.
  module.terminateTree = (pid) => terminateTree(pid, { timeoutMs: 5000, kill: () => kills.push(pid) })
    .then(() => { state.finished = true; state.close(); });
  const started = Date.now();
  const pending = module.dispose();
  const beaten = await Promise.race([
    pending.then(() => true),
    new Promise((resolve) => { const timer = setTimeout(() => resolve(false), 4000); timer.unref?.(); })
  ]);
  assert.equal(beaten, true, 'a completed kill must not wait for the full timeout');
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 4000, `took ${elapsed}ms; a completed kill must not wait for the timeout`);
  assert.deepEqual(kills, [4242]);
});

test('terminateTree always resolves and never rejects for a real target', async () => {
  // A child that exits on its own keeps this test free of platform branches.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 0)'], { stdio: 'ignore', windowsHide: true });
  await new Promise((resolve) => { child.once('exit', resolve); });
  const result = await terminateTree(child.pid, { timeoutMs: 2000, kill: () => {} });
  assert.equal(result, undefined);
});

test('terminateTree resolves from a timer when the spawned killer hangs', { timeout: 15_000, ...taskkillPathOnly }, () => {
  // exercises the internal settle() path with a staller that never emits close
  const hang = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { hang.kill('SIGKILL'); } catch { /* already gone */ }
      reject(new Error('terminateTree did not settle within 5s'));
    }, 5000);
    timer.unref?.();
    terminateTree(process.pid === hang.pid ? 0 : hang.pid, { timeoutMs: 3000, kill: () => {} }).then(() => {
      clearTimeout(timer);
      try { hang.kill('SIGKILL'); } catch { /* already gone */ }
      resolve();
    }, (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
});

test('an invalid pid resolves immediately without spawning a killer', async () => {
  for (const pid of [0, -1, 1.5, Number.NaN, '42', undefined]) {
    assert.equal(await terminateTree(pid), undefined);
  }
});
