// Source selection and release verification: which release and which download
// URL the updater trusts, and the signatures or digests that back that choice.
const path = require('node:path');
const { verifyAssetSignature, signatureError, readBoundedText, SIGNATURE_MAX_BYTES } = require('./release-signature');
const {
  isPublicBlobUrl, isStableRelease, isTrustedCdnUrl, isTrustedObjectStorageUrl,
  withBlobDownloads, withObjectStorageDownloads
} = require('../../shared/release-metadata');
const {
  API_TIMEOUT_MS, GITHUB_MIRRORS, LATEST_RELEASE_URL, MIRRORED_PACKAGE_SOURCES,
  OBJECT_STORAGE_ORIGIN, USER_AGENT, WEBSITE_ORIGIN, WEBSITE_RELEASE_URL,
  formatBytes, isNewerVersion, parseSha256, pickAsset, throwIfAborted
} = require('./update-utils');

function isGithubUrl(url) {
  return /^https:\/\/(github\.com|api\.github\.com)\//i.test(String(url));
}

function isProtectedCdnUrl(value, tag, assetName) {
  try {
    const url = new URL(value);
    // 即使清单误存了短期签名地址，也应使用不依赖过期许可的公开更新线路。
    url.search = '';
    url.hash = '';
    return isTrustedCdnUrl(url.href, tag, assetName);
  } catch {
    return false;
  }
}

function mirrorUrls(url) {
  if (!isGithubUrl(url)) return [];
  return GITHUB_MIRRORS.map((prefix) => `${prefix}/${url}`);
}

const sourceSelectionMethods = {
  async fetchLatestRelease() {
    const candidates = [WEBSITE_RELEASE_URL, LATEST_RELEASE_URL, ...mirrorUrls(LATEST_RELEASE_URL)];
    let websiteRelease = null;
    let lastError = null;
    for (const url of candidates) {
      try {
        const response = await this.fetchImpl(url, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': USER_AGENT },
          signal: AbortSignal.timeout(API_TIMEOUT_MS)
        });
        if (!response.ok) throw new Error(`获取 Release 信息失败（HTTP ${response.status}）`);
        const release = await response.json();
        if (!isStableRelease(release)) throw new Error('Release 信息无效');
        if (url === WEBSITE_RELEASE_URL) {
          websiteRelease = release;
          continue;
        }
        if (websiteRelease && isNewerVersion(websiteRelease.tag_name, release.tag_name)) {
          throw new Error('发布源返回了较旧版本，继续核对最新版本');
        }
        const merged = withObjectStorageDownloads(withBlobDownloads(release, websiteRelease), websiteRelease, OBJECT_STORAGE_ORIGIN);
        return this.withMirroredMacPackage(merged, websiteRelease);
      } catch (error) {
        lastError = error;
      }
    }
    // A cached release can prove an update exists, but cannot prove we are current.
    if (websiteRelease && isNewerVersion(websiteRelease.tag_name, this.state.currentVersion)) {
      const merged = withObjectStorageDownloads(websiteRelease, websiteRelease, OBJECT_STORAGE_ORIGIN);
      return this.withMirroredMacPackage(merged, websiteRelease);
    }
    throw lastError ?? new Error('获取 Release 信息失败');
  },

  async withMirroredMacPackage(release, websiteRelease) {
    const tag = release.tag_name;
    if (this.platform !== 'darwin' || !['arm64', 'x64'].includes(this.arch) || !/^v\d+\.\d+\.\d+$/.test(tag)
      || !isNewerVersion(tag, this.state.currentVersion)) return release;
    const existing = pickAsset(release.assets, this.platform, this.arch);
    if (existing && !existing.storage_only) return release;

    const name = `The-Melody-of-Oblivion-Remake-macOS-${this.arch}.zip`;
    const assets = release.assets.filter(asset => asset?.name !== name);
    const fallback = { ...release, assets };
    if (!this.trustedKeys.length) return fallback;
    const pathname = `/releases/${tag}/${name}`;
    const urls = [`${OBJECT_STORAGE_ORIGIN}${pathname}`];
    if (websiteRelease?.tag_name === tag) {
      const candidates = websiteRelease.assets.filter(asset => asset?.name === name);
      const blobUrl = candidates.length === 1 ? candidates[0].browser_download_url : null;
      if (isPublicBlobUrl(blobUrl)) {
        const parsed = new URL(blobUrl);
        if (parsed.pathname === pathname && !parsed.search) urls.push(parsed.href);
      }
    }

    for (const url of urls) {
      try {
        const signature = await this.fetchSignedAsset(`${url}.sig`, { tag, name });
        const size = signature.size;
        const asset = { name, size, digest: `sha256:${signature.sha256}`, browser_download_url: url,
          [MIRRORED_PACKAGE_SOURCES]: [url, ...urls.filter(candidate => candidate !== url)] };
        this.verifiedSignatures.set(JSON.stringify([tag, name, size]), signature);
        return { ...release, assets: [...assets, asset] };
      } catch {
        // Try the other storage source when its counterpart cannot provide a usable signature.
      }
    }
    return fallback;
  },

  async fetchText(url, signal, validate = null, maxBytes = null) {
    const candidates = [url, ...mirrorUrls(url)];
    let lastError = null;
    for (const candidate of candidates) {
      throwIfAborted(signal);
      try {
        const response = await this.fetchImpl(candidate, {
          headers: { 'User-Agent': USER_AGENT },
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(API_TIMEOUT_MS)]) : AbortSignal.timeout(API_TIMEOUT_MS)
        });
        if (!response.ok) throw new Error(`下载校验文件失败（HTTP ${response.status}）`);
        const text = maxBytes ? await readBoundedText(response, maxBytes) : await response.text();
        if (validate && !validate(text)) throw new Error('下载文件校验失败');
        return text;
      } catch (error) {
        throwIfAborted(signal);
        lastError = error;
      }
    }
    throw lastError ?? new Error('下载校验文件失败');
  },

  releaseAsset(name) {
    return (Array.isArray(this.release?.assets) ? this.release.assets : [])
      .find((asset) => asset?.name === name) ?? null;
  },

  signatureFor(asset) {
    return this.verifiedSignatures.get(JSON.stringify([this.release?.tag_name, asset?.name, asset?.size])) ?? null;
  },

  verifyInstallSignature(record, filePath) {
    if (!this.trustedKeys.length) return;
    const evidence = record?.signature ?? this.signatureFor(this.releaseAsset(path.basename(filePath)));
    if (!evidence) throw signatureError('更新恢复记录缺少签名，请保留当前版本后重新下载更新');
    const verified = verifyAssetSignature(JSON.stringify(evidence), {
      tag: `v${String(record?.toVersion ?? this.state.availableVersion).replace(/^v/, '')}`,
      name: path.basename(filePath)
    }, this.trustedKeys);
    if (verified.sha256 !== (record?.sha256 ?? this.downloadedSha256)) throw signatureError('恢复记录与签名摘要不一致');
  },

  async fetchSignedAsset(url, expected, signal) {
    let signature;
    await this.fetchText(url, signal, text => {
      signature = verifyAssetSignature(text, expected, this.trustedKeys);
      return true;
    }, SIGNATURE_MAX_BYTES);
    return signature;
  },

  checksumAssetFor(updateAsset) {
    const name = String(updateAsset?.name ?? '');
    const candidates = [
      `${name}.sha256`,
      `${name}.sha256.txt`,
      `${name}.sha256sum`,
      `${name}.sha256sum.txt`
    ].map((candidate) => candidate.toLowerCase());
    const assets = Array.isArray(this.release?.assets) ? this.release.assets : [];
    return assets.find((asset) => (
      typeof asset?.name === 'string'
      && candidates.includes(asset.name.toLowerCase())
      && typeof asset?.browser_download_url === 'string'
    )) ?? null;
  },

  async expectedSha256For(updateAsset, signal) {
    if (this.trustedKeys.length) {
      const key = JSON.stringify([this.release?.tag_name, updateAsset?.name, updateAsset?.size]);
      let verified = this.verifiedSignatures.get(key);
      if (!verified) {
        const signature = this.releaseAsset(`${updateAsset?.name}.sig`);
        if (!signature?.browser_download_url) throw signatureError('发布版本缺少独立签名，请从官方发布页核对');
        const expected = { tag: this.release?.tag_name, name: updateAsset?.name, size: Number(updateAsset?.size) };
        if (signature.object_storage_verified === true && isTrustedObjectStorageUrl(signature.object_storage_download_url,
          OBJECT_STORAGE_ORIGIN, this.release?.tag_name ?? '', signature.name)) {
          try { verified = await this.fetchSignedAsset(signature.object_storage_download_url, expected, signal); }
          catch { throwIfAborted(signal); }
        }
        verified ??= await this.fetchSignedAsset(signature.browser_download_url, expected, signal);
        this.verifiedSignatures.set(key, verified);
      }
      return verified.sha256;
    }
    let expectedSha256 = /^sha256:([a-f0-9]{64})$/i.exec(String(updateAsset?.digest ?? ''))?.[1]?.toLowerCase();
    if (!expectedSha256) {
      const checksumAsset = this.checksumAssetFor(updateAsset);
      if (!checksumAsset) throw new Error('更新包校验失败：发布版本缺少 SHA-256 校验信息，请从发布页手动下载');
      expectedSha256 = parseSha256(await this.fetchText(checksumAsset.browser_download_url, signal));
    }
    if (!expectedSha256) throw new Error('更新包校验失败：校验文件内容无效');
    return expectedSha256;
  },

  async verifyDownloadedFile(updateAsset, filePath, signal, expectedSha256) {
    throwIfAborted(signal);
    const expectedSize = Number(updateAsset?.size) || 0;
    if (this.fileSystem.stat && expectedSize > 0) {
      const stat = await this.fileSystem.stat(filePath);
      const actual = Number(stat?.size) || 0;
      if (actual !== expectedSize) throw Object.assign(new Error(`更新包校验失败：文件大小不匹配（期望 ${formatBytes(expectedSize)}，实际 ${formatBytes(actual)}）`), { code: 'UPDATE_SIZE_MISMATCH' });
    }

    expectedSha256 ??= await this.expectedSha256For(updateAsset, signal);
    const actualSha256 = await this.hashFile(filePath, signal);
    throwIfAborted(signal);
    if (expectedSha256 !== actualSha256) throw Object.assign(new Error('更新包校验失败：SHA-256 不匹配，请重试下载'), { code: 'UPDATE_HASH_MISMATCH' });
    return actualSha256;
  },

  downloadCandidates(assetUrl, assetName, githubDownloadUrl = null, objectStorageVerified = false, mirroredUrls = null) {
    if (mirroredUrls) {
      const strict = mirroredUrls.map(url => ({ url, enforceMinSpeed: true }));
      const fallback = mirroredUrls.map(url => ({ url, enforceMinSpeed: false }));
      return [...strict, ...fallback];
    }
    // Send delta patches straight to their sources. The package proxy only
    // knows the eight installer names.
    if (/\.patch$/i.test(String(assetName ?? ''))) {
      const candidates = [];
      const seen = new Set();
      const push = (url, strict) => {
        if (typeof url !== 'string' || !url || seen.has(url)) return;
        seen.add(url);
        candidates.push({ url, enforceMinSpeed: strict });
      };
      // Prefer the immutable R2 mirror, then GitHub and its mirrors.
      push(assetUrl, true);
      if (isGithubUrl(githubDownloadUrl)) {
        for (const url of mirrorUrls(githubDownloadUrl)) push(url, true);
      }
      if (githubDownloadUrl && githubDownloadUrl !== assetUrl) push(githubDownloadUrl, true);
      if (isGithubUrl(assetUrl)) {
        for (const url of mirrorUrls(assetUrl)) push(url, true);
      }
      const fallbackUrl = isGithubUrl(githubDownloadUrl) ? githubDownloadUrl : (assetUrl || githubDownloadUrl);
      if (fallbackUrl) candidates.push({ url: fallbackUrl, enforceMinSpeed: false });
      return candidates;
    }
    const blob = isPublicBlobUrl(assetUrl);
    const objectStorage = objectStorageVerified && isTrustedObjectStorageUrl(assetUrl, OBJECT_STORAGE_ORIGIN,
      this.release?.tag_name ?? '', assetName);
    const tag = this.release?.tag_name ?? '';
    // 旧 CDN 清单可能包含真人授权地址；只有明确验证的新 R2 直链参与后台更新。
    const protectedCdn = isProtectedCdnUrl(assetUrl, tag, assetName);
    if (!blob && !objectStorage && !protectedCdn && !isGithubUrl(assetUrl)) return [{ url: assetUrl, enforceMinSpeed: false }];
    const githubUrl = blob || objectStorage || protectedCdn
      ? isGithubUrl(githubDownloadUrl)
        ? githubDownloadUrl
        : `https://github.com/leiming2333/The-Melody-of-Oblivion-Remake/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`
      : assetUrl;
    if (objectStorage) {
      return [
        { url: assetUrl, enforceMinSpeed: true },
        ...mirrorUrls(githubUrl).map((url) => ({ url, enforceMinSpeed: true })),
        { url: githubUrl, enforceMinSpeed: true },
        { url: githubUrl, enforceMinSpeed: false }
      ];
    }
    const websiteUrl = new URL('/api/download', WEBSITE_ORIGIN);
    websiteUrl.searchParams.set('tag', tag);
    websiteUrl.searchParams.set('asset', assetName);
    websiteUrl.searchParams.set('source', 'blob');
    return [
      { url: blob ? assetUrl : websiteUrl.href, enforceMinSpeed: true },
      ...mirrorUrls(githubUrl).map((url) => ({ url, enforceMinSpeed: true })),
      { url: githubUrl, enforceMinSpeed: true },
      // 所有镜像均不可用时，最后回退官方直连并放宽限速
      { url: githubUrl, enforceMinSpeed: false }
    ];
  },
};

module.exports = { sourceSelectionMethods };
