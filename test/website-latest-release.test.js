const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync } = require('node:crypto');
const { signAsset } = require('../src/main/updater/release-signature');
const latestRelease = require('../api/latest-release');
const { createLatestReleaseHandler } = latestRelease;

function response() {
  return {
    code: null,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test('latest release API falls back to GitHub before Blob has been populated', async (t) => {
  const originalFetch = globalThis.fetch;
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  delete process.env.BLOB_READ_WRITE_TOKEN;
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (token === undefined) delete process.env.BLOB_READ_WRITE_TOKEN;
    else process.env.BLOB_READ_WRITE_TOKEN = token;
  });

  const release = { tag_name: 'v1.6.1', assets: [] };
  globalThis.fetch = async (url) => {
    assert.equal(url, 'https://api.github.com/repos/leiming2333/The-Melody-of-Oblivion-Remake/releases/latest');
    return { ok: true, json: async () => release };
  };
  const result = response();
  await latestRelease({}, result);

  assert.equal(result.code, 200);
  assert.equal(result.body.tag_name, 'v1.6.1');
  assert.equal(result.headers['Cache-Control'], 'public, s-maxage=60, stale-while-revalidate=300');
});

const asset = {
  name: 'The-Melody-of-Oblivion-Remake-Windows-x64.exe',
  browser_download_url: 'https://github.com/leiming2333/The-Melody-of-Oblivion-Remake/releases/download/v1.6.5/launcher.exe',
  size: 100,
  digest: `sha256:${'a'.repeat(64)}`
};

function releaseHandler(github, blob, { githubAvailable = true } = {}) {
  return createLatestReleaseHandler({
    fetchImpl: async (url) => {
      assert.equal(url, 'https://api.github.com/repos/leiming2333/The-Melody-of-Oblivion-Remake/releases/latest');
      return { ok: githubAvailable, json: async () => structuredClone(github) };
    },
    readBlobRelease: async () => blob
  });
}

test('latest release API checks GitHub and discards a stale or backfilled Blob version', async () => {
  const github = { tag_name: 'v1.6.5', body: 'current release notes', assets: [asset] };
  const blob = { tag_name: 'v1.6.4', body: 'old notes', assets: [{ ...asset,
    browser_download_url: 'https://fixture.public.blob.vercel-storage.com/releases/v1.6.4/launcher.exe' }] };
  const result = response();
  await releaseHandler(github, blob)({}, result);
  assert.equal(result.code, 200);
  assert.deepEqual(result.body, github);
});

test('matching Blob assets keep fast download URLs and official metadata', async () => {
  const github = { tag_name: 'v1.6.5', body: 'current release notes', assets: [asset] };
  const blobAsset = { ...asset, browser_download_url: 'https://fixture.public.blob.vercel-storage.com/releases/v1.6.5/launcher.exe' };
  const blob = { tag_name: 'v1.6.5', body: 'old notes', assets: [blobAsset] };
  const result = response();
  await releaseHandler(github, blob)({}, result);
  assert.equal(result.code, 200);
  assert.equal(result.body.body, github.body);
  assert.equal(result.body.assets[0].browser_download_url, blobAsset.browser_download_url);
  assert.equal(result.body.assets[0].github_download_url, asset.browser_download_url);
  assert.equal(result.body.assets[0].digest, asset.digest);
});

test('Windows-only Blob metadata preserves GitHub downloads for macOS and Linux', async () => {
  const otherAssets = ['macOS-arm64.zip', 'Linux-x64.AppImage'].map((suffix) => {
    const name = `The-Melody-of-Oblivion-Remake-${suffix}`;
    return { ...asset, name,
      browser_download_url: `https://github.com/leiming2333/The-Melody-of-Oblivion-Remake/releases/download/v1.6.5/${name}` };
  });
  const github = { tag_name: 'v1.6.5', assets: [asset, ...otherAssets] };
  const blobAsset = { ...asset,
    browser_download_url: 'https://fixture.public.blob.vercel-storage.com/releases/v1.6.5/launcher.exe' };
  const result = response();
  await releaseHandler(github, { tag_name: github.tag_name, assets: [blobAsset] })({}, result);

  assert.equal(result.code, 200);
  assert.equal(result.body.assets.length, github.assets.length);
  assert.deepEqual(result.body.assets[0], { ...asset,
    browser_download_url: blobAsset.browser_download_url, github_download_url: asset.browser_download_url });
  assert.deepEqual(result.body.assets.slice(1), otherAssets);
});

test('mismatched Blob bytes never override the official download source', async () => {
  const github = { tag_name: 'v1.6.5', assets: [asset] };
  for (const change of [{ size: 99 }, { size: null }, { digest: null }, { digest: 'sha256:invalid' },
    { digest: `sha256:${'b'.repeat(64)}` },
    { browser_download_url: 'https://untrusted.example/update.exe' }]) {
    const blob = { tag_name: 'v1.6.5', assets: [{ ...asset,
      browser_download_url: 'https://fixture.public.blob.vercel-storage.com/releases/v1.6.5/launcher.exe', ...change }] };
    const result = response();
    await releaseHandler(github, blob)({}, result);
    assert.equal(result.code, 200);
    assert.equal(result.body.assets[0].browser_download_url, asset.browser_download_url);
  }
});

test('Blob digests cannot fill missing or invalid official digests for the same tag and size', async () => {
  for (const digest of [undefined, null, 'sha256:invalid']) {
    const github = { tag_name: 'v1.6.5', assets: [{ ...asset, digest }] };
    const blob = { tag_name: 'v1.6.5', assets: [{ ...asset,
      browser_download_url: 'https://fixture.public.blob.vercel-storage.com/releases/v1.6.5/launcher.exe' }] };
    const result = response();
    await releaseHandler(github, blob)({}, result);
    assert.equal(result.code, 200);
    assert.equal(result.body.assets[0].browser_download_url, asset.browser_download_url);
    assert.equal(result.body.assets[0].digest, null);
  }
});

test('the API verifies official sidecar checksums before accepting Blob download URLs', async () => {
  const sidecar = { name: `${asset.name}.sha256`, browser_download_url: `${asset.browser_download_url}.sha256` };
  for (const blobDigest of [asset.digest, `sha256:${'b'.repeat(64)}`]) {
    const requested = [];
    const handler = createLatestReleaseHandler({
      fetchImpl: async (url) => {
        requested.push(url);
        if (url === sidecar.browser_download_url) {
          return { ok: true, text: async () => `${asset.digest.slice('sha256:'.length)}  ${asset.name}\n` };
        }
        return { ok: true, json: async () => ({ tag_name: 'v1.6.5', assets: [{ ...asset, digest: null }, sidecar] }) };
      },
      readBlobRelease: async () => ({ tag_name: 'v1.6.5', assets: [{ ...asset, digest: blobDigest,
        browser_download_url: 'https://fixture.public.blob.vercel-storage.com/releases/v1.6.5/launcher.exe' }] })
    });
    const result = response();
    await handler({}, result);
    assert.equal(result.code, 200);
    assert.ok(requested.includes(sidecar.browser_download_url));
    assert.equal(result.body.assets[0].digest, asset.digest);
    assert.equal(result.body.assets[0].browser_download_url, blobDigest === asset.digest
      ? 'https://fixture.public.blob.vercel-storage.com/releases/v1.6.5/launcher.exe'
      : asset.browser_download_url);
  }
});

test('GitHub failure does not advertise a Blob manifest with unknown freshness', async () => {
  const result = response();
  await releaseHandler(null, { tag_name: 'v1.6.4', assets: [] }, { githubAvailable: false })({}, result);
  assert.equal(result.code, 502);
  assert.equal(result.headers['Cache-Control'], undefined);
});

test('verified Blob direct URLs cover all eight platforms without adding Worker URLs', async () => {
  const names = ['Windows-x64.exe', 'Windows-ia32.exe', 'Windows-arm64.exe',
    'Linux-x64.AppImage', 'Linux-arm64.AppImage', 'Linux-armv7l.AppImage',
    'macOS-x64.zip', 'macOS-arm64.zip'].map(suffix => `The-Melody-of-Oblivion-Remake-${suffix}`);
  const packages = names.map(name => ({ ...asset, name, browser_download_url:
    `https://github.com/leiming2333/The-Melody-of-Oblivion-Remake/releases/download/v1.6.5/${name}` }));
  const sidecar = { name: `${names[0]}.sha256`, size: 80 };
  const github = { tag_name: 'v1.6.5', body: 'official release notes', assets: [...packages, sidecar] };
  const blobAssets = packages.map(item => ({ ...item,
    browser_download_url: `https://fixture.public.blob.vercel-storage.com/releases/v1.6.5/${item.name}`,
    cdn_download_url: `https://downloads.melodyoblivion.xyz/releases/v1.6.5/${item.name}` }));
  const result = response();
  await releaseHandler(github, { tag_name: github.tag_name, assets: blobAssets })({}, result);
  assert.equal(result.code, 200);
  for (let index = 0; index < packages.length; index++) {
    assert.equal(result.body.assets[index].cdn_download_url, undefined);
    assert.equal(result.body.assets[index].size, packages[index].size);
    assert.equal(result.body.assets[index].digest, packages[index].digest);
    assert.equal(result.body.assets[index].browser_download_url, blobAssets[index].browser_download_url);
    assert.equal(result.body.assets[index].github_download_url, packages[index].browser_download_url);
  }
  assert.equal(result.body.assets[0].github_download_url, packages[0].browser_download_url);
  assert.equal(result.body.body, github.body);
  assert.equal(result.body.assets.at(-1).cdn_download_url, undefined);
});

test('legacy Worker URLs are removed even without a matching Blob release', async () => {
  const github = { tag_name: 'v1.6.5', assets: [{ ...asset,
    cdn_download_url: `https://downloads.melodyoblivion.xyz/releases/v1.6.5/${asset.name}` }] };
  for (const blob of [null, { tag_name: 'v1.6.4', assets: [] }, { tag_name: 'v1.6.5', assets: [] }]) {
    const result = response();
    await releaseHandler(github, blob)({}, result);
    assert.equal(result.body.assets[0].cdn_download_url, undefined);
    assert.equal(result.body.assets[0].browser_download_url, asset.browser_download_url);
  }
});

test('obsolete CDN environment configuration cannot reintroduce Worker URLs', async t => {
  const original = process.env.CDN_BASE_URL;
  t.after(() => {
    if (original === undefined) delete process.env.CDN_BASE_URL;
    else process.env.CDN_BASE_URL = original;
  });
  const options = {
    fetchImpl: async () => ({ ok: true, json: async () => ({ tag_name: 'v1.6.5', assets: [asset] }) }),
    readBlobRelease: async () => null
  };
  for (const baseUrl of ['', 'https://downloads.melodyoblivion.xyz', 'https://cdn.example.test/download']) {
    process.env.CDN_BASE_URL = baseUrl;
    const result = response();
    await createLatestReleaseHandler(options)({}, result);
    assert.deepEqual(result.body.assets[0], asset);
  }
});

test('ambiguous duplicate Blob assets and credential-bearing Blob URLs are rejected', async () => {
  const github = { tag_name: 'v1.6.5', assets: [asset] };
  const valid = { ...asset, browser_download_url: 'https://fixture.public.blob.vercel-storage.com/package.exe' };
  for (const assets of [[valid, valid], [null, { ...valid,
    browser_download_url: 'https://user:password@fixture.public.blob.vercel-storage.com/package.exe' }]]) {
    const result = response();
    await releaseHandler(github, { tag_name: github.tag_name, assets })({}, result);
    assert.equal(result.code, 200);
    assert.equal(result.body.assets[0].browser_download_url, asset.browser_download_url);
  }
});

test('matching R2 metadata adds verified object storage links while preserving Blob URLs', async () => {
  const github = { tag_name: 'v1.6.5', assets: [asset] };
  const blobAsset = { ...asset, browser_download_url: 'https://fixture.public.blob.vercel-storage.com/releases/v1.6.5/launcher.exe' };
  const objectAsset = { ...asset,
    object_storage_download_url: `https://downloads.example.test/releases/v1.6.5/${asset.name}`,
    object_storage_verified: true };
  const result = response();
  await createLatestReleaseHandler({
    objectStorageBaseUrl: 'https://downloads.example.test',
    fetchImpl: async _url => ({ ok: true, json: async () => structuredClone(github) }),
    readBlobRelease: async () => ({ tag_name: github.tag_name, assets: [blobAsset] }),
    readObjectStorageRelease: async () => ({ tag_name: github.tag_name, assets: [objectAsset] })
  })({}, result);
  assert.equal(result.code, 200);
  assert.equal(result.body.assets[0].browser_download_url, blobAsset.browser_download_url);
  assert.equal(result.body.assets[0].object_storage_download_url, objectAsset.object_storage_download_url);
  assert.equal(result.body.assets[0].object_storage_verified, true);
});

test('R2 metadata is ignored when bytes, tag, asset identity, marker, or URL are not exact', async () => {
  const github = { tag_name: 'v1.6.5', assets: [asset] };
  const valid = { ...asset,
    object_storage_download_url: 'https://downloads.example.test/releases/v1.6.5/launcher.exe',
    object_storage_verified: true };
  const changes = [
    { size: 99 }, { digest: `sha256:${'b'.repeat(64)}` }, { object_storage_verified: false },
    { object_storage_download_url: 'https://downloads.example.test/releases/v1.6.4/launcher.exe' },
    { object_storage_download_url: 'https://downloads.example.test/releases/v1.6.5/other.exe' },
    { object_storage_download_url: 'https://downloads.example.test/releases/v1.6.5/launcher.exe?cache=1' },
    { object_storage_download_url: 'https://evil.example/releases/v1.6.5/launcher.exe' }
  ];
  for (const change of changes) {
    const result = response();
    await createLatestReleaseHandler({
      objectStorageBaseUrl: 'https://downloads.example.test',
      fetchImpl: async _url => ({ ok: true, json: async () => structuredClone(github) }),
      readBlobRelease: async () => null,
      readObjectStorageRelease: async () => ({ tag_name: github.tag_name, assets: [{ ...valid, ...change }] })
    })({}, result);
    assert.equal(result.code, 200);
    assert.equal(result.body.assets[0].object_storage_download_url, undefined);
    assert.equal(result.body.assets[0].object_storage_verified, undefined);
  }
});

const archiveTag = 'v2.3.6';
const archiveName = asset.name.replace(/\.exe$/, '.zip');
const archiveDigest = `sha256:${'b'.repeat(64)}`;
const mirrorBase = 'https://downloads.example.test';
const mirrorPath = `/releases/${archiveTag}/${archiveName}`;
const manifestUrl = `https://github.com/leiming2333/The-Melody-of-Oblivion-Remake/releases/download/${archiveTag}/release-manifest.json`;
const blobArchive = { name: archiveName, size: 200, digest: archiveDigest,
  browser_download_url: `https://fixture.public.blob.vercel-storage.com${mirrorPath}` };
const r2Archive = { name: archiveName, size: 200, digest: archiveDigest,
  object_storage_download_url: `${mirrorBase}${mirrorPath}`, object_storage_verified: true };

async function archiveRelease({ blob, storage, mirrorTag = archiveTag, useSignature = false, alterManifest,
  alterGitHubAsset, alterSignature, githubHasArchive = false, name = archiveName, wrapper = true } = {}) {
  const officialNative = { ...asset, browser_download_url: asset.browser_download_url.replace('v1.6.5/launcher.exe', `${archiveTag}/${asset.name}`) };
  const manifest = { schemaVersion: 2, tag: archiveTag, version: archiveTag.slice(1), assets: [
    ...(wrapper ? [{ name: asset.name, size: asset.size, sha256: asset.digest.slice(7) }] : []),
    { name, size: 200, sha256: archiveDigest.slice(7), ...(wrapper ? { archiveOf: asset.name } : {}) }
  ] };
  const manifestText = JSON.stringify(manifest);
  const manifestAsset = { name: 'release-manifest.json', size: Buffer.byteLength(manifestText), browser_download_url: manifestUrl };
  const github = { tag_name: archiveTag, assets: [...(wrapper ? [officialNative] : []), manifestAsset] };
  if (githubHasArchive) github.assets.push({ name, size: 200, digest: archiveDigest,
    browser_download_url: manifestUrl.replace('release-manifest.json', name) });
  const sha256 = createHash('sha256').update(manifestText).digest('hex');
  let signatureText;
  let trustedKeys;
  if (useSignature) {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const signature = signAsset({ tag: archiveTag, name: manifestAsset.name, size: manifestAsset.size, sha256 },
      privateKey.export({ type: 'pkcs8', format: 'pem' }));
    trustedKeys = [{ keyId: signature.keyId, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) }];
    signatureText = JSON.stringify(alterSignature ? alterSignature(signature) : signature);
    github.assets.push({ name: 'release-manifest.json.sig', size: Buffer.byteLength(signatureText),
      browser_download_url: `${manifestUrl}.sig` });
  } else manifestAsset.digest = `sha256:${sha256}`;
  if (alterGitHubAsset) Object.assign(manifestAsset, alterGitHubAsset);
  const requests = [];
  const result = response();
  await createLatestReleaseHandler({
    objectStorageBaseUrl: mirrorBase,
    trustedKeys,
    fetchImpl: async url => {
      requests.push(url);
      if (url === manifestUrl) return new Response(alterManifest ? alterManifest(manifestText) : manifestText);
      if (url === `${manifestUrl}.sig`) return new Response(signatureText);
      assert.equal(url, 'https://api.github.com/repos/leiming2333/The-Melody-of-Oblivion-Remake/releases/latest');
      return { ok: true, json: async () => github };
    },
    readBlobRelease: async () => blob && ({ tag_name: mirrorTag, assets: blob }),
    readObjectStorageRelease: async () => storage && ({ tag_name: mirrorTag, assets: storage })
  })({}, result);
  assert.equal(result.code, 200);
  assert.deepEqual(result.body.assets[0], wrapper ? officialNative : manifestAsset);
  return { archive: result.body.assets.find(entry => entry.name === name), requests };
}

test('the latest release exposes verified mirror-only ZIPs with their official native fallback', async () => {
  const { archive } = await archiveRelease({ blob: [blobArchive], storage: [r2Archive] });
  assert.deepEqual(archive, { name: archiveName, size: 200, digest: archiveDigest, archive_of: asset.name,
    browser_download_url: blobArchive.browser_download_url, object_storage_download_url: r2Archive.object_storage_download_url,
    object_storage_verified: true });
  const storageOnly = await archiveRelease({ storage: [r2Archive] });
  assert.equal(storageOnly.archive.browser_download_url, r2Archive.object_storage_download_url);

  const signed = await archiveRelease({ blob: [blobArchive], useSignature: true });
  assert.deepEqual(signed.archive, { ...blobArchive, archive_of: asset.name });
  assert.ok(signed.requests.includes(`${manifestUrl}.sig`));
});

test('the latest release skips mirror-only ZIPs unless manifest, bytes, tag and location agree', async () => {
  const differentTag = 'v2.3.5';
  const mismatchCases = [
    { mirrorTag: differentTag },
    { blob: [{ ...blobArchive, size: 201 }] },
    { blob: [{ ...blobArchive, digest: asset.digest }] },
    { blob: [{ ...blobArchive, browser_download_url: blobArchive.browser_download_url.replace(archiveTag, differentTag) }] },
    { blob: [{ ...blobArchive, browser_download_url: `${blobArchive.browser_download_url}?token=fixture` }] },
    { blob: [blobArchive, blobArchive] },
    { blob: null, storage: [{ ...r2Archive, object_storage_verified: false }] },
    { blob: null, storage: [{ ...r2Archive, object_storage_download_url: r2Archive.object_storage_download_url.replace(archiveTag, differentTag) }] },
    { alterManifest: text => text.replace('2.3.6', '2.3.5') },
    { alterGitHubAsset: { browser_download_url: 'https://untrusted.example/release-manifest.json' } },
    { alterGitHubAsset: { digest: null } },
    { useSignature: true, alterSignature: signature => ({ ...signature, sha256: 'c'.repeat(64) }) }
  ];
  for (const options of mismatchCases) {
    assert.equal((await archiveRelease({ blob: [blobArchive], ...options })).archive, undefined);
  }
  const existing = await archiveRelease({ blob: [blobArchive], githubHasArchive: true });
  assert.equal(existing.archive.archive_of, undefined);
  assert.equal(existing.requests.includes(manifestUrl), false);
});

test('both macOS installers can be discovered from storage without a GitHub download', async () => {
  for (const arch of ['arm64', 'x64']) {
    const name = `The-Melody-of-Oblivion-Remake-macOS-${arch}.zip`;
    const options = { name, wrapper: false, useSignature: true };
    const blob = { ...blobArchive, name, browser_download_url: blobArchive.browser_download_url.replace(archiveName, name) };
    const storage = { ...r2Archive, name, object_storage_download_url: r2Archive.object_storage_download_url.replace(archiveName, name) };
    const macBlob = await archiveRelease({ ...options, blob: [blob] });
    assert.deepEqual(macBlob.archive, { ...blob, storage_only: true });
    const macR2 = await archiveRelease({ ...options, storage: [storage] });
    assert.deepEqual(macR2.archive, { ...storage, browser_download_url: storage.object_storage_download_url, storage_only: true });
    assert.equal((await archiveRelease({ ...options, storage: [{ ...storage, size: 201 }] })).archive, undefined);
    assert.equal((await archiveRelease({ ...options, storage: [storage], mirrorTag: 'v2.3.5' })).archive, undefined);
    const historical = await archiveRelease({ ...options, storage: [storage], githubHasArchive: true });
    assert.equal(historical.archive.storage_only, undefined);
    assert.equal(historical.requests.includes(manifestUrl), false);
  }
});
