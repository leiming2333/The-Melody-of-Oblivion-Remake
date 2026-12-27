// Bounded process-tree termination, shared by every supervisor that forks worker
// processes (module workers, loader installations). Shutdown must never hang on
// taskkill: an unbounded wait here reaches dispose() and finally main.js's
// before-quit, so a stuck killer would keep the launcher from ever quitting.
// Keep exactly one implementation; do not fork a local copy per supervisor.
const { spawn } = require('node:child_process');

// taskkill normally answers in milliseconds. The bound matches the exit hook's
// spawnSync timeout in each caller: shutdown must not depend on taskkill making
// progress, and a longer wait would only delay a launcher that is already quitting.
const DEFAULT_TASKKILL_TIMEOUT_MS = 2000;

function validPid(pid) {
  return Number.isSafeInteger(pid) && pid > 0;
}

function defaultKill(pid) {
  try { process.kill(pid, 'SIGKILL'); } catch { /* Already exited. */ }
}

function terminateTree(pid, { timeoutMs = DEFAULT_TASKKILL_TIMEOUT_MS, kill = defaultKill } = {}) {
  if (!validPid(pid)) return Promise.resolve();
  if (process.platform !== 'win32') {
    try { process.kill(-pid, 'SIGKILL'); }
    catch { defaultKill(pid); }
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    let killer;
    // Always resolves, never rejects: callers await this during dispose() and
    // application shutdown, where an unhandled rejection would skip cleanup.
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // A stalled taskkill must not survive shutdown or hold its child handle.
      if (killer) {
        killer.removeAllListeners?.();
        killer.on?.('error', () => { /* Ignore teardown errors of a stalled killer. */ });
        try { killer.kill('SIGKILL'); } catch { /* Already exited. */ }
      }
      // The tree may still be running when taskkill is slow or refused.
      kill(pid);
      resolve();
    };
    try {
      killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      settle();
      return;
    }
    timer = setTimeout(settle, timeoutMs);
    timer.unref?.();
    killer.once('error', settle);
    killer.once('close', settle);
  });
}

module.exports = { DEFAULT_TASKKILL_TIMEOUT_MS, terminateTree };
