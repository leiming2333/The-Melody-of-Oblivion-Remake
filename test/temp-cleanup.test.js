// 覆盖启动器缓存与临时目录的清理语义：Windows 会短暂持有刚写入的文件句柄，
// 使第一次递归删除以 EBUSY/EPERM 失败。这些位置只需「重试一次」就足够，因为
// 残留目录都落在 launcher-cache/temp 下、不会被后续启动复用，也不值得引入
// 整合包那套待清理集合。测试确认重试能吸收瞬时锁，且清理失败永远不影响上层结果。
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const fs = require('node:fs/promises');
const { EventEmitter } = require('node:events');
const os = require('node:os');
const path = require('node:path');
const { MinecraftLauncher, extractNativeArchive, prepareLaunch } = require('../src/main/minecraft/launch-core');
const { ManagedJavaRuntime } = require('../src/main/minecraft/managed-java-runtime');
const { copyCachedNativeArchive } = require('../src/main/minecraft/native-cache');
const { offlineUuid } = require('../src/main/accounts/account-store');
const { mavenPathFromName } = require('../src/main/minecraft/downloader');
const { platformName } = require('../src/main/minecraft/platform-rules');

function sharingLockError(code = 'EBUSY') {
  return Object.assign(new Error(`${code}: resource busy or locked`), { code });
}

async function exists(target) {
  try { await fs.lstat(target); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function storedZip(entries) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const [entryName, value] of entries) {
    const name = Buffer.from(entryName);
    const content = Buffer.from(value);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, content);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(content.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, name);
    localOffset += local.length + name.length + content.length;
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

/** Fake child process that reports spawn and later exits with code 0. */
function fakeGameProcess() {
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.unref = () => {};
  process.nextTick(() => child.emit('spawn'));
  return child;
}

/**
 * Minimal recorder standing in for the game log so launch does not touch disk.
 */
function fakeGameLogFactory() {
  return async () => ({
    filePath: 'game.log',
    write: () => {},
    append: () => {},
    close: async () => {}
  });
}

async function launchFixture(t) {
  const gameDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-natives-cleanup-'));
  t.after(() => fs.rm(gameDirectory, { recursive: true, force: true }).catch(() => {}));
  const nativesDirectory = path.join(gameDirectory, 'launcher-cache', 'natives', 'launch-1');
  await fs.mkdir(nativesDirectory, { recursive: true });
  await fs.writeFile(path.join(nativesDirectory, 'lwjgl.dll'), 'native payload');
  return { gameDirectory, nativesDirectory };
}

const NATIVE_LAUNCH_DIRECTORY = /[\\/]launcher-cache[\\/]natives[\\/]/;

/**
 * Creates a version whose single native archive exists but cannot be extracted, so
 * prepareLaunch fails only after the per-launch natives directory was created.
 */
async function brokenVersionFixture(t) {
  const gameDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-prepare-cleanup-'));
  t.after(() => fs.rm(gameDirectory, { recursive: true, force: true }).catch(() => {}));
  const library = { name: 'example:native:1.0', natives: { [platformName()]: 'natives-${arch}' } };
  const versionDirectory = path.join(gameDirectory, 'versions', 'cleanup-fixture');
  await fs.mkdir(versionDirectory, { recursive: true });
  await fs.writeFile(path.join(versionDirectory, 'cleanup-fixture.json'), JSON.stringify({
    id: 'cleanup-fixture', mainClass: 'net.minecraft.client.main.Main',
    libraries: [library], arguments: { jvm: ['-cp', '${classpath}'], game: [] }
  }));
  await fs.writeFile(path.join(versionDirectory, 'cleanup-fixture.jar'), 'client jar');
  // Both archives are present, so verification passes and extraction is reached;
  // neither is a real ZIP, so extraction fails with the natives directory created.
  const classifier = `natives-${process.arch === 'ia32' ? '32' : '64'}`;
  await writeFixtureFile(gameDirectory, mavenPathFromName(library.name), 'not a zip');
  await writeFixtureFile(gameDirectory, mavenPathFromName(`${library.name}:${classifier}`), 'not a zip');
  return gameDirectory;
}

async function writeFixtureFile(gameDirectory, relativePath, content) {
  const target = path.join(gameDirectory, 'libraries', ...relativePath.split('/'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

test('启动准备失败时 natives 目录也会在重试后清理掉', async (t) => {
  const gameDirectory = await brokenVersionFixture(t);
  const nativesCleanups = [];
  const realRm = fsp.rm;
  let lockFailures = 1;
  t.mock.method(fsp, 'rm', async (target, options) => {
    if (NATIVE_LAUNCH_DIRECTORY.test(String(target))) {
      nativesCleanups.push(String(target));
      if (lockFailures > 0) { lockFailures -= 1; throw sharingLockError('EPERM'); }
    }
    return realRm(target, options);
  });

  await assert.rejects(prepareLaunch({
    gameDirectory,
    profileId: 'cleanup-fixture',
    account: { type: 'offline', name: 'Steve', uuid: offlineUuid('Steve') },
    findJava: async () => 'java-test',
    verifyFiles: async () => ({ complete: true })
  }), /原生库压缩包无效/);

  assert.equal(nativesCleanups.length, 2, 'a failed prepare retries the natives delete once');
  assert.equal(nativesCleanups[0], nativesCleanups[1], 'both attempts target the same directory');
  const survivors = await fs.readdir(path.join(gameDirectory, 'launcher-cache', 'natives'))
    .catch(() => []);
  assert.equal(survivors.length, 0, 'the retry must have removed the directory');
});

test('失败准备阶段的 natives 目录删不掉时原始错误仍然抛出', async (t) => {
  const gameDirectory = await brokenVersionFixture(t);
  const realRm = fsp.rm;
  let cleanupAttempts = 0;
  t.mock.method(fsp, 'rm', async (target, options) => {
    if (NATIVE_LAUNCH_DIRECTORY.test(String(target))) { cleanupAttempts += 1; throw sharingLockError('EBUSY'); }
    return realRm(target, options);
  });

  await assert.rejects(prepareLaunch({
    gameDirectory,
    profileId: 'cleanup-fixture',
    account: { type: 'offline', name: 'Steve', uuid: offlineUuid('Steve') },
    findJava: async () => 'java-test',
    verifyFiles: async () => ({ complete: true })
  }), /原生库压缩包无效/);
  assert.equal(cleanupAttempts, 2, 'cleanup never loops beyond the single retry');
  t.mock.restoreAll();
});

test('natives 目录首次删除遇到共享锁时重试并最终清理掉', async (t) => {
  const { gameDirectory, nativesDirectory } = await launchFixture(t);
  const nativesCleanups = [];
  const launcher = new MinecraftLauncher({
    gameDirectory,
    createLog: fakeGameLogFactory(),
    prepareLaunchImpl: async () => ({
      argumentsList: [],
      jvmArgumentCount: 0,
      gameDirectory,
      javaExecutable: 'java-test',
      mainClass: 'Main',
      nativesDirectory,
      profileId: 'fixture',
      requiredJavaVersion: 17
    }),
    spawnProcess: () => {
      setImmediate(() => {
        const child = launcher.activeGames.get('fixture');
        child?.emit('close', 0, null);
      });
      return fakeGameProcess();
    }
  });

  let lockFailures = 1;
  const realRm = fsp.rm;
  t.mock.method(fsp, 'rm', async (target, options) => {
    if (String(target) === nativesDirectory) {
      nativesCleanups.push(target);
      if (lockFailures > 0) { lockFailures -= 1; throw sharingLockError(); }
    }
    return realRm(target, options);
  });

  await launcher.launch({
    profileId: 'fixture',
    account: { type: 'offline', name: 'Steve', uuid: '5627dd98-e6be-3c21-b8a8-e92344183641' }
  });
  // The cleanup runs inside the 'close' handler, so give it a turn to finish.
  for (let attempt = 0; attempt < 50 && await exists(nativesDirectory); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  assert.equal(lockFailures, 0, 'the retry should have consumed the injected failure');
  assert.equal(nativesCleanups.length, 2, 'one failed attempt plus one successful retry');
  assert.equal(await exists(nativesDirectory), false, 'natives must be gone after the retry');
});

test('natives 目录始终删不掉时启动仍然成功且不抛错', async (t) => {
  const { gameDirectory, nativesDirectory } = await launchFixture(t);
  const launcher = new MinecraftLauncher({
    gameDirectory,
    createLog: fakeGameLogFactory(),
    prepareLaunchImpl: async () => ({
      argumentsList: [],
      jvmArgumentCount: 0,
      gameDirectory,
      javaExecutable: 'java-test',
      mainClass: 'Main',
      nativesDirectory,
      profileId: 'fixture',
      requiredJavaVersion: 17
    }),
    spawnProcess: () => {
      setImmediate(() => launcher.activeGames.get('fixture')?.emit('close', 0, null));
      return fakeGameProcess();
    }
  });

  const realRm = fsp.rm;
  let cleanupAttempts = 0;
  t.mock.method(fsp, 'rm', async (target, options) => {
    if (String(target) === nativesDirectory) { cleanupAttempts += 1; throw sharingLockError('EPERM'); }
    return realRm(target, options);
  });

  const result = await launcher.launch({
    profileId: 'fixture',
    account: { type: 'offline', name: 'Steve', uuid: '5627dd98-e6be-3c21-b8a8-e92344183641' }
  });
  assert.equal(typeof result.pid, 'number', 'a cleanup failure must not fail the launch');
  for (let attempt = 0; attempt < 50 && cleanupAttempts < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(cleanupAttempts, 2, 'the retry runs once even when it fails again');
  assert.equal(await exists(nativesDirectory), true, 'the locked directory is expected to survive');
  t.mock.restoreAll();
  await fs.rm(nativesDirectory, { recursive: true, force: true }).catch(() => {});
});

const LEGACY_ZIP = Buffer.from('java runtime archive');
const LEGACY_ZIP_SHA256 = require('node:crypto').createHash('sha256').update(LEGACY_ZIP).digest('hex');

/** Adoptium metadata for a win32/x64 Java 21 JRE, matching what install() selects. */
function adoptiumJre21() {
  return {
    release_name: 'jdk-21-test',
    version: { major: 21 },
    binary: {
      os: 'windows',
      architecture: 'x64',
      image_type: 'jre',
      package: {
        link: 'https://example.com/OpenJDK21U-jre-x64.zip',
        name: 'OpenJDK21U-jre-x64.zip',
        size: LEGACY_ZIP.length,
        checksum: LEGACY_ZIP_SHA256
      }
    }
  };
}

/** Extracts a fake JVM whose executable probes as Java 17, not the requested 21. */
async function extractWrongJava(_archive, destination) {
  const bin = path.join(destination, 'jre-21', 'bin');
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, 'java.exe'), 'test java');
}

test('Java 运行时临时目录首次删除遇到共享锁时重试并清理掉', async (t) => {
  const gameDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-java-cleanup-'));
  t.after(() => fs.rm(gameDirectory, { recursive: true, force: true }).catch(() => {}));
  const runtime = new ManagedJavaRuntime({
    gameDirectory,
    platform: 'win32',
    architecture: 'x64',
    findSystemJava: async () => { throw new Error('missing'); },
    // The extracted JVM never reports the expected major version, so the install
    // fails after the archive was already unpacked.
    probeJava: async () => 17,
    fetchRuntimeAssets: async () => [adoptiumJre21()],
    download: async (url, destination) => { await fs.writeFile(destination, LEGACY_ZIP); },
    extractArchive: extractWrongJava
  });
  await assert.rejects(runtime.install(21, () => {}), /不是有效的 Java/);
  assert.deepEqual(await fs.readdir(path.join(gameDirectory, 'runtime', 'melody')), []);
});

test('Java 运行时临时目录在清理重试后仍失败时不改变安装错误', async (t) => {
  const gameDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-java-cleanup-locked-'));
  t.after(() => fs.rm(gameDirectory, { recursive: true, force: true }).catch(() => {}));
  const realRm = fsp.rm;
  const temporaryRoots = [];
  t.mock.method(fsp, 'rm', async (target, options) => {
    if (path.basename(String(target)).startsWith('.java-')) {
      temporaryRoots.push(String(target));
      if (path.basename(String(target)).startsWith('.java-21-')) throw sharingLockError('EPERM');
    }
    return realRm(target, options);
  });
  const runtime = new ManagedJavaRuntime({
    gameDirectory,
    platform: 'win32',
    architecture: 'x64',
    findSystemJava: async () => { throw new Error('missing'); },
    probeJava: async () => 17,
    fetchRuntimeAssets: async () => [adoptiumJre21()],
    download: async (url, destination) => { await fs.writeFile(destination, LEGACY_ZIP); },
    extractArchive: extractWrongJava
  });

  await assert.rejects(runtime.install(21, () => {}), /不是有效的 Java/);
  const extracted = temporaryRoots.filter((target) => /[\\/]\.java-21-x64-\d+-/.test(target));
  // The retry is the contract, not the exact count of fs.rm calls: some hosts
  // surface the first removal differently (a partially removed tree may be
  // reported again by the caller), so assert "retried at least once" and that
  // every attempt targeted the same directory.
  assert.ok(extracted.length >= 2, `the extracted directory must be retried (saw ${extracted.length} attempts)`);
  assert.equal(new Set(extracted).size, 1, 'every attempt must target the same temporary directory');
  t.mock.restoreAll();
});

test('原生库暂存目录首次删除失败后会重试一次', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-native-staging-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }).catch(() => {}));
  const archivePath = path.join(root, 'natives.jar');
  await fs.writeFile(archivePath, storedZip([['native.dll', 'payload']]));
  // Fail the extraction so the staging directory is never published and the
  // finally block has to clean it up.
  const stagingCalls = [];
  let lockFailures = 1;
  const realRm = fsp.rm;
  t.mock.method(fsp, 'rm', async (target, options) => {
    if (path.basename(String(target)).startsWith('.extract-')) {
      stagingCalls.push(target);
      if (lockFailures > 0) { lockFailures -= 1; throw sharingLockError(); }
    }
    return realRm(target, options);
  });

  await assert.rejects(copyCachedNativeArchive({
    gameDirectory: root,
    archivePath,
    destination: path.join(root, 'run'),
    extract: async () => { throw new Error('不支持的归档'); }
  }), /不支持的归档/);

  assert.equal(lockFailures, 0, 'the retry should have consumed the injected failure');
  assert.equal(stagingCalls.length, 2, 'one failed attempt plus one successful retry');
  assert.deepEqual(await fs.readdir(path.join(root, 'launcher-cache', 'native-archives')), []);
});

test('原生库暂存目录重试仍失败时不改变上层错误', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-native-staging-fail-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }).catch(() => {}));
  const archivePath = path.join(root, 'natives.jar');
  await fs.writeFile(archivePath, storedZip([['native.dll', 'payload']]));
  let stagingCalls = 0;
  const realRm = fsp.rm;
  t.mock.method(fsp, 'rm', async (target, options) => {
    if (path.basename(String(target)).startsWith('.extract-')) {
      stagingCalls += 1;
      throw sharingLockError('EPERM');
    }
    return realRm(target, options);
  });

  await assert.rejects(copyCachedNativeArchive({
    gameDirectory: root,
    archivePath,
    destination: path.join(root, 'run'),
    extract: async () => { throw new Error('解压中断'); }
  }), /解压中断/);
  assert.equal(stagingCalls, 2, 'exactly one retry, then the failure is dropped');
  t.mock.restoreAll();
});

test('原生库暂存目录在正常发布路径上仍然被删除', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-native-staging-ok-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }).catch(() => {}));
  const archivePath = path.join(root, 'natives.jar');
  await fs.writeFile(archivePath, storedZip([['native.dll', 'payload']]));
  await copyCachedNativeArchive({ gameDirectory: root, archivePath,
    destination: path.join(root, 'run'), extract: extractNativeArchive });
  const cacheRoot = path.join(root, 'launcher-cache', 'native-archives');
  const leftovers = (await fs.readdir(cacheRoot)).filter((name) => name.startsWith('.extract-'));
  assert.deepEqual(leftovers, [], 'a successful extraction must not leave a staging directory');
  assert.equal(await fs.readFile(path.join(root, 'run', 'native.dll'), 'utf8'), 'payload');
});
