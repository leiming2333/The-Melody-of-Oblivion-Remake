const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { readInstallerChecksumCache, writeInstallerChecksumCache } = require('../src/main/minecraft/installer-checksum-cache');

const officialUrl = 'https://maven.neoforged.net/releases/net/neoforged/neoforge/21.1.267/neoforge-21.1.267-installer.jar';
const otherUrl = officialUrl.replaceAll('21.1.267', '21.1.266');
const checksum = { algorithm: 'sha256', digest: 'A'.repeat(64) };

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-checksum-cache-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'launcher-cache', 'installer-checksums');
  return { root, directory, file: path.join(directory, `${crypto.createHash('sha256').update(officialUrl).digest('hex')}.json`) };
}

test('official checksums survive cache reuse and remain bound to the exact artifact URL', async (t) => {
  const { root, file, directory } = await fixture(t);
  assert.equal(await readInstallerChecksumCache(root, officialUrl), undefined);
  assert.equal(await writeInstallerChecksumCache(root, officialUrl, checksum), true);
  assert.deepEqual(await readInstallerChecksumCache(root, officialUrl), { algorithm: 'sha256', digest: 'a'.repeat(64) });
  assert.equal(await readInstallerChecksumCache(root, otherUrl), undefined);
  const entry = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(entry.officialUrl, officialUrl);
  assert.ok(Number.isFinite(Date.parse(entry.savedAt)));
  entry.officialUrl = otherUrl;
  await fs.writeFile(file, JSON.stringify(entry));
  assert.equal(await readInstallerChecksumCache(root, officialUrl), undefined);
  assert.deepEqual(await fs.readdir(directory), [path.basename(file)]);
});

test('corrupt, incompatible, oversized and invalid checksum cache entries are ignored', async (t) => {
  const { root, file } = await fixture(t);
  await writeInstallerChecksumCache(root, officialUrl, checksum);
  const entry = JSON.parse(await fs.readFile(file, 'utf8'));
  for (const contents of ['not JSON', ' '.repeat(4097), JSON.stringify({ ...entry, schemaVersion: 2 }),
    JSON.stringify({ ...entry, savedAt: 'invalid date' }), JSON.stringify({ ...entry, digest: 'a'.repeat(63) }),
    JSON.stringify({ ...entry, algorithm: 'md5' })]) {
    await fs.writeFile(file, contents);
    assert.equal(await readInstallerChecksumCache(root, officialUrl), undefined);
  }
});

test('mirror, unsafe and non-artifact URLs and invalid digests cannot enter the cache', async (t) => {
  const { root, directory } = await fixture(t);
  for (const url of [officialUrl.replace('https:', 'http:'), officialUrl.replace('maven.neoforged.net', 'mirror.test'),
    officialUrl.replace('https://', 'https://user@'), `${officialUrl}?source=mirror`, `${officialUrl}#digest`,
    `${officialUrl}.sha256`, officialUrl.replace('neoforge-21.1.267-installer.jar', 'neoforge-21.1.266-installer.jar')]) {
    assert.equal(await writeInstallerChecksumCache(root, url, checksum), false);
    assert.equal(await readInstallerChecksumCache(root, url), undefined);
  }
  for (const value of [{ algorithm: 'md5', digest: 'a'.repeat(32) }, { algorithm: 'sha256', digest: 'z'.repeat(64) },
    { algorithm: 'sha1', digest: 'a'.repeat(39) }, null]) {
    assert.equal(await writeInstallerChecksumCache(root, officialUrl, value), false);
  }
  await assert.rejects(fs.access(directory), { code: 'ENOENT' });
});

test('Forge and historical NeoForge installer coordinates can cache SHA-1', async (t) => {
  const { root } = await fixture(t);
  for (const url of [
    'https://maven.minecraftforge.net/net/minecraftforge/forge/1.20.1-47.4.28/forge-1.20.1-47.4.28-installer.jar',
    'https://maven.neoforged.net/releases/net/neoforged/forge/1.20.1-47.1.106/forge-1.20.1-47.1.106-installer.jar'
  ]) {
    const digest = { algorithm: 'sha1', digest: 'b'.repeat(40) };
    assert.equal(await writeInstallerChecksumCache(root, url, digest), true);
    assert.deepEqual(await readInstallerChecksumCache(root, url), digest);
  }
});

test('concurrent cache writes keep a complete entry and leave no temporary files', async (t) => {
  const { root, directory, file } = await fixture(t);
  const checksums = Array.from({ length: 12 }, (_unused, index) => ({ algorithm: 'sha256', digest: index.toString(16).repeat(64) }));
  assert.deepEqual(await Promise.all(checksums.map(value => writeInstallerChecksumCache(root, officialUrl, value))), Array(12).fill(true));
  assert.deepEqual(await readInstallerChecksumCache(root, officialUrl), checksums.at(-1));
  assert.deepEqual(await fs.readdir(directory), [path.basename(file)]);
});

test('cache I/O errors are nonfatal but cancellation still propagates', async (t) => {
  const { root } = await fixture(t);
  const blocked = path.join(root, 'blocked');
  await fs.writeFile(blocked, 'file instead of directory');
  assert.equal(await readInstallerChecksumCache(blocked, officialUrl), undefined);
  assert.equal(await writeInstallerChecksumCache(blocked, officialUrl, checksum), false);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readInstallerChecksumCache(root, officialUrl, controller.signal), { name: 'AbortError' });
  await assert.rejects(writeInstallerChecksumCache(root, officialUrl, checksum, controller.signal), { name: 'AbortError' });
});

test('cancelling a queued write does not replace the previously trusted checksum', async (t) => {
  const { root, file, directory } = await fixture(t);
  await writeInstallerChecksumCache(root, officialUrl, checksum);
  const { runFileExclusive } = require('../src/main/file-write-queue');
  let release;
  const lock = runFileExclusive(file, () => new Promise(resolve => { release = resolve; }));
  await new Promise(setImmediate);
  const controller = new AbortController();
  const writing = writeInstallerChecksumCache(root, officialUrl, { algorithm: 'sha256', digest: 'b'.repeat(64) }, controller.signal);
  const rejected = assert.rejects(writing, { name: 'AbortError' });
  controller.abort();
  release();
  await lock;
  await rejected;
  assert.deepEqual(await readInstallerChecksumCache(root, officialUrl), { algorithm: 'sha256', digest: 'a'.repeat(64) });
  assert.deepEqual(await fs.readdir(directory), [path.basename(file)]);
});
