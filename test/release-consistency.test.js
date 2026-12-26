const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { verifyReleaseConsistency } = require('../scripts/verify-release-consistency.cjs');

async function fixture(t, version = '3.1.4') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-release-consistency-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = (name, value) => fs.mkdir(path.dirname(path.join(root, name)), { recursive: true })
    .then(() => fs.writeFile(path.join(root, name), value));
  const writeCore = async () => {
    await write('package.json', JSON.stringify({ version }));
    await write('package-lock.json', JSON.stringify({ version, packages: { '': { version } } }));
    for (const name of ['README.md', 'README.en.md']) {
      await write(name, `![Source](https://img.shields.io/badge/Source-v${version}-red.svg)\n`);
    }
    await write('docs/patch-updates.md', `当前基线为 \`v${version}\`。\n`);
  };
  await writeCore();
  return { root, write, writeCore };
}

test('the repository release metadata resolves consistently to the current version', () => {
  const pkg = require('../package.json');
  assert.deepEqual(verifyReleaseConsistency(), { version: pkg.version, tag: `v${pkg.version}` });
  assert.deepEqual(verifyReleaseConsistency({ tag: `v${pkg.version}` }), { version: pkg.version, tag: `v${pkg.version}` });
});

test('lockfile, readme badges, update baseline and tag drift are rejected', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(verifyReleaseConsistency({ directory: f.root, tag: 'v3.1.4' }), { version: '3.1.4', tag: 'v3.1.4' });
  for (const [name, mutation, pattern] of [
    ['package-lock.json', (value) => JSON.stringify({ ...value, version: '3.1.3' }), /package-lock/],
    ['README.en.md', () => 'Source v2.4.0', /source badge/],
    ['docs/patch-updates.md', () => '当前所有用户都在 v1.9.3', /baseline/]
  ]) {
    await f.writeCore();
    const file = path.join(f.root, name);
    const value = name.endsWith('.json') ? JSON.parse(await fs.readFile(file, 'utf8')) : await fs.readFile(file, 'utf8');
    await fs.writeFile(file, mutation(value));
    assert.throws(() => verifyReleaseConsistency({ directory: f.root }), pattern);
  }
  await f.writeCore();
  assert.throws(() => verifyReleaseConsistency({ directory: f.root, tag: 'v3.1.5' }), /does not match package version/);
});
