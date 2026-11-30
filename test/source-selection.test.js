const test = require('node:test');
const assert = require('node:assert/strict');
const { MinecraftSourceManager } = require('../src/main/minecraft/source-manager');

test('automatic source selection chooses measured throughput, caches it, and rejects cancelled cached requests', async () => {
  const manager = new MinecraftSourceManager();
  let probes = 0;
  manager.benchmarkSource = async (url) => {
    probes++;
    return { bytesPerSecond: url.includes('bmclapi') ? 2000 : 1000 };
  };
  const request = { versionId: '1.21.1', originalUrl: 'https://example.com/client.jar' };
  assert.equal((await manager.selectDownloadSource(request)).id, 'bmclapi');
  assert.equal((await manager.selectDownloadSource(request)).throughput, 2000);
  assert.equal(probes, 2);
  await assert.rejects(manager.selectDownloadSource({ ...request, signal: AbortSignal.abort() }), { name: 'AbortError' });
  manager.setDownloadPreference('official');
  assert.equal((await manager.selectDownloadSource(request)).id, 'official');
  assert.equal(probes, 2);
});

test('one failed speed probe keeps the other source; all failures fall back to reachability', async () => {
  const manager = new MinecraftSourceManager();
  manager.benchmarkSource = async (url) => {
    if (url.includes('bmclapi')) throw new Error('offline');
    return { bytesPerSecond: 1000 };
  };
  const request = { versionId: '1.21.1', originalUrl: 'https://example.com/client.jar' };
  assert.equal((await manager.selectDownloadSource(request)).id, 'official');
  manager.benchmarkSource = async () => { throw new Error('failed'); };
  manager.selectSource = async () => ({ id: 'official', label: 'Mojang 官方' });
  assert.equal((await manager.selectDownloadSource({ ...request, force: true })).benchmarkFailed, true);
});

const assetHash = '0123456789abcdef0123456789abcdef01234567';

test('client and assets choose their own fastest sources and retain independent caches', async () => {
  const manager = new MinecraftSourceManager();
  const requested = [];
  manager.benchmarkSource = async url => {
    requested.push(url);
    const isAsset = url.includes('/assets/') || url.includes('resources.download.minecraft.net');
    return { bytesPerSecond: isAsset ? url.includes('bmclapi') ? 100 : 8000 : url.includes('bmclapi') ? 2000 : 1000 };
  };
  const client = { versionId: '1.21.1', originalUrl: 'https://example.com/client.jar' };
  assert.equal((await manager.selectDownloadSource(client)).id, 'bmclapi');
  const asset = await manager.selectAssetSource({ hash: assetHash.toUpperCase() });
  assert.equal(asset.id, 'official');
  assert.equal(asset.throughput, 8000);
  assert.deepEqual(asset.speeds, { official: 8000, bmclapi: 100 });
  assert.equal(requested.length, 4);
  assert.ok(requested.includes(`https://resources.download.minecraft.net/01/${assetHash}`));
  assert.ok(requested.includes(`https://bmclapi2.bangbang93.com/assets/01/${assetHash}`));
  assert.equal(await manager.selectAssetSource({ hash: assetHash }), asset);
  assert.equal((await manager.selectDownloadSource(client)).id, 'bmclapi');
  assert.equal(requested.length, 4);
  await assert.rejects(manager.selectAssetSource({ hash: assetHash, signal: AbortSignal.abort() }), { name: 'AbortError' });
  manager.setDownloadPreference('official');
  assert.equal(manager.assetSelectionCache, undefined);
  assert.equal(manager.downloadSelectionCache, undefined);
  manager.setDownloadPreference('auto');
  await manager.selectAssetSource({ hash: assetHash });
  assert.equal(requested.length, 6);
});

test('explicit asset source preferences bypass throughput probes', async () => {
  const manager = new MinecraftSourceManager();
  manager.benchmarkSource = async () => assert.fail('explicit source selection must not probe');
  manager.selectSource = async () => assert.fail('explicit source selection must not probe reachability');
  for (const preference of ['official', 'bmclapi']) {
    manager.setDownloadPreference(preference);
    const result = await manager.selectAssetSource({ hash: assetHash });
    assert.equal(result.id, preference);
    assert.equal(result.preference, preference);
  }
});

test('asset source force and expiry refresh only the asset cache', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const manager = new MinecraftSourceManager({ benchmarkCacheDurationMs: 100 });
  let probes = 0;
  manager.benchmarkSource = async () => { probes += 1; return { bytesPerSecond: 1000 }; };
  manager.downloadSelectionCache = { id: 'official', checkedAt: Date.now(), throughput: 5000 };
  await manager.selectAssetSource({ hash: assetHash });
  await manager.selectAssetSource({ hash: assetHash });
  assert.equal(probes, 2);
  await manager.selectAssetSource({ hash: assetHash, force: true });
  assert.equal(probes, 4);
  t.mock.timers.tick(101);
  await manager.selectAssetSource({ hash: assetHash });
  assert.equal(probes, 6);
  assert.equal(manager.downloadSelectionCache.throughput, 5000);
});

test('asset probes tolerate one failure and use reachability when both fail', async () => {
  const manager = new MinecraftSourceManager();
  manager.benchmarkSource = async url => {
    if (url.includes('bmclapi')) throw new Error('mirror unavailable');
    return { bytesPerSecond: 4000 };
  };
  assert.equal((await manager.selectAssetSource({ hash: assetHash })).id, 'official');
  manager.benchmarkSource = async () => { throw new Error('benchmark unavailable'); };
  const controller = new AbortController();
  let fallbackCalls = 0;
  manager.selectSource = async ({ force, signal }) => {
    assert.equal(force, true);
    assert.equal(signal, controller.signal);
    fallbackCalls += 1;
    return { id: 'bmclapi', label: 'BMCLAPI' };
  };
  const fallback = await manager.selectAssetSource({ hash: assetHash, force: true, signal: controller.signal });
  assert.equal(fallback.id, 'bmclapi');
  assert.equal(fallback.benchmarkFailed, true);
  assert.equal(await manager.selectAssetSource({ hash: assetHash }), fallback);
  assert.equal(fallbackCalls, 1);
});

test('asset selection accepts only SHA-1 hashes and never arbitrary URLs', async () => {
  const manager = new MinecraftSourceManager();
  manager.benchmarkSource = async () => assert.fail('invalid hashes must not produce network requests');
  for (const hash of [undefined, null, '', 'a'.repeat(39), 'z'.repeat(40), 'https://example.com/file', `${assetHash}?query=1`]) {
    await assert.rejects(manager.selectAssetSource({ hash }), /资源文件哈希格式无效/);
  }
});

test('cancelling asset probes propagates cancellation without reachability fallback or cached results', async () => {
  const manager = new MinecraftSourceManager();
  const controller = new AbortController();
  let start;
  const started = new Promise(resolve => { start = resolve; });
  let probes = 0;
  manager.benchmarkSource = async (_url, { signal }) => new Promise((_resolve, reject) => {
    assert.equal(signal, controller.signal);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    if (++probes === 2) start();
  });
  manager.selectSource = async () => assert.fail('cancellation must not fall back to another request');
  const pending = manager.selectAssetSource({ hash: assetHash, signal: controller.signal });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await started;
  controller.abort();
  await rejected;
  assert.equal(manager.assetSelectionCache, undefined);
});

test('NeoForge libraries have a reachable CDN fallback before the blocked canonical host in mirror modes', () => {
  const originalUrl = 'https://maven.neoforged.net/releases/org/openjdk/nashorn/nashorn-core/15.4/nashorn-core-15.4.jar';
  const artifactPath = 'org/openjdk/nashorn/nashorn-core/15.4/nashorn-core-15.4.jar';
  const cdn = originalUrl.replace('maven.neoforged.net', 'neoforged.forgecdn.net');
  for (const preference of ['auto', 'bmclapi', 'official']) {
    const manager = new MinecraftSourceManager();
    manager.setDownloadPreference(preference);
    const urls = manager.getCandidateUrls('library', { originalUrl, path: artifactPath }, preference === 'official' ? 'official' : 'bmclapi');
    assert.ok(urls.includes(cdn));
    assert.equal(urls.filter(url => url === cdn).length, 1);
    if (preference === 'official') assert.ok(urls.indexOf(originalUrl) < urls.indexOf(cdn));
    else assert.ok(urls.indexOf(cdn) < urls.indexOf(originalUrl));
  }
});

test('NeoForge CDN mapping never changes other Maven repositories or unsafe URL origins', () => {
  const manager = new MinecraftSourceManager();
  for (const originalUrl of ['https://maven.minecraftforge.net/net/minecraftforge/forge.jar',
    'https://maven.neoforged.net.example.test/forge.jar', 'http://maven.neoforged.net/releases/forge.jar',
    'https://user@maven.neoforged.net/releases/forge.jar']) {
    const urls = manager.getCandidateUrls('library', { originalUrl, path: 'forge.jar' }, 'bmclapi');
    assert.ok(urls.every(url => !url.includes('neoforged.forgecdn.net')));
  }
});
