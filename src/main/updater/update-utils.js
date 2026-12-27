// Shared constants and pure helpers for the launcher updater. A leaf module
// keeps every update domain free of circular requires.
const { createReadStream } = require('node:fs');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');

const WEBSITE_ORIGIN = 'https://melodyoblivion.xyz';
const WEBSITE_RELEASE_URL = `${WEBSITE_ORIGIN}/api/latest-release`;
const LATEST_RELEASE_URL = 'https://api.github.com/repos/leiming2333/The-Melody-of-Oblivion-Remake/releases/latest';
const OBJECT_STORAGE_ORIGIN = 'https://downloads.melodyoblivion.xyz';
const PLATFORM_KEYWORDS = Object.freeze({ win32: 'Windows', darwin: 'macOS', linux: 'Linux' });
const USER_AGENT = 'melody-of-oblivion-launcher-updater';
const MIRRORED_PACKAGE_SOURCES = Symbol('mirrored-package-sources');

// R2、Blob、GitHub 镜像和官方源通过小流量测速选路，失败后保留其他候选。
const GITHUB_MIRRORS = Object.freeze([
  'https://ghproxy.net',
  'https://gh-proxy.com',
  'https://ghfast.top',
  'https://github.moeyy.xyz'
]);
const API_TIMEOUT_MS = 15000;

function percent(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(100, Math.round(number))) : 0;
}

function normalizeVersion(value) {
  const parts = String(value ?? '').trim().replace(/^v/i, '').split('.');
  const numbers = [0, 0, 0];
  for (let index = 0; index < 3; index += 1) {
    const number = Number(parts[index]);
    numbers[index] = Number.isFinite(number) ? number : 0;
  }
  return numbers;
}

function isNewerVersion(candidate, current) {
  const a = normalizeVersion(candidate);
  const b = normalizeVersion(current);
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index];
  }
  return false;
}

function pickAsset(assets, platform, arch) {
  const keyword = PLATFORM_KEYWORDS[platform];
  if (!keyword) return null;
  const extension = { win32: '.exe', darwin: '.zip', linux: '.AppImage' }[platform];
  const candidates = (Array.isArray(assets) ? assets : []).filter((asset) => (
    typeof asset?.name === 'string'
    && typeof asset?.browser_download_url === 'string'
    && asset.name.includes(keyword)
    && asset.name.endsWith(extension)
    && (platform !== 'win32' || !/-Windows-Setup-/i.test(asset.name))
    && !/[\\/\0\r\n<>:"|?*]/.test(asset.name)
  ));
  if (candidates.length === 0) return null;
  const archKeywords = arch === 'arm' ? ['armv7l', 'arm']
    : arch === 'x64' ? ['x64', 'x86_64'] : [arch];
  for (const archKeyword of archKeywords) {
    const hit = candidates.find((asset) => (
      asset.name.toLowerCase().endsWith(`-${archKeyword}${extension}`.toLowerCase())
    ));
    if (hit) return hit;
  }
  return null;
}

function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw Object.assign(new Error('启动器更新已取消'), { name: 'AbortError', code: 'ABORT_ERR' });
}

function errorMessage(error) {
  return error?.message ?? String(error);
}

function errorCode(error) {
  return error?.code ?? error?.cause?.code ?? null;
}

function isNetworkError(error) {
  const code = errorCode(error);
  if (code && ['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH'].includes(code)) {
    return true;
  }
  if (isAbortError(error)) return true;
  const message = errorMessage(error).toLowerCase();
  return message.includes('fetch failed') || message.includes('network') || message.includes('socket hang up');
}

function formatBytes(bytes) {
  const value = typeof bytes === 'bigint' ? bytes : BigInt(Math.max(0, Number(bytes) || 0));
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let current = value;
  let unitIndex = 0;
  while (current >= 1024n && unitIndex < units.length - 1) {
    current /= 1024n;
    unitIndex += 1;
  }
  return `${current}${units[unitIndex]}`;
}

function parseSha256(text) {
  const match = String(text ?? '').match(/[a-f0-9]{64}/i);
  return match ? match[0].toLowerCase() : null;
}

async function sha256File(filePath, signal) {
  const hash = crypto.createHash('sha256');
  await pipeline(createReadStream(filePath), hash, { signal });
  return hash.digest('hex');
}

module.exports = {
  API_TIMEOUT_MS,
  GITHUB_MIRRORS,
  LATEST_RELEASE_URL,
  MIRRORED_PACKAGE_SOURCES,
  OBJECT_STORAGE_ORIGIN,
  PLATFORM_KEYWORDS,
  USER_AGENT,
  WEBSITE_ORIGIN,
  WEBSITE_RELEASE_URL,
  errorCode,
  errorMessage,
  formatBytes,
  isAbortError,
  isNetworkError,
  isNewerVersion,
  normalizeVersion,
  parseSha256,
  percent,
  pickAsset,
  sha256File,
  throwIfAborted
};
