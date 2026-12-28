import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { put, list } from '@vercel/blob';
import releaseAssets from './release-assets.cjs';
import { mirrorSignatures } from './mirror-release-signatures.mjs';

const { assertTag, verifyManifest, verifyPatchManifest } = releaseAssets;

function newerVersion(left, right) {
  const a = String(left).replace(/^v/, '').split('.').map(Number);
  const b = String(right).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

export async function syncRelease(assetDirectory, tag, metadataPath, {
  token = process.env.BLOB_READ_WRITE_TOKEN,
  repository = process.env.GITHUB_REPOSITORY || 'leiming2333/MelodyLauncherRecreation',
  putBlob = put, listBlobs = list, fetchUrl = fetch, trustedKeys
} = {}) {
  if (!token) throw new Error('BLOB_READ_WRITE_TOKEN is required to sync a GitHub Release.');
  const manifest = JSON.parse(await readFile(path.join(assetDirectory, 'release-manifest.json'), 'utf8'));
  assertTag(tag, manifest.version);
  const packages = await verifyManifest(assetDirectory, manifest);
  const patchManifest = await verifyPatchManifest(assetDirectory, manifest);
  const signatures = await mirrorSignatures(assetDirectory, tag, [
    ...packages.map(item => item.name), 'release-manifest.json',
    ...(patchManifest ? ['patch-manifest.json', ...patchManifest.patches.map(patch => patch.name)] : [])
  ], trustedKeys);
  const additional = [...signatures];
  if (patchManifest) {
    additional.push(...patchManifest.patches.map(patch => ({ ...patch, file: path.join(assetDirectory, patch.name) })));
    const file = path.join(assetDirectory, 'patch-manifest.json');
    const bytes = await readFile(file);
    additional.push({ name: 'patch-manifest.json', file, size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  const mirroredNames = new Set([...packages, ...additional].map(item => item.name));
  additional.push(...signatures.filter(item => !mirroredNames.has(item.signedFile.name)).map(item => item.signedFile));
  const mirrorItems = [...packages, ...additional];
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
  if (metadata.tagName !== tag) throw new Error('GitHub release metadata does not match the requested tag');
  const githubAssetNames = metadata.assets && new Set(metadata.assets.map(asset => asset.name));
  async function existingBlob(pathname) {
    const entries = await listBlobs({ prefix: pathname, limit: 2, token });
    return entries.blobs.find(blob => blob.pathname === pathname) ?? null;
  }
  async function existingJson(pathname) {
    const entry = await existingBlob(pathname);
    if (!entry) return null;
    const response = await fetchUrl(entry.url, { cache: 'no-store', signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`Cannot verify existing Blob metadata: ${pathname}`);
    return response.json();
  }
  const previous = await existingJson(`releases/${tag}/manifest.json`);
  if (previous && !isDeepStrictEqual(previous, manifest)) throw new Error('Published Blob tag is immutable; use a new version');
  const latest = await existingJson('releases/latest.json');
  async function verifyBlob(blob, item) {
    const response = await fetchUrl(blob.url, { cache: 'no-store',
      headers: { 'Accept-Encoding': 'identity' }, signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw new Error(`Blob verification failed: ${item.name}`);
    if (!response.body) throw new Error(`Blob verification failed: ${item.name}`);
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of response.body) {
      hash.update(chunk);
      size += chunk.length;
      if (size > item.size) throw new Error(`Blob digest mismatch: ${item.name}`);
    }
    if (size !== item.size || hash.digest('hex') !== item.sha256) throw new Error(`Blob digest mismatch: ${item.name}`);
  }
  // Reuse published bytes without overwriting them. The old Windows-only sync
  // already published the complete manifest, so the same tag may add its other
  // verified platforms while keeping that manifest and existing objects intact.
  const existing = new Map();
  for (const item of mirrorItems) {
    const blob = await existingBlob(`releases/${tag}/${item.name}`);
    if (!blob) continue;
    try { await verifyBlob(blob, item); }
    catch { throw new Error(`Published Blob asset is immutable or unavailable: ${item.name}`); }
    existing.set(item.name, blob);
  }
  const assets = [];
  // Patch-side objects are mirrored for the updater's fixed origin but kept out of the
  // public release list: no client reads them from latest.json.
  const patchSideNames = new Set(patchManifest
    ? ['patch-manifest.json', ...patchManifest.patches.map(patch => patch.name)] : []);
  for (const item of mirrorItems) {
    let blob = existing.get(item.name);
    if (!blob) {
      const contents = await readFile(item.file);
      blob = await putBlob(`releases/${tag}/${item.name}`, contents, {
        access: 'public', addRandomSuffix: false, allowOverwrite: false,
        ...(item.name.endsWith('.zip') ? { contentType: 'application/zip' } : {}),
        cacheControlMaxAge: 31536000, token
      });
      await verifyBlob(blob, item);
    }
    if (patchSideNames.has(item.name)) continue;
    assets.push({ name: item.name, size: item.size,
      ...(item.target ? { platform: `${{ win32: 'Windows', linux: 'Linux', darwin: 'macOS' }[item.target.platform]}-${item.target.arch}` } : {}),
      digest: `sha256:${item.sha256}`, browser_download_url: blob.url,
      ...(!githubAssetNames || githubAssetNames.has(item.name)
        ? { github_download_url: `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(item.name)}` }
        : {}) });
  }
  if (!previous) await putBlob(`releases/${tag}/manifest.json`, JSON.stringify(manifest), {
    access: 'public', addRandomSuffix: false, allowOverwrite: false,
    cacheControlMaxAge: 31536000, contentType: 'application/json; charset=utf-8', token
  });
  if (latest?.tag_name && newerVersion(latest.tag_name, tag)) return { tag, assets, latestUpdated: false };
  const release = { tag_name: tag, name: metadata.name || tag,
    html_url: metadata.url || `https://github.com/${repository}/releases/tag/${encodeURIComponent(tag)}`,
    body: metadata.body || '', published_at: metadata.publishedAt || null, assets };
  await putBlob('releases/latest.json', JSON.stringify(release), {
    access: 'public', addRandomSuffix: false, allowOverwrite: true,
    cacheControlMaxAge: 60, contentType: 'application/json; charset=utf-8', token
  });
  return { ...release, latestUpdated: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [assetDirectory, tag, metadataPath] = process.argv.slice(2);
  syncRelease(assetDirectory, tag, metadataPath)
    .then(result => console.log(`Verified ${result.assets.filter(asset => asset.platform).length} cross-platform Blob packages for ${tag}; latest updated: ${result.latestUpdated}.`))
    .catch(error => { console.error(error); process.exitCode = 1; });
}
