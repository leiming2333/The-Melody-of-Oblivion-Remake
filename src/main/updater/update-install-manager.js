// Install transaction orchestration: installing a prepared package, confirming
// a healthy start, archiving backups and running recovery actions.
const path = require('node:path');
const crypto = require('node:crypto');
const { constants: fsConstants } = require('node:fs');
const { identity, transactionPaths, archivedBackupPath, assertManagedAncestors } = require('./transaction-store');
const { startWindowsHelper } = require('./install-helper');
const { isAbortError, throwIfAborted } = require('./update-utils');

const installMethods = {
  async install() {
    if (this.operationPromise) return this.publicState();
    if (this.state.status !== 'downloaded') throw new Error('更新尚未下载完成');
    if (!this.updateFilePath) throw new Error('更新文件路径无效，请重新下载更新');
    if (this.state.installAction === 'open-folder') {
      this.shell?.showItemInFolder?.(this.updateFilePath);
      return { installing: true };
    }
    return this.withOperation((signal) => this.performInstall(signal));
  },

  async performInstall(signal, { rollback = false } = {}) {
    const record = this.transaction;
    let child = null;
    this.setState({ status: 'preparing', message: rollback ? '正在准备恢复上一版本…' : '正在准备安装更新…' });
    try {
      throwIfAborted(signal);
      if (!record) {
        if (!rollback) this.verifyInstallSignature(null, this.updateFilePath);
        await this.fileSystem.stat?.(this.updateFilePath);
        if (this.downloadedSha256 && await this.hashFile(this.updateFilePath, signal) !== this.downloadedSha256) {
          throw new Error('更新包校验失败：安装前 SHA-256 不匹配');
        }
        if (this.platform === 'win32') {
          if (this.startLegacyHelper) child = await this.startLegacyHelper({ sourcePath: this.updateFilePath, signal });
          else {
            const { launchScript } = require('./windows-replacement');
            child = await startWindowsHelper({ directory: path.dirname(this.updateFilePath), fileSystem: this.fileSystem,
              spawnProcess: this.spawnProcess, signal, makeScript: (options) => launchScript(this.updateFilePath, this.parentPid, options) });
          }
        } else await this.app.relaunch?.();
      } else {
        if (!this.store.valid(record)) throw new Error('更新恢复路径无效');
        await assertManagedAncestors(this.fileSystem, record.targetPath, path.dirname(record.targetPath));
        const targetStat = await this.fileSystem.lstat?.(record.targetPath);
        if (targetStat?.isSymbolicLink()) throw new Error('当前启动器路径不能是符号链接');
        if (this.platform !== 'darwin') record.backupSha256 = await this.hashFile(record.targetPath, signal);
        const packagePath = rollback ? record.sourcePath : (record.downloadPath || record.sourcePath);
        if (!rollback) this.verifyInstallSignature(record, packagePath);
        await assertManagedAncestors(this.fileSystem, packagePath, this.platform === 'darwin' && !record.rollbackOf
          ? path.dirname(this.store.filePath) : path.dirname(record.targetPath));
        const file = await this.fileSystem.lstat?.(packagePath);
        if (file?.isSymbolicLink()) throw new Error('更新文件不能是符号链接');
        if (!rollback && await this.hashFile(packagePath, signal) !== record.sha256) throw new Error('更新包校验失败：安装前 SHA-256 不匹配');
        throwIfAborted(signal);
        if (this.platform === 'darwin' && !rollback) {
          const { prepareMacUpdate } = require('./macos-preparation');
          record.sourcePath = await prepareMacUpdate({ record, fileSystem: this.fileSystem,
            runCommand: this.runCommand, arch: this.arch, signal });
          await this.store.save(record);
        }
        throwIfAborted(signal);
        await this.store.save(record);
        if (this.platform === 'linux') {
          this.setState({ canCancel: false, status: 'installing', message: '正在替换启动器…' });
          record.phase = 'applying';
          await this.store.save(record);
          await this.fileSystem.copyFile(record.targetPath, record.backupPath, fsConstants.COPYFILE_EXCL);
          try { await this.fileSystem.rename(record.sourcePath, record.targetPath); }
          catch (error) { record.phase = 'failed'; record.error = error.message; await this.store.save(record); throw error; }
          record.phase = rollback ? 'rolled-back' : 'awaiting-health';
          await this.store.save(record);
          this.updateFilePath = record.targetPath;
          await this.app.relaunch?.();
        } else {
          child = await this.startHelper({ record, store: this.store, platform: this.platform,
            spawnProcess: this.spawnProcess, parentPid: this.parentPid, signal, rollback });
        }
      }
      throwIfAborted(signal);
      this.setState({ status: 'installing', canCancel: false, message: rollback ? '正在恢复上一版本…' : '正在退出并安装更新…' });
      await this.app.quit?.();
      return { installing: true };
    } catch (error) {
      child?.kill?.();
      if (signal.aborted || isAbortError(error)) {
        this.setState({ status: 'downloaded', canCancel: false, message: '更新安装准备已取消，可稍后继续' });
      } else if (error.code === 'MANUAL_INSTALL_REQUIRED') {
        this.setState({ status: 'downloaded', installAction: 'open-folder', canCancel: false,
          manualInstallReason: error.message, message: error.message });
      } else {
        if (record && !['applying', 'awaiting-health', 'rolled-back'].includes(record.phase)) {
          record.phase = 'failed'; record.error = error.message;
          await this.store.save(record).catch(() => {});
        }
        this.setState({ status: 'error', canCancel: false, errorCode: error.code || 'UPDATE_INSTALL_FAILED',
          message: `更新安装失败：${error.message}`, recovery: record ? this.recoveryFor(record) : null });
      }
      return this.publicState();
    }
  },

  async confirmHealthy() {
    if (!this.app.isPackaged) return this.publicState();
    await this.initialize();
    const store = this.ensureStore();
    if (!store) return this.publicState();
    await store.load();
    const record = store.latest();
    if (!record || !['awaiting-health', 'confirmed'].includes(record.phase)
      || record.toVersion !== this.state.currentVersion || record.arch !== this.arch
      || identity(record.targetPath, this.platform) !== identity(this.getInstallationTarget(), this.platform)) return this.publicState();
    if (this.platform !== 'darwin' && await this.hashFile(record.targetPath) !== record.sha256) {
      return this.setState({ status: 'error', recovery: this.recoveryFor(record), message: '当前启动器文件与更新记录不符，已保留恢复备份' });
    }
    const alreadyConfirmed = record.phase === 'confirmed';
    if (!alreadyConfirmed) {
      record.phase = 'confirmed'; record.confirmedAt = new Date().toISOString(); record.error = '';
      await store.save(record);
    }
    const backup = await this.archiveBackup(store, record);
    await this.cleanupConfirmed(store, record);
    if (alreadyConfirmed) return this.publicState();
    this.transaction = null;
    this.updateFilePath = null;
    this.setState({ status: 'current', recovery: null, availableVersion: null, installAction: null,
      rollbackAvailable: Boolean(backup), rollbackVersion: record.fromVersion,
      message: `已完成更新 ${this.state.currentVersion}` });
    return this.publicState();
  },

  async backupExists(record, backupPath) {
    try {
      await assertManagedAncestors(this.fileSystem, backupPath, path.dirname(record.targetPath));
      const stat = await this.fileSystem.lstat(backupPath);
      return this.platform === 'darwin' ? stat.isDirectory() : stat.isFile();
    } catch { return false; }
  },

  async findBackup(record) {
    const archived = archivedBackupPath(record.targetPath, record.id, this.platform);
    if (await this.backupExists(record, archived)) return archived;
    return await this.backupExists(record, record.backupPath) ? record.backupPath : null;
  },

  async backupMatches(record, backupPath) {
    return this.platform === 'darwin' || (record.backupSha256
      && await this.hashFile(backupPath).then((hash) => hash === record.backupSha256, () => false));
  },

  async archiveBackup(store, record) {
    const current = await this.findBackup(record);
    if (current !== record.backupPath || !await this.backupMatches(record, current)) return current;
    const archived = archivedBackupPath(record.targetPath, record.id, this.platform);
    try {
      await assertManagedAncestors(this.fileSystem, archived, path.dirname(record.targetPath));
      const occupied = await this.fileSystem.lstat(archived).then(() => true, (error) => {
        if (error.code !== 'ENOENT') throw error;
        return false;
      });
      if (occupied) return current;
      await this.fileSystem.mkdir(path.dirname(archived), { recursive: true });
      // Both paths are on the installation volume. The journal retains its old
      // path format for launchers that may still read it after a rollback.
      await store.retryFileAccess(() => this.fileSystem.rename(current, archived));
      return archived;
    } catch { return current; }
  },

  async removeOwned(targetPath, { recursive = false, root = path.dirname(this.store.target) } = {}) {
    if (!this.fileSystem.lstat) return;
    const inspect = async (entryPath) => {
      const stat = await this.fileSystem.lstat(entryPath);
      if (stat.isSymbolicLink()) {
        if (this.platform !== 'darwin') throw new Error('受管路径包含符号链接，已跳过清理');
        const resolvedRoot = await this.fileSystem.realpath(targetPath);
        const resolved = await this.fileSystem.realpath(entryPath);
        if (!resolved.startsWith(`${resolvedRoot}${path.sep}`)) throw new Error('受管路径包含外部链接');
        return;
      }
      if (stat.isDirectory()) {
        for (const entry of await this.fileSystem.readdir(entryPath)) await inspect(path.join(entryPath, entry));
      }
    };
    try {
      await assertManagedAncestors(this.fileSystem, targetPath, root);
      await inspect(targetPath);
      await this.store.retryFileAccess(() => this.fileSystem.rm(targetPath, { recursive, force: true }));
    } catch {
      // Locked or unrecognized paths are retried after a later healthy startup.
    }
  },

  async cleanupConfirmed(store, current) {
    for (const record of store.records) {
      if (!store.valid(record) || !['confirmed', 'rolled-back', 'abandoned', 'failed'].includes(record.phase)) continue;
      if (record.id !== current.id) {
        for (const backupPath of [record.backupPath, archivedBackupPath(record.targetPath, record.id, this.platform)]) {
          if (await this.backupExists(record, backupPath) && await this.backupMatches(record, backupPath)) {
            await this.removeOwned(backupPath, { recursive: this.platform === 'darwin' });
          }
        }
      }
      await this.cleanupStaging(record);
    }
  },

  async cleanupStaging(record) {
    await this.removeOwned(record.stagingRoot, { recursive: true });
    if (this.platform === 'darwin' && record.downloadPath && !record.rollbackOf) {
      await this.removeOwned(path.dirname(record.downloadPath), { recursive: true, root: this.downloadRoot(this.store) });
    }
  },

  async recover(action) {
    await this.initialize();
    if (this.operationPromise) return this.publicState();
    const store = this.ensureStore();
    if (!store) throw new Error('当前安装没有更新恢复记录');
    await store.load();
    const record = store.latest();
    if (!record) throw new Error('当前没有可恢复的更新');
    await assertManagedAncestors(this.fileSystem, record.targetPath, path.dirname(record.targetPath));
    this.transaction = record;
    if (action === 'keep-current') {
      if (record.toVersion === this.state.currentVersion && record.phase === 'awaiting-health') return this.confirmHealthy();
      record.phase = 'abandoned'; record.error = '';
      await store.save(record);
      await this.cleanupStaging(record);
      this.transaction = null;
      this.updateFilePath = null;
      return this.setState({ status: 'idle', recovery: null, installAction: null, message: '已保留当前版本，可重新检查更新' });
    }
    if (action === 'retry') {
      if (record.phase !== 'prepared') {
        const replacement = { ...record, id: crypto.randomUUID(), phase: 'prepared', error: '', createdAt: new Date().toISOString() };
        Object.assign(replacement, transactionPaths(record.targetPath, replacement.id, this.platform));
        const source = record.downloadPath || record.sourcePath;
        const directory = this.platform === 'darwin'
          ? path.join(path.dirname(store.filePath), 'packages', replacement.id) : replacement.stagingRoot;
        await assertManagedAncestors(this.fileSystem, source, this.platform === 'darwin' && !record.rollbackOf
          ? path.dirname(store.filePath) : path.dirname(record.targetPath));
        await assertManagedAncestors(this.fileSystem, directory, this.platform === 'darwin'
          ? path.dirname(store.filePath) : path.dirname(record.targetPath));
        await this.fileSystem.mkdir(directory, { recursive: true });
        replacement.sourcePath = path.join(directory, path.basename(source));
        replacement.downloadPath = replacement.sourcePath;
        await this.fileSystem.copyFile(source, replacement.sourcePath, fsConstants.COPYFILE_EXCL);
        await store.save(replacement);
        this.transaction = replacement;
      }
      this.updateFilePath = this.transaction.downloadPath || this.transaction.sourcePath;
      this.setState({ status: 'downloaded', installAction: 'relaunch', recovery: null });
      return this.install();
    }
    if (action !== 'rollback') throw new Error('更新恢复操作无效');
    if (!this.recoveryFor(record).actions.includes('rollback')) {
      throw new Error('当前更新阶段不能回滚，请先完成或保留当前恢复操作');
    }
    const backupPath = await this.findBackup(record);
    if (!backupPath) throw new Error('上一版本备份无效');
    if (record.backupSha256 && !await this.backupMatches(record, backupPath)) {
      throw new Error('上一版本备份内容已发生变化，无法自动恢复');
    }
    const restored = { ...record, id: crypto.randomUUID(), rollbackOf: record.id, fromVersion: this.state.currentVersion,
      toVersion: record.fromVersion, phase: 'prepared', createdAt: new Date().toISOString(), error: '' };
    Object.assign(restored, transactionPaths(record.targetPath, restored.id, this.platform));
    await assertManagedAncestors(this.fileSystem, restored.stagingRoot, path.dirname(record.targetPath));
    await this.fileSystem.mkdir(restored.stagingRoot, { recursive: true });
    restored.sourcePath = path.join(restored.stagingRoot, path.basename(record.targetPath));
    if (this.platform === 'darwin') await this.fileSystem.cp(backupPath, restored.sourcePath, { recursive: true, dereference: false });
    else await this.fileSystem.copyFile(backupPath, restored.sourcePath, fsConstants.COPYFILE_EXCL);
    restored.downloadPath = restored.sourcePath;
    restored.sha256 = this.platform === 'darwin' ? record.sha256 : await this.hashFile(restored.sourcePath);
    await store.save(restored);
    this.transaction = restored;
    return this.withOperation((signal) => this.performInstall(signal, { rollback: true }));
  },
};

module.exports = { installMethods };
