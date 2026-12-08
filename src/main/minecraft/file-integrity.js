const crypto = require('node:crypto');
const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const { createAbortError, isAbortError, throwIfAborted } = require('./download-cancellation');

async function fileDigest(filePath, algorithm, signal) {
  const hash = crypto.createHash(algorithm);
  for await (const chunk of fs.createReadStream(filePath)) {
    throwIfAborted(signal);
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function fileMatches(filePath, options = {}) {
  const { sha1, sha256, size, signal } = options;
  try {
    const stat = await fsPromises.stat(filePath);
    if (!stat.isFile()) return false;
    if (!sha1 && !sha256 && !Number.isFinite(size) && stat.size === 0) return false;
    if (Number.isFinite(size) && stat.size !== size) return false;
    if (sha1 && (await fileDigest(filePath, 'sha1', signal)) !== String(sha1).toLowerCase()) return false;
    if (sha256 && (await fileDigest(filePath, 'sha256', signal)) !== String(sha256).toLowerCase()) return false;
    return true;
  } catch (error) {
    if (isAbortError(error, signal)) throw createAbortError();
    return false;
  }
}

module.exports = { fileMatches };
