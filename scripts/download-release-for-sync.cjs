'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { assertTag, verifyPatchManifest } = require('./release-assets.cjs');
const { PATCH_MANIFEST_NAME } = require('../src/main/updater/update-patch');

const exec = promisify(execFile);
const bundleName = 'verified-release-bundle';
const manifestName = 'release-manifest.json';
const releasePatterns = [
  '*-Windows-*.exe', '*-Linux-*.AppImage', '*-Windows-*.zip', '*-Linux-*.zip', '*-macOS-*.zip',
  manifestName, 'patch-*', '*.sig', '*.sha256', 'SHA256SUMS'
];

async function gh(args) {
  return (await exec('gh', args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024 })).stdout;
}

async function matchingRuns(repository, tag, commit, run) {
  const pages = JSON.parse(await run(['api', '--paginate', '--slurp',
    `repos/${repository}/actions/workflows/build.yml/runs?branch=${tag}&head_sha=${commit}&status=completed&per_page=100`]));
  return pages.flatMap(page => page.workflow_runs).filter(candidate => (
    candidate.head_branch === tag && candidate.head_sha === commit &&
    ['success', 'failure'].includes(candidate.conclusion) &&
    ['push', 'workflow_dispatch'].includes(candidate.event)
  ));
}

async function hasReleaseFiles(directory, expectedFiles) {
  for (const [name, size] of expectedFiles) {
    if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') return false;
    const info = await fs.lstat(path.join(directory, name)).catch(() => null);
    if (!info?.isFile() || !info.size || (size != null && size !== info.size)) return false;
  }
  return true;
}

async function completeBundle(directory, publishedManifest, expectedFiles, manifest) {
  const candidate = await fs.readFile(path.join(directory, manifestName)).catch(() => null);
  if (!candidate?.equals(publishedManifest) || !await hasReleaseFiles(directory, expectedFiles)) return false;
  if (!manifest.patchManifest) return true;
  const patchManifest = await verifyPatchManifest(directory, manifest).catch(() => null);
  if (!patchManifest) return false;
  const patchNames = [PATCH_MANIFEST_NAME, `${PATCH_MANIFEST_NAME}.sha256`,
    ...patchManifest.patches.map(patch => patch.name)];
  return hasReleaseFiles(directory, patchNames.map(name => [`${name}.sig`, null]));
}

async function downloadReleaseForSync(output, tag, repository, run = gh) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || !/^[\w.-]+\/[\w.-]+$/.test(repository || '')) {
    throw new Error('Invalid release tag or GitHub repository');
  }
  const destination = path.resolve(output);
  const workspace = path.dirname(destination);
  const scratch = await fs.mkdtemp(path.join(workspace, '.release-recovery-'));
  try {
    const releaseArgs = [tag, '--repo', repository];
    const release = JSON.parse(await run(['release', 'view', ...releaseArgs,
      '--json', 'tagName,name,url,body,publishedAt,assets,isDraft']));
    if (release.isDraft || release.tagName !== tag) throw new Error(`GitHub release ${tag} is not published`);
    const githubAssets = new Map(release.assets.map(({ name, size }) => [name, size]));
    const published = path.join(scratch, 'published');
    await fs.mkdir(published);
    await run(['release', 'download', ...releaseArgs, '--dir', published, '--pattern', manifestName]);
    const publishedManifest = await fs.readFile(path.join(published, manifestName));
    const manifest = JSON.parse(publishedManifest);
    assertTag(tag, manifest.version);
    if (manifest.tag !== tag || !/^[\da-f]{40}$/.test(manifest.commit)) throw new Error('Invalid published release identity');

    const expectedFiles = new Map(githubAssets);
    for (const { name, size } of manifest.assets) {
      expectedFiles.set(name, size);
      if (name.endsWith('.zip') && !githubAssets.has(name)) {
        for (const suffix of ['.sha256', '.sig', '.sha256.sig']) {
          const sidecar = name + suffix;
          if (!expectedFiles.has(sidecar)) expectedFiles.set(sidecar, null);
        }
      }
    }
    const runs = await matchingRuns(repository, tag, manifest.commit, run).catch(() => {
      console.warn(`Unable to list Actions bundles for ${tag}; checking GitHub release assets.`);
      return [];
    });
    for (const build of runs) {
      const bundle = path.join(scratch, String(build.id));
      const downloaded = await run(['run', 'download', String(build.id), '--repo', repository,
        '--name', bundleName, '--dir', bundle]).then(() => true, () => false);
      if (downloaded && await completeBundle(bundle, publishedManifest, expectedFiles, manifest)) {
        await fs.writeFile(path.join(bundle, 'release.json'), JSON.stringify(release));
        await fs.rename(bundle, destination);
        console.log(`Using ${bundleName} from Build & Release run ${build.id}.`);
        return;
      }
      console.warn(`Actions run ${build.id} has no downloadable complete bundle matching GitHub release ${tag}.`);
    }

    const mirrorFiles = manifest.assets.map(asset => asset.name);
    if (manifest.patchManifest) mirrorFiles.push(PATCH_MANIFEST_NAME);
    const missing = mirrorFiles.filter(name => !githubAssets.has(name));
    if (missing.length) {
      throw new Error(`No matching ${bundleName} was available for ${tag}. GitHub Release lacks ${missing.join(', ')}. Recover the original full bundle from Actions or a retained copy.`);
    }
    await run(['release', 'download', ...releaseArgs, '--dir', published, '--skip-existing',
      ...releasePatterns.flatMap(pattern => ['--pattern', pattern])]);
    if (manifest.patchManifest && !await completeBundle(published, publishedManifest, expectedFiles, manifest)) {
      throw new Error(`GitHub Release lacks files required by the published manifest for ${tag}. Recover the original full bundle from Actions or a retained copy.`);
    }
    await fs.writeFile(path.join(published, 'release.json'), JSON.stringify(release));
    await fs.rename(published, destination);
    console.log(`Using published GitHub release assets for ${tag}.`);
  } finally {
    if (path.dirname(path.resolve(scratch)) === workspace) await fs.rm(scratch, { recursive: true, force: true });
  }
}

if (require.main === module) downloadReleaseForSync(process.argv[2], process.env.RELEASE_TAG, process.env.GH_REPO)
  .catch(error => { console.error(error.message); process.exitCode = 1; });

module.exports = { downloadReleaseForSync };
