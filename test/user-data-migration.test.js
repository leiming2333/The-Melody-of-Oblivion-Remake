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

test('an established target is never overwritten by a second migration', async t => {
  const { legacy, current } = await fixture(t);
  await writeLegacy(legacy, { 'accounts.json': '{"old":true}', 'settings.json': '{"old":true}' });
  await fsp.mkdir(current, { recursive: true });
  await fsp.writeFile(path.join(current, 'accounts.json'), '{"current":true}');

  const report = await migrateUserData({ from: legacy, to: current });

  assert.equal(report.migrated, false);
  assert.equal(report.reason, 'target-already-used');
  assert.equal(await fsp.readFile(path.join(current, 'accounts.json'), 'utf8'), '{"current":true}');
  assert.equal(fs.existsSync(path.join(current, 'settings.json')), false);
});

test('migration is idempotent once the new folder holds store files', async t => {
  const { legacy, current } = await fixture(t);
  await writeLegacy(legacy, { 'accounts.json': '{"a":1}', 'settings.json': '{"b":2}' });

  assert.equal((await migrateUserData({ from: legacy, to: current })).migrated, true);
  const second = await migrateUserData({ from: legacy, to: current });

  assert.equal(second.migrated, false);
  assert.equal(second.reason, 'target-already-used');
  for (const marker of ESTABLISHED_MARKERS) {
    if (marker === 'accounts.json' || marker === 'settings.json') {
      assert.equal(fs.existsSync(path.join(current, marker)), true, marker);
    }
  }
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
