const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { MinecraftSourceManager } = require('../src/main/minecraft/source-manager');
const { MinecraftDownloader, SEGMENT_THRESHOLD_BYTES } = require('../src/main/minecraft/downloader');

const sha1 = bytes => crypto.createHash('sha1').update(bytes).digest('hex');
const resource = (name, size) => ({ name, hash: sha1(name), size });

async function fixture(t, { assets = [], preference = 'auto', signal } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-asset-source-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request'); });
  const versionId = 'asset-source-fixture';
  const client = Buffer.from('fixture Minecraft client');
  const index = { objects: Object.fromEntries(assets.map(({ name, ...entry }) => [name, entry])) };
  const indexBytes = Buffer.from(JSON.stringify(index));
  const metadata = {
    id: versionId, mainClass: 'net.minecraft.client.main.Main', libraries: [],
    arguments: { game: [], jvm: [] }, javaVersion: { majorVersion: 21 },
    downloads: { client: { url: 'https://client.test/client.jar', sha1: sha1(client), size: client.length } },
    assetIndex: { id: 'fixture-assets', url: 'https://metadata.test/assets',
      sha1: sha1(indexBytes), size: indexBytes.length }
  };
  const metadataBytes = Buffer.from(JSON.stringify(metadata));
  const sourceManager = new MinecraftSourceManager();
  sourceManager.setDownloadPreference(preference);
  const clientSource = { id: preference === 'official' ? 'official' : 'bmclapi', label: 'Client source' };
  t.mock.method(sourceManager, 'getVersionManifest', async options => {
    assert.equal(options.signal, signal);
    return { source: clientSource, manifest: { versions: [{ id: versionId,
      url: 'https://metadata.test/version', sha1: sha1(metadataBytes), size: metadataBytes.length }] } };
  });
  t.mock.method(sourceManager, 'fetchJsonFromSources', async (type, _context, _sourceId, options) => {
    assert.equal(options.signal, signal);
    assert.ok(['version-json', 'asset-index'].includes(type));
    return { source: clientSource,
      data: type === 'version-json' ? metadata : index,
      bytes: type === 'version-json' ? metadataBytes : indexBytes };
  });
  const clientSelections = [];
  t.mock.method(sourceManager, 'selectDownloadSource', async options => {
    clientSelections.push(options);
    return clientSource;
  });
  const assetSelections = [];
  sourceManager.selectAssetSource = async options => {
    assetSelections.push(options);
    return { id: 'official', label: 'Asset source' };
  };
  const downloader = new MinecraftDownloader({ gameDirectory: root, sourceManager });
  const transfers = [];
  t.mock.method(downloader, 'runDownloadPool', async tasks => { transfers.push(...tasks); });
  return { root, versionId, sourceManager, downloader, transfers, clientSelections, assetSelections, clientSource };
}

test('installation measures the largest large asset and keeps client and asset source choices separate', async t => {
  const controller = new AbortController();
  const assets = [resource('small.ogg', 1024), resource('large.ogg', SEGMENT_THRESHOLD_BYTES),
    resource('largest.ogg', SEGMENT_THRESHOLD_BYTES * 2)];
  const f = await fixture(t, { assets, signal: controller.signal });
  await f.downloader.installVersion(f.versionId, () => {}, { signal: controller.signal });

  assert.equal(f.clientSelections.length, 1);
  assert.equal(f.clientSelections[0].signal, controller.signal);
  assert.deepEqual(f.assetSelections, [{ hash: assets[2].hash, signal: controller.signal }]);
  const clientTask = f.transfers.find(task => task.destination.endsWith(`${f.versionId}.jar`));
  assert.equal(new URL(clientTask.urls[0]).hostname, 'bmclapi2.bangbang93.com');
  for (const asset of assets) {
    const task = f.transfers.find(value => path.basename(value.destination) === asset.hash);
    assert.ok(task, `resource ${asset.name} remains in the installation plan`);
    assert.equal(task.urls[0], `https://resources.download.minecraft.net/${asset.hash.slice(0, 2)}/${asset.hash}`);
  }
});

test('cancelling asset source measurement prevents downloads and an installation marker', async t => {
  const controller = new AbortController();
  const f = await fixture(t, { assets: [resource('large.ogg', SEGMENT_THRESHOLD_BYTES)],
    signal: controller.signal });
  f.sourceManager.selectAssetSource = async ({ signal }) => {
    assert.equal(signal, controller.signal);
    controller.abort();
    throw Object.assign(new Error('Asset measurement cancelled'), { name: 'AbortError' });
  };
  await assert.rejects(f.downloader.installVersion(f.versionId, () => {}, { signal: controller.signal }),
    { name: 'AbortError' });
  assert.deepEqual(f.transfers, []);
  await assert.rejects(fs.access(path.join(f.root, 'versions', f.versionId, '.melody-installed.json')),
    { code: 'ENOENT' });
});

test('an empty asset index does not trigger asset source measurement', async t => {
  const f = await fixture(t);
  await f.downloader.installVersion(f.versionId);
  assert.deepEqual(f.assetSelections, []);
  assert.equal(f.transfers.length, 1, 'only the client needs downloading');
});

test('assets smaller than four MiB retain the client source without an ineffective range probe', async t => {
  const asset = resource('small.ogg', SEGMENT_THRESHOLD_BYTES - 1);
  const f = await fixture(t, { assets: [asset] });
  await f.downloader.installVersion(f.versionId);
  assert.deepEqual(f.assetSelections, []);
  const task = f.transfers.find(value => path.basename(value.destination) === asset.hash);
  assert.equal(new URL(task.urls[0]).hostname, 'bmclapi2.bangbang93.com');
});

test('an asset exactly four MiB is eligible for source measurement', async t => {
  const asset = resource('boundary.ogg', SEGMENT_THRESHOLD_BYTES);
  const f = await fixture(t, { assets: [asset] });
  await f.downloader.installVersion(f.versionId);
  assert.deepEqual(f.assetSelections, [{ hash: asset.hash, signal: undefined }]);
});

for (const preference of ['official', 'bmclapi']) {
  test(`explicit ${preference} preference does not invoke automatic asset selection`, async t => {
    const asset = resource('large.ogg', SEGMENT_THRESHOLD_BYTES * 2);
    const f = await fixture(t, { assets: [asset], preference });
    await f.downloader.installVersion(f.versionId);
    assert.deepEqual(f.assetSelections, []);
    const task = f.transfers.find(value => path.basename(value.destination) === asset.hash);
    assert.equal(new URL(task.urls[0]).hostname,
      preference === 'official' ? 'resources.download.minecraft.net' : 'bmclapi2.bangbang93.com');
  });
}
