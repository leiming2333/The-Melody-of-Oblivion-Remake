// 受限文件补齐会话：等待态会话的持久化、已验证归档副本缓存，以及 ModpackManager 上
// 的会话生命周期方法。这些方法在 modpack-manager.js 中安装为原型成员，`this` 仍然是
// 管理器实例本身，会话表等状态只有一份。
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const path = require('node:path');
const { runFileExclusive } = require('../file-write-queue');
const { safePath, throwIfAborted, writeJsonAtomic } = require('./downloader');
const { importModpackFile } = require('./modpack-download-cache');
const { serializeCurseForgeEntry } = require('./modpack-curseforge');
const { archiveFingerprint, modpackError, validateModpackFile } = require('./modpack-common');

const ARCHIVE_CACHE_NAME = /^[0-9a-f]{64}\.(?:mrpack|zip)$/;
const RECOVERY_SCHEMA_VERSION = 1;
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function cachedArchiveIn(value, cacheDirectory) {
  if (typeof cacheDirectory !== 'string' || typeof value !== 'string' || !path.isAbsolute(value)) return undefined;
  const resolved = path.resolve(value);
  if (path.dirname(resolved) !== path.resolve(cacheDirectory)
    || !ARCHIVE_CACHE_NAME.test(path.basename(resolved))) return undefined;
  return resolved;
}

function archiveCachePath(cacheDirectory, fingerprint, archivePath) {
  return path.join(cacheDirectory, `${fingerprint}${path.extname(archivePath).toLowerCase()}`);
}

function serializeRecoverySession(session, cacheDirectory) {
  if (!SESSION_ID_PATTERN.test(session?.sessionId ?? '')
    || typeof session.archivePath !== 'string' || !path.isAbsolute(session.archivePath)
    || !/^[0-9a-f]{64}$/i.test(session.fingerprint ?? '')) return undefined;
  const metadata = [...session.metadata.values()].map((entry) => serializeCurseForgeEntry(entry)).filter(Boolean);
  const missing = [...session.missing.values()].map((entry) => serializeCurseForgeEntry(entry, { missing: true })).filter(Boolean);
  const cachedArchivePath = cachedArchiveIn(session.cachedArchivePath, cacheDirectory);
  return {
    sessionId: session.sessionId,
    archivePath: session.archivePath,
    gameDirectory: session.gameDirectory,
    fingerprint: session.fingerprint.toLowerCase(),
    installOptionalFiles: session.installOptionalFiles === true,
    name: String(session.name ?? path.basename(session.archivePath)).slice(0, 100),
    ...(cachedArchivePath ? { cachedArchivePath } : {}),
    metadata,
    missing,
    updatedAt: session.updatedAt ?? new Date().toISOString()
  };
}

function restoreRecoverySession(value, gameDirectory, cacheDirectory) {
  if (!value || !samePath(value.gameDirectory, gameDirectory)) return undefined;
  const base = serializeRecoverySession({
    ...value,
    metadata: new Map((Array.isArray(value.metadata) ? value.metadata : []).map((entry) => [
      `${entry?.projectId}:${entry?.fileId}`, entry
    ])),
    missing: new Map((Array.isArray(value.missing) ? value.missing : []).map((entry) => [
      `${entry?.projectId}:${entry?.fileId}`, entry
    ]))
  }, cacheDirectory);
  if (!base) return undefined;
  const archivePath = validateModpackFile(base.archivePath);
  const metadata = new Map(base.metadata.map((entry) => [`${entry.projectId}:${entry.fileId}`, entry]));
  const missing = new Map(base.missing.map((entry) => [`${entry.projectId}:${entry.fileId}`, entry]));
  return { ...base, archivePath, gameDirectory: path.resolve(gameDirectory), metadata, missing, ownerId: null,
    busy: false, cancellable: true, controller: null, waiting: true };
}

const recoverySessionMethods = {
  loadRecoverySessions() {
    this.recoveryLoaded ??= fs.readFile(this.recoveryFile, 'utf8').then((text) => {
      const value = JSON.parse(text);
      if (value?.schemaVersion !== RECOVERY_SCHEMA_VERSION || !Array.isArray(value.sessions)) return;
      for (const record of value.sessions.slice(0, 8)) {
        try {
          const session = restoreRecoverySession(record, this.gameDirectory, this.archiveCacheDirectory);
          if (session) this.sessions.set(session.sessionId, session);
        } catch {
          // Ignore individual records that were edited or belong to an older format.
        }
      }
    }).catch((error) => {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }).then(() => this.purgeArchiveCache());
    return this.recoveryLoaded;
  },

  saveRecoverySessions() {
    return runFileExclusive(this.recoveryFile, async () => {
      const sessions = [...this.sessions.values()]
        .filter((session) => session.waiting)
        .map((session) => serializeRecoverySession(session, this.archiveCacheDirectory))
        .filter(Boolean);
      if (sessions.length === 0) {
        await fs.rm(this.recoveryFile, { force: true });
        return;
      }
      await writeJsonAtomic(this.recoveryFile, { schemaVersion: RECOVERY_SCHEMA_VERSION, sessions });
    });
  },

  // Copies the verified archive into launcher-cache once a session starts
  // waiting for files, so a moved archive no longer discards the session.
  async cacheSessionArchive(session) {
    const target = archiveCachePath(this.archiveCacheDirectory, session.fingerprint, session.archivePath);
    if (session.cachedArchivePath === target && await this.archiveMatches(target, session.fingerprint)) return target;
    await fs.mkdir(this.archiveCacheDirectory, { recursive: true });
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.copyFile(session.archivePath, temporary);
      await fs.rename(temporary, target);
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => {});
    }
    session.cachedArchivePath = target;
    return target;
  },

  async archiveMatches(filePath, fingerprint) {
    try { return await archiveFingerprint(filePath) === fingerprint; }
    catch { return false; }
  },

  async releaseArchiveCache(session) {
    const cached = cachedArchiveIn(session.cachedArchivePath, this.archiveCacheDirectory);
    session.cachedArchivePath = undefined;
    if (!cached) return;
    if ([...this.sessions.values()].some((other) => other !== session
      && cachedArchiveIn(other.cachedArchivePath, this.archiveCacheDirectory) === cached)) return;
    await fs.rm(cached, { force: true }).catch(() => {});
    await fs.rmdir(this.archiveCacheDirectory).catch(() => {});
  },

  // Drops cached copies that no persisted session references (crash leftovers).
  async purgeArchiveCache() {
    let entries;
    try { entries = await fs.readdir(this.archiveCacheDirectory); }
    catch { return; }
    const referenced = new Set([...this.sessions.values()]
      .map((session) => cachedArchiveIn(session.cachedArchivePath, this.archiveCacheDirectory))
      .filter(Boolean));
    for (const entry of entries) {
      const filePath = path.join(this.archiveCacheDirectory, entry);
      if (referenced.has(filePath) || !ARCHIVE_CACHE_NAME.test(entry)) continue;
      await fs.rm(filePath, { force: true }).catch(() => {});
    }
  },

  async claimRecoverySession(ownerId) {
    await this.loadRecoverySessions();
    const candidates = [...this.sessions.values()]
      .filter((session) => session.waiting && (session.ownerId === null || session.ownerId === (ownerId ?? null)))
      .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
    for (const session of candidates) {
      session.ownerId = ownerId ?? null;
      try {
        await this.verifySessionArchive(session);
        return this.getRecoveryState(session.sessionId, { ownerId });
      } catch (error) {
        if (error.code !== 'MODPACK_ARCHIVE_CHANGED') throw error;
      }
    }
    return null;
  },

  getSession(sessionId, ownerId) {
    const session = this.sessions.get(sessionId);
    if (!session || session.ownerId !== (ownerId ?? null)
      || session.gameDirectory !== path.resolve(this.gameDirectory)) {
      throw modpackError('整合包恢复会话已失效，请重新选择归档', 'MODPACK_SESSION_EXPIRED', 'preparing', false);
    }
    return session;
  },

  getRecoveryState(sessionId, { ownerId } = {}) {
    const session = this.getSession(sessionId, ownerId);
    return { status: 'waiting-for-files', sessionId, name: session.name,
      sourceName: path.basename(session.archivePath),
      canResume: session.missing.size === 0,
      files: [...session.missing.values()].map((file) => ({
        projectId: file.projectId, fileId: file.fileId, fileName: file.fileName,
        reason: file.reason, canImport: /^[0-9a-f]{40}$/i.test(file.sha1 ?? ''),
        officialUrl: file.officialUrl
          ?? `https://www.curseforge.com/projects/${file.projectId}/files/${file.fileId}`
      })) };
  },

  async importMissingFile(sessionId, { projectId, fileId, filePath }, { ownerId, signal } = {}) {
    const session = this.getSession(sessionId, ownerId);
    if (session.busy) throw modpackError('整合包任务正在处理中', 'TASK_BUSY', 'importing-files');
    const entry = session.missing.get(`${projectId}:${fileId}`);
    if (!entry || !/^[0-9a-f]{40}$/i.test(entry.sha1 ?? '')) {
      throw modpackError('该文件尚无可信校验信息，请先重新查询', 'MODPACK_METADATA_UNAVAILABLE', 'resolving-files');
    }
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
      throw modpackError('请选择有效的本地文件', 'MODPACK_FILE_MISMATCH', 'importing-files');
    }
    session.busy = true;
    session.controller = new AbortController();
    const importSignal = signal ? AbortSignal.any([signal, session.controller.signal]) : session.controller.signal;
    try {
      await this.verifySessionArchive(session, importSignal);
      await importModpackFile({ ...entry, signal: importSignal }, filePath,
        safePath(session.gameDirectory, 'launcher-cache', 'modpack-files'));
      for (const [key, missing] of session.missing) {
        if (missing.sha1 === entry.sha1 && missing.size === entry.size) session.missing.delete(key);
      }
      session.updatedAt = new Date().toISOString();
      await this.saveRecoverySessions();
      return this.getRecoveryState(sessionId, { ownerId });
    } finally {
      session.busy = false;
      session.controller = null;
      if (session.releaseWhenIdle) { session.ownerId = null; session.releaseWhenIdle = false; }
    }
  },

  async discardSession(sessionId, { ownerId } = {}) {
    const session = this.getSession(sessionId, ownerId);
    if (session.busy && session.cancellable === false) return { cancelled: false };
    session.controller?.abort();
    this.sessions.delete(sessionId);
    await this.releaseArchiveCache(session);
    await this.saveRecoverySessions();
    return { cancelled: true };
  },

  async discardOwnerSessions(ownerId) {
    await this.loadRecoverySessions();
    for (const [sessionId, session] of this.sessions) {
      if (session.ownerId !== (ownerId ?? null)) continue;
      if (session.cancellable !== false) session.controller?.abort();
      this.sessions.delete(sessionId);
      await this.releaseArchiveCache(session);
    }
    await this.saveRecoverySessions();
  },

  releaseOwnerSessions(ownerId) {
    for (const session of this.sessions.values()) {
      if (session.ownerId !== (ownerId ?? null)) continue;
      if (session.busy) {
        if (session.cancellable !== false) session.controller?.abort();
        session.releaseWhenIdle = true;
        continue;
      }
      session.ownerId = null;
      session.controller = null;
    }
  },

  async verifySessionArchive(session, signal) {
    let fingerprint;
    try { fingerprint = await archiveFingerprint(session.archivePath, signal); }
    catch (error) {
      throwIfAborted(signal);
      // The archive was moved, renamed or deleted. Fall back to the verified
      // copy taken when the session started waiting so the user keeps the work.
      const cached = cachedArchiveIn(session.cachedArchivePath, this.archiveCacheDirectory);
      if (cached && await this.archiveMatches(cached, session.fingerprint)) {
        session.archivePath = cached;
        session.recoveredArchive = true;
        return;
      }
      this.sessions.delete(session.sessionId);
      await this.releaseArchiveCache(session);
      await this.saveRecoverySessions();
      throw modpackError('原整合包已移动或无法读取，请重新选择归档', 'MODPACK_ARCHIVE_CHANGED', 'preparing', false, error);
    }
    if (fingerprint !== session.fingerprint) {
      this.sessions.delete(session.sessionId);
      await this.releaseArchiveCache(session);
      await this.saveRecoverySessions();
      throw modpackError('整合包归档已更改，请重新选择归档', 'MODPACK_ARCHIVE_CHANGED', 'preparing', false);
    }
  },
};

module.exports = { recoverySessionMethods };
