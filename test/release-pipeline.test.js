const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { targets, matrix, selectReleaseTargets } = require('../scripts/release-targets.cjs');
const windowsTargets = targets.filter(target => target.platform === 'win32');
const { versions, assertToolchain } = require('../scripts/toolchain.cjs');
const { selectTarget } = require('../scripts/build.cjs');
const { createDownloadArchive } = require('../scripts/download-archive.cjs');
const { hashFile, prepareRelease, collectPackages, verifyManifest } = require('../scripts/release-assets.cjs');
const { publishRelease } = require('../scripts/publish-release.cjs');
const version = require('../package.json').version;
const commit = 'a'.repeat(40);

async function fixture(t, selectedTargets = targets) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-release-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const input = path.join(root, 'input');
  const smoke = path.join(root, 'smoke');
  const output = path.join(root, 'output');
  await fs.mkdir(smoke, { recursive: true });
  const lockSha256 = await hashFile(path.join(__dirname, '../package-lock.json'));
  for (const target of selectedTargets) {
    const directory = path.join(input, target.id);
    await fs.mkdir(directory, { recursive: true });
    const file = path.join(directory, target.filename);
    const contents = Buffer.from(`package-${target.id}`);
    await fs.writeFile(file, contents);
    let archive;
    if (target.archiveFilename !== target.filename) {
      const archiveFile = path.join(directory, target.archiveFilename);
      await createDownloadArchive(file, archiveFile, { executable: target.platform === 'linux' });
      archive = { name: target.archiveFilename, size: (await fs.stat(archiveFile)).size, sha256: await hashFile(archiveFile) };
    }
    await fs.writeFile(path.join(directory, 'build-metadata.json'), JSON.stringify({
      target: target.id, version, commit, sourceDirty: false, lockSha256, toolchain: versions,
      filename: target.filename, size: contents.length, sha256: await hashFile(file), archive
    }));
    const evidence = target.emulated
      ? { native: false, verification: 'emulated', emulatedBy: target.emulatedBy }
      : { native: true, verification: 'native' };
    if (target.smokeRunner) await fs.writeFile(path.join(smoke, `smoke-${target.id}.json`), JSON.stringify({
      ok: true, packaged: true, platform: target.platform, arch: target.arch, version,
      artifact: target.filename, artifactSha256: await hashFile(file), ...evidence
    }));
    if (target.smokeRunner) await fs.writeFile(path.join(smoke, `upgrade-${target.id}.json`), JSON.stringify({
      ok: true, target: target.id, version, artifact: target.filename, artifactSha256: await hashFile(file),
      upgrades: 2, previousBackupPreserved: true, olderManagedBackupCleaned: true,
      ...(target.platform === 'darwin' ? { manualPermissionFallbackPassed: true } : {}),
      previousVersion: '0.0.0', ...evidence,
      previousReport: { ok: true, packaged: true, version: '0.0.0', arch: target.arch, platform: target.platform, ...evidence }
    }));
  }
  const prepare = () => prepareRelease(input, output, { tag: `v${version}`, version, commit, smokeDirectory: smoke,
    requestedTargets: selectedTargets.map(target => target.id).join(',') });
  return { root, input, output, smoke, prepare };
}

test('all eight targets share one definition, with seven native runtime gates', () => {
  assert.equal(matrix().include.length, 8);
  assert.equal(matrix(true).include.length, 7);
  // linux-armv7l ships without a runtime gate: qemu-user cannot execute an
  // AppImage runtime, so the emulated path stays available but unused.
  assert.equal(targets.find(target => !target.smokeRunner).id, 'linux-armv7l');
  assert.equal(targets.filter(target => target.emulated).length, 0);
  assert.equal(selectTarget(['--win', '--ia32']).id, 'windows-ia32');
  assert.equal(selectTarget(['--target', 'macos-arm64']).arch, 'arm64');
  assert.throws(() => selectTarget(['--publish', 'always']), /Unsupported/);
  assert.throws(() => selectTarget(['--target', '../outside']), /Unsupported/);
  const fixture = selectTarget(['--target', 'windows-x64', '--upgrade-fixture']);
  assert.equal(fixture.fixtureVersion, '0.0.0');
  assert.equal(fixture.output, 'release/upgrade-fixtures/windows-x64');
  assert.notEqual(fixture.output, targets[0].output);
});

test('a report for a target without a runtime gate is recorded as unverified', async t => {
  const { runtimeArch, manifestArch } = require('../scripts/verify-packaged.cjs');
  assert.equal(runtimeArch('armv7l'), 'arm');
  assert.equal(manifestArch('arm'), 'armv7l');
  assert.equal(runtimeArch('x64'), 'x64');
  const f = await fixture(t);
  const manifest = await f.prepare();
  const armv7 = manifest.assets.find(asset => asset.target === 'linux-armv7l');
  assert.equal(armv7.smoke.status, 'not-verified');
  assert.equal(armv7.upgrade.status, 'not-verified');
  assert.equal(manifest.assets.filter(asset => asset.smoke?.status === 'passed').length, 7);
});

test('manual and tagged builds use the same bundle with publication restricted to tags', async () => {
  const yaml = require('js-yaml');
  const workflow = yaml.load(await fs.readFile(path.join(__dirname, '../.github/workflows/build.yml'), 'utf8'));
  assert.match(workflow.env.RELEASE_TARGETS, /github\.ref_type == 'branch' && inputs\.targets/);
  assert.deepEqual(workflow.jobs.assemble.needs, ['targets', 'build', 'smoke']);
  assert.match(workflow.jobs.assemble.if, /has_smoke == 'false' && needs\.smoke\.result == 'skipped'/);
  assert.match(workflow.jobs.release.if, /github\.ref_type == 'tag'/);
  assert.equal(workflow.jobs.release.needs, 'assemble');
  const upload = workflow.jobs.assemble.steps.find(step => step.uses?.startsWith('actions/upload-artifact'));
  const download = workflow.jobs.release.steps.find(step => step.uses?.startsWith('actions/download-artifact'));
  assert.equal(upload.with.name, download.with.name);
  assert.equal(upload.with.name, 'verified-release-bundle');
  const releaseSteps = workflow.jobs.release.steps;
  const prepare = releaseSteps.findIndex(step => step.run?.includes('--draft-only'));
  const mirror = releaseSteps.findIndex(step => step.run?.includes('scripts/sync-release-to-r2.mjs'));
  const publish = releaseSteps.findIndex(step => step.run?.includes('--draft=false'));
  assert.ok(prepare >= 0 && mirror > prepare && publish > mirror);
});

test('the manual target list selects only valid requested build and smoke jobs', () => {
  const selected = selectReleaseTargets('windows-x64, macos-arm64 linux-armv7l windows-x64');
  assert.deepEqual(matrix(false, selected).include.map(item => item.id), ['windows-x64', 'linux-armv7l', 'macos-arm64']);
  assert.deepEqual(matrix(true, selected).include.map(item => item.id), ['windows-x64', 'macos-arm64']);
  assert.deepEqual(matrix(true, selectReleaseTargets('linux-armv7l')).include, []);
  assert.deepEqual(selectReleaseTargets('all'), targets);
  assert.throws(() => selectReleaseTargets('windows-x64,linux-ia32'), /Select one or more valid release targets/);
});

test('build preflight rejects toolchain drift and dependencies without integrity', () => {
  const lock = structuredClone(require('../package-lock.json'));
  assert.doesNotThrow(() => assertToolchain({ node: versions.node, userAgent: `npm/${versions.npm}`, lock }));
  assert.throws(() => assertToolchain({ node: '22.0.0', userAgent: `npm/${versions.npm}`, lock }), /requires Node/);
  delete lock.packages['node_modules/electron-builder'].integrity;
  assert.throws(() => assertToolchain({ node: versions.node, userAgent: `npm/${versions.npm}`, lock }), /integrity/);
});

test('release checksums cover every ZIP and runtime evidence stays bound to the native packages', async t => {
  const f = await fixture(t);
  const manifest = await f.prepare();
  assert.equal(manifest.schemaVersion, 2);
  assert.equal(manifest.assets.length, 14);
  assert.equal(manifest.assets.filter(asset => asset.smoke?.status === 'passed').length, 7);
  assert.deepEqual(manifest.assets.filter(asset => asset.name.endsWith('.zip')).map(asset => asset.name).sort(),
    targets.map(target => target.archiveFilename).sort());
  assert.equal((await verifyManifest(f.output, manifest)).length, 14);
  const sums = await fs.readFile(path.join(f.output, 'SHA256SUMS'), 'utf8');
  assert.equal(sums.trim().split('\n').length, 14);
  assert.ok(!sums.includes(f.root));
  for (const asset of manifest.assets) assert.equal(await fs.readFile(path.join(f.output, `${asset.name}.sha256`), 'utf8'), `${asset.sha256}  ${asset.name}\n`);
  await fs.appendFile(path.join(f.output, targets[0].archiveFilename), 'tamper');
  await assert.rejects(verifyManifest(f.output, manifest), /mismatch/);
});

test('wrong embedded version, package hash, missing target and tag mismatch fail before publishing', async t => {
  const f = await fixture(t);
  const reportPath = path.join(f.smoke, `smoke-${targets[0].id}.json`);
  const report = JSON.parse(await fs.readFile(reportPath));
  await fs.writeFile(reportPath, JSON.stringify({ ...report, version: '0.0.0' }));
  await assert.rejects(f.prepare(), /Smoke report mismatch/);
  await fs.writeFile(reportPath, JSON.stringify({ ...report, artifactSha256: 'f'.repeat(64) }));
  await assert.rejects(f.prepare(), /Smoke report mismatch/);
  await assert.rejects(prepareRelease(f.input, f.output, { tag: 'v0.0.0', version, commit, smokeDirectory: f.smoke }), /tag/);
  await fs.rm(path.join(f.input, targets[0].id, targets[0].filename));
  await assert.rejects(collectPackages(f.input, { includeArchives: true }), /Expected 14/);
  await assert.rejects(fs.access(f.output));
});

test('release requires real permission fallback evidence from both macOS architectures', async t => {
  const f = await fixture(t);
  for (const target of targets.filter(item => item.platform === 'darwin')) {
    const reportPath = path.join(f.smoke, `upgrade-${target.id}.json`);
    const report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
    delete report.manualPermissionFallbackPassed;
    await fs.writeFile(reportPath, JSON.stringify(report));
    await assert.rejects(f.prepare(), new RegExp(`Upgrade report mismatch: ${target.id}`));
    await fs.writeFile(reportPath, JSON.stringify({ ...report, manualPermissionFallbackPassed: false }));
    await assert.rejects(f.prepare(), new RegExp(`Upgrade report mismatch: ${target.id}`));
    await fs.writeFile(reportPath, JSON.stringify({ ...report, manualPermissionFallbackPassed: true }));
  }
  assert.equal((await f.prepare()).assets.filter(asset => asset.platform === 'darwin' && asset.upgrade?.report.manualPermissionFallbackPassed).length, 2);
});

test('assemble rejects an archive of different launcher bytes even when its build metadata matches', async t => {
  const target = targets.find(item => item.id === 'windows-x64');
  const f = await fixture(t, [target]);
  const directory = path.join(f.input, target.id);
  const archiveFile = path.join(directory, target.archiveFilename);
  const otherDirectory = path.join(f.root, 'other');
  await fs.mkdir(otherDirectory);
  const otherFile = path.join(otherDirectory, target.filename);
  await fs.writeFile(otherFile, 'a different executable');
  await fs.unlink(archiveFile);
  await createDownloadArchive(otherFile, archiveFile, { executable: false });
  const metadataPath = path.join(directory, 'build-metadata.json');
  const metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
  metadata.archive.size = (await fs.stat(archiveFile)).size;
  metadata.archive.sha256 = await hashFile(archiveFile);
  await fs.writeFile(metadataPath, JSON.stringify(metadata));
  await assert.rejects(f.prepare(), /ZIP|archive/i);
});

test('an ARMv7-only manual assembly includes its AppImage and ZIP without runtime evidence', async t => {
  const target = targets.find(item => item.id === 'linux-armv7l');
  const f = await fixture(t, [target]);
  const manifest = await prepareRelease(f.input, f.output, { tag: `v${version}`, version, commit, requestedTargets: target.id });
  assert.deepEqual(manifest.assets.map(asset => asset.name), [target.filename, target.archiveFilename]);
  assert.equal(manifest.assets[0].smoke.status, 'not-verified');
  assert.equal(manifest.assets[1].archiveOf, target.filename);
  await assert.rejects(verifyManifest(f.output, manifest), /Expected 14/);
});

test('published release retries are read-only and reject changed bytes before any mutation', async t => {
  const f = await fixture(t);
  await f.prepare();
  const remote = path.join(f.root, 'remote');
  await fs.cp(f.output, remote, { recursive: true });
  const commands = [];
  const gh = async args => {
    commands.push(args);
    if (args[0] === 'api') return args[1].includes('/commits/') ? `${commit}\n` : JSON.stringify({ draft: false });
    if (args[1] === 'download') { await fs.cp(remote, args[args.indexOf('--dir') + 1], { recursive: true }); return ''; }
    throw new Error('Unexpected mutation');
  };
  assert.equal((await publishRelease(f.output, `v${version}`, 'owner/repo', gh, { trustedKeys: [], requireSignatures: false })).reused, true);
  await fs.appendFile(path.join(remote, targets[0].filename), 'different');
  await assert.rejects(publishRelease(f.output, `v${version}`, 'owner/repo', gh, { trustedKeys: [], requireSignatures: false }), /immutable/);
  assert.ok(commands.every(args => args[0] === 'api' || args[1] === 'download'));
});

test('GitHub publication omits download ZIPs and patches while retaining the complete mirror bundle', async t => {
  const { signDirectory } = require('../scripts/sign-release.cjs');
  const { keyFingerprint } = require('../src/main/updater/release-signature');
  const f = await fixture(t);
  const manifest = await f.prepare();
  const from = 'v1.9.3';
  const target = manifest.assets.find(asset => asset.target === 'windows-x64' && !asset.archiveOf);
  const patchName = `patch-${from}-to-${manifest.tag}-${target.target}.patch`;
  const patchPath = path.join(f.output, patchName);
  await fs.writeFile(patchPath, 'delta fixture');
  const patch = { target: target.target, platform: target.platform, arch: target.arch, asset: target.name,
    fromSha256: '1'.repeat(64), toSha256: target.sha256, toSize: target.size, name: patchName,
    size: (await fs.stat(patchPath)).size, sha256: await hashFile(patchPath) };
  const patchManifestName = 'patch-manifest.json';
  const patchManifestPath = path.join(f.output, patchManifestName);
  const patchManifestText = JSON.stringify({ schemaVersion: 1, from, to: manifest.tag, patches: [patch] });
  await fs.writeFile(patchManifestPath, patchManifestText);
  manifest.patchManifest = { size: Buffer.byteLength(patchManifestText), sha256: await hashFile(patchManifestPath) };
  await fs.writeFile(path.join(f.output, `${patchManifestName}.sha256`), `${manifest.patchManifest.sha256}  ${patchManifestName}\n`);
  await fs.writeFile(path.join(f.output, 'release-manifest.json'), JSON.stringify(manifest));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
  const trustedKeys = [{ publicKey, keyId: keyFingerprint(publicKey) }];
  await signDirectory(f.output, { tag: manifest.tag, privateKey, keys: trustedKeys });
  const zipFiles = name => [name, `${name}.sha256`, `${name}.sig`, `${name}.sha256.sig`];
  // Only the download wrappers stay off GitHub: macOS ships as a .zip natively,
  // so it must be published like the other native packages and only appear in
  // the storage bundle as well.
  const archiveFiles = manifest.assets.filter(asset => asset.archiveOf).flatMap(asset => zipFiles(asset.name));
  const macFiles = manifest.assets.filter(asset => asset.platform === 'darwin').flatMap(asset => zipFiles(asset.name));
  assert.equal(archiveFiles.length, 24);
  assert.equal(macFiles.length, 8);
  // The macOS packages are uploaded to GitHub, so they are not part of `omitted`.
  assert.ok(!archiveFiles.includes(macFiles[0]), 'macOS packages must not be treated as download wrappers');
  const patchFiles = [patchName, patchManifestName, `${patchManifestName}.sha256`].flatMap(name => [name, `${name}.sig`]);
  const omitted = [...archiveFiles, ...patchFiles];
  const fullBundle = (await fs.readdir(f.output)).sort();

  const commands = [];
  const remote = path.join(f.root, 'remote');
  await fs.mkdir(remote);
  await fs.copyFile(path.join(f.output, omitted[0]), path.join(remote, omitted[0]));
  await fs.copyFile(path.join(f.output, patchName), path.join(remote, patchName));
  let draft = true;
  const gh = async args => {
    commands.push(args);
    if (args[0] === 'api') {
      if (args[1].includes('/commits/')) return `${commit}\n`;
      return JSON.stringify({ draft, assets: (await fs.readdir(remote)).map(name => ({ name })) });
    }
    if (args[1] === 'delete-asset') {
      await fs.unlink(path.join(remote, args[3]));
      return '';
    }
    if (args[1] === 'upload') {
      for (const file of args.slice(6)) await fs.copyFile(file, path.join(remote, path.basename(file)));
      return '';
    }
    if (args[1] === 'download') {
      await fs.cp(remote, args[args.indexOf('--dir') + 1], { recursive: true });
      return '';
    }
    if (args[1] === 'edit') { draft = false; return ''; }
    throw new Error(`Unexpected command ${args.join(' ')}`);
  };

  const publish = (options = {}) => publishRelease(f.output, manifest.tag, 'owner/repo', gh, { trustedKeys, ...options });
  assert.deepEqual(await publish({ draftOnly: true }), { reused: false });
  assert.equal(draft, true);
  assert.deepEqual((await fs.readdir(remote)).sort(), fullBundle.filter(name => !omitted.includes(name)));
  assert.deepEqual((await fs.readdir(f.output)).sort(), fullBundle);
  assert.deepEqual(await publish(), { reused: false });
  assert.equal(draft, false);
  const publishCommands = commands.length;
  assert.deepEqual(await publish(), { reused: true });
  await fs.copyFile(path.join(f.output, omitted[0]), path.join(remote, omitted[0]));
  await assert.rejects(publish(), /asset set is immutable/);
  await fs.unlink(path.join(remote, omitted[0]));
  for (const name of [...patchFiles, ...macFiles]) await fs.copyFile(path.join(f.output, name), path.join(remote, name));
  assert.deepEqual(await publish(), { reused: true });
  for (const name of archiveFiles) await fs.copyFile(path.join(f.output, name), path.join(remote, name));
  assert.deepEqual(await publish(), { reused: true });
  assert.ok(commands.slice(publishCommands).every(args => args[0] === 'api' || args[1] === 'download'));
});

test('publication rejects a moved or unrelated tag before creating or changing a release', async t => {
  const f = await fixture(t);
  await f.prepare();
  const commands = [];
  const gh = async args => { commands.push(args); return 'b'.repeat(40); };
  await assert.rejects(publishRelease(f.output, `v${version}`, 'owner/repo', gh, { trustedKeys: [], requireSignatures: false }), /source commit/);
  assert.equal(commands.length, 1);
  assert.equal(commands[0][0], 'api');
  assert.match(commands[0][1], /\/commits\//);
});

test('Blob synchronizes every verified release package before changing latest', async t => {
  const { syncRelease } = await import('../scripts/sync-release-to-blob.mjs');
  const f = await fixture(t);
  const manifest = await f.prepare();
  const names = manifest.assets.map(asset => asset.name);
  const finalPackage = names.at(-1);
  const metadataPath = path.join(f.output, 'release.json');
  await fs.writeFile(metadataPath, JSON.stringify({ tagName: `v${version}`, name: 'test' }));
  const blobs = new Map();
  blobs.set('releases/v0.0.1/MelodyLauncherRecreation-Windows-x64.exe', Buffer.from('old tag'));
  const deleted = [];
  const puts = [];
  let fail = true;
  const options = {
    trustedKeys: [],
    token: 'fixture',
    listBlobs: async ({ prefix }) => ({ blobs: [...blobs.keys()].filter(key => key.startsWith(prefix)).map(pathname => ({ pathname, url: `https://blob.invalid/${pathname}` })) }),
    delBlobs: async (pathnames) => { for (const pathname of pathnames) { deleted.push(pathname); blobs.delete(pathname); } },
    putBlob: async (pathname, contents, options) => {
      puts.push({ pathname, options });
      if (pathname !== 'releases/latest.json') assert.equal(options.allowOverwrite, false);
      blobs.set(pathname, Buffer.from(contents));
      return { url: `https://blob.invalid/${pathname}` };
    },
    fetchUrl: async url => {
      const key = url.slice('https://blob.invalid/'.length);
      const contents = blobs.get(key);
      return new Response(fail && key.endsWith(finalPackage) ? 'corrupt' : contents, { status: contents ? 200 : 404 });
    }
  };
  await assert.rejects(syncRelease(f.output, `v${version}`, metadataPath, options), /digest mismatch/);
  assert.equal(blobs.has('releases/latest.json'), false);
  assert.equal(blobs.has(`releases/v${version}/manifest.json`), false);
  assert.equal(puts.length, names.length, 'all package readbacks must pass before publishing metadata');
  assert.deepEqual(deleted, []);
  fail = false;
  assert.equal((await syncRelease(f.output, `v${version}`, metadataPath, options)).latestUpdated, true);
  const latest = JSON.parse(blobs.get('releases/latest.json'));
  assert.deepEqual(latest.assets.map(asset => asset.name).sort(), names.toSorted());
  assert.deepEqual(latest.assets.filter(asset => asset.name.endsWith('.zip')).map(asset => asset.platform).sort(), ['Linux-arm64', 'Linux-armv7l', 'Linux-x64',
    'Windows-arm64', 'Windows-ia32', 'Windows-x64', 'macOS-arm64', 'macOS-x64']);
  assert.deepEqual(JSON.parse(blobs.get(`releases/v${version}/manifest.json`)), manifest);
  assert.deepEqual([...blobs.keys()].filter(key => key.startsWith(`releases/v${version}/`) && /\.(?:exe|zip|AppImage)$/.test(key)).sort(),
    names.map(name => `releases/v${version}/${name}`).sort());
  assert.deepEqual(blobs.get('releases/v0.0.1/MelodyLauncherRecreation-Windows-x64.exe'), Buffer.from('old tag'));
  blobs.set('releases/latest.json', Buffer.from(JSON.stringify({ tag_name: 'v999.0.0' })));
  assert.equal((await syncRelease(f.output, `v${version}`, metadataPath, options)).latestUpdated, false);
  assert.equal(puts.filter(put => put.pathname.endsWith('/manifest.json')).length, 1,
    'an unchanged published tag manifest must never be rewritten');
  assert.equal(puts.filter(put => /\.(?:exe|zip|AppImage)$/.test(put.pathname)).length, names.length,
    'verified existing objects must be reused without overwriting');
  assert.equal(JSON.parse(blobs.get('releases/latest.json')).tag_name, 'v999.0.0');
  const immutableKey = `releases/v${version}/manifest.json`;
  const conflicting = JSON.parse(blobs.get(immutableKey));
  conflicting.commit = 'b'.repeat(40);
  blobs.set(immutableKey, Buffer.from(JSON.stringify(conflicting)));
  await assert.rejects(syncRelease(f.output, `v${version}`, metadataPath, options), /immutable/);
  assert.equal(JSON.parse(blobs.get('releases/latest.json')).tag_name, 'v999.0.0');
});

test('Blob rejects missing, duplicate or modified release packages before uploading', async t => {
  const { syncRelease } = await import('../scripts/sync-release-to-blob.mjs');
  const f = await fixture(t);
  const { assets } = await f.prepare();
  const metadataPath = path.join(f.output, 'release.json');
  await fs.writeFile(metadataPath, JSON.stringify({ tagName: `v${version}` }));
  const blobs = new Map();
  const options = {
    trustedKeys: [],
    token: 'fixture',
    listBlobs: async () => ({ blobs: [] }),
    putBlob: async (pathname, contents) => {
      blobs.set(pathname, Buffer.from(contents));
      return { url: `https://blob.invalid/${pathname}` };
    },
    fetchUrl: async url => new Response(blobs.get(url.slice('https://blob.invalid/'.length)))
  };
  const sync = () => syncRelease(f.output, `v${version}`, metadataPath, options);
  for (const asset of assets) {
    const file = path.join(f.output, asset.name);
    const contents = await fs.readFile(file);
    await fs.rm(file);
    await assert.rejects(sync(), /Expected \d+ packages|Missing release package/);
    await fs.writeFile(file, Buffer.alloc(0));
    await assert.rejects(sync(), /Empty release package/);
    await fs.writeFile(file, Buffer.alloc(contents.length, 'x'));
    await assert.rejects(sync(), /Release manifest mismatch/);
    await fs.writeFile(file, contents);
    assert.equal(blobs.size, 0);
  }
  const duplicate = path.join(f.output, 'duplicate', targets[0].filename);
  await fs.mkdir(path.dirname(duplicate));
  await fs.copyFile(path.join(f.output, targets[0].filename), duplicate);
  await assert.rejects(sync(), /Expected \d+ packages|Duplicate release package/);
  assert.equal(blobs.size, 0);
  await fs.rm(duplicate);
  const result = await sync();
  assert.equal(result.latestUpdated, true);
  assert.deepEqual(result.assets.map(asset => asset.name).sort(), assets.map(asset => asset.name).sort());
  assert.equal(blobs.size, assets.length + 2);
});

test('the existing immutable Windows-only tag can add its five missing platform objects without rewriting published bytes', async t => {
  const { syncRelease } = await import('../scripts/sync-release-to-blob.mjs');
  const f = await fixture(t);
  const prepared = await f.prepare();
  const manifest = { ...prepared, schemaVersion: 1, assets: prepared.assets.filter(asset => !asset.archiveOf) };
  for (const archive of prepared.assets.filter(asset => asset.archiveOf)) {
    await fs.rm(path.join(f.output, archive.name));
    await fs.rm(path.join(f.output, `${archive.name}.sha256`));
  }
  await fs.writeFile(path.join(f.output, 'release-manifest.json'), JSON.stringify(manifest));
  await fs.writeFile(path.join(f.output, 'SHA256SUMS'), manifest.assets.map(asset => `${asset.sha256}  ${asset.name}\n`).join(''));
  const metadataPath = path.join(f.output, 'release.json');
  await fs.writeFile(metadataPath, JSON.stringify({ tagName: `v${version}` }));
  const tagPath = `releases/v${version}`;
  const immutableManifest = Buffer.from(JSON.stringify(manifest, null, 2));
  const blobs = new Map([[`${tagPath}/manifest.json`, immutableManifest]]);
  for (const target of windowsTargets) blobs.set(`${tagPath}/${target.filename}`, await fs.readFile(path.join(f.output, target.filename)));
  blobs.set('releases/latest.json', Buffer.from(JSON.stringify({ tag_name: `v${version}`, assets: [] })));
  const writes = [];
  const options = {
    trustedKeys: [],
    token: 'fixture',
    listBlobs: async ({ prefix }) => ({ blobs: [...blobs.keys()].filter(key => key.startsWith(prefix))
      .map(pathname => ({ pathname, url: `https://blob.invalid/${pathname}` })) }),
    putBlob: async (pathname, contents, options) => {
      writes.push(pathname);
      if (pathname !== 'releases/latest.json') {
        assert.equal(options.allowOverwrite, false);
        assert.equal(blobs.has(pathname), false);
      }
      blobs.set(pathname, Buffer.from(contents));
      return { url: `https://blob.invalid/${pathname}` };
    },
    fetchUrl: async url => new Response(blobs.get(url.slice('https://blob.invalid/'.length)))
  };
  const result = await syncRelease(f.output, `v${version}`, metadataPath, options);
  assert.equal(result.assets.length, targets.length);
  assert.equal(result.latestUpdated, true);
  assert.deepEqual(writes.sort(), [...targets.filter(target => target.platform !== 'win32')
    .map(target => `${tagPath}/${target.filename}`), 'releases/latest.json'].sort());
  assert.deepEqual(blobs.get(`${tagPath}/manifest.json`), immutableManifest);
  assert.equal(JSON.parse(blobs.get('releases/latest.json')).assets.length, 8);
  const writesBeforeConflict = writes.length;
  blobs.set(`${tagPath}/${windowsTargets[0].filename}`, Buffer.from('changed published package'));
  await assert.rejects(syncRelease(f.output, `v${version}`, metadataPath, options), /immutable or unavailable/);
  assert.equal(writes.length, writesBeforeConflict);
});

test('manual Blob sync restores the verified bundle before publishing latest', async () => {
  const yaml = require('js-yaml');
  const workflow = yaml.load(await fs.readFile(path.join(__dirname, '../.github/workflows/sync-release-to-blob.yml'), 'utf8'));
  const steps = workflow.jobs.sync.steps;
  const restore = steps.findIndex(step => step.run === 'node scripts/download-release-for-sync.cjs release-published');
  const sync = steps.findIndex(step => step.run?.includes('scripts/sync-release-to-blob.mjs'));
  assert.equal(workflow.permissions.actions, 'read');
  assert.ok(restore >= 0 && restore < sync);
});

test('manual R2 sync restores the verified bundle and passes R2 configuration', async () => {
  const yaml = require('js-yaml');
  const workflow = yaml.load(await fs.readFile(path.join(__dirname, '../.github/workflows/sync-release-to-r2.yml'), 'utf8'));
  const steps = workflow.jobs.sync.steps;
  const restore = steps.findIndex(step => step.run === 'node scripts/download-release-for-sync.cjs release-published');
  const sync = steps.findIndex(step => step.run?.includes('scripts/sync-release-to-r2.mjs'));
  assert.equal(workflow.permissions.actions, 'read');
  assert.ok(restore >= 0 && restore < sync);
  for (const variable of ['R2_ACCOUNT_ID', 'R2_BUCKET_NAME', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_PUBLIC_BASE_URL']) {
    assert.equal(typeof steps[sync].env[variable], 'string');
  }
});
