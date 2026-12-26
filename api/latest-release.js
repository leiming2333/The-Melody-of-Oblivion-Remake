const { createHash } = require('node:crypto');
const { readBoundedText, verifyAssetSignature } = require('../src/main/updater/release-signature');
const { keys: releaseTrustKeys } = require('../src/main/updater/release-trust.json');
const { isPublicBlobUrl, isStableRelease, isTrustedObjectStorageUrl, withBlobDownloads,
  objectStorageBase, withObjectStorageDownloads } = require('../src/shared/release-metadata');

const REPOSITORY = 'leiming2333/The-Melody-of-Oblivion-Remake';
const RELEASE_API = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;
const RELEASE_MANIFEST = 'release-manifest.json';
const NATIVE_WITH_ARCHIVE = /^The-Melody-of-Oblivion-Remake-(?:Windows-(?:x64|ia32|arm64)\.exe|Linux-(?:x64|arm64|armv7l)\.AppImage)$/;
const MACOS_INSTALLERS = ['The-Melody-of-Oblivion-Remake-macOS-x64.zip', 'The-Melody-of-Oblivion-Remake-macOS-arm64.zip'];
const SHA256 = /^sha256:[a-f\d]{64}$/i;

function uniqueAsset(assets, name) {
  const matches = assets.filter(asset => asset?.name === name);
  return matches.length === 1 ? matches[0] : undefined;
}

async function readReleaseManifest(release, fetchImpl, trustedKeys) {
  const readAsset = async (name, maxBytes) => {
    const asset = uniqueAsset(release.assets, name);
    const url = `https://github.com/${REPOSITORY}/releases/download/${release.tag_name}/${name}`;
    if (asset?.browser_download_url !== url || !Number.isSafeInteger(asset.size)
      || asset.size <= 0 || asset.size > maxBytes) throw new Error('Invalid release manifest asset');
    const response = await fetchImpl(url, {
      headers: { 'User-Agent': 'melody-of-oblivion-website' }, signal: AbortSignal.timeout(4000)
    });
    if (!response.ok) throw new Error('Release manifest unavailable');
    const text = await readBoundedText(response, maxBytes);
    if (Buffer.byteLength(text) !== asset.size) throw new Error('Release manifest size mismatch');
    return { text, asset };
  };
  try {
    const { text, asset } = await readAsset(RELEASE_MANIFEST, 256 * 1024);
    const digest = `sha256:${createHash('sha256').update(text).digest('hex')}`;
    if (SHA256.test(asset.digest ?? '')) {
      if (asset.digest.toLowerCase() !== digest) return null;
    } else {
      const signature = await readAsset(`${RELEASE_MANIFEST}.sig`, 16 * 1024);
      const verified = verifyAssetSignature(signature.text, {
        tag: release.tag_name, name: RELEASE_MANIFEST, size: asset.size
      }, trustedKeys);
      if (`sha256:${verified.sha256}` !== digest) return null;
    }
    const manifest = JSON.parse(text);
    return manifest?.tag === release.tag_name && manifest.version === release.tag_name.slice(1)
      && Array.isArray(manifest.assets) ? manifest : null;
  } catch { return null; }
}

function matchingMirrorAsset(mirror, archive, digest) {
  const match = uniqueAsset(mirror?.assets ?? [], archive.name);
  return match?.size === archive.size && String(match.digest).toLowerCase() === digest ? match : undefined;
}

function archiveBlobUrl(asset, tag, name) {
  const value = asset?.browser_download_url;
  if (!isPublicBlobUrl(value)) return undefined;
  const url = new URL(value);
  if (url.pathname === `/releases/${tag}/${encodeURIComponent(name)}` && !url.search) return value;
}

async function mirrorArchives(release, blob, objectStorage, baseUrl, fetchImpl, trustedKeys) {
  const tag = release.tag_name;
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) return [];
  const sameTag = mirror => isStableRelease(mirror) && mirror.tag_name === tag;
  const currentBlob = sameTag(blob) ? blob : null;
  const currentStorage = sameTag(objectStorage) ? objectStorage : null;
  const existingNames = new Set(release.assets.map(asset => asset.name));
  const archiveSources = new Map(release.assets.filter(asset => NATIVE_WITH_ARCHIVE.test(asset.name))
    .map(asset => [asset.name.replace(/\.(?:exe|AppImage)$/, '.zip'), asset]));
  const missingArchives = [...archiveSources.keys(), ...MACOS_INSTALLERS].filter(name => !existingNames.has(name)
    && (uniqueAsset(currentBlob?.assets ?? [], name) || uniqueAsset(currentStorage?.assets ?? [], name)));
  if (missingArchives.length === 0) return [];
  const manifest = await readReleaseManifest(release, fetchImpl, trustedKeys);
  if (!manifest) return [];
  const archives = [];
  for (const name of missingArchives) {
    const source = archiveSources.get(name);
    const archive = uniqueAsset(manifest.assets, name);
    if (!archive || archive.archiveOf !== source?.name || !Number.isSafeInteger(archive.size) || archive.size <= 0
      || !/^[a-f\d]{64}$/.test(archive.sha256 ?? '')) continue;
    if (source) {
      const manifestSource = uniqueAsset(manifest.assets, source.name);
      if (manifestSource?.size !== source.size || `sha256:${manifestSource?.sha256}` !== String(source.digest).toLowerCase()) continue;
    }
    const digest = `sha256:${archive.sha256}`;
    const blobUrl = archiveBlobUrl(matchingMirrorAsset(currentBlob, archive, digest), tag, name);
    const storage = matchingMirrorAsset(currentStorage, archive, digest);
    const storageUrl = storage?.object_storage_verified === true
      && isTrustedObjectStorageUrl(storage.object_storage_download_url, baseUrl, tag, name)
      ? storage.object_storage_download_url : undefined;
    if (!blobUrl && !storageUrl) continue;
    archives.push({ name, size: archive.size, digest,
      ...(source ? { archive_of: source.name } : { storage_only: true }),
      browser_download_url: blobUrl ?? storageUrl,
      ...(storageUrl ? { object_storage_download_url: storageUrl, object_storage_verified: true } : {}) });
  }
  return archives;
}
async function latestBlobRelease() {
  if (!process.env.BLOB_READ_WRITE_TOKEN) return null;
  try {
    const { list } = await import('@vercel/blob');
    const { blobs } = await list({ prefix: 'releases/latest.json', limit: 10 });
    const manifestBlob = blobs.find((blob) => blob.pathname === 'releases/latest.json');
    if (!manifestBlob) return null;
    const response = await fetch(manifestBlob.url, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) return null;
    const manifest = await response.json();
    if (!manifest || !/^v\d+\.\d+\.\d+$/.test(manifest.tag_name) || !Array.isArray(manifest.assets)) return null;
    return manifest;
  } catch {
    return null;
  }
}

async function latestObjectStorageRelease(baseUrl, fetchImpl) {
  const base = objectStorageBase(baseUrl);
  if (!base) return null;
  try {
    const response = await fetchImpl(`${base}/releases/latest.json`, {
      headers: { Accept: 'application/json' }, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) return null;
    const release = await response.json();
    return isStableRelease(release) ? release : null;
  } catch { return null; }
}

async function readChecksum(asset, fetchImpl) {
  const sidecar = asset.checksumAsset;
  if (!sidecar?.browser_download_url?.startsWith('https://github.com/')) return null;
  try {
    const response = await fetchImpl(sidecar.browser_download_url, {
      headers: { 'User-Agent': 'melody-of-oblivion-website' },
      signal: AbortSignal.timeout(4000)
    });
    if (!response.ok) return null;
    const checksum = (await response.text()).match(/^([a-f\d]{64})(?:\s|$)/im)?.[1];
    return checksum ? `sha256:${checksum.toLowerCase()}` : null;
  } catch {
    return null;
  }
}

function createLatestReleaseHandler({
  fetchImpl = (...args) => fetch(...args),
  readBlobRelease = latestBlobRelease,
  objectStorageBaseUrl = process.env.R2_PUBLIC_BASE_URL,
  readObjectStorageRelease = () => latestObjectStorageRelease(objectStorageBaseUrl, fetchImpl),
  trustedKeys = releaseTrustKeys
} = {}) {
  return async function latestRelease(_request, response) {
    try {
      // A successful Blob sync may still describe an older release or a backfilled tag.
      // Verify latest on GitHub before advertising a version or reusing Blob assets.
      const upstream = await fetchImpl(RELEASE_API, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'melody-of-oblivion-website'
        },
        signal: AbortSignal.timeout(10000)
      });
      if (!upstream.ok) {
        response.status(502).json({ error: 'Release information is unavailable' });
        return;
      }
      const release = await upstream.json();
      if (!isStableRelease(release)) throw new Error('Invalid release metadata');
      const checksumAssets = new Map(release.assets
        .filter((asset) => asset.name?.endsWith('.sha256'))
        .map((asset) => [asset.name.slice(0, -'.sha256'.length), asset]));
      await Promise.all(release.assets.map(async (asset) => {
        if (!asset.name || !/\.(?:exe|zip|AppImage)$/i.test(asset.name)) return;
        if (!SHA256.test(asset.digest ?? '')) {
          asset.digest = await readChecksum({ ...asset, checksumAsset: checksumAssets.get(asset.name) }, fetchImpl);
        }
      }));
      const [blobRelease, objectRelease] = await Promise.all([readBlobRelease(), readObjectStorageRelease()]);
      const merged = withObjectStorageDownloads(withBlobDownloads(release, blobRelease), objectRelease, objectStorageBaseUrl);
      const archives = await mirrorArchives(release, blobRelease, objectRelease, objectStorageBaseUrl, fetchImpl, trustedKeys);
      response.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
      response.status(200).json({ ...merged, assets: [...merged.assets, ...archives] });
    } catch {
      response.status(502).json({ error: 'Release information is unavailable' });
    }
  };
}

module.exports = createLatestReleaseHandler();
module.exports.createLatestReleaseHandler = createLatestReleaseHandler;
