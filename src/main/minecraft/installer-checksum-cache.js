const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { runFileExclusive } = require('../file-write-queue');
const { safePath } = require('./installation-files');

const MAX_CACHE_BYTES = 4096;

function throwIfAborted(signal) {
  if (signal?.aborted) throw Object.assign(new Error('下载已取消'), { name: 'AbortError' });
}

function isOfficialInstallerUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
        || url.href !== value) return false;
    const match = url.hostname === 'maven.minecraftforge.net'
      ? /^\/net\/minecraftforge\/forge\/([A-Za-z0-9._+-]+)\/forge-\1-installer\.jar$/.exec(url.pathname)
      : url.hostname === 'maven.neoforged.net'
        ? /^\/releases\/net\/neoforged\/(neoforge|forge)\/([A-Za-z0-9._+-]+)\/\1-\2-installer\.jar$/.exec(url.pathname)
        : undefined;
    return Boolean(match);
  } catch {
    return false;
  }
}

function validChecksum(checksum) {
  return ['sha256', 'sha1'].includes(checksum?.algorithm) && typeof checksum.digest === 'string'
    && new RegExp(`^[a-f0-9]{${checksum.algorithm === 'sha256' ? 64 : 40}}$`, 'i').test(checksum.digest);
}

function cachePath(gameDirectory, officialUrl) {
  const key = crypto.createHash('sha256').update(officialUrl).digest('hex');
  return safePath(gameDirectory, 'launcher-cache', 'installer-checksums', `${key}.json`);
}

async function readInstallerChecksumCache(gameDirectory, officialUrl, signal) {
  throwIfAborted(signal);
  if (!isOfficialInstallerUrl(officialUrl)) return undefined;
  let file;
  try {
    file = await fs.open(cachePath(gameDirectory, officialUrl), 'r');
    throwIfAborted(signal);
    if (!(await file.stat()).isFile()) return undefined;
    const bytes = Buffer.alloc(MAX_CACHE_BYTES + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    throwIfAborted(signal);
    if (bytesRead > MAX_CACHE_BYTES) return undefined;
    const entry = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
    if (entry.schemaVersion !== 1 || entry.officialUrl !== officialUrl
        || typeof entry.savedAt !== 'string' || !Number.isFinite(Date.parse(entry.savedAt))
        || !validChecksum(entry)) return undefined;
    return { algorithm: entry.algorithm, digest: entry.digest.toLowerCase() };
  } catch (error) {
    throwIfAborted(signal);
    if (error.name === 'AbortError') throw error;
    return undefined;
  } finally {
    await file?.close().catch(() => {});
  }
}

// Only call this after obtaining a digest through authenticated official HTTPS.
// The cache avoids repeat network requests; it does not protect against local tampering.
async function writeInstallerChecksumCache(gameDirectory, officialUrl, checksum, signal) {
  throwIfAborted(signal);
  if (!isOfficialInstallerUrl(officialUrl) || !validChecksum(checksum)) return false;
  let temporary;
  try {
    const destination = cachePath(gameDirectory, officialUrl);
    return await runFileExclusive(destination, async () => {
      throwIfAborted(signal);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      throwIfAborted(signal);
      temporary = `${destination}.${process.pid}-${crypto.randomUUID()}.part`;
      const entry = { schemaVersion: 1, officialUrl, algorithm: checksum.algorithm,
        digest: checksum.digest.toLowerCase(), savedAt: new Date().toISOString() };
      await fs.writeFile(temporary, `${JSON.stringify(entry)}\n`, { flag: 'wx', mode: 0o600, signal });
      throwIfAborted(signal);
      await fs.rename(temporary, destination);
      return true;
    });
  } catch (error) {
    throwIfAborted(signal);
    if (error.name === 'AbortError') throw error;
    return false;
  } finally {
    if (temporary) await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

module.exports = { readInstallerChecksumCache, writeInstallerChecksumCache };
