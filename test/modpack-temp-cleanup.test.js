// 覆盖整合包临时目录清理的 Windows 共享锁重试语义：短暂失败要重试成功，持续失败时
// 不能影响安装结果，并且要留下可重试的记录。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const {
  MAX_PENDING_ATTEMPTS,
  clearPendingModpackTempDirectories,
  isTransientCleanupError,
  listPendingModpackTempDirectories,
  removeModpackTempDirectory,
  retryPendingModpackTempDirectories
} = require('../src/main/minecraft/modpack-temp-cleanup');
const { ModpackManager } = require('../src/main/minecraft/modpack-manager');

const NO_RETRY = { retryDelays: [] };

function sharingLockError(code = 'EBUSY') {
  return Object.assign(new Error(`${code}: resource busy or locked`), { code });
}

function storedZip(entries) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const [entryName, value] of entries) {
    const name = Buffer.from(entryName);
    const content = Buffer.from(value?.content ?? value);
    const method = value?.method ?? 0;
    const compressed = method === 8 ? zlib.deflateRawSync(content) : content;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, name);
    localOffset += local.length + name.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

/** A fileSystem whose rm() fails the first `failures` calls, then delegates to fs. */
function failingRm({ failures = 0, code = 'EBUSY', onCall } = {}) {
  const calls = [];
  return {
    calls,
    async rm(target, options) {
      calls.push(target);
      onCall?.(calls.length);
      if (failures === Number.POSITIVE_INFINITY || calls.length <= failures) throw sharingLockError(code);
      return fs.rm(target, options);
    }
  };
}

async function makeExtractedDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-modpack-cleanup-test-'));
  await fs.mkdir(path.join(directory, 'mods'), { recursive: true });
  await fs.writeFile(path.join(directory, 'mods', 'example.jar'), 'payload');
  t.after(() => fs.rm(directory, { recursive: true, force: true }).catch(() => {}));
  return directory;
}

async function exists(target) {
  try { await fs.lstat(target); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

test('清理在首次 fs.rm 遇到共享锁后重试并最终删掉目录', async (t) => {
  clearPendingModpackTempDirectories();
  t.mock.method(console, 'warn', () => {});
  const directory = await makeExtractedDirectory(t);
  const fileSystem = failingRm({ failures: 1 });

  const removed = await removeModpackTempDirectory(directory, { fileSystem, retryDelays: [1] });

  assert.equal(removed, true);
  assert.equal(fileSystem.calls.length, 2, 'should retry exactly once after the first failure');
  assert.equal(await exists(directory), false, 'directory must be gone once a retry succeeds');
  assert.deepEqual(listPendingModpackTempDirectories(), [], 'nothing should stay queued');
  assert.equal(console.warn.mock.callCount(), 0, 'a recovered cleanup must not warn');
});

test('清理连续遇到 EPERM、EACCES、EBUSY 时都会继续重试', async (t) => {
  clearPendingModpackTempDirectories();
  t.mock.method(console, 'warn', () => {});
  const directory = await makeExtractedDirectory(t);
  const codes = ['EPERM', 'EACCES', 'EBUSY'];
  const calls = [];
  const fileSystem = {
    async rm(target, options) {
      calls.push(target);
      const code = codes[calls.length - 1];
      if (code) throw sharingLockError(code);
      return fs.rm(target, options);
    }
  };

  assert.equal(await removeModpackTempDirectory(directory, { fileSystem, retryDelays: [1, 1, 1] }), true);
  assert.equal(calls.length, 4);
  assert.equal(await exists(directory), false);
});

test('重试次数用尽后不抛错，目录保留并被登记为待清理且只记录一次', async (t) => {
  clearPendingModpackTempDirectories();
  t.mock.method(console, 'warn', () => {});
  const directory = await makeExtractedDirectory(t);
  const fileSystem = failingRm({ failures: Number.POSITIVE_INFINITY });

  const removed = await removeModpackTempDirectory(directory, { fileSystem, retryDelays: [1, 1] });

  assert.equal(removed, false, 'must report failure instead of throwing');
  assert.equal(fileSystem.calls.length, 3, 'initial attempt plus one per configured backoff step');
  assert.equal(await exists(directory), true, 'the locked directory is expected to survive');
  assert.deepEqual(listPendingModpackTempDirectories(), [directory]);
  assert.equal(console.warn.mock.callCount(), 1);
  assert.match(console.warn.mock.calls[0].arguments[0], /整合包临时目录清理失败/);
});

test('待清理目录会在下一次调用时重试，成功后移出集合', async (t) => {
  clearPendingModpackTempDirectories();
  t.mock.method(console, 'warn', () => {});
  const directory = await makeExtractedDirectory(t);

  await removeModpackTempDirectory(directory, {
    fileSystem: failingRm({ failures: Number.POSITIVE_INFINITY }), retryDelays: []
  });
  assert.deepEqual(listPendingModpackTempDirectories(), [directory]);

  const removed = await retryPendingModpackTempDirectories({ retryDelays: [] });

  assert.deepEqual(removed, [], 'a successful retry must clear the queue');
  assert.equal(await exists(directory), false);
});

test('多次失败后待清理集合会把目录淘汰，避免无限重试', async (t) => {
  clearPendingModpackTempDirectories();
  t.mock.method(console, 'warn', () => {});
  const directory = await makeExtractedDirectory(t);
  const fileSystem = failingRm({ failures: Number.POSITIVE_INFINITY });

  for (let attempt = 0; attempt < MAX_PENDING_ATTEMPTS + 1; attempt += 1) {
    await removeModpackTempDirectory(directory, { fileSystem, retryDelays: [] });
  }

  assert.deepEqual(listPendingModpackTempDirectories(), []);
});

test('非共享锁错误不进入待清理集合，但也不会抛给调用方', async (t) => {
  clearPendingModpackTempDirectories();
  t.mock.method(console, 'warn', () => {});
  const directory = await makeExtractedDirectory(t);
  const fileSystem = failingRm({ failures: Number.POSITIVE_INFINITY, code: 'EINVAL' });

  const removed = await removeModpackTempDirectory(directory, { fileSystem, retryDelays: [1, 1] });

  assert.equal(removed, false);
  assert.equal(fileSystem.calls.length, 1, 'a non-transient error must not be retried');
  assert.deepEqual(listPendingModpackTempDirectories(), []);
  assert.equal(console.warn.mock.callCount(), 1);
});

test('重试总退避时间被限制在合理范围内', async (t) => {
  clearPendingModpackTempDirectories();
  t.mock.method(console, 'warn', () => {});
  const directory = await makeExtractedDirectory(t);
  const fileSystem = failingRm({ failures: Number.POSITIVE_INFINITY });

  const startedAt = Date.now();
  await removeModpackTempDirectory(directory, { fileSystem });
  const elapsed = Date.now() - startedAt;

  const backoffBudget = 50 + 100 + 200 + 400;
  assert.ok(elapsed >= backoffBudget - 100, `backoff should actually sleep, got ${elapsed}ms`);
  assert.ok(elapsed < backoffBudget + 1500, `cleanup must stay fast, took ${elapsed}ms`);
});

test('withExtractedPack 首次删除失败、重试成功时目录被删掉', async (t) => {
  clearPendingModpackTempDirectories();
  t.mock.method(console, 'warn', () => {});
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-modpack-with-rm-retry-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }).catch(() => {}));
  const archivePath = path.join(root, 'retry.mrpack');
  await fs.writeFile(archivePath, storedZip([['modrinth.index.json', JSON.stringify({
    formatVersion: 1, game: 'minecraft', name: 'Retry Pack', versionId: '1',
    dependencies: { minecraft: '1.21.1' }, files: []
  })]]));

  // Only the extracted temp root (named melody-modpack-*) is locked; the test's
  // own fixture directory must keep working through real fs.rm.
  const extractedRoots = [];
  let lockFailures = 1;
  const realRm = fsp.rm;
  t.mock.method(fsp, 'rm', async (target, options) => {
    if (path.basename(String(target)).startsWith('melody-modpack-')) {
      extractedRoots.push(target);
      if (lockFailures > 0) { lockFailures -= 1; throw sharingLockError(); }
    }
    return realRm(target, options);
  });

  const manager = new ModpackManager({ gameDirectory: root, loaderManager: {} });
  const seen = await manager.withExtractedPack(archivePath, async ({ pack }) => {
    assert.equal(pack.name, 'Retry Pack');
    return 'installed';
  });

  assert.equal(seen, 'installed');
  assert.equal(lockFailures, 0, 'the retry should have consumed the injected failure');
  assert.equal(extractedRoots.length, 2, 'one failed attempt plus one successful retry');
  const temporaryRoot = extractedRoots[0];
  assert.equal(extractedRoots[1], temporaryRoot);
  assert.equal(await exists(temporaryRoot), false, 'the extracted directory must be removed');
  assert.deepEqual(listPendingModpackTempDirectories(), []);
});

test('withExtractedPack 清理始终失败时安装仍然成功且不抛错', async (t) => {
  clearPendingModpackTempDirectories();
  t.mock.method(console, 'warn', () => {});
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-modpack-with-rm-fail-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }).catch(() => {}));
  const archivePath = path.join(root, 'stuck.mrpack');
  await fs.writeFile(archivePath, storedZip([['modrinth.index.json', JSON.stringify({
    formatVersion: 1, game: 'minecraft', name: 'Stuck Pack', versionId: '1',
    dependencies: { minecraft: '1.21.1' }, files: []
  })]]));

  const extractedRoots = [];
  const realRm = fsp.rm;
  t.mock.method(fsp, 'rm', async (target, options) => {
    if (path.basename(String(target)).startsWith('melody-modpack-')) {
      extractedRoots.push(target);
      throw sharingLockError('EPERM');
    }
    return realRm(target, options);
  });

  const manager = new ModpackManager({ gameDirectory: root, loaderManager: {} });
  const seen = await manager.withExtractedPack(archivePath, async ({ pack }) => pack.name);

  assert.equal(seen, 'Stuck Pack', 'a cleanup failure must not change the operation result');
  assert.equal(extractedRoots.length, 5, 'initial attempt plus the four backoff retries');
  const temporaryRoot = extractedRoots[0];
  assert.equal(await exists(temporaryRoot), true, 'the locked directory is left behind');
  assert.deepEqual(listPendingModpackTempDirectories(), [temporaryRoot],
    'a permanent failure is queued for a later retry');
  assert.equal(console.warn.mock.callCount(), 1);
  // Keep the fixture cleanup working despite the permanently failing mock.
  t.mock.restoreAll();
  await fs.rm(temporaryRoot, { recursive: true, force: true }).catch(() => {});
});

test('withExtractedPack 在操作抛错时仍然尝试清理', async (t) => {
  clearPendingModpackTempDirectories();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-modpack-with-rm-error-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }).catch(() => {}));
  const archivePath = path.join(root, 'boom.mrpack');
  await fs.writeFile(archivePath, storedZip([['modrinth.index.json', JSON.stringify({
    formatVersion: 1, game: 'minecraft', name: 'Boom Pack', versionId: '1',
    dependencies: { minecraft: '1.21.1' }, files: []
  })]]));

  const extractedRoots = [];
  const realRm = fsp.rm;
  t.mock.method(fsp, 'rm', async (target, options) => {
    if (path.basename(String(target)).startsWith('melody-modpack-')) extractedRoots.push(target);
    return realRm(target, options);
  });

  const manager = new ModpackManager({ gameDirectory: root, loaderManager: {} });
  await assert.rejects(
    manager.withExtractedPack(archivePath, async () => { throw new Error('operation 失败'); }),
    /operation 失败/
  );

  assert.equal(extractedRoots.length, 1);
  assert.equal(await exists(extractedRoots[0]), false, 'finally must still clean up');
});

test('识别共享锁错误码', () => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']) {
    assert.equal(isTransientCleanupError(sharingLockError(code)), true, code);
  }
  for (const code of ['ENOENT', 'EINVAL', 'ENOSPC']) {
    assert.equal(isTransientCleanupError(sharingLockError(code)), false, code);
  }
  assert.equal(isTransientCleanupError(null), false);
  assert.equal(isTransientCleanupError(new Error('no code')), false);
  // NO_RETRY stays a valid, documented option for tests and utilities.
  assert.deepEqual(NO_RETRY.retryDelays, []);
});
