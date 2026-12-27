const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { migrateUserData, migrateLegacyUserData, ESTABLISHED_MARKERS } = require('../src/main/user-data-migration');

async function fixture(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'melody-migrate-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  return {
    root,
    legacy: path.join(root, 'Melody of Oblivion Launcher'),
    current: path.join(root, 'MelodyLauncherRecreation')
  };
}

async function writeLegacy(directory, entries) {
  await fsp.mkdir(directory, { recursive: true });
  for (const [name, body] of Object.entries(entries)) await fsp.writeFile(path.join(directory, name), body);
}

test('first launch copies accounts and settings from the legacy folder', async t => {
  const { legacy, current } = await fixture(t);
  await writeLegacy(legacy, {
    'accounts.json': '{"accounts":[1]}',
    'settings.json': '{"language":"zh-CN"}',
    'java-cache.json': '{}'
  });

  const report = await migrateUserData({ from: legacy, to: current });

  assert.equal(report.migrated, true);
  assert.deepEqual(report.copied.sort(), ['accounts.json', 'settings.json']);
  assert.equal(await fsp.readFile(path.join(current, 'accounts.json'), 'utf8'), '{"accounts":[1]}');
  assert.equal(await fsp.readFile(path.join(current, 'settings.json'), 'utf8'), '{"language":"zh-CN"}');
  // Files outside the migrate list stay behind; the legacy folder is left intact.
  assert.equal(fs.existsSync(path.join(current, 'java-cache.json')), false);
  assert.deepEqual((await fsp.readdir(legacy)).sort(), ['accounts.json', 'java-cache.json', 'settings.json']);
});

test('a partial migration finishes the missing store without overwriting the present one', async t => {
  const { legacy, current } = await fixture(t);
  await writeLegacy(legacy, { 'accounts.json': '{"old":true}', 'settings.json': '{"old":true}' });
  await fsp.mkdir(current, { recursive: true });
  // The previous start copied accounts.json and stopped before settings.json.
  await fsp.writeFile(path.join(current, 'accounts.json'), '{"current":true}');

  const report = await migrateUserData({ from: legacy, to: current });

  assert.equal(report.migrated, true);
  assert.deepEqual(report.copied, ['settings.json']);
  assert.deepEqual(report.skipped, ['accounts.json']);
  assert.equal(report.reason, null);
  assert.equal(await fsp.readFile(path.join(current, 'accounts.json'), 'utf8'), '{"current":true}');
  assert.equal(await fsp.readFile(path.join(current, 'settings.json'), 'utf8'), '{"old":true}');
});

test('a fully established target is never touched by another migration', async t => {
  const { legacy, current } = await fixture(t);
  await writeLegacy(legacy, { 'accounts.json': '{"old":true}', 'settings.json': '{"old":true}' });
  await fsp.mkdir(current, { recursive: true });
  for (const entry of ['accounts.json', 'settings.json']) {
    const body = JSON.stringify({ current: entry });
    await fsp.writeFile(path.join(current, entry), body);
    await fsp.writeFile(path.join(current, `${entry}.bak`), body);
  }

  const report = await migrateUserData({ from: legacy, to: current });

  assert.equal(report.migrated, false);
  assert.equal(report.reason, 'target-already-used');
  assert.deepEqual(report.copied, []);
  for (const entry of ['accounts.json', 'settings.json']) {
    assert.equal(await fsp.readFile(path.join(current, entry), 'utf8'), JSON.stringify({ current: entry }));
  }
});

test('a store the new version already restored from its backup is left alone', async t => {
  const { legacy, current } = await fixture(t);
  await writeLegacy(legacy, { 'settings.json': '{"old":true}' });
  await fsp.mkdir(current, { recursive: true });
  // A store that was prepared by the new version writes both files.
  await fsp.writeFile(path.join(current, 'settings.json'), '{"current":true}');
  await fsp.writeFile(path.join(current, 'settings.json.bak'), '{"current":true}');

  const report = await migrateUserData({ from: legacy, to: current });

  assert.equal(report.migrated, false);
  assert.deepEqual(report.copied, []);
  assert.deepEqual(report.skipped, ['settings.json']);
  assert.equal(await fsp.readFile(path.join(current, 'settings.json'), 'utf8'), '{"current":true}');
});

test('a legacy folder holding one store leaves the other store to the new version', async t => {
  const { legacy, current } = await fixture(t);
  await writeLegacy(legacy, { 'settings.json': '{"language":"zh-CN"}' });

  const report = await migrateUserData({ from: legacy, to: current });

  assert.equal(report.migrated, true);
  assert.deepEqual(report.copied, ['settings.json']);
  assert.deepEqual(report.skipped, []);
  assert.equal(fs.existsSync(path.join(current, 'accounts.json')), false);

  // Nothing left to carry over on the next start, so the folder is done.
  const second = await migrateUserData({ from: legacy, to: current });
  assert.equal(second.migrated, false);
  assert.deepEqual(second.copied, []);
  assert.deepEqual(second.skipped, ['settings.json']);
});

test('migration is idempotent once the new folder holds store files', async t => {
  const { legacy, current } = await fixture(t);
  await writeLegacy(legacy, { 'accounts.json': '{"a":1}', 'settings.json': '{"b":2}' });

  assert.equal((await migrateUserData({ from: legacy, to: current })).migrated, true);
  const second = await migrateUserData({ from: legacy, to: current });

  assert.equal(second.migrated, false);
  assert.deepEqual(second.copied, []);
  assert.deepEqual(second.skipped, ['accounts.json', 'settings.json']);
  for (const marker of ESTABLISHED_MARKERS) {
    if (!marker.endsWith('.bak')) assert.equal(fs.existsSync(path.join(current, marker)), true, marker);
  }
  // Neither a second nor a third run touches a complete target.
  const third = await migrateUserData({ from: legacy, to: current });
  assert.equal(third.migrated, false);
  assert.deepEqual(third.copied, []);
});

test('a fresh install without a legacy folder copies nothing', async t => {
  const { root, current } = await fixture(t);

  const report = await migrateUserData({ from: path.join(root, 'missing'), to: current });

  assert.equal(report.migrated, false);
  assert.equal(report.reason, 'no-legacy-directory');
  assert.equal(fs.existsSync(current), false);
});

test('copy failures never throw and leave the target ready for a normal start', async t => {
  const { legacy, current } = await fixture(t);
  await writeLegacy(legacy, { 'accounts.json': '{"a":1}', 'settings.json': '{"b":2}' });
  const failing = Object.create(fsp);
  failing.copyFile = async () => { throw Object.assign(new Error('locked'), { code: 'EBUSY' }); };

  const report = await migrateUserData({ from: legacy, to: current, fileSystem: failing });

  assert.equal(report.migrated, false);
  assert.equal(report.reason, 'EBUSY');
  assert.deepEqual(report.copied, []);
  assert.equal(fs.existsSync(current), true);
});

test('a copy that stops after the first store is completed on the next start', async t => {
  const { legacy, current } = await fixture(t);
  await writeLegacy(legacy, { 'accounts.json': '{"accounts":[1]}', 'settings.json': '{"language":"zh-CN"}' });
  // settings.json is locked by another process during the first start.
  let locked = true;
  const partlyFailing = Object.create(fsp);
  partlyFailing.copyFile = async (source, destination, mode) => {
    if (locked && path.basename(source) === 'settings.json') {
      throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    }
    return fsp.copyFile(source, destination, mode);
  };
  const first = await migrateUserData({ from: legacy, to: current, fileSystem: partlyFailing });
  assert.equal(first.reason, 'EBUSY');
  assert.deepEqual(first.copied, []);
  // The first store did reach the new folder before the failure, so a later
  // start must not treat the folder as complete.
  assert.equal(await fsp.readFile(path.join(current, 'accounts.json'), 'utf8'), '{"accounts":[1]}');

  locked = false;
  const second = await migrateUserData({ from: legacy, to: current });

  assert.equal(second.migrated, true);
  assert.deepEqual(second.copied, ['settings.json']);
  assert.deepEqual(second.skipped, ['accounts.json']);
  assert.equal(await fsp.readFile(path.join(current, 'settings.json'), 'utf8'), '{"language":"zh-CN"}');
  assert.equal(await fsp.readFile(path.join(current, 'accounts.json'), 'utf8'), '{"accounts":[1]}');
});

test('failures never replace the empty result with a partially listed copy set', async t => {
  const { legacy, current } = await fixture(t);
  await writeLegacy(legacy, { 'accounts.json': '{"a":1}', 'settings.json': '{"b":2}' });
  let copies = 0;
  const failing = Object.create(fsp);
  failing.copyFile = async (source, destination, mode) => {
    copies += 1;
    if (copies > 1) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return fsp.copyFile(source, destination, mode);
  };

  const report = await migrateUserData({ from: legacy, to: current, fileSystem: failing });

  assert.equal(report.migrated, false);
  assert.equal(report.reason, 'EBUSY');
  assert.deepEqual(report.copied, []);
  // The store that already arrived stays; the next start finishes the rest.
  assert.equal(await fsp.readFile(path.join(current, 'accounts.json'), 'utf8'), '{"a":1}');
  assert.equal(fs.existsSync(path.join(current, 'settings.json')), false);
});

test('legacy helper resolves the old folder next to the current one', async t => {
  const { root, legacy, current } = await fixture(t);
  await writeLegacy(legacy, { 'settings.json': '{"theme":"dark"}' });
  const app = { getPath: () => current };

  const report = await migrateLegacyUserData({ app });

  assert.equal(report.migrated, true);
  assert.deepEqual(report.copied, ['settings.json']);
  assert.equal(await fsp.readFile(path.join(current, 'settings.json'), 'utf8'), '{"theme":"dark"}');

  const other = await migrateLegacyUserData({ app: { getPath: () => path.join(root, 'Somewhere Else') } });
  assert.equal(other.migrated, false);
  assert.equal(other.reason, 'unexpected-directory');
});
