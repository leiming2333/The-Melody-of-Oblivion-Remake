const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { RecoverableJsonStore } = require('../src/main/recoverable-json-store');
const { AccountStore, offlineUuid } = require('../src/main/accounts/account-store');
const { prepareStore } = require('../src/main/store-preparation');

const DAY_MS = 24 * 60 * 60 * 1000;

async function temporaryDirectory(t, prefix) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

async function writeAged(filePath, content, mtimeMs) {
  await fs.writeFile(filePath, content);
  const date = new Date(mtimeMs);
  await fs.utimes(filePath, date, date);
}

async function setAge(filePath, mtimeMs) {
  const date = new Date(mtimeMs);
  await fs.utimes(filePath, date, date);
}

function quarantineName(basename, suffix) {
  return `${basename}.corrupt-${suffix}`;
}

test('pruneQuarantine removes only exact-pattern old files beyond the newest keep count', async (t) => {
  const root = await temporaryDirectory(t, 'melody-quarantine-policy-');
  const base = Date.now() + 10_000_000;
  const maxAgeMs = 10_000;

  // Scenario A: all files are old; the newest `keep` copies survive.
  const oldDir = path.join(root, 'old');
  await fs.mkdir(oldDir);
  const oldFile = path.join(oldDir, 'accounts.json');
  const oldStore = new RecoverableJsonStore(oldFile, { validate: () => {}, label: 'test' });
  const oldCandidates = [
    ['0000000000000001', base - 100_000, 10],
    ['0000000000000002', base - 200_000, 20],
    ['0000000000000003', base - 300_000, 30],
    ['0000000000000004', base - 400_000, 40]
  ];
  for (const [suffix, mtimeMs, size] of oldCandidates) {
    await writeAged(
      path.join(oldDir, quarantineName('accounts.json', suffix)),
      'x'.repeat(size),
      mtimeMs
    );
  }
  const oldResult = await oldStore.pruneQuarantine({ keep: 2, maxAgeMs, now: base });
  assert.deepEqual(oldResult, { removed: 2, kept: 2, bytesFreed: 70 });
  const remainingOld = (await fs.readdir(oldDir)).sort();
  assert.deepEqual(remainingOld, [
    quarantineName('accounts.json', '0000000000000001'),
    quarantineName('accounts.json', '0000000000000002')
  ]);

  // Scenario B: files newer than maxAgeMs are kept even beyond `keep`.
  const recentDir = path.join(root, 'recent');
  await fs.mkdir(recentDir);
  const recentStore = new RecoverableJsonStore(path.join(recentDir, 'accounts.json'), {
    validate: () => {},
    label: 'test'
  });
  await writeAged(path.join(recentDir, quarantineName('accounts.json', 'aaaaaaaaaaaaaaaa')), '12345', base - 1_000);
  await writeAged(path.join(recentDir, quarantineName('accounts.json', 'bbbbbbbbbbbbbbbb')), '123456', base - 2_000);
  await writeAged(path.join(recentDir, quarantineName('accounts.json', 'cccccccccccccccc')), '1234567', base - 20_000);
  const recentResult = await recentStore.pruneQuarantine({ keep: 1, maxAgeMs, now: base });
  assert.deepEqual(recentResult, { removed: 1, kept: 2, bytesFreed: 7 });
  assert.deepEqual((await fs.readdir(recentDir)).sort(), [
    quarantineName('accounts.json', 'aaaaaaaaaaaaaaaa'),
    quarantineName('accounts.json', 'bbbbbbbbbbbbbbbb')
  ]);

  // Scenario C: names, directories and symlinks outside the exact pattern are untouched.
  const exactDir = path.join(root, 'exact');
  await fs.mkdir(exactDir);
  const exactStore = new RecoverableJsonStore(path.join(exactDir, 'settings.json'), {
    validate: () => {},
    label: 'test'
  });
  const untouched = [
    'settings.json.corrupt-FEDCBA9876543210',
    'settings.json.corrupt-0123456789abcde',
    'settings.json.corrupt-0123456789abcdef0',
    'settings.json.corrupt-gggggggggggggggg',
    'settings.json.corrupt-0123456789abcdef.bak',
    'other.json.corrupt-0123456789abcdef',
    'settings.json.bak.corrupt-0123456789abcdef',
    'notes.txt'
  ];
  for (const name of untouched) {
    await writeAged(path.join(exactDir, name), 'keep', base - 100_000);
  }
  await fs.mkdir(path.join(exactDir, 'settings.json.corrupt-1111111111111111'));
  await setAge(path.join(exactDir, 'settings.json.corrupt-1111111111111111'), base - 100_000);
  const removable = path.join(exactDir, 'settings.json.corrupt-0123456789abcdef');
  await writeAged(removable, 'drop', base - 100_000);
  const symlinkTarget = path.join(exactDir, 'symlink-target.txt');
  await writeAged(symlinkTarget, 'target content', base - 100_000);
  const symlinkPath = path.join(exactDir, 'settings.json.corrupt-2222222222222222');
  let symlinkCreated = false;
  let symlinkDirectoryTarget = null;
  try {
    await fs.symlink(symlinkTarget, symlinkPath, 'file');
    symlinkCreated = true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'EINVAL'].includes(error.code)) throw error;
    if (process.platform === 'win32') {
      symlinkDirectoryTarget = path.join(exactDir, 'symlink-dir-target');
      await fs.mkdir(symlinkDirectoryTarget);
      await fs.writeFile(path.join(symlinkDirectoryTarget, 'inside.txt'), 'inside target');
      try {
        await fs.symlink(symlinkDirectoryTarget, symlinkPath, 'junction');
        symlinkCreated = true;
      } catch (junctionError) {
        if (!['EPERM', 'EACCES', 'ENOSYS', 'EINVAL'].includes(junctionError.code)) {
          throw junctionError;
        }
      }
    }
  }

  const exactResult = await exactStore.pruneQuarantine({ keep: 0, maxAgeMs: 1_000, now: base });
  assert.deepEqual(exactResult, { removed: 1, kept: 0, bytesFreed: 4 });
  await assert.rejects(fs.access(removable), { code: 'ENOENT' });
  for (const name of untouched) {
    assert.equal(await fs.readFile(path.join(exactDir, name), 'utf8'), 'keep', name);
  }
  assert.equal((await fs.lstat(path.join(exactDir, 'settings.json.corrupt-1111111111111111'))).isDirectory(), true);
  assert.equal(await fs.readFile(symlinkTarget, 'utf8'), 'target content');
  if (symlinkCreated) {
    assert.equal((await fs.lstat(symlinkPath)).isSymbolicLink(), true);
    if (symlinkDirectoryTarget) {
      assert.equal(
        await fs.readFile(path.join(symlinkDirectoryTarget, 'inside.txt'), 'utf8'),
        'inside target'
      );
    } else {
      assert.equal(await fs.readFile(symlinkPath, 'utf8'), 'target content');
    }
  }
});

test('pruneQuarantine never deletes the active recovery copy and never reads or repairs the primary', async (t) => {
  const root = await temporaryDirectory(t, 'melody-quarantine-active-');
  const base = 1_800_000_000_000;
  const file = path.join(root, 'accounts.json');
  const store = new AccountStore(file);
  await store.addOffline('Original_01');
  await fs.writeFile(file, '{broken');
  await store.getState();
  const activePath = store.recovery.quarantinePath;
  assert.equal(path.basename(activePath).startsWith('accounts.json.corrupt-'), true);
  assert.equal(await fs.readFile(activePath, 'utf8'), '{broken');
  await setAge(activePath, base - 100_000);

  const otherNew = path.join(root, quarantineName('accounts.json', 'bbbbbbbbbbbbbbbb'));
  const otherOld = path.join(root, quarantineName('accounts.json', 'cccccccccccccccc'));
  await writeAged(otherNew, 'new', base - 50_000);
  await writeAged(otherOld, 'oldest', base - 200_000);
  const result = await store.storage.pruneQuarantine({ keep: 1, maxAgeMs: 1_000, now: base });
  assert.deepEqual(result, { removed: 1, kept: 2, bytesFreed: 6 });
  assert.equal(await fs.readFile(activePath, 'utf8'), '{broken');
  assert.equal(await fs.readFile(otherNew, 'utf8'), 'new');
  await assert.rejects(fs.access(otherOld), { code: 'ENOENT' });
  assert.deepEqual(store.recovery, {
    filePath: file,
    backupPath: `${file}.bak`,
    quarantinePath: activePath
  });

  // Missing directories are not created.
  const missingDir = path.join(root, 'missing', 'nested');
  const missingStore = new RecoverableJsonStore(path.join(missingDir, 'config.json'), {
    validate: () => {},
    label: 'test'
  });
  assert.deepEqual(await missingStore.pruneQuarantine({ now: base }), {
    removed: 0, kept: 0, bytesFreed: 0
  });
  await assert.rejects(fs.access(missingDir), { code: 'ENOENT' });

  // A corrupt primary without an explicit read() is not quarantined or repaired.
  const untouchedDir = path.join(root, 'untouched');
  await fs.mkdir(untouchedDir);
  const untouchedFile = path.join(untouchedDir, 'accounts.json');
  await fs.writeFile(untouchedFile, '{corrupt without read');
  await fs.writeFile(`${untouchedFile}.bak`, JSON.stringify({ version: 4, currentId: null, accounts: [] }));
  const untouchedStore = new AccountStore(untouchedFile);
  await untouchedStore.storage.pruneQuarantine({ now: base });
  assert.equal(untouchedStore.recovery, null);
  assert.equal(await fs.readFile(untouchedFile, 'utf8'), '{corrupt without read');
  assert.deepEqual((await fs.readdir(untouchedDir)).sort(), ['accounts.json', 'accounts.json.bak']);
});

test('prepareStore prunes old quarantine copies after a successful read and never fails from cleanup', async (t) => {
  const root = await temporaryDirectory(t, 'melody-quarantine-prepare-');
  const file = path.join(root, 'accounts.json');
  const store = new AccountStore(file);
  await store.addOffline('Prepared_01');
  const now = Date.now();
  const suffixes = ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', 'cccccccccccccccc', 'dddddddddddddddd'];
  for (let index = 0; index < suffixes.length; index += 1) {
    await writeAged(
      path.join(root, quarantineName('accounts.json', suffixes[index])),
      `old-${index}`,
      now - (40 + index) * DAY_MS
    );
  }
  const state = await prepareStore(store);
  assert.equal(state.currentId, `offline:${offlineUuid('Prepared_01')}`);
  const remaining = (await fs.readdir(root)).filter((name) => /^accounts\.json\.corrupt-[0-9a-f]{16}$/.test(name));
  assert.deepEqual(remaining.sort(), suffixes.slice(0, 3).map((suffix) => quarantineName('accounts.json', suffix)));

  let calls = 0;
  const originalPrune = store.storage.pruneQuarantine.bind(store.storage);
  store.storage.pruneQuarantine = async () => {
    calls += 1;
    throw new Error('prune failed');
  };
  const stillPrepared = await prepareStore(store);
  assert.equal(stillPrepared.currentId, state.currentId);
  assert.equal(calls, 1);
  store.storage.pruneQuarantine = originalPrune;

  const corruptRoot = path.join(root, 'corrupt');
  await fs.mkdir(corruptRoot);
  const corruptFile = path.join(corruptRoot, 'accounts.json');
  await fs.writeFile(corruptFile, '{corrupt');
  const corruptStore = new AccountStore(corruptFile);
  let corruptPruneCalls = 0;
  corruptStore.storage.pruneQuarantine = async () => {
    corruptPruneCalls += 1;
    return { removed: 0, kept: 0, bytesFreed: 0 };
  };
  await assert.rejects(prepareStore(corruptStore), { code: 'CONFIG_CORRUPT' });
  assert.equal(corruptPruneCalls, 0);
});

test('account quarantine copies are still scrubbed when corruption is first preserved', async (t) => {
  const root = await temporaryDirectory(t, 'melody-quarantine-scrub-');
  const file = path.join(root, 'accounts.json');
  await fs.writeFile(file, JSON.stringify({
    version: 4,
    currentId: 'microsoft:broken',
    accounts: [{
      id: 'microsoft:broken',
      type: 'microsoft',
      name: 'Player_01',
      uuid: 12345,
      accessToken: 'super-secret-access-token',
      microsoftRefreshToken: 'super-secret-refresh-token',
      clientToken: 'super-secret-client-token'
    }]
  }));
  const store = new AccountStore(file);
  await assert.rejects(store.getState(), (error) => error.code === 'CONFIG_CORRUPT');
  const copies = (await fs.readdir(root)).filter((name) => /^accounts\.json\.corrupt-[0-9a-f]{16}$/.test(name));
  assert.equal(copies.length, 1);
  const preserved = await fs.readFile(path.join(root, copies[0]), 'utf8');
  assert.equal(preserved.includes('super-secret-access-token'), false);
  assert.equal(preserved.includes('super-secret-refresh-token'), false);
  assert.equal(preserved.includes('super-secret-client-token'), false);
  assert.equal(preserved.includes('[REDACTED]'), true);
});
