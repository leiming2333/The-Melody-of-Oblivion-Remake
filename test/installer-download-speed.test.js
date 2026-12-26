const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { BMCLAPI_BASE, MinecraftSourceManager } = require('../src/main/minecraft/source-manager');
const { DEFAULT_SLOW_GRACE_MS, resetMirrorDownloadState, downloadFile } = require('../src/main/minecraft/downloader');
const { downloadInstaller } = require('../src/main/minecraft/installer-download');
const { loaderArtifact } = require('../src/main/minecraft/loader-manager');

const content = Buffer.alloc(5 * 1024 * 1024, 0x41);
const digest = crypto.createHash('sha256').update(content).digest('hex');

function rangeResponse(range, bytes = content) {
  if (!range) return new Response(bytes, { headers: { 'Content-Length': String(bytes.length) } });
  const match = /^bytes=(\d+)-(\d+)$/.exec(range);
  assert.ok(match, `valid byte range: ${range}`);
  const start = Number(match[1]);
  const end = Math.min(Number(match[2]), bytes.length - 1);
  return new Response(bytes.subarray(start, end + 1), { status: 206, headers: {
    'Content-Range': `bytes ${start}-${end}/${bytes.length}`,
    'Content-Length': String(end - start + 1)
  } });
}

async function fixture(t, preference = 'auto') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-installer-speed-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  resetMirrorDownloadState();
  t.after(resetMirrorDownloadState);
  const artifact = loaderArtifact('neoforge', '1.21.1', '21.1.267');
  const sourceManager = new MinecraftSourceManager();
  sourceManager.setDownloadPreference(preference);
  const requests = [];
  const progress = [];
  const logs = [];
  const events = [];
  let checksumCalls = 0;
  const options = {
    artifact, gameDirectory: root, loaderType: 'neoforge', loaderVersion: '21.1.267',
    preferredSourceId: preference === 'official' ? 'official' : 'bmclapi', sourceManager,
    segmentConcurrency: 4, onProgress: value => progress.push(value),
    log: { filePath: path.join(root, 'installer.log'), append: value => logs.push(value) },
    fetchInstallerChecksum: async url => {
      checksumCalls += 1;
      events.push('official-checksum');
      assert.equal(url, artifact.officialUrl);
      return { algorithm: 'sha256', digest };
    }
  };
  return {
    root, artifact, sourceManager, requests, progress, logs, events,
    get checksumCalls() { return checksumCalls; },
    installerPath: path.join(root, 'launcher-cache', 'installers', 'neoforge',
      artifact.artifactVersion, path.basename(artifact.path)),
    mockFetch(handler = request => rangeResponse(request.range)) {
      t.mock.method(globalThis, 'fetch', async (url, fetchOptions = {}) => {
        const request = { url: String(url), range: fetchOptions.headers?.Range };
        requests.push(request);
        events.push(request.url);
        return handler(request, fetchOptions);
      });
    },
    run: overrides => downloadInstaller({ ...options, ...overrides })
  };
}

for (const preference of ['auto', 'bmclapi']) {
  test(`NeoForge ${preference} verifies the official checksum before probing unknown installer size and downloading ranges`, async t => {
    const f = await fixture(t, preference);
    f.mockFetch();
    const result = await f.run();
    assert.equal(f.checksumCalls, 1);
    assert.equal(f.events[0], 'official-checksum');
    assert.ok(f.requests.every(request => request.url === `${BMCLAPI_BASE}/maven/${f.artifact.path}`));
    assert.ok(f.requests.some(request => request.range === 'bytes=0-0'), 'unknown total size is probed');
    assert.ok(f.requests.filter(request => request.range && request.range !== 'bytes=0-0').length >= 2,
      'a large installer is split after discovering its size');
    assert.ok(f.requests.every(request => request.range), 'the full installer is not downloaded as a single stream');
    assert.deepEqual(await fs.readFile(result.installerPath), content);
    assert.deepEqual(result.checksum, { algorithm: 'sha256', digest });
    assert.equal(result.verification, 'official-checksum');
    assert.ok(f.logs.some(line => line.includes('Installer verified with official sha256')));
  });
}

test('NeoForge keeps its official checksum while falling back from BMCLAPI to its CDN', async t => {
  const f = await fixture(t);
  const cdnUrl = `https://neoforged.forgecdn.net/releases/${f.artifact.path}`;
  f.mockFetch(request => request.url.startsWith(BMCLAPI_BASE)
    ? new Response('', { status: 503 }) : rangeResponse(request.range));
  const result = await f.run();
  assert.equal(f.checksumCalls, 1);
  assert.ok(f.requests[0].url.startsWith(BMCLAPI_BASE));
  assert.ok(f.requests.some(request => request.url === cdnUrl));
  assert.ok(f.requests.every(request => request.url.startsWith(BMCLAPI_BASE) || request.url === cdnUrl));
  assert.equal(result.source, 'neoforge-cdn');
  assert.equal(result.verification, 'official-checksum');
  assert.deepEqual(await fs.readFile(result.installerPath), content);
});

test('a discovered installer size rejects a truncated response and preserves the existing cache', async t => {
  const f = await fixture(t);
  const destination = path.join(f.root, 'installer.jar');
  await fs.writeFile(destination, 'existing cache');
  f.mockFetch(request => request.range === 'bytes=0-0'
    ? new Response(Buffer.from([0x41]), { status: 206, headers: { 'Content-Range': 'bytes 0-0/1024' } })
    : new Response(Buffer.alloc(1023, 0x41)));
  await assert.rejects(downloadFile({ destination, label: 'installer', urls: [`${BMCLAPI_BASE}/maven/${f.artifact.path}`],
    force: true, probeSize: true }), /文件校验失败/);
  assert.equal(await fs.readFile(destination, 'utf8'), 'existing cache');
  assert.deepEqual(await fs.readdir(f.root), ['installer.jar']);
});

test('a slow BMCLAPI installer switches to the CDN before the idle timeout', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  let started;
  const streaming = new Promise(resolve => { started = resolve; });
  f.mockFetch((request, { signal }) => {
    if (!request.url.startsWith(BMCLAPI_BASE) || request.range === 'bytes=0-0') {
      return rangeResponse(request.range);
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(request.range);
    const body = new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.from([0x41]));
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      started();
    } });
    return new Response(body, { status: 206, headers: {
      'Content-Range': `bytes ${match[1]}-${match[2]}/${content.length}`,
      'Content-Length': String(Number(match[2]) - Number(match[1]) + 1)
    } });
  });
  const pending = f.run();
  await streaming;
  await new Promise(setImmediate);
  t.mock.timers.tick(DEFAULT_SLOW_GRACE_MS + 1000);
  const result = await pending;
  assert.equal(f.checksumCalls, 1);
  assert.equal(result.source, 'neoforge-cdn');
  assert.ok(f.progress.some(value => value.sourceSwitch && value.source === 'neoforge-cdn'));
  assert.ok(f.progress.some(value => value.sourceSwitch && value.message.includes('速度过慢')));
  assert.deepEqual(await fs.readFile(result.installerPath), content);
});

test('cancelling installer size discovery stops without other sources and discards a cache that fails the official checksum', async t => {
  const f = await fixture(t);
  await fs.mkdir(path.dirname(f.installerPath), { recursive: true });
  await fs.writeFile(f.installerPath, 'previous installer cache');
  const controller = new AbortController();
  let started;
  const probing = new Promise(resolve => { started = resolve; });
  f.mockFetch((_request, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    started();
  }));
  const pending = f.run({ signal: controller.signal });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await probing;
  controller.abort();
  await rejected;
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].range, 'bytes=0-0');
  assert.equal(f.checksumCalls, 1);
  await assert.rejects(fs.access(f.installerPath), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(path.dirname(f.installerPath)), []);
});

test('explicit official installer downloads still obtain the official checksum first', async t => {
  const f = await fixture(t, 'official');
  f.mockFetch();
  const result = await f.run();
  assert.equal(f.checksumCalls, 1);
  assert.equal(f.events[0], 'official-checksum');
  assert.equal(f.requests[0].url, f.artifact.officialUrl);
  assert.equal(result.verification, 'official-checksum');
  assert.deepEqual(await fs.readFile(result.installerPath), content);
});

test('mirror bytes that do not match the official checksum are rejected and removed', async t => {
  const f = await fixture(t, 'auto');
  const tampered = Buffer.from(content);
  tampered[0] = 0x42;
  f.mockFetch(request => rangeResponse(request.range, tampered));
  await assert.rejects(f.run(), /下载失败/);
  assert.equal(f.checksumCalls, 1);
  await assert.rejects(fs.access(f.installerPath), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(path.join(f.root, 'launcher-cache', 'installers', 'neoforge',
    f.artifact.artifactVersion)), []);
});

test('an unavailable official checksum blocks mirror installation before any download or Java execution', async t => {
  const f = await fixture(t, 'auto');
  f.mockFetch();
  await assert.rejects(f.run({ fetchInstallerChecksum: async () => {
    throw Object.assign(new Error('official Maven unavailable'), { code: 'NETWORK_ERROR' });
  } }), { code: 'NETWORK_ERROR' });
  assert.equal(f.requests.length, 0);
  await assert.rejects(fs.access(f.installerPath), { code: 'ENOENT' });
});

test('NeoForge dependencies have a CDN fallback before the unreachable official Maven host', () => {
  const sourceManager = new MinecraftSourceManager();
  const libraryPath = 'org/openjdk/nashorn/nashorn-core/15.4/nashorn-core-15.4.jar';
  const officialUrl = `https://maven.neoforged.net/releases/${libraryPath}`;
  const urls = sourceManager.getCandidateUrls('library', { path: libraryPath, originalUrl: officialUrl }, 'bmclapi');
  assert.deepEqual(urls.slice(0, 3), [`${BMCLAPI_BASE}/maven/${libraryPath}`,
    `https://neoforged.forgecdn.net/releases/${libraryPath}`, officialUrl]);
});
