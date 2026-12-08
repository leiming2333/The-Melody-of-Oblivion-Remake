'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { assertTag } = require('./release-assets.cjs');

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

async function completeBundle(directory, publishedManifest, expectedFiles) {
  const candidate = await fs.readFile(path.join(directory, manifestName)).catch(() => null);
  if (!candidate?.equals(publishedManifest)) return false;
  for (const [name, size] of expectedFiles) {
    if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') return false;
    const info = await fs.lstat(path.join(directory, name)).catch(() => null);
    if (!info?.isFile() || !info.size || (size != null && size !== info.size)) return false;
  }
  return true;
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
    for (const { name, size, archiveOf } of manifest.assets) {
      expectedFiles.set(name, size);
      if (archiveOf && !githubAssets.has(name)) {
        for (const suffix of ['.sha256', '.sig', '.sha256.sig']) expectedFiles.set(name + suffix, null);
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
      if (downloaded && await completeBundle(bundle, publishedManifest, expectedFiles)) {
        await fs.writeFile(path.join(bundle, 'release.json'), JSON.stringify(release));
        await fs.rename(bundle, destination);
        console.log(`Using ${bundleName} from Build & Release run ${build.id}.`);
        return;
      }
      console.warn(`Actions run ${build.id} has no downloadable complete bundle matching GitHub release ${tag}.`);
    }

    const missing = manifest.assets.filter(asset => !githubAssets.has(asset.name));
    if (missing.length) {
      throw new Error(`No matching ${bundleName} was available for ${tag}. GitHub Release lacks ${missing.map(asset => asset.name).join(', ')}. Recover the original full bundle from Actions or a retained copy.`);
    }
    await run(['release', 'download', ...releaseArgs, '--dir', published, '--skip-existing',
      ...releasePatterns.flatMap(pattern => ['--pattern', pattern])]);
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
