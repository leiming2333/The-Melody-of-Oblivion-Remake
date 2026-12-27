'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { hashFile, verifyManifest, verifyPatchManifest, assertTag, checksumLines } = require('./release-assets.cjs');
const { PATCH_MANIFEST_NAME } = require('../src/main/updater/update-patch');
const exec = promisify(execFile);
const { verifyAssetSignature } = require('../src/main/updater/release-signature');

async function verifyPublicationFiles(directory, manifest, keys = require('../src/main/updater/release-trust.json').keys) {
  const patches = await verifyPatchManifest(directory, manifest);
  const patchFiles = patches ? [PATCH_MANIFEST_NAME, `${PATCH_MANIFEST_NAME}.sha256`, ...patches.patches.map(patch => patch.name)] : [];
  const sbomName = 'sbom.cdx.json';
  const hasSbom = (await fs.readdir(directory)).includes(sbomName);
  const sbomFiles = [];
  const expected = [
    'release-manifest.json', 'SHA256SUMS',
    ...manifest.assets.flatMap(asset => [asset.name, `${asset.name}.sha256`]),
    ...patchFiles,
    ...(hasSbom ? [sbomName] : [])
  ];
  if (keys.length) {
    for (const name of [...expected]) {
      const file = path.join(directory, name);
      const signature = verifyAssetSignature(await fs.readFile(`${file}.sig`, 'utf8'), {
        tag: manifest.tag, name, size: (await fs.stat(file)).size
      }, keys);
      if (await hashFile(file) !== signature.sha256) throw new Error(`Signed release asset mismatch: ${name}`);
      expected.push(`${name}.sig`);
      if (hasSbom && name === sbomName) sbomFiles.push(name, `${name}.sig`);
    }
    patchFiles.push(...patchFiles.map(name => `${name}.sig`));
  } else if (hasSbom) {
    sbomFiles.push(sbomName);
  }
  expected.sort();
  if (JSON.stringify((await fs.readdir(directory)).sort()) !== JSON.stringify(expected)) throw new Error('Publication directory contains missing or unexpected files');
  for (const asset of manifest.assets) {
    if (await fs.readFile(path.join(directory, `${asset.name}.sha256`), 'utf8') !== `${asset.sha256}  ${asset.name}\n`) throw new Error(`Invalid checksum sidecar: ${asset.name}`);
  }
  const sums = checksumLines(manifest.assets);
  if (await fs.readFile(path.join(directory, 'SHA256SUMS'), 'utf8') !== sums) throw new Error('Invalid SHA256SUMS');
  return { bundleFiles: expected, patchFiles, sbomFiles };
}

async function gh(args) {
  const result = await exec('gh', args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  return result.stdout;
}

async function assertSameAssets(local, remote, fileSets) {
  const actual = (await fs.readdir(remote)).sort();
  const expectedSets = fileSets ?? [(await fs.readdir(local)).sort()];
  if (!expectedSets.some(names => names.length === actual.length && names.every((name, index) => name === actual[index]))) {
    throw new Error('Published release asset set is immutable; use a new version');
  }
  for (const name of actual) {
    if (await hashFile(path.join(local, name)) !== await hashFile(path.join(remote, name))) throw new Error(`Published release asset is immutable: ${name}; use a new version`);
  }
}

async function publishRelease(directory, tag, repository, run = gh, {
  trustedKeys = require('../src/main/updater/release-trust.json').keys, requireSignatures = true, draftOnly = false
} = {}) {
  if (requireSignatures) require('./sign-release.cjs').assertTrustedKeys(trustedKeys);
  const manifest = JSON.parse(await fs.readFile(path.join(directory, 'release-manifest.json'), 'utf8'));
  assertTag(tag, manifest.version);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository || '')) throw new Error('Invalid GitHub repository');
  await verifyManifest(directory, manifest);
  const { bundleFiles, patchFiles } = await verifyPublicationFiles(directory, manifest, trustedKeys);
  const zipFiles = ({ name }) => [name, `${name}.sha256`, `${name}.sig`, `${name}.sha256.sig`];
  // Only the download wrappers (a .zip that repackages another target) are
  // storage-only. macOS ships as a .zip natively, so selecting by extension
  // would drop it from the GitHub release — the wrapper is the distinguishing
  // field, not the suffix.
  const wrapperAssets = manifest.assets.filter(asset => asset.archiveOf);
  const wrapperFiles = new Set(wrapperAssets.flatMap(zipFiles));
  const previousGitHubFiles = bundleFiles.filter(name => !wrapperFiles.has(name));
  const storageFiles = new Set([...wrapperAssets.flatMap(zipFiles), ...patchFiles]);
  const files = bundleFiles.filter(name => !storageFiles.has(name));
  const taggedCommit = (await run(['api', `repos/${repository}/commits/${tag}`, '--jq', '.sha'])).trim();
  if (taggedCommit !== manifest.commit) throw new Error('Remote release tag does not point to the verified source commit');
  let existing;
  try { existing = JSON.parse(await run(['api', `repos/${repository}/releases/tags/${tag}`])); }
  catch (error) { if (!/HTTP 404/.test(error.stderr || error.message)) throw error; }
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-release-verify-'));
  try {
    if (existing && !existing.draft) {
      await run(['release', 'download', tag, '--repo', repository, '--dir', temporary]);
      await assertSameAssets(directory, temporary, [files, previousGitHubFiles, bundleFiles]);
      return { reused: true };
    }
    if (!existing) {
      const notes = path.resolve(__dirname, `../.github/notes/${tag}.md`);
      const hasNotes = await fs.stat(notes).then(stat => stat.isFile(), () => false);
      await run(['release', 'create', tag, '--repo', repository, '--verify-tag', '--draft',
        ...(hasNotes ? ['--notes-file', notes] : ['--generate-notes', '--notes',
          'macOS 安装包及各平台 ZIP 可从[官网下载](https://www.melodyoblivion.xyz/)。'])]);
    }
    // Only drafts may be repaired. Published tags never reach this overwrite path.
    for (const { name } of existing?.assets ?? []) {
      if (storageFiles.has(name)) await run(['release', 'delete-asset', tag, name, '--repo', repository, '--yes']);
    }
    await run(['release', 'upload', tag, '--repo', repository, '--clobber', ...files.map(name => path.join(directory, name))]);
    await run(['release', 'download', tag, '--repo', repository, '--dir', temporary]);
    await assertSameAssets(directory, temporary, [files]);
    if (!draftOnly) await run(['release', 'edit', tag, '--repo', repository, '--draft=false']);
    return { reused: false };
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}

const draftOnly = process.argv.includes('--draft-only');
if (require.main === module) publishRelease(process.argv[2], process.env.RELEASE_TAG,
  process.env.GH_REPO || process.env.GITHUB_REPOSITORY, undefined, { draftOnly })
  .then(result => console.log(result.reused ? 'Published release already matches.'
    : draftOnly ? 'Verified draft is ready for mirror synchronization.' : 'Complete verified release published.'))
  .catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { publishRelease, assertSameAssets, verifyPublicationFiles };
