// 校验与落盘：原子写入、版本配置/资源索引的字节校验、安装标记的写入与校验。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { verifyJsonBytes } = require('./metadata-schema');
const { installationMarkerPath, readInstallationMarkerState } = require('./installation-files');
const { throwIfAborted } = require('./download-cancellation');
const { deduplicateTasks } = require('./downloader-tasks');

const fsPromises = fs.promises;

function markerEntry(gameDirectory, task) {
  const root = path.resolve(gameDirectory);
  const destination = path.resolve(task.destination);
  const relativePath = path.relative(root, destination);
  if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    throw new Error('安装标记包含不安全的文件路径');
  }
  return {
    label: task.label,
    path: relativePath.split(path.sep).join('/'),
    sha1: task.sha1,
    sha256: task.sha256,
    size: Number.isFinite(task.size) ? task.size : undefined
  };
}

async function writeInstallationMarker(gameDirectory, profileId, tasks = [], { coversInheritance = false } = {}) {
  const files = deduplicateTasks(tasks).map((task) => markerEntry(gameDirectory, task));
  await writeJsonAtomic(installationMarkerPath(gameDirectory, profileId), {
    schemaVersion: 1,
    profileId,
    coversInheritance,
    completedAt: new Date().toISOString(),
    files
  });
}

async function hasValidInstallationMarker(gameDirectory, profileId) {
  // 安装标记的校验只有一份实现：与 version-manager / loader-manager 使用的
  // readInstallationMarkerState 一致，避免两套规则对同一个标记给出不同结论。
  return (await readInstallationMarkerState(gameDirectory, profileId)).complete;
}

async function replaceFileAtomic(temporary, destination, signal) {
  for (let attempt = 0; ; attempt += 1) {
    throwIfAborted(signal);
    try {
      await fsPromises.rename(temporary, destination);
      return;
    } catch (error) {
      // Concurrent Windows renames and antivirus scans can hold a short-lived
      // sharing lock. Retry the rename, always retaining the previous file.
      if (process.platform !== 'win32' || attempt >= 4
        || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await delay(10 * (2 ** attempt), undefined, { signal });
    }
  }
}

async function writeJsonAtomic(destination, value) {
  return writeBytesAtomic(destination, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8'));
}

async function writeBytesAtomic(destination, bytes) {
  await fsPromises.mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}-${crypto.randomUUID()}.part`;
  try {
    const file = await fsPromises.open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    // A same-directory rename replaces the old file atomically. In particular,
    // never unlink the destination first: a failed rename must leave it intact.
    await replaceFileAtomic(temporary, destination);
  } finally {
    await fsPromises.rm(temporary, { force: true }).catch(() => {});
  }
}

function metadataDocument(result, integrity, validate, label) {
  // Source-manager returns the actual HTTP bytes. Minimal injected adapters
  // without integrity metadata may still supply a parsed document.
  const bytes = result.bytes ?? (integrity.sha1 === undefined && integrity.size === undefined
    ? Buffer.from(JSON.stringify(result.data), 'utf8') : undefined);
  verifyJsonBytes(bytes, integrity, label);
  const data = JSON.parse(bytes.toString('utf8'));
  validate(data);
  return { data, bytes };
}

module.exports = {
  hasValidInstallationMarker,
  metadataDocument,
  replaceFileAtomic,
  writeBytesAtomic,
  writeInstallationMarker,
  writeJsonAtomic
};
