const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { MinecraftLoaderManager, loaderArtifact, loaderProfileCandidates, neoForgeLoaderVersions,
  isNeoForgeUnsupportedGameVersion, LOADER_METADATA_TIMEOUT_MS } = require('../src/main/minecraft/loader-manager');
const { ensureLauncherProfiles, fetchTrustedInstallerChecksum } = require('../src/main/minecraft/installer-support');
const { ManagedJavaRuntime } = require('../src/main/minecraft/managed-java-runtime');
const { findJavaExecutable } = require('../src/main/minecraft/java-runtime');
const { MinecraftSourceManager } = require('../src/main/minecraft/source-manager');
const { writeInstallationMarker } = require('../src/main/minecraft/downloader');
const { zip } = require('./helpers/zip-fixture');

function mavenMetadata(versions) {
  return `<metadata><versioning><versions>${versions.map((version) => `<version>${version}</version>`).join('')}</versions></versioning></metadata>`;
}

for (const preference of ['auto', 'official']) {
  test(`loader metadata body remains covered by timeout (${preference})`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let bodyStarted;
    const started = new Promise((resolve) => { bodyStarted = resolve; });
    t.mock.method(globalThis, 'fetch', async (_url, { signal }) => ({
      ok: true,
      json: () => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        bodyStarted();
      })
    }));
    const manager = new MinecraftLoaderManager({ gameDirectory: 'unused', sourceManager: { downloadPreference: preference } });
    const pending = manager.fetchMetadata([{ url: 'https://example.test/metadata', source: { id: 'official' } }], (response) => response.json());
    const rejected = assert.rejects(pending);
    await started;
    t.mock.timers.tick(LOADER_METADATA_TIMEOUT_MS + 1);
    await rejected;
  });
}

test('loader version validation forwards cancellation to metadata fetching', async (t) => {
  const manager = new MinecraftLoaderManager({ gameDirectory: 'unused', sourceManager: new MinecraftSourceManager() });
  const controller = new AbortController();
  t.mock.method(manager, 'installedProfileIds', async () => new Set());
  t.mock.method(manager, 'fetchMetadata', async (_candidates, _parser, signal) => {
    assert.equal(signal, controller.signal);
    controller.abort();
    return { data: [{ loader: { version: '0.16.0', stable: true } }], source: { id: 'official' } };
  });
  await assert.rejects(manager.validateLoaderVersion('1.21.1', 'fabric', '0.16.0', controller.signal), { name: 'AbortError' });
  assert.equal(manager.cache.size, 0);
});

test('NeoForge lists the correct Maven series for Minecraft 1.20.2, 1.21 and newer version formats', async (t) => {
  const manager = new MinecraftLoaderManager({ gameDirectory: 'unused', sourceManager: new MinecraftSourceManager() });
  const artifactVersions = ['20.2.93', '20.2.85-beta', '20.3.1-beta', '21.0.167', '21.0.165-beta', '21.1.243', '26.2.0.1-beta'];
  t.mock.method(manager, 'installedProfileIds', async () => new Set());
  t.mock.method(manager, 'fetchMetadata', async (candidates, parser) => ({
    data: await parser(new Response(mavenMetadata(artifactVersions)), candidates[0]),
    source: candidates[0].source
  }));
  for (const [gameVersion, expected] of [
    ['1.20.2', ['20.2.93', '20.2.85-beta']],
    ['1.21', ['21.0.167', '21.0.165-beta']],
    ['1.21.0', ['21.0.167', '21.0.165-beta']],
    ['1.21.1', ['21.1.243']],
    ['26.2', ['26.2.0.1-beta']]
  ]) {
    const result = await manager.listLoaderVersions(gameVersion, 'neoforge');
    assert.deepEqual(result.versions.map((entry) => entry.version), expected, gameVersion);
  }
});

for (const [description, response] of [
  ['an empty response', ''],
  ['an HTML error page', '<html>temporary gateway error</html>'],
  ['malformed metadata', '<versions><version>20.2.93</version></versions>'],
  ['metadata missing the requested series', mavenMetadata(['21.1.243'])]
]) {
  test(`a fast NeoForge source returning ${description} cannot hide Minecraft 1.20.2 from another source`, async (t) => {
    const manager = new MinecraftLoaderManager({ gameDirectory: 'unused', sourceManager: new MinecraftSourceManager() });
    t.mock.method(manager, 'installedProfileIds', async () => new Set());
    let finishMirror, mirrorSignal, settled = false;
    t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
      if (!String(url).includes('bmclapi')) return new Response(response);
      mirrorSignal = signal;
      return new Promise((resolve) => { finishMirror = () => resolve(new Response(mavenMetadata(['20.2.93']))); });
    });
    const pending = manager.listLoaderVersions('1.20.2', 'neoforge').finally(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, 'the unusable fast response must not become an empty cached result');
    assert.equal(mirrorSignal.aborted, false, 'a usable fallback remains active');
    finishMirror();
    const result = await pending;
    assert.equal(result.source.id, 'bmclapi');
    assert.deepEqual(result.versions.map((entry) => entry.version), ['20.2.93']);
    assert.equal(manager.cache.get('neoforge:1.20.2').result.versions.length, 1);
  });
}

for (const preference of ['official', 'bmclapi']) {
  test(`NeoForge uses a healthy ${preference} catalog without requesting another source`, async (t) => {
    const sourceManager = new MinecraftSourceManager();
    sourceManager.setDownloadPreference(preference);
    const manager = new MinecraftLoaderManager({ gameDirectory: 'unused', sourceManager });
    t.mock.method(manager, 'installedProfileIds', async () => new Set());
    const requested = [];
    t.mock.method(globalThis, 'fetch', async (url) => {
      requested.push(String(url));
      return new Response(mavenMetadata(['20.2.93']));
    });
    const result = await manager.listLoaderVersions('1.20.2', 'neoforge');
    assert.equal(result.source.id, preference);
    assert.equal(requested.length, 1);
    assert.equal(new URL(requested[0]).hostname, preference === 'official' ? 'maven.neoforged.net' : 'bmclapi2.bangbang93.com');
  });

  test(`NeoForge preserves ${preference} preference and falls back when its metadata lacks the requested series`, async (t) => {
    const sourceManager = new MinecraftSourceManager();
    sourceManager.setDownloadPreference(preference);
    const manager = new MinecraftLoaderManager({ gameDirectory: 'unused', sourceManager });
    t.mock.method(manager, 'installedProfileIds', async () => new Set());
    const requested = [];
    t.mock.method(globalThis, 'fetch', async (url) => {
      requested.push(String(url));
      return new Response(mavenMetadata(requested.length === 1 ? ['21.1.243'] : ['20.2.93']));
    });
    const result = await manager.listLoaderVersions('1.20.2', 'neoforge');
    assert.equal(requested.length, 2);
    assert.equal(new URL(requested[0]).hostname, preference === 'official' ? 'maven.neoforged.net' : 'bmclapi2.bangbang93.com');
    assert.ok(requested.every((url) => url.endsWith('/net/neoforged/neoforge/maven-metadata.xml')));
    assert.equal(result.source.id, preference === 'official' ? 'bmclapi' : 'official');
    assert.deepEqual(result.versions.map((entry) => entry.version), ['20.2.93']);
  });
}

test('NeoForge returns an empty catalog only when every source has valid metadata without the requested series', async (t) => {
  const manager = new MinecraftLoaderManager({ gameDirectory: 'unused', sourceManager: new MinecraftSourceManager() });
  t.mock.method(manager, 'installedProfileIds', async () => new Set());
  const requested = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requested.push(String(url));
    return new Response(mavenMetadata(['20.2.93', '21.1.243']));
  });
  const result = await manager.listLoaderVersions('1.20.3', 'neoforge');
  assert.deepEqual(result.versions, []);
  assert.equal(result.source.id, 'official');
  assert.equal(requested.length, 2);
  assert.deepEqual((await manager.listLoaderVersions('1.20.3', 'neoforge')).versions, []);
  assert.equal(requested.length, 2, 'an agreed unsupported result can be reused');
});

for (const response of ['<html>temporary gateway error</html>', mavenMetadata(['21.1.243'])]) {
  test(`an unavailable NeoForge fallback cannot turn ${response.startsWith('<html>') ? 'invalid metadata' : 'a missing series'} into cached unsupported state`, async (t) => {
    const manager = new MinecraftLoaderManager({ gameDirectory: 'unused', sourceManager: new MinecraftSourceManager() });
    t.mock.method(manager, 'installedProfileIds', async () => new Set());
    t.mock.method(globalThis, 'fetch', async (url) => {
      if (String(url).includes('bmclapi')) throw new TypeError('fetch failed');
      return new Response(response);
    });
    await assert.rejects(manager.listLoaderVersions('1.20.2', 'neoforge'), /加载器版本获取失败/);
    assert.equal(manager.cache.size, 0);
  });
}

test('cancelling NeoForge metadata fallback does not return or cache an unsupported catalog', async (t) => {
  const manager = new MinecraftLoaderManager({ gameDirectory: 'unused', sourceManager: new MinecraftSourceManager() });
  const controller = new AbortController();
  t.mock.method(manager, 'installedProfileIds', async () => new Set());
  let mirrorStarted;
  const started = new Promise((resolve) => { mirrorStarted = resolve; });
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    if (!String(url).includes('bmclapi')) return new Response(mavenMetadata(['21.1.243']));
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      mirrorStarted();
    });
  });
  const pending = manager.listLoaderVersions('1.20.2', 'neoforge', { signal: controller.signal });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await started;
  controller.abort();
  await rejected;
  assert.equal(manager.cache.size, 0);
});

async function writeJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(value));
}

async function installerFixture(t, {
  loaderType = 'forge',
  downloadPreference = 'official',
  javaVersion = 21,
  systemVersions = new Map(),
  managed = false,
  gameVersion: requestedGameVersion,
  loaderVersion: requestedLoaderVersion,
  installerProfile = { libraries: [] },
  installerVersion
} = {}) {
  const gameDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-loader-java-test-'));
  t.after(() => fs.rm(gameDirectory, { recursive: true, force: true }));
  const gameVersion = requestedGameVersion ?? (javaVersion === 8 ? '1.16.5' : '1.21.1');
  const loaderVersion = requestedLoaderVersion ?? (loaderType === 'forge'
    ? javaVersion === 8 ? '36.2.39' : '52.1.16'
    : '21.1.243');
  const profileId = loaderProfileCandidates(loaderType, gameVersion, loaderVersion)[0];
  const runtimeDownloads = [];
  const javaRuntime = new ManagedJavaRuntime({
    gameDirectory,
    findSystemJava: (explicitPath, requiredVersion) => findJavaExecutable(
      explicitPath,
      requiredVersion,
      async (candidate) => systemVersions.get(candidate),
      async (candidate) => [candidate, ...systemVersions.keys()]
    ),
    probeJava: async (candidate) => candidate === managedExecutable ? javaVersion : undefined,
    fetchRuntimeAssets: async (...args) => {
      runtimeDownloads.push(args);
      throw new Error('Unexpected runtime download');
    }
  });
  const managedExecutable = path.join(javaRuntime.runtimeRoot(javaVersion), 'bin', 'java.exe');
  if (managed) {
    await writeJson(path.join(javaRuntime.runtimeRoot(javaVersion), '.melody-runtime.json'), {
      schemaVersion: 1,
      majorVersion: javaVersion,
      executable: 'bin/java.exe'
    });
    await fs.mkdir(path.dirname(managedExecutable), { recursive: true });
    await fs.writeFile(managedExecutable, 'fixture managed runtime');
  }
  const installerContents = zip([
    ['install_profile.json', JSON.stringify(installerProfile)],
    ...(installerVersion ? [['version.json', JSON.stringify(installerVersion)]] : [])
  ]);
  const fetchRequests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    fetchRequests.push(String(url));
    if (String(url).endsWith('.sha256')) return new Response(crypto.createHash('sha256').update(installerContents).digest('hex'));
    if (String(url).endsWith('.sha1')) return new Response(crypto.createHash('sha1').update(installerContents).digest('hex'));
    return new Response(installerContents);
  });
  const installerExecutables = [];
  const sourceManager = new MinecraftSourceManager();
  sourceManager.setDownloadPreference(downloadPreference);
  const manager = new MinecraftLoaderManager({
    gameDirectory,
    sourceManager,
    javaRuntime,
    downloader: {
      installVersion: async () => {
        const destination = path.join(gameDirectory, 'versions', gameVersion, `${gameVersion}.json`);
        await writeJson(destination, {
          id: gameVersion,
          ...(javaVersion === 8 ? {} : { javaVersion: { majorVersion: javaVersion } })
        });
        await writeInstallationMarker(gameDirectory, gameVersion, [{ destination }]);
        return { source: 'official' };
      }
    },
    runInstaller: async ({ javaExecutable }) => {
      // Forge Installer 2.2 refuses a fresh directory without either official
      // launcher profile file. Preserve this upstream contract in the fixture.
      assert.deepEqual(JSON.parse(await fs.readFile(path.join(gameDirectory, 'launcher_profiles.json'), 'utf8')).profiles, {});
      installerExecutables.push(javaExecutable);
      await writeJson(path.join(gameDirectory, 'versions', profileId, `${profileId}.json`), {
        id: profileId,
        inheritsFrom: gameVersion
      });
    }
  });
  manager.validateLoaderVersion = async () => ({ entry: {}, source: { id: 'official' } });
  return {
    manager,
    request: { gameVersion, loaderType, loaderVersion },
    managedExecutable,
    installerExecutables,
    runtimeDownloads,
    profileId,
    gameDirectory,
    installerContents,
    fetchRequests,
    installerPath: path.join(gameDirectory, 'launcher-cache', 'installers', loaderType,
      loaderArtifact(loaderType, gameVersion, loaderVersion).artifactVersion,
      path.basename(loaderArtifact(loaderType, gameVersion, loaderVersion).path))
  };
}

for (const downloadPreference of ['auto', 'bmclapi']) {
  test(`NeoForge ${downloadPreference} requires the official checksum before installing from the mirror`, async (t) => {
    const fixture = await installerFixture(t, { loaderType: 'neoforge', downloadPreference, managed: true });
    const officialUrl = loaderArtifact('neoforge', fixture.request.gameVersion, fixture.request.loaderVersion).officialUrl;
    const requested = [];
    const ranges = [];
    t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
      const value = String(url);
      requested.push(value);
      if (value === `${officialUrl}.sha256`) {
        return new Response(crypto.createHash('sha256').update(fixture.installerContents).digest('hex'));
      }
      ranges.push(headers.Range);
      assert.equal(new URL(value).hostname, 'bmclapi2.bangbang93.com', 'an unreachable official host is not needed');
      assert.ok(value.endsWith('-installer.jar'));
      return new Response(fixture.installerContents);
    });
    const result = await fixture.manager.installLoader(fixture.request);
    assert.equal(result.profileId, fixture.profileId);
    assert.equal(result.verification, 'official-checksum');
    assert.deepEqual(requested[0], `${officialUrl}.sha256`, 'the official checksum is required first');
    assert.equal(requested.length, 3, 'official checksum, one size probe and one archive download when Range is unsupported');
    assert.deepEqual(ranges, ['bytes=0-0', undefined]);
    assert.deepEqual(fixture.installerExecutables, [fixture.managedExecutable]);
  });
}

test('failed mirror installer downloads keep the verified official checksum and fall back to official bytes', async (t) => {
  const fixture = await installerFixture(t, { loaderType: 'neoforge', downloadPreference: 'auto', managed: true });
  const officialUrl = loaderArtifact(fixture.request.loaderType, fixture.request.gameVersion, fixture.request.loaderVersion).officialUrl;
  const requested = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const value = String(url);
    requested.push(value);
    if (['bmclapi2.bangbang93.com', 'neoforged.forgecdn.net'].includes(new URL(value).hostname)) {
      return new Response('', { status: 503 });
    }
    if (value === `${officialUrl}.sha256`) {
      return new Response(crypto.createHash('sha256').update(fixture.installerContents).digest('hex'));
    }
    assert.equal(value, officialUrl);
    return new Response(fixture.installerContents);
  });
  const result = await fixture.manager.installLoader(fixture.request);
  assert.equal(result.profileId, fixture.profileId);
  assert.equal(requested[0], `${officialUrl}.sha256`);
  assert.equal(new URL(requested[1]).hostname, 'bmclapi2.bangbang93.com');
  const cdnAttempt = requested.findIndex(url => new URL(url).hostname === 'neoforged.forgecdn.net');
  assert.ok(cdnAttempt > 0);
  assert.ok(cdnAttempt < requested.indexOf(officialUrl));
  assert.ok(requested.indexOf(officialUrl) > cdnAttempt);
  assert.deepEqual(fixture.installerExecutables, [fixture.managedExecutable]);
});

test('mirror installation replaces a nonempty old installer cache that fails the official checksum', async (t) => {
  const fixture = await installerFixture(t, { downloadPreference: 'bmclapi', managed: true });
  const officialUrl = loaderArtifact(fixture.request.loaderType, fixture.request.gameVersion, fixture.request.loaderVersion).officialUrl;
  const digest = crypto.createHash('sha256').update(fixture.installerContents).digest('hex');
  const oldContents = zip([['install_profile.json', JSON.stringify({ libraries: [], oldCache: true })]]);
  await fs.mkdir(path.dirname(fixture.installerPath), { recursive: true });
  await fs.writeFile(fixture.installerPath, oldContents);
  const requested = [];
  const ranges = [];
  t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    if (String(url) === `${officialUrl}.sha256`) return new Response(digest);
    requested.push(String(url));
    ranges.push(headers.Range);
    assert.equal(new URL(url).hostname, 'bmclapi2.bangbang93.com');
    return new Response(fixture.installerContents);
  });
  await fixture.manager.installLoader(fixture.request);
  assert.equal(requested.length, 2, 'one size probe and one fresh archive download');
  assert.deepEqual(ranges, ['bytes=0-0', undefined]);
  assert.deepEqual(await fs.readFile(fixture.installerPath), fixture.installerContents);
  assert.deepEqual(fixture.installerExecutables, [fixture.managedExecutable]);
});

for (const [label, contents] of [
  ['HTML error page', Buffer.from('<html><body>upstream unavailable</body></html>')],
  ['truncated ZIP', Buffer.from('PK\x03\x04truncated installer')]
]) {
  test(`mirror ${label} is never executed as an installer`, async (t) => {
    const fixture = await installerFixture(t, { downloadPreference: 'auto', managed: true });
    const requested = [];
    t.mock.method(globalThis, 'fetch', async (url) => {
      const value = String(url);
      requested.push(value);
      if (value.endsWith('.sha256')) return new Response(crypto.createHash('sha256').update(contents).digest('hex'));
      if (value.endsWith('.sha1')) return new Response(crypto.createHash('sha1').update(contents).digest('hex'));
      return new Response(contents);
    });
    await assert.rejects(fixture.manager.installLoader(fixture.request));
    assert.ok(requested[0].endsWith('.sha256'), 'the official checksum is fetched before mirror bytes');
    assert.ok(requested.slice(1).every(value => value.startsWith('https://bmclapi2.bangbang93.com/')));
    assert.deepEqual(fixture.installerExecutables, []);
    await assert.rejects(fs.access(path.join(fixture.gameDirectory, 'versions', fixture.profileId, '.melody-installed.json')), { code: 'ENOENT' });
  });
}

test('a mirror installer changed during Java detection fails its final official SHA-256 check', async (t) => {
  const fixture = await installerFixture(t, { downloadPreference: 'auto', managed: true });
  const originalResolve = fixture.manager.javaRuntime.resolve.bind(fixture.manager.javaRuntime);
  fixture.manager.javaRuntime.resolve = async (...args) => {
    const result = await originalResolve(...args);
    await fs.writeFile(fixture.installerPath, 'modified after mirror download');
    return result;
  };
  await assert.rejects(fixture.manager.installLoader(fixture.request), { code: 'CHECKSUM_MISMATCH' });
  assert.equal(fixture.fetchRequests.filter(url => url.endsWith('.sha256')).length, 1,
    'the installer was downloaded only after obtaining the official SHA-256');
  assert.deepEqual(fixture.installerExecutables, []);
  await assert.rejects(fs.access(fixture.installerPath), { code: 'ENOENT' });
});

test('cancelling a mirror installer download stops without falling back to official requests', async (t) => {
  const fixture = await installerFixture(t, { downloadPreference: 'auto', managed: true });
  const officialUrl = loaderArtifact(fixture.request.loaderType, fixture.request.gameVersion, fixture.request.loaderVersion).officialUrl;
  const controller = new AbortController();
  const requested = [];
  let downloading;
  const started = new Promise(resolve => { downloading = resolve; });
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    const value = String(url);
    if (value === `${officialUrl}.sha256`) return new Response('a'.repeat(64));
    requested.push(value);
    assert.equal(new URL(value).hostname, 'bmclapi2.bangbang93.com');
    downloading();
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const pending = fixture.manager.installLoader(fixture.request, () => {}, { signal: controller.signal });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await started;
  controller.abort();
  await rejected;
  assert.equal(requested.length, 1);
  assert.deepEqual(fixture.installerExecutables, []);
});

test('Forge installer chooses the Java major required by its base game', async (t) => {
  const fixture = await installerFixture(t, {
    systemVersions: new Map([['java-8', 8], ['java-21', 21]])
  });
  const result = await fixture.manager.installLoader(fixture.request);
  assert.equal(result.profileId, fixture.profileId);
  assert.deepEqual(fixture.installerExecutables, ['java-21']);
  assert.deepEqual(fixture.runtimeDownloads, []);
});

test('NeoForge installer can use an existing managed Java without a system installation', async (t) => {
  const fixture = await installerFixture(t, { loaderType: 'neoforge', managed: true });
  const result = await fixture.manager.installLoader(fixture.request);
  assert.equal(result.profileId, fixture.profileId);
  assert.deepEqual(fixture.installerExecutables, [fixture.managedExecutable]);
  assert.deepEqual(fixture.runtimeDownloads, []);
});

test('Legacy base metadata without javaVersion selects Java 8', async (t) => {
  const fixture = await installerFixture(t, {
    javaVersion: 8,
    systemVersions: new Map([['java-21', 21], ['java-8', 8]])
  });
  await fixture.manager.installLoader(fixture.request);
  assert.deepEqual(fixture.installerExecutables, ['java-8']);
});

test('Missing compatible Java stops the installer without downloading a runtime', async (t) => {
  const fixture = await installerFixture(t, { systemVersions: new Map([['java-8', 8]]) });
  await assert.rejects(fixture.manager.installLoader(fixture.request), /需要 Java 21/);
  assert.deepEqual(fixture.installerExecutables, []);
  assert.deepEqual(fixture.runtimeDownloads, []);
});

test('loader installation forwards Java detection progress without losing task context', async (t) => {
  const fixture = await installerFixture(t);
  fixture.manager.javaRuntime.resolve = async (_path, requiredMajor, onProgress) => {
    assert.equal(requiredMajor, 21);
    onProgress({ message: '正在检测 Java fixture', javaPath: 'fixture-java' });
    return 'fixture-java';
  };
  const progress = [];
  await fixture.manager.installLoader(fixture.request, (value) => progress.push(value));
  const detection = progress.find((value) => value.javaPath === 'fixture-java');
  assert.equal(detection.phase, 'installing-loader');
  assert.equal(detection.loaderType, 'forge');
  assert.ok(detection.logPath);
});

test('silent installer progress has a heartbeat that is removed after completion', async (t) => {
  const fixture = await installerFixture(t, { systemVersions: new Map([['java-21', 21]]) });
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  let entered;
  let release;
  const started = new Promise((resolve) => { entered = resolve; });
  const waiting = new Promise((resolve) => { release = resolve; });
  const originalInstaller = fixture.manager.runInstaller;
  fixture.manager.runInstaller = async (options) => {
    entered();
    await waiting;
    return originalInstaller(options);
  };
  const progress = [];
  const pending = fixture.manager.installLoader(fixture.request, (value) => progress.push(value));
  await started;
  t.mock.timers.tick(10000);
  assert.ok(progress.some((value) => value.phase === 'installing-loader' && value.elapsedSeconds === 10));
  release();
  await pending;
  const count = progress.length;
  t.mock.timers.tick(10000);
  assert.equal(progress.length, count, 'completed installs do not retain a heartbeat');
});

test('installer checksums come from official Maven and only a missing SHA-256 permits SHA-1 fallback', async (t) => {
  const officialUrl = loaderArtifact('forge', '1.21.1', '52.1.16').officialUrl;
  const requested = [];
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    assert.ok(signal);
    requested.push(String(url));
    return String(url).endsWith('.sha256') ? new Response('', { status: 404 }) : new Response(`${'A'.repeat(40)}\n`);
  });
  assert.deepEqual(await fetchTrustedInstallerChecksum(officialUrl), { algorithm: 'sha1', digest: 'a'.repeat(40) });
  assert.deepEqual(requested, [`${officialUrl}.sha256`, `${officialUrl}.sha1`]);
});

test('installer checksum retries remain visible in task progress and the installation log', async (t) => {
  const fixture = await installerFixture(t, { systemVersions: new Map([['java-21', 21]]) });
  const originalFetch = globalThis.fetch;
  let failed = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!failed && String(url).endsWith('.sha256')) {
      failed = true;
      return new Response('', { status: 503 });
    }
    return originalFetch(url, options);
  });
  const progress = [];
  const result = await fixture.manager.installLoader(fixture.request, (value) => progress.push(value));
  const retry = progress.find((value) => value.phase === 'verifying-installer' && value.attempt === 2);
  assert.equal(retry.loaderType, 'forge');
  assert.equal(retry.logPath, result.logPath);
  assert.match(retry.message, /正在重试（2\/3）/);
  assert.match(await fs.readFile(result.logPath, 'utf8'), /Official checksum retry 2\/3: .*HTTP 503/);
});

for (const [status, text, code] of [
  [503, 'upstream unavailable', 'NETWORK_ERROR'],
  [200, '<html>download page</html>', 'INSTALLER_CHECKSUM_INVALID']
]) {
  test(`installer checksum HTTP ${status} does not silently downgrade or run unverified code`, async (t) => {
    const fixture = await installerFixture(t, { systemVersions: new Map([['java-21', 21]]) });
    const requested = [];
    t.mock.method(globalThis, 'fetch', async (url) => {
      requested.push(String(url));
      return new Response(text, { status });
    });
    await assert.rejects(fixture.manager.installLoader(fixture.request), (error) => {
      assert.equal(error.code, code);
      assert.ok(error.details.logPath);
      return true;
    });
    assert.deepEqual(requested, Array(status === 503 ? 3 : 1)
      .fill(`${loaderArtifact('forge', '1.21.1', '52.1.16').officialUrl}.sha256`));
    assert.deepEqual(fixture.installerExecutables, []);
  });
}

test('installer checksum timeouts and user cancellation remain distinct and cover response bodies', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const officialUrl = loaderArtifact('forge', '1.21.1', '52.1.16').officialUrl;
  let bodyStarted;
  let started = new Promise((resolve) => { bodyStarted = resolve; });
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => ({
    ok: true, status: 200, headers: new Headers(),
    text: () => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      bodyStarted();
    })
  }));
  const timedOut = fetchTrustedInstallerChecksum(officialUrl);
  const timeoutRejected = assert.rejects(timedOut, (error) => {
    assert.equal(error.code, 'NETWORK_ERROR');
    assert.equal(error.retryable, true);
    assert.match(error.message, /请求超时（20 秒）/);
    assert.equal(error.details.attempts, 3);
    assert.equal(error.details.timeoutMs, 20000);
    return true;
  });
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await started;
    if (attempt < 3) started = new Promise((resolve) => { bodyStarted = resolve; });
    t.mock.timers.tick(20001);
    await new Promise(setImmediate);
    if (attempt < 3) t.mock.timers.tick(attempt * 500);
  }
  await timeoutRejected;
  const controller = new AbortController();
  started = new Promise((resolve) => { bodyStarted = resolve; });
  const cancelled = fetchTrustedInstallerChecksum(officialUrl, controller.signal);
  const cancelledRejected = assert.rejects(cancelled, { name: 'AbortError' });
  await started;
  controller.abort();
  await cancelledRejected;
});

test('installer digest metadata cannot redirect to a mirror', async (t) => {
  const officialUrl = loaderArtifact('neoforge', '1.21.1', '21.1.243').officialUrl;
  const requested = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requested.push(String(url));
    return new Response('', { status: 302, headers: { location: 'https://mirror.test/installer.sha256' } });
  });
  await assert.rejects(fetchTrustedInstallerChecksum(officialUrl), { code: 'INSTALLER_CHECKSUM_INVALID' });
  assert.deepEqual(requested, [`${officialUrl}.sha256`]);
});

test('missing official checksums block execution even when a nonempty installer cache exists', async (t) => {
  const fixture = await installerFixture(t, { systemVersions: new Map([['java-21', 21]]) });
  await fs.mkdir(path.dirname(fixture.installerPath), { recursive: true });
  await fs.writeFile(fixture.installerPath, 'nonempty unverified cache');
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
  await assert.rejects(fixture.manager.installLoader(fixture.request), { code: 'INSTALLER_CHECKSUM_UNAVAILABLE' });
  assert.deepEqual(fixture.installerExecutables, []);
});

test('corrupt installer caches are removed and valid mirror bytes are checked against official SHA-256', async (t) => {
  const fixture = await installerFixture(t, { systemVersions: new Map([['java-21', 21]]) });
  await fs.mkdir(path.dirname(fixture.installerPath), { recursive: true });
  await fs.writeFile(fixture.installerPath, 'damaged nonempty cache');
  const digest = crypto.createHash('sha256').update(fixture.installerContents).digest('hex');
  const requested = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requested.push(String(url));
    if (String(url).endsWith('.sha256')) return new Response(digest);
    return new Response(String(url).includes('bmclapi') ? fixture.installerContents : 'corrupt official response');
  });
  const result = await fixture.manager.installLoader(fixture.request);
  assert.equal(result.profileId, fixture.profileId);
  assert.equal((await fs.readFile(fixture.installerPath)).toString(), fixture.installerContents.toString());
  assert.ok(requested[0].startsWith('https://maven.minecraftforge.net/'));
  assert.ok(requested.some((url) => url.startsWith('https://bmclapi2.bangbang93.com/')));
  assert.ok(requested.some((url) => url === loaderArtifact('forge', '1.21.1', '52.1.16').officialUrl));
  assert.match(await fs.readFile(result.logPath, 'utf8'), /Removed corrupt installer cache/);
});

test('an installer cache is reverified on reuse and immediately before Java executes it', async (t) => {
  const fixture = await installerFixture(t, { systemVersions: new Map([['java-21', 21]]) });
  await fs.mkdir(path.dirname(fixture.installerPath), { recursive: true });
  await fs.writeFile(fixture.installerPath, fixture.installerContents);
  const originalResolve = fixture.manager.javaRuntime.resolve.bind(fixture.manager.javaRuntime);
  fixture.manager.javaRuntime.resolve = async (...args) => {
    const result = await originalResolve(...args);
    await fs.writeFile(fixture.installerPath, 'modified while resolving Java');
    return result;
  };
  await assert.rejects(fixture.manager.installLoader(fixture.request), { code: 'CHECKSUM_MISMATCH' });
  assert.deepEqual(fixture.installerExecutables, []);
  await assert.rejects(fs.access(fixture.installerPath), { code: 'ENOENT' });
  assert.equal(fixture.fetchRequests.length, 1, 'only the official sidecar is fetched for a verified cache');
});

test('official installation reuses its trusted checksum and installer cache when the network is unavailable', async (t) => {
  const fixture = await installerFixture(t, { loaderType: 'neoforge', managed: true });
  await fixture.manager.installLoader(fixture.request);
  const firstRequests = [...fixture.fetchRequests];
  assert.equal(firstRequests.length, 2, 'first installation fetches official checksum and installer bytes');
  await fs.rm(path.join(fixture.gameDirectory, 'versions', fixture.profileId, '.melody-installed.json'));
  let offlineRequests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    offlineRequests += 1;
    throw new TypeError('network unavailable');
  });
  const result = await fixture.manager.installLoader(fixture.request);
  assert.equal(result.profileId, fixture.profileId);
  assert.equal(offlineRequests, 0);
  assert.deepEqual(fixture.installerExecutables, [fixture.managedExecutable, fixture.managedExecutable]);
  assert.deepEqual(await fs.readFile(fixture.installerPath), fixture.installerContents);
  assert.match(await fs.readFile(result.logPath, 'utf8'), /Reusing cached official sha256:/);
});

test('a complete loader profile is reused without metadata, downloads, or Java execution', async (t) => {
  const fixture = await installerFixture(t, { managed: true });
  const first = await fixture.manager.installLoader(fixture.request);
  assert.equal(first.alreadyInstalled, undefined);
  const beforeRequests = fixture.fetchRequests.length;
  const beforeExecutions = fixture.installerExecutables.length;
  const progress = [];
  const second = await fixture.manager.installLoader(fixture.request, (value) => progress.push(value));
  assert.equal(second.profileId, fixture.profileId);
  assert.equal(second.alreadyInstalled, true);
  assert.equal(second.source, 'local');
  assert.equal(second.verification, 'existing');
  assert.equal(fixture.fetchRequests.length, beforeRequests);
  assert.equal(fixture.installerExecutables.length, beforeExecutions);
  assert.equal(progress.at(-1).phase, 'complete');
  assert.match(progress.at(-1).message, /已安装/);

  const reinstalled = await fixture.manager.installLoader({ ...fixture.request, forceReinstall: true });
  assert.equal(reinstalled.profileId, fixture.profileId);
  assert.equal(reinstalled.alreadyInstalled, undefined);
  assert.equal(fixture.installerExecutables.length, beforeExecutions + 1);

  await fs.rm(path.join(fixture.gameDirectory, 'versions', fixture.request.gameVersion, '.melody-installed.json'));
  const repaired = await fixture.manager.installLoader(fixture.request);
  assert.equal(repaired.alreadyInstalled, undefined);
  assert.equal(fixture.installerExecutables.length, beforeExecutions + 2);
});

for (const name of ['launcher_profiles.json', 'launcher_profiles_microsoft_store.json']) {
  test(`Forge compatibility setup preserves existing ${name} byte for byte`, async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-existing-profiles-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const original = '{"profiles":{"personal":{"name":"已有配置"}},"settings":{"theme":"dark"}}\n';
    await fs.writeFile(path.join(root, name), original);
    await ensureLauncherProfiles(root);
    assert.equal(await fs.readFile(path.join(root, name), 'utf8'), original);
    if (name !== 'launcher_profiles.json') await assert.rejects(fs.access(path.join(root, 'launcher_profiles.json')), { code: 'ENOENT' });
  });
}

test('a fresh Chinese and space path gets a minimal Forge-compatible profile under concurrent preparation', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), '旋律 profiles '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await Promise.all(Array.from({ length: 8 }, () => ensureLauncherProfiles(root)));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'launcher_profiles.json'), 'utf8')),
    { profiles: {}, settings: {}, version: 3 });
});

test('installer output survives failure in a bounded redacted log with actionable error details', async (t) => {
  const fixture = await installerFixture(t, { systemVersions: new Map([['java-21', 21]]) });
  fixture.manager.runInstaller = async ({ onLog }) => {
    onLog('stdout', Buffer.from('first installer line\nsecond installer line\n'));
    onLog('stderr', Buffer.from('accessToken=private-token\nlast failure line\n'));
    throw Object.assign(new Error('installer fixture failure'), { exitCode: 7 });
  };
  await assert.rejects(fixture.manager.installLoader(fixture.request), asyncError => {
    assert.equal(asyncError.details.exitCode, 7);
    assert.match(asyncError.message, /安装日志/);
    return true;
  });
  const logNames = await fs.readdir(path.join(fixture.gameDirectory, 'launcher-cache', 'game-logs'));
  assert.equal(logNames.length, 1);
  const log = await fs.readFile(path.join(fixture.gameDirectory, 'launcher-cache', 'game-logs', logNames[0]), 'utf8');
  assert.match(log, /first installer line\n\[stdout\] second installer line/);
  assert.match(log, /last failure line/);
  assert.match(log, /Java: java-21/);
  assert.match(log, /accessToken=\[REDACTED\]/);
  assert.doesNotMatch(log, /private-token/);
});

for (const preference of ['auto', 'bmclapi', 'official']) {
  for (const gameVersion of ['1.16.5', '1.19.4', '1.20', '1.20.1']) test(`Minecraft ${gameVersion} has no online NeoForge installers with ${preference}, including stale cached legacy versions`, async (t) => {
    const sourceManager = new MinecraftSourceManager();
    sourceManager.setDownloadPreference(preference);
    const manager = new MinecraftLoaderManager({ gameDirectory: 'unused', sourceManager });
    t.mock.method(globalThis, 'fetch', async () => { throw new Error('The legacy Maven must not be queried'); });
    t.mock.method(manager, 'installedProfileIds', async () => { throw new Error('Online exclusion does not require a disk scan'); });
    t.mock.method(manager, 'preferredSource', async () => { throw new Error('Online exclusion does not require a source probe'); });
    for (const force of [false, true]) {
      manager.cache.set(`neoforge:${gameVersion}`, { fetchedAt: Date.now(), result: {
        gameVersion, loaderType: 'neoforge', source: { id: preference },
        versions: [{ version: '47.1.106', artifactVersion: `${gameVersion}-47.1.106` }]
      } });
      const listed = await manager.listLoaderVersions(gameVersion, 'neoforge', { force });
      assert.equal(listed.gameVersion, gameVersion);
      assert.equal(listed.loaderType, 'neoforge');
      assert.deepEqual(listed.versions, []);
      assert.equal(manager.cache.has(`neoforge:${gameVersion}`), false);
    }
  });
}

test('NeoForge online support starts at Minecraft 1.20.2', () => {
  for (const gameVersion of ['1.16.5', '1.19.4', '1.20', '1.20.1']) {
    assert.equal(isNeoForgeUnsupportedGameVersion(gameVersion), true, gameVersion);
    assert.deepEqual(neoForgeLoaderVersions(gameVersion, ['20.2.93', '21.1.267']), []);
  }
  for (const gameVersion of ['1.20.2', '1.21', '1.21.1']) {
    assert.equal(isNeoForgeUnsupportedGameVersion(gameVersion), false, gameVersion);
  }
});

test('Minecraft 1.20.1 legacy NeoForge cannot be newly validated or installed', async (t) => {
  const manager = new MinecraftLoaderManager({ gameDirectory: 'unused', sourceManager: new MinecraftSourceManager(),
    downloader: { installVersion: async () => { throw new Error('No base files should be downloaded'); } },
    runInstaller: async () => { throw new Error('No legacy installer should execute'); }
  });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('No legacy network request should occur'); });
  await assert.rejects(manager.validateLoaderVersion('1.20.1', 'neoforge', '47.1.106'), /neoforge 不支持 Minecraft 1.20.1/);
  await assert.rejects(manager.installLoader({ gameVersion: '1.20.1', loaderType: 'neoforge', loaderVersion: '47.1.106' }),
    /neoforge 不支持 Minecraft 1.20.1/);
  assert.deepEqual(neoForgeLoaderVersions('1.20.1', ['1.20.1-47.1.106', '20.1.1', '20.2.93']), []);
});

test('cancelled Minecraft 1.20.1 NeoForge queries remain cancellation errors', async () => {
  const manager = new MinecraftLoaderManager({ gameDirectory: 'unused', sourceManager: new MinecraftSourceManager() });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(manager.listLoaderVersions('1.20.1', 'neoforge', { signal: controller.signal }), { name: 'AbortError' });
});

test('legacy NeoForge profile helpers retain historical names for existing local profiles', () => {
  assert.deepEqual(loaderProfileCandidates('neoforge', '1.20.1', '47.1.106'), ['1.20.1-forge-47.1.106']);
  assert.equal(loaderArtifact('neoforge', '1.20.1', '47.1.106').officialUrl,
    'https://maven.neoforged.net/releases/net/neoforged/forge/1.20.1-47.1.106/forge-1.20.1-47.1.106-installer.jar');
  const manager = new MinecraftLoaderManager({ gameDirectory: 'unused', sourceManager: new MinecraftSourceManager() });
  assert.equal(manager.findProfileId(new Set(['1.20.1-forge-47.1.106']), 'neoforge', '1.20.1', '47.1.106'),
    '1.20.1-forge-47.1.106');
});

function installerLibrary(name, contents, url = 'https://maven.minecraftforge.net/') {
  const [group, artifact, version] = name.split(':');
  const artifactPath = `${group.replaceAll('.', '/')}/${artifact}/${version}/${artifact}-${version}.jar`;
  return { name, downloads: { artifact: { path: artifactPath, url: url ? `${url}${artifactPath}` : '',
    size: contents.length, sha1: crypto.createHash('sha1').update(contents).digest('hex') } } };
}

test('Forge prefetches processor and launch libraries with mirror fallback before starting Java', async (t) => {
  const processorBytes = Buffer.from('processor library');
  const launchBytes = Buffer.from('launch library');
  const processor = installerLibrary('net.example:processor:1.0', processorBytes);
  const launch = installerLibrary('net.example:launcher:1.0', launchBytes);
  const fixture = await installerFixture(t, { systemVersions: new Map([['java-21', 21]]),
    installerProfile: { libraries: [processor, installerLibrary('net.example:generated:1.0', Buffer.from('generated'), '')] },
    installerVersion: { libraries: [processor, launch] } });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const value = String(url);
    requests.push(value);
    if (value.endsWith('.sha256')) return new Response(crypto.createHash('sha256').update(fixture.installerContents).digest('hex'));
    if (value.endsWith('-installer.jar')) return new Response(fixture.installerContents);
    if (value.includes('processor-1.0.jar')) return new Response(value.includes('bmclapi') ? processorBytes : 'corrupt official data');
    if (value.includes('launcher-1.0.jar')) return new Response(launchBytes);
    throw new Error(`Unexpected request ${value}`);
  });
  const originalInstaller = fixture.manager.runInstaller;
  fixture.manager.runInstaller = async (options) => {
    for (const [library, bytes] of [[processor, processorBytes], [launch, launchBytes]]) {
      assert.deepEqual(await fs.readFile(path.join(fixture.gameDirectory, 'libraries', library.downloads.artifact.path)), bytes);
    }
    return originalInstaller(options);
  };
  const progress = [];
  await fixture.manager.installLoader(fixture.request, (event) => progress.push(event));
  assert.equal(requests.filter((url) => url === processor.downloads.artifact.url).length, 1);
  assert.ok(requests.some((url) => url.includes('bmclapi') && url.endsWith('processor-1.0.jar')));
  assert.ok(!requests.some((url) => url.includes('generated')));
  assert.ok(progress.some((event) => event.phase === 'downloading-loader' && event.totalFiles === 2 && event.completedFiles === 2));
  assert.deepEqual(fixture.installerExecutables, ['java-21']);
});

test('verified installer dependencies are reused and legacy embedded/server libraries are skipped', async (t) => {
  const contents = Buffer.from('cached library');
  const library = installerLibrary('net.example:cached:1.0', contents);
  const fixture = await installerFixture(t, { systemVersions: new Map([['java-21', 21]]),
    installerProfile: { install: { path: 'net.minecraftforge:forge:legacy' }, versionInfo: { libraries: [library,
      { name: 'net.minecraftforge:forge:legacy' },
      { name: 'net.example:server:1.0', clientreq: false }] } } });
  const target = path.join(fixture.gameDirectory, 'libraries', library.downloads.artifact.path);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, contents);
  await fixture.manager.installLoader(fixture.request);
  assert.equal(fixture.fetchRequests.length, 2, 'only installer checksum and installer archive require network access');
  assert.deepEqual(await fs.readFile(target), contents);
});

test('cancelling an installer dependency download stops before Java runs', async (t) => {
  const contents = Buffer.from('pending library');
  const library = installerLibrary('net.example:pending:1.0', contents);
  const fixture = await installerFixture(t, { systemVersions: new Map([['java-21', 21]]),
    installerProfile: { libraries: [library] } });
  const controller = new AbortController();
  let started;
  const downloading = new Promise((resolve) => { started = resolve; });
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    if (String(url).endsWith('.sha256')) return new Response(crypto.createHash('sha256').update(fixture.installerContents).digest('hex'));
    if (String(url).endsWith('-installer.jar')) return new Response(fixture.installerContents);
    started();
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const pending = fixture.manager.installLoader(fixture.request, () => {}, { signal: controller.signal });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await downloading;
  controller.abort();
  await rejected;
  assert.deepEqual(fixture.installerExecutables, []);
  await assert.rejects(fs.access(path.join(fixture.gameDirectory, 'versions', fixture.profileId, '.melody-installed.json')), { code: 'ENOENT' });
});
