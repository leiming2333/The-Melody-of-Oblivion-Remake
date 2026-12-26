const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { downloadReleaseForSync } = require('../scripts/download-release-for-sync.cjs');

const tag = 'v2.4.1';
const repository = 'owner/repo';
const commit = 'a'.repeat(40);
const manifestName = 'release-manifest.json';
const packageName = 'The-Melody-of-Oblivion-Remake-Windows-x64.exe';
const macPackageName = 'The-Melody-of-Oblivion-Remake-macOS-arm64.zip';
const patchName = 'patch-v2.4.0-to-v2.4.1-windows-x64.patch';
const patchManifestName = 'patch-manifest.json';
const digest = value => createHash('sha256').update(value).digest('hex');

async function fixture(t, { bindPatches = true, publishPatches = false, mirrorMacPackage = false, candidates = [] } = {}) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-recovery-test-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const output = path.join(workspace, 'release');
  const binary = 'package bytes';
  const macZip = 'canonical macOS ZIP bytes';
  const delta = 'patch bytes';
  const patch = { name: patchName, asset: packageName, size: Buffer.byteLength(delta), sha256: digest(delta),
    fromSha256: digest('old package bytes'), toSha256: digest(binary), toSize: Buffer.byteLength(binary) };
  const patchManifest = JSON.stringify({ schemaVersion: 1, from: 'v2.4.0', to: tag, patches: [patch] });
  const packages = [{ name: packageName, size: Buffer.byteLength(binary), sha256: digest(binary) }];
  if (mirrorMacPackage) packages.push({ name: macPackageName, size: Buffer.byteLength(macZip), sha256: digest(macZip) });
  const manifest = JSON.stringify({ tag, version: tag.slice(1), commit, assets: packages,
    ...(bindPatches ? { patchManifest: { size: Buffer.byteLength(patchManifest), sha256: digest(patchManifest) } } : {}) });
  const base = { [manifestName]: manifest, [packageName]: binary };
  const macFiles = mirrorMacPackage ? {
    [macPackageName]: macZip,
    [`${macPackageName}.sha256`]: `${digest(macZip)}  ${macPackageName}\n`,
    [`${macPackageName}.sig`]: 'macOS ZIP signature',
    [`${macPackageName}.sha256.sig`]: 'macOS ZIP checksum signature'
  } : {};
  const patches = {
    [patchName]: delta,
    [`${patchName}.sig`]: 'patch signature',
    [patchManifestName]: patchManifest,
    [`${patchManifestName}.sig`]: 'manifest signature',
    [`${patchManifestName}.sha256`]: `${digest(patchManifest)}  ${patchManifestName}\n`,
    [`${patchManifestName}.sha256.sig`]: 'checksum signature'
  };
  const githubFiles = publishPatches ? { ...base, ...patches } : base;
  const assets = Object.entries(githubFiles).map(([name, bytes]) => ({ name, size: Buffer.byteLength(bytes) }));
  const restoredCandidates = [];
  const restore = async (args, files) => {
    const directory = args[args.indexOf('--dir') + 1];
    await fs.mkdir(directory, { recursive: true });
    for (const [name, bytes] of Object.entries(files)) await fs.writeFile(path.join(directory, name), bytes);
  };
  const gh = async args => {
    if (args[0] === 'api') return JSON.stringify([{ workflow_runs: candidates.map((_, index) => ({
      id: index + 1, head_branch: tag, head_sha: commit, conclusion: 'success', event: 'push'
    })) }]);
    if (args[0] === 'run' && args[1] === 'download') {
      const candidate = candidates[Number(args[2]) - 1];
      restoredCandidates.push(candidate);
      const files = { ...base, ...macFiles, ...(candidate === 'missing-patches' ? {} : patches) };
      if (candidate === 'missing-signature') delete files[`${patchManifestName}.sha256.sig`];
      if (candidate === 'missing-mac-signature') delete files[`${macPackageName}.sha256.sig`];
      if (candidate === 'unbound-manifest') {
        files[patchManifestName] += '\n';
        files[`${patchManifestName}.sha256`] = `${digest(files[patchManifestName])}  ${patchManifestName}\n`;
      }
      await restore(args, files);
      return '';
    }
    if (args[1] === 'view') return JSON.stringify({ tagName: tag, isDraft: false, assets });
    if (args[1] === 'download') {
      await restore(args, args.includes('--skip-existing') ? githubFiles : { [manifestName]: manifest });
      return '';
    }
    assert.fail(`Unexpected GitHub command ${args.join(' ')}`);
  };
  return { output, restoredCandidates, run: () => downloadReleaseForSync(output, tag, repository, gh) };
}

test('release recovery skips artifacts missing files or the bound patch manifest', async t => {
  const candidates = ['missing-patches', 'missing-signature', 'unbound-manifest', 'complete'];
  const recovery = await fixture(t, { candidates });
  await recovery.run();
  assert.deepEqual(recovery.restoredCandidates, candidates);
  assert.equal(await fs.readFile(path.join(recovery.output, patchName), 'utf8'), 'patch bytes');
});

test('release recovery fails when neither source contains the bound patch manifest', async t => {
  const recovery = await fixture(t);
  await assert.rejects(recovery.run(), /GitHub Release lacks patch-manifest\.json/);
  await assert.rejects(fs.stat(recovery.output), { code: 'ENOENT' });
});

test('release recovery requires a mirror-only canonical macOS ZIP and its sidecars', async t => {
  const candidates = ['missing-mac-signature', 'complete'];
  const recovery = await fixture(t, { candidates, mirrorMacPackage: true });
  await recovery.run();
  assert.deepEqual(recovery.restoredCandidates, candidates);
  assert.equal(await fs.readFile(path.join(recovery.output, macPackageName), 'utf8'), 'canonical macOS ZIP bytes');
  assert.equal(await fs.readFile(path.join(recovery.output, `${macPackageName}.sha256.sig`), 'utf8'),
    'macOS ZIP checksum signature');
});

test('historical releases can recover public patches from GitHub without an Actions artifact', async t => {
  const recovery = await fixture(t, { bindPatches: false, publishPatches: true });
  await recovery.run();
  assert.equal(await fs.readFile(path.join(recovery.output, patchName), 'utf8'), 'patch bytes');
});
