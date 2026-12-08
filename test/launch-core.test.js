const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { copyCachedNativeArchive } = require('../src/main/minecraft/native-cache');
const { javaUuidHashCode, offlineUuid, offlineUuidForSkinModel } = require('../src/main/accounts/account-store');
const {
  expandArgumentEntries,
  extractNativeArchive,
  extractTarGz,
  launchVariables,
  mergeMetadata,
  prepareLaunch,
  readVersionMetadata,
  rulesAllow,
  splitLegacyArguments
} = require('../src/main/minecraft/launch-core');

test('launch variables accept known account types and reject unknown account data', () => {
  const options = {
    account: {
      type: 'microsoft', name: 'Player_01', uuid: '01234567-89ab-cdef-0123-456789abcdef',
      accessToken: 'minecraft-access', xuid: 'xuid', clientId: 'client-id'
    },
    gameDirectory: path.resolve('fixture'), metadata: { clientJarId: 'base' }
  };
  const variables = launchVariables(options);
  assert.equal(variables.auth_access_token, 'minecraft-access');
  assert.equal(variables.user_type, 'msa');
  assert.equal(variables.auth_xuid, 'xuid');
  assert.equal(variables.clientid, 'client-id');
  assert.throws(() => launchVariables({
    ...options,
    account: { ...options.account, type: 'unknown' }
  }), /可用的游戏账户/);
});

function defaultSkinForLaunch(metadata, skinModel, expandedDefaults) {
  const variables = launchVariables({
    account: { type: 'offline', name: 'Player_01', uuid: offlineUuid('Player_01'), skinModel },
    gameDirectory: path.resolve('fixture'), metadata
  });
  const hash = javaUuidHashCode(variables.auth_uuid);
  if (!expandedDefaults) return (hash & 1) === 0 ? 'wide/steve' : 'slim/alex';
  // Minecraft DefaultPlayerSkin.DEFAULT_SKINS, selected with Math.floorMod(hash, 18).
  const names = ['alex', 'ari', 'efe', 'kai', 'makena', 'noor', 'steve', 'sunny', 'zuri'];
  const skins = ['slim', 'wide'].flatMap((model) => names.map((name) => `${model}/${name}`));
  return skins[((hash % skins.length) + skins.length) % skins.length];
}

test('offline skins select Steve and Alex in legacy and expanded client skin tables', () => {
  for (const [clientJarId, expandedDefaults] of [
    ['1.19.2', false], ['1.19.3', true], ['1.19.3-pre1', true],
    ['22w44a', false], ['22w45a', true], ['26.3', true]
  ]) {
    const metadata = { clientJarId };
    assert.equal(defaultSkinForLaunch(metadata, 'steve', expandedDefaults), 'wide/steve', clientJarId);
    assert.equal(defaultSkinForLaunch(metadata, 'alex', expandedDefaults), 'slim/alex', clientJarId);
  }
});

test('loader profiles use the inherited client version and release date for offline skins', async (t) => {
  const gameDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'launcher-skin-metadata-'));
  t.after(() => fs.rm(gameDirectory, { recursive: true, force: true }));
  for (const [clientJarId, releaseTime, expandedDefaults] of [
    ['1.19.2', '2022-08-05T00:00:00Z', false],
    ['1.19.3', '2022-12-07T00:00:00Z', true],
    ['custom-legacy', '2022-11-08T00:00:00Z', false],
    ['custom-modern', '2022-11-09T00:00:00Z', true]
  ]) {
    await writeVersion(gameDirectory, clientJarId, { releaseTime });
    await writeVersion(gameDirectory, `loader-${clientJarId}`, {
      inheritsFrom: clientJarId, releaseTime: '2026-10-30T00:00:00Z'
    });
    const metadata = await readVersionMetadata(gameDirectory, `loader-${clientJarId}`);
    assert.equal(metadata.clientJarId, clientJarId);
    assert.equal(metadata.clientReleaseTime, releaseTime);
    assert.equal(defaultSkinForLaunch(metadata, 'steve', expandedDefaults), 'wide/steve', clientJarId);
    assert.equal(defaultSkinForLaunch(metadata, 'alex', expandedDefaults), 'slim/alex', clientJarId);
  }
});

test('legacy loader arguments replace inherited arguments while modern arrays merge', () => {
  const parent = { minecraftArguments: '--username Player --version base', arguments: { game: ['parent'], jvm: [] }, libraries: [] };
  const child = { minecraftArguments: '--username Player --version forge --tweakClass Forge', arguments: { game: ['child'] } };
  const merged = mergeMetadata(parent, child);
  assert.equal(splitLegacyArguments(merged.minecraftArguments).filter((arg) => arg === '--username').length, 1);
  assert.equal(merged.minecraftArguments, child.minecraftArguments);
  assert.deepEqual(merged.arguments.game, ['parent', 'child']);
  assert.equal(mergeMetadata(parent, {}).minecraftArguments, parent.minecraftArguments);
});

test('legacy argument parsing preserves Windows paths, Chinese text and empty quoted values', () => {
  assert.deepEqual(splitLegacyArguments(String.raw`--gameDir "C:\游戏目录\Minecraft 1.12" --assetsDir C:\资源 --empty "" --name 'Player One'`),
    ['--gameDir', String.raw`C:\游戏目录\Minecraft 1.12`, '--assetsDir', String.raw`C:\资源`, '--empty', '', '--name', 'Player One']);
  assert.deepEqual(splitLegacyArguments(String.raw`--label "a\"b"`), ['--label', 'a"b']);
  assert.throws(() => splitLegacyArguments('--gameDir "unfinished'), /引号未闭合/);
});

test('launch rejects incompatible native architecture before extraction and caps a 32-bit Java heap', async (t) => {
  const gameDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-java-bits-'));
  t.after(() => fs.rm(gameDirectory, { recursive: true, force: true }));
  await writeVersion(gameDirectory, '中文 测试', { mainClass: 'Main', libraries: [] });
  await writeFile(path.join(gameDirectory, 'versions', '中文 测试', '中文 测试.jar'));
  const options = { gameDirectory, profileId: '中文 测试', memoryMb: 8192,
    account: { type: 'offline', name: 'Steve', uuid: offlineUuid('Steve') },
    findJava: async () => 'java-fixture' };
  await assert.rejects(prepareLaunch({ ...options,
    inspectJava: async () => ({ architecture: process.arch === 'x64' ? 'arm64' : 'x64', bits: 64 }) }),
  { code: 'JAVA_ARCHITECTURE_MISMATCH', phase: 'java' });
  const prepared = await prepareLaunch({ ...options, inspectJava: async () => ({ architecture: process.arch, bits: 32 }) });
  assert.ok(prepared.argumentsList.includes('-Xmx1536M'));
  assert.ok(!prepared.argumentsList.includes('-Xmx8192M'));
});

test('native archives are cached, verified and copied separately for concurrent games', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-native-cache-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const archivePath = path.join(root, 'natives.jar');
  await fs.writeFile(archivePath, storedZip([['native.dll', 'original DLL'], ['META-INF/info', 'excluded']]));
  let extractions = 0;
  const extract = async (...args) => { extractions += 1; await extractNativeArchive(...args); };
  const run = (name) => copyCachedNativeArchive({ gameDirectory: root, archivePath,
    destination: path.join(root, name), excludes: ['META-INF/'], extract });
  await Promise.all([run('first'), run('second')]);
  assert.equal(extractions, 1);
  assert.equal(await fs.readFile(path.join(root, 'first', 'native.dll'), 'utf8'), 'original DLL');
  await fs.rm(path.join(root, 'first'), { recursive: true });
  await run('third');
  assert.equal(extractions, 1);
  assert.equal(await fs.readFile(path.join(root, 'second', 'native.dll'), 'utf8'), 'original DLL');
  await assert.rejects(fs.access(path.join(root, 'third', 'META-INF', 'info')));
  await assert.rejects(fs.access(path.join(root, 'third', '.complete.json')));
  const cacheRoot = path.join(root, 'launcher-cache', 'native-archives');
  const indexPath = (await fs.readdir(cacheRoot)).find((name) => name.endsWith('.json'));
  const index = JSON.parse(await fs.readFile(path.join(cacheRoot, indexPath), 'utf8'));
  await fs.writeFile(path.join(cacheRoot, index.directory, 'native.dll'), 'tampered DLL');
  await run('repaired');
  assert.equal(extractions, 2);
  assert.equal(await fs.readFile(path.join(root, 'repaired', 'native.dll'), 'utf8'), 'original DLL');
  await fs.writeFile(archivePath, storedZip([['native.dll', 'modified DLL']]));
  await run('updated');
  assert.equal(extractions, 3);
  assert.equal(await fs.readFile(path.join(root, 'updated', 'native.dll'), 'utf8'), 'modified DLL');
});

test('failed or changing native archives never become reusable cache entries', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-native-failure-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const archivePath = path.join(root, 'native.jar');
  await fs.writeFile(archivePath, storedZip([['native.dll', 'one']]));
  const options = { gameDirectory: root, archivePath, destination: path.join(root, 'run') };
  await assert.rejects(copyCachedNativeArchive({ ...options,
    extract: async () => { throw new Error('Extraction interrupted'); } }), /interrupted/);
  assert.deepEqual(await fs.readdir(path.join(root, 'launcher-cache', 'native-archives')), []);
  await assert.rejects(copyCachedNativeArchive({ ...options, extract: async (...args) => {
    await extractNativeArchive(...args);
    await fs.writeFile(archivePath, storedZip([['native.dll', 'two']]));
  } }), /发生变化/);
  assert.deepEqual(await fs.readdir(path.join(root, 'launcher-cache', 'native-archives')), []);
  await copyCachedNativeArchive({ ...options, extract: extractNativeArchive });
  assert.equal(await fs.readFile(path.join(root, 'run', 'native.dll'), 'utf8'), 'two');
});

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

function tarArchive(entries) {
  const parts = [];
  for (const { name, content = '', type = '0', mode = 0o755, link = '', prefix = '' } of entries) {
    const data = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8);
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12);
    header.fill(32, 148, 156);
    header.write(type, 156, 1);
    header.write(link, 157, 100);
    header.write('ustar\0', 257, 6);
    header.write('00', 263, 2);
    header.write(prefix, 345, 155);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8);
    parts.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  return zlib.gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

function paxRecord(key, value) {
  const suffix = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(suffix) + 1;
  while (String(length).length + Buffer.byteLength(suffix) !== length) {
    length = String(length).length + Buffer.byteLength(suffix);
  }
  return `${length}${suffix}`;
}

async function writeFile(filePath, content = 'fixture') {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
}

async function writeVersion(gameDirectory, id, metadata) {
  await writeFile(
    path.join(gameDirectory, 'versions', id, `${id}.json`),
    JSON.stringify({ id, ...metadata })
  );
}

test('启动参数规则支持功能开关和值数组', () => {
  const entries = [
    'always',
    { rules: [{ action: 'allow', features: { is_demo_user: true } }], value: '--demo' },
    {
      rules: [{ action: 'allow', features: { has_custom_resolution: false } }],
      value: ['--width', '${resolution_width}']
    }
  ];
  assert.deepEqual(expandArgumentEntries(entries), ['always', '--width', '${resolution_width}']);
  assert.equal(rulesAllow([{ action: 'disallow' }]), false);
});

test('旧版参数可以保留引号内空格', () => {
  assert.deepEqual(
    splitLegacyArguments('--username Steve --title "My World" --token \'hello world\''),
    ['--username', 'Steve', '--title', 'My World', '--token', 'hello world']
  );
});

test('原生库解压会应用排除项并阻止目录穿越', async (t) => {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'launcher-native-test-'));
  t.after(() => fs.rm(temporaryRoot, { recursive: true, force: true }));
  const archivePath = path.join(temporaryRoot, 'natives.jar');
  const destination = path.join(temporaryRoot, 'output');
  await fs.writeFile(archivePath, storedZip([
    ['META-INF/MANIFEST.MF', 'ignored'],
    ['bin/test.dll', 'native-content']
  ]));
  await extractNativeArchive(archivePath, destination, ['META-INF/']);
  assert.equal(await fs.readFile(path.join(destination, 'bin/test.dll'), 'utf8'), 'native-content');
  await assert.rejects(
    fs.access(path.join(destination, 'META-INF/MANIFEST.MF')),
    (error) => error.code === 'ENOENT'
  );

  const unsafeArchive = path.join(temporaryRoot, 'unsafe.jar');
  await fs.writeFile(unsafeArchive, storedZip([['../escape.dll', 'bad']]));
  await assert.rejects(extractNativeArchive(unsafeArchive, destination), /不安全/);
});

test('继承配置会合并参数并让子版本覆盖同名依赖', async (t) => {
  const gameDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'launcher-metadata-test-'));
  t.after(() => fs.rm(gameDirectory, { recursive: true, force: true }));
  await writeVersion(gameDirectory, '1.20.1', {
    mainClass: 'net.minecraft.client.main.Main',
    libraries: [{ name: 'example:shared:1.0' }],
    arguments: { game: ['--parent'], jvm: ['-Dparent=true'] }
  });
  await writeVersion(gameDirectory, 'fabric-test', {
    inheritsFrom: '1.20.1',
    mainClass: 'net.fabricmc.loader.impl.launch.knot.KnotClient',
    libraries: [
      { name: 'example:shared:2.0' },
      { name: 'example:loader:1.0' }
    ],
    arguments: { game: ['--child'], jvm: ['-Dchild=true'] }
  });

  const metadata = await readVersionMetadata(gameDirectory, 'fabric-test');
  assert.equal(metadata.clientJarId, '1.20.1');
  assert.equal(metadata.mainClass, 'net.fabricmc.loader.impl.launch.knot.KnotClient');
  assert.deepEqual(metadata.arguments.game, ['--parent', '--child']);
  assert.deepEqual(metadata.libraries.map((library) => library.name), [
    'example:shared:2.0',
    'example:loader:1.0'
  ]);
});

test('完整启动参数包含内存、继承类路径与离线账户信息', async (t) => {
  const gameDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'launcher-prepare-test-'));
  t.after(() => fs.rm(gameDirectory, { recursive: true, force: true }));
  await writeVersion(gameDirectory, '1.20.1', {
    type: 'release',
    mainClass: 'net.minecraft.client.main.Main',
    javaVersion: { majorVersion: 17 },
    assetIndex: { id: '5' },
    libraries: [{
      name: 'example:shared:1.0',
      downloads: { artifact: { path: 'example/shared/1.0/shared-1.0.jar' } }
    }],
    arguments: {
      jvm: ['-Djava.library.path=${natives_directory}', '-cp', '${classpath}'],
      game: [
        '--username', '${auth_player_name}',
        '--uuid', '${auth_uuid}',
        '--accessToken', '${auth_access_token}'
      ]
    }
  });
  await writeVersion(gameDirectory, 'fabric-test', {
    inheritsFrom: '1.20.1',
    mainClass: 'net.fabricmc.loader.impl.launch.knot.KnotClient',
    libraries: [{
      name: 'example:loader:1.0',
      downloads: { artifact: { path: 'example/loader/1.0/loader-1.0.jar' } }
    }],
    arguments: { game: ['--version', '${version_name}'] }
  });
  await writeFile(path.join(gameDirectory, 'libraries/example/shared/1.0/shared-1.0.jar'));
  await writeFile(path.join(gameDirectory, 'libraries/example/loader/1.0/loader-1.0.jar'));
  await writeFile(path.join(gameDirectory, 'versions/1.20.1/1.20.1.jar'));
  await writeFile(path.join(gameDirectory, 'assets/indexes/5.json'), JSON.stringify({ objects: {} }));

  const configuredJavaPath = path.resolve(gameDirectory, 'custom-java', 'bin', 'java.exe');
  let requestedJavaPath;
  let requestedJavaVersion;
  const prepared = await prepareLaunch({
    gameDirectory,
    profileId: 'fabric-test',
    account: {
      type: 'offline',
      name: 'Steve',
      uuid: '5627dd98-e6be-3c21-b8a8-e92344183641',
      skinModel: 'alex'
    },
    memoryMb: 6144,
    javaPath: configuredJavaPath,
    findJava: async (explicitPath, majorVersion) => {
      requestedJavaPath = explicitPath;
      requestedJavaVersion = majorVersion;
      return 'java-test';
    }
  });

  assert.equal(requestedJavaPath, configuredJavaPath);
  assert.equal(requestedJavaVersion, 17);
  assert.equal(prepared.javaExecutable, 'java-test');
  assert.equal(prepared.mainClass, 'net.fabricmc.loader.impl.launch.knot.KnotClient');
  assert.ok(prepared.argumentsList.includes('-Xmx6144M'));
  assert.ok(prepared.argumentsList.includes('Steve'));
  assert.ok(prepared.argumentsList.includes(
    offlineUuidForSkinModel('5627dd98-e6be-3c21-b8a8-e92344183641', 'alex', true).replaceAll('-', '')
  ));
  assert.ok(prepared.argumentsList.includes('fabric-test'));
  const classpath = prepared.argumentsList[prepared.argumentsList.indexOf('-cp') + 1];
  assert.ok(classpath.includes('shared-1.0.jar'));
  assert.ok(classpath.includes('loader-1.0.jar'));
  assert.ok(classpath.includes(path.join('versions', '1.20.1', '1.20.1.jar')));

  const injectorPath = path.join(gameDirectory, 'launcher-cache', 'authlib-injector.jar');
  await writeFile(injectorPath);
  const yggdrasilPrepared = await prepareLaunch({
    gameDirectory,
    profileId: 'fabric-test',
    account: {
      type: 'yggdrasil',
      name: 'Player_01',
      uuid: '01234567-89ab-cdef-0123-456789abcdef',
      accessToken: 'little-access-token',
      clientToken: 'little-client-token'
    },
    authlibInjector: { path: injectorPath, server: 'littleskin.cn' },
    findJava: async () => 'java-test'
  });
  assert.ok(yggdrasilPrepared.argumentsList.includes(
    `-javaagent:${injectorPath}=littleskin.cn`
  ));
  assert.ok(yggdrasilPrepared.argumentsList.includes('little-access-token'));
});

test('NeoForge bootstrap 忽略继承的客户端 JAR 并保留游戏版本名称', async (t) => {
  const gameDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'launcher-neoforge-arguments-test-'));
  t.after(() => fs.rm(gameDirectory, { recursive: true, force: true }));
  const profileId = 'neoforge-21.1.268';
  const clientId = '1.21.1';
  const clientJar = path.join(gameDirectory, 'versions', clientId, `${clientId}.jar`);
  await writeVersion(gameDirectory, clientId, {
    mainClass: 'net.minecraft.client.main.Main',
    arguments: { jvm: ['-cp', '${classpath}'], game: ['--version', '${version_name}'] }
  });
  await writeVersion(gameDirectory, profileId, {
    inheritsFrom: clientId,
    mainClass: 'cpw.mods.bootstraplauncher.BootstrapLauncher',
    arguments: { jvm: ['-DignoreList=client-extra,${version_name}.jar'] }
  });
  await writeFile(clientJar);

  const { argumentsList } = await prepareLaunch({
    gameDirectory,
    profileId,
    account: { type: 'offline', name: 'Steve', uuid: offlineUuid('Steve') },
    findJava: async () => 'java-test',
    verifyFiles: async () => ({ complete: true })
  });

  assert.equal(argumentsList.find((argument) => argument.startsWith('-DignoreList=')),
    `-DignoreList=client-extra,${clientId}.jar`);
  assert.ok(argumentsList[argumentsList.indexOf('-cp') + 1].split(path.delimiter).includes(clientJar));
  assert.equal(argumentsList[argumentsList.indexOf('--version') + 1], profileId);
});

test('TAR Java extraction preserves executable modes, directories and empty files', async (t) => {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'launcher-tar-test-'));
  t.after(() => fs.rm(temporaryRoot, { recursive: true, force: true }));
  const archivePath = path.join(temporaryRoot, 'java.tar.gz');
  await fs.writeFile(archivePath, tarArchive([
    { name: 'jre/bin/', type: '5' },
    { name: 'java', prefix: 'jre/bin', mode: 0o755, content: '#!/bin/sh\nexit 0\n' },
    { name: 'jre/lib/empty', mode: 0o644 }
  ]));
  const chmodCalls = [];
  const originalChmod = fs.chmod;
  fs.chmod = async (target, mode) => {
    chmodCalls.push({ target, mode });
    return originalChmod(target, mode);
  };
  try {
    const destination = path.join(temporaryRoot, 'out');
    await extractTarGz(archivePath, destination);
    const executable = path.join(destination, 'jre', 'bin', 'java');
    assert.equal(await fs.readFile(executable, 'utf8'), '#!/bin/sh\nexit 0\n');
    assert.equal((await fs.stat(path.join(destination, 'jre', 'lib', 'empty'))).size, 0);
    assert.ok(chmodCalls.some((call) => call.target === executable && call.mode === 0o755));
    if (process.platform !== 'win32') {
      assert.equal((await fs.stat(executable)).mode & 0o777, 0o755);
      await fs.access(executable, require('node:fs').constants.X_OK);
    }
  } finally {
    fs.chmod = originalChmod;
  }
});

test('TAR extraction honors PAX and GNU extended filenames', async (t) => {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'launcher-tar-names-test-'));
  t.after(() => fs.rm(temporaryRoot, { recursive: true, force: true }));
  const archivePath = path.join(temporaryRoot, 'java.tar.gz');
  const paxName = `jre/${'p'.repeat(110)}/file`;
  const gnuName = `jre/${'g'.repeat(110)}/file`;
  await fs.writeFile(archivePath, tarArchive([
    { name: 'PaxHeader', type: 'x', content: paxRecord('path', paxName) },
    { name: 'placeholder', content: 'pax' },
    { name: '././@LongLink', type: 'L', content: `${gnuName}\0` },
    { name: 'placeholder', content: 'gnu' }
  ]));
  const destination = path.join(temporaryRoot, 'out');
  await extractTarGz(archivePath, destination);
  assert.equal(await fs.readFile(path.join(destination, paxName), 'utf8'), 'pax');
  assert.equal(await fs.readFile(path.join(destination, gnuName), 'utf8'), 'gnu');
});

test('TAR extraction rejects escaping paths, links and special files', async (t) => {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'launcher-tar-unsafe-test-'));
  t.after(() => fs.rm(temporaryRoot, { recursive: true, force: true }));
  for (const [index, entry] of [
    { name: '../escape', content: 'unsafe' },
    { name: 'link', type: '2', link: '../escape' },
    { name: 'device', type: '3' }
  ].entries()) {
    const archivePath = path.join(temporaryRoot, `${index}.tar.gz`);
    await fs.writeFile(archivePath, tarArchive([entry]));
    await assert.rejects(extractTarGz(archivePath, path.join(temporaryRoot, 'out')));
  }
  await assert.rejects(fs.access(path.join(temporaryRoot, 'escape')), { code: 'ENOENT' });
});

test('TAR extraction restores safe relative Java symlinks', {
  skip: process.platform === 'win32'
}, async (t) => {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'launcher-tar-links-test-'));
  t.after(() => fs.rm(temporaryRoot, { recursive: true, force: true }));
  const archivePath = path.join(temporaryRoot, 'java.tar.gz');
  await fs.writeFile(archivePath, tarArchive([
    { name: 'jre/bin/java', type: '2', link: '../lib/java' },
    { name: 'jre/lib/java', content: 'java executable' }
  ]));
  const destination = path.join(temporaryRoot, 'out');
  await extractTarGz(archivePath, destination);
  const executable = path.join(destination, 'jre', 'bin', 'java');
  assert.ok((await fs.lstat(executable)).isSymbolicLink());
  assert.equal(await fs.readFile(executable, 'utf8'), 'java executable');
});

test('旧版启动配置没有 Java 字段时使用托管 Java 8', async (t) => {
  const gameDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'launcher-legacy-java-test-'));
  t.after(() => fs.rm(gameDirectory, { recursive: true, force: true }));
  await writeVersion(gameDirectory, 'legacy-test', {
    mainClass: 'net.minecraft.client.main.Main',
    minecraftArguments: '--username ${auth_player_name}',
    libraries: []
  });
  await writeFile(path.join(gameDirectory, 'versions', 'legacy-test', 'legacy-test.jar'));
  let requestedJavaVersion;
  const prepared = await prepareLaunch({
    gameDirectory,
    profileId: 'legacy-test',
    account: { type: 'offline', name: 'Steve', uuid: '5627dd98-e6be-3c21-b8a8-e92344183641' },
    findJava: async (_explicitPath, majorVersion) => {
      requestedJavaVersion = majorVersion;
      return 'managed-java-8';
    }
  });
  assert.equal(requestedJavaVersion, 8);
  assert.equal(prepared.requiredJavaVersion, 8);
  assert.equal(prepared.javaExecutable, 'managed-java-8');
});
