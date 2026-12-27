// 整合包临时解压目录的清理：Windows 上杀毒软件、搜索索引与资源管理器预览会短暂持有
// 解压目录内文件的句柄，使 fs.rm 以 EBUSY/EPERM 失败。这里借鉴 downloader-integrity
// 的 replaceFileAtomic，用退避重试吸收短暂的共享锁；仍然失败时只记录一次并把目录留在
// 待清理集合里，等本次进程后续的整合包任务再重试。清理永远不改变安装结果。
const fs = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');

// Backoff is deliberately short: cleanup runs on the exit path of an install, so
// the whole retry ladder must stay well under two seconds.
const RETRY_DELAYS_MS = [50, 100, 200, 400];
// A directory drops out of the pending set after this many unsuccessful cleanups
// so a permanently locked path cannot be retried forever.
const MAX_PENDING_ATTEMPTS = 3;
const TRANSIENT_CODES = ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'];

const pendingDirectories = new Map();

function isTransientCleanupError(error) {
  return Boolean(error) && TRANSIENT_CODES.includes(error.code);
}

async function removeWithRetry(directory, fileSystem, retryDelays) {
  const remove = fileSystem.rm;
  let lastError;
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      await remove(directory, { recursive: true, force: true });
      return { removed: true };
    } catch (error) {
      // ENOENT means a previous attempt already emptied the tree.
      if (error?.code === 'ENOENT') return { removed: true };
      if (!isTransientCleanupError(error)) throw error;
      lastError = error;
      if (attempt < retryDelays.length) await delay(retryDelays[attempt]);
    }
  }
  return { removed: false, error: lastError };
}

function reportOnce(directory, error) {
  const message = `整合包临时目录清理失败，将在下次整合包任务时重试：${directory}（${error?.code ?? 'ERROR'}：${error?.message ?? ''}）`;
  // Nothing in this path may fail the install the user already completed, so the
  // record itself must never throw.
  try { console.warn(message); } catch { /* console may be unavailable */ }
}

/**
 * Remove an extracted modpack directory, absorbing transient Windows sharing locks.
 * Never throws: a cleanup failure is reported once and remembered, not surfaced.
 * @returns {Promise<boolean>} whether the directory is gone
 */
async function removeModpackTempDirectory(directory, { fileSystem = fs, retryDelays = RETRY_DELAYS_MS } = {}) {
  let outcome;
  try {
    outcome = await removeWithRetry(directory, fileSystem, retryDelays);
  } catch (error) {
    // A non-transient error (e.g. EINVAL) will not improve with retries; still do
    // not push it into the pending set, which only exists for sharing locks.
    reportOnce(directory, error);
    return false;
  }
  if (outcome.removed) {
    pendingDirectories.delete(directory);
    return true;
  }
  const previous = pendingDirectories.get(directory);
  const attempts = (previous?.attempts ?? 0) + 1;
  if (attempts <= MAX_PENDING_ATTEMPTS) pendingDirectories.set(directory, { attempts, error: outcome.error });
  else pendingDirectories.delete(directory);
  reportOnce(directory, outcome.error);
  return false;
}

/**
 * Retry directories that earlier cleanups could not remove. Cheap: returns
 * immediately when the set is empty, and one attempt per directory only.
 * @returns {Promise<string[]>} directories that are still pending
 */
async function retryPendingModpackTempDirectories({ fileSystem = fs, retryDelays = RETRY_DELAYS_MS } = {}) {
  if (pendingDirectories.size === 0) return [];
  // Snapshot first: retries mutate the set while iterating.
  const directories = [...pendingDirectories.keys()];
  for (const directory of directories) {
    await removeModpackTempDirectory(directory, { fileSystem, retryDelays });
  }
  return listPendingModpackTempDirectories();
}

function listPendingModpackTempDirectories() {
  return [...pendingDirectories.keys()];
}

function clearPendingModpackTempDirectories() {
  pendingDirectories.clear();
}

module.exports = {
  MAX_PENDING_ATTEMPTS,
  RETRY_DELAYS_MS,
  clearPendingModpackTempDirectories,
  isTransientCleanupError,
  listPendingModpackTempDirectories,
  removeModpackTempDirectory,
  retryPendingModpackTempDirectories
};
