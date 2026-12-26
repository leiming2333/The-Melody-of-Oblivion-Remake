// Download orchestration: staging directories, resumable download sessions,
// storage checks and progress for a verified package download.
const path = require('node:path');
const crypto = require('node:crypto');
const { constants: fsConstants } = require('node:fs');
const { transactionPaths, assertManagedAncestors } = require('./transaction-store');
const { isTrustedObjectStorageUrl } = require('../../shared/release-metadata');
const {
  MIRRORED_PACKAGE_SOURCES, OBJECT_STORAGE_ORIGIN, errorCode, errorMessage, formatBytes,
  isAbortError, isNetworkError, percent, pickAsset, throwIfAborted
} = require('./update-utils');

const downloadMethods = {
  downloadContext(asset, id = crypto.randomUUID()) {
    const store = this.ensureStore();
    const managed = store ? transactionPaths(store.target, id, this.platform) : null;
    const directory = store
      ? (this.platform === 'darwin'
        ? path.join(path.dirname(store.filePath), 'packages', id)
        : managed.stagingRoot)
      : this.getUpdateDirectory();
    return { store, id, managed, directory, targetPath: path.join(directory, asset.name) };
  },

  downloadSessionPath(store) {
    return store ? path.join(path.dirname(store.filePath), `download-session-${store.key}.json`) : null;
  },

  async discardDownloadSession(sessionPath, store, saved) {
    try {
      if (saved?.key === store.key && typeof saved.assetName === 'string'
          && saved.assetName === path.basename(saved.assetName) && !/[\\/\0]/.test(saved.assetName)) {
        const context = this.downloadContext({ name: saved.assetName }, saved.id);
        // A crash after store.save(record) but before the resume hint is
        // removed must not delete the verified target referenced by the
        // prepared transaction. In that case only discard the hint.
        const referencedByTransaction = store.records.some((record) =>
          record.stagingRoot === context.directory
          || record.sourcePath === context.targetPath || record.downloadPath === context.targetPath);
        if (!referencedByTransaction && context.store === store
            && saved.directory === context.directory && saved.targetPath === context.targetPath) {
          await this.removeOwned(context.directory, { recursive: true, root: this.downloadRoot(store) });
        }
      }
    } catch { /* Fall through and at least invalidate the untrusted hint. */ }
    await this.fileSystem.rm(sessionPath, { force: true }).catch(() => {});
  },

  async loadDownloadSession(asset, expectedSha256) {
    const store = this.ensureStore();
    const sessionPath = this.downloadSessionPath(store);
    if (!sessionPath || !store.persistent || typeof this.fileSystem.readFile !== 'function') return null;
    let saved;
    try {
      saved = JSON.parse(await this.fileSystem.readFile(sessionPath, 'utf8'));
      if (saved?.schemaVersion !== 1 || saved.key !== store.key) return null;
      const size = Number(asset.size);
      const digest = String(expectedSha256).toLowerCase();
      const compatible = saved.platform === this.platform
          && saved.arch === this.arch && saved.tag === this.release?.tag_name && saved.assetName === asset.name
          && saved.size === size && saved.sha256 === digest && /^[a-f\d-]{36}$/i.test(saved.id ?? '');
      if (!compatible) {
        await this.discardDownloadSession(sessionPath, store, saved);
        return null;
      }
      const context = this.downloadContext(asset, saved.id);
      if (saved.directory !== context.directory || saved.targetPath !== context.targetPath) {
        await this.discardDownloadSession(sessionPath, store, saved);
        return null;
      }
      const count = Math.min(Math.max(1, 4), Math.ceil(size / (1024 * 1024)));
      const partialPath = `${context.targetPath}.part`;
      const identity = `${partialPath}:${size}:${digest}:${count}`;
      if (saved.resumeIdentity !== identity || !Array.isArray(saved.completed)
          || saved.completed.length > count
          || saved.completed.some(index => !Number.isInteger(index) || index < 0 || index >= count)
          || new Set(saved.completed).size !== saved.completed.length) {
        await this.discardDownloadSession(sessionPath, store, saved);
        return null;
      }
      const stat = await this.fileSystem.stat(partialPath);
      if (!stat.isFile() || stat.size !== size) {
        await this.discardDownloadSession(sessionPath, store, saved);
        return null;
      }
      return { context, resumeState: { identity, completed: new Set(saved.completed) } };
    } catch {
      // Missing, malformed or stale resume hints are discarded. Segment bytes
      // are never trusted as authentic until the complete file passes its
      // signature-derived SHA-256 check again.
      if (saved?.key === store.key) await this.discardDownloadSession(sessionPath, store, saved);
      return null;
    }
  },

  async writeDownloadSession(sessionPath, descriptor) {
    if (!sessionPath || typeof this.fileSystem.writeFile !== 'function') return;
    await this.fileSystem.mkdir(path.dirname(sessionPath), { recursive: true, mode: 0o700 });
    const temporary = `${sessionPath}.${crypto.randomUUID()}.tmp`;
    try {
      await this.fileSystem.writeFile(temporary, `${JSON.stringify(descriptor, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      await this.fileSystem.rename(temporary, sessionPath);
    } finally {
      await this.fileSystem.rm(temporary, { force: true }).catch(() => {});
    }
  },

  async prepareDownloadDirectory({ store, directory }) {
    if (store) await assertManagedAncestors(this.fileSystem, directory, this.downloadRoot(store));
    await this.fileSystem.mkdir(directory, { recursive: true });
  },

  downloadRoot(store) {
    return path.dirname(this.platform === 'darwin' ? store.filePath : store.target);
  },

  getUpdateDirectory() {
    if (this.platform === 'win32') {
      return this.env.PORTABLE_EXECUTABLE_DIR || path.dirname(process.execPath);
    }
    if (this.platform === 'linux') {
      return this.env.APPIMAGE ? path.dirname(this.env.APPIMAGE) : path.dirname(process.execPath);
    }
    return this.app.getPath('downloads');
  },

  async assertEnoughStorage(directory, size) {
    if (!this.fileSystem.statfs) return;
    const required = BigInt(Math.max(0, Number(size) || 0)) + 64n * 1024n * 1024n;
    const stats = await this.fileSystem.statfs(directory, { bigint: true });
    const available = stats.bavail * stats.bsize;
    if (available < required) {
      const error = new Error(`存储空间不足，无法下载更新（可用 ${formatBytes(available)}，需要 ${formatBytes(required)}）`);
      error.code = 'ENOSPC';
      throw error;
    }
  },

  async additionalInstallReserve(assetSize) {
    const bytes = Number(assetSize);
    if (!Number.isFinite(bytes) || bytes <= 0) return 0;
    if (this.platform === 'linux') {
      // The Linux transaction keeps the running AppImage and a full backup
      // copy while the verified new file is staged on the same volume.
      const target = this.getInstallationTarget();
      return target ? Number(await this.fileSystem.stat(target).then(stat => stat.size, () => 0)) || 0 : 0;
    }
    if (this.platform === 'darwin') {
      // Keep room for the verified ZIP baseline plus a conservative extracted
      // .app estimate; the final size is not known before ditto runs.
      return Math.ceil(bytes * 3);
    }
    return 0;
  },

  async downloadUpdateFile(assetUrl, assetName, targetPath, onProgress, githubDownloadUrl = null, signal,
    { expectedSize, sha256, verify, objectStorageVerified = false, segmentThresholdBytes, mirroredUrls,
      resumeState: suppliedResumeState, onResumeState } = {}) {
    const initialCandidates = this.downloadCandidates(assetUrl, assetName, githubDownloadUrl, objectStorageVerified, mirroredUrls);
    const rankedCandidates = this.rankCandidates
      ? await this.rankCandidates(initialCandidates, { expectedSize, signal }) : initialCandidates;
    const candidates = [...rankedCandidates];
    let resumeState = suppliedResumeState ?? {};
    let lastError = null;
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      const reusedRanges = resumeState.completed instanceof Set && resumeState.completed.size > 0;
      throwIfAborted(signal);
      try {
        onProgress?.(0);
        await this.downloadFile(candidate.url, targetPath, onProgress, {
          enforceMinSpeed: candidate.enforceMinSpeed,
          minSpeedBytesPerSecond: candidate.minSpeedBytesPerSecond,
          expectedSize, sha256, resumeState, signal, segmentThresholdBytes, onResumeState
        });
        await verify?.();
        return candidate.url;
      } catch (error) {
        throwIfAborted(signal);
        if (isAbortError(error)) throw error;
        if (['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'ENOTDIR', 'EISDIR', 'EMFILE', 'ENFILE', 'EIO'].includes(errorCode(error))) throw error;
        if (['UPDATE_SIZE_MISMATCH', 'UPDATE_HASH_MISMATCH'].includes(errorCode(error))) {
          resumeState = {};
          await this.fileSystem.rm(targetPath, { force: true });
          // A healthy source may have inherited a corrupt range from its predecessor.
          // Give it one complete transfer before blaming this source for mixed bytes.
          if (reusedRanges) candidates.splice(index + 1, 0, candidate);
        }
        lastError = error;
      }
    }
    throw lastError ?? new Error('下载更新失败');
  },

  async download() {
    if (!this.app.isPackaged) return this.publicState();
    if (this.operationPromise) return this.publicState();
    if (this.state.status !== 'available') throw new Error('当前没有可下载的启动器更新');
    const asset = pickAsset(this.release?.assets, this.platform, this.arch);
    if (!asset) throw new Error('Release 中未找到适合当前系统的更新文件');
    return this.withOperation(async (signal) => {
      const delta = await this.tryDeltaDownload(asset, signal);
      return delta ?? this.performDownload(asset, signal);
    });
  },

  async performDownload(asset, signal) {
    let expectedSha256;
    try {
      expectedSha256 = await this.expectedSha256For(asset, signal);
    } catch (error) {
      throwIfAborted(signal);
      throw error;
    }
    const resumed = await this.loadDownloadSession(asset, expectedSha256);
    const context = resumed?.context ?? this.downloadContext(asset);
    const { store, id, managed, directory, targetPath } = context;
    const temporaryPath = `${targetPath}.part`;
    const sessionPath = store ? this.downloadSessionPath(store) : null;
    const resumeState = resumed?.resumeState ?? {};
    let sessionWrites = Promise.resolve();
    let sessionTouched = Boolean(resumed);
    const saveResumeState = (state) => {
      if (!sessionPath) return Promise.resolve();
      sessionTouched = true;
      const descriptor = { schemaVersion: 1, key: store.key, platform: this.platform, arch: this.arch,
        tag: this.release?.tag_name, assetName: asset.name, size: Number(asset.size), sha256: expectedSha256,
        id, directory, targetPath, resumeIdentity: state.identity ?? null,
        completed: [...(state.completed ?? [])].sort((left, right) => left - right) };
      sessionWrites = sessionWrites.catch(() => {})
        .then(() => this.writeDownloadSession(sessionPath, descriptor)).catch(() => {});
      return sessionWrites;
    };
    const clearResumeState = async () => {
      if (!sessionTouched) return;
      await sessionWrites.catch(() => {});
      if (sessionPath) await this.fileSystem.rm(sessionPath, { force: true }).catch(() => {});
    };
    let directoryReady = false;
    let prepared = false;
    this.setState({ status: 'downloading', progress: 0, manualInstallReason: null,
      recovery: null, message: '正在后台下载更新 0%' });
    try {
      await this.prepareDownloadDirectory(context);
      directoryReady = true;
      await this.assertEnoughStorage(directory, Number(asset.size) + await this.additionalInstallReserve(asset.size));
      throwIfAborted(signal);
      await saveResumeState(resumeState);
      let sha256;
      if (this.rankCandidates) this.setState({ message: '正在测速并选择更新下载线路…' });
      const primaryUrl = isTrustedObjectStorageUrl(asset.object_storage_download_url, OBJECT_STORAGE_ORIGIN,
        this.release?.tag_name ?? '', asset.name)
        && asset.object_storage_verified === true
        ? asset.object_storage_download_url : asset.browser_download_url;
      await this.downloadUpdateFile(primaryUrl, asset.name, temporaryPath, (value) => {
        if (signal.aborted) return;
        const downloaded = percent(value);
        this.setState({
          status: 'downloading',
          progress: downloaded,
          message: `正在后台下载更新 ${downloaded}%`
        });
      }, asset.github_download_url, signal, {
        expectedSize: Number(asset.size), sha256: expectedSha256,
        objectStorageVerified: asset.object_storage_verified === true,
        mirroredUrls: asset[MIRRORED_PACKAGE_SOURCES],
        resumeState,
        onResumeState: saveResumeState,
        verify: async () => {
          this.setState({ status: 'verifying', progress: 100, message: '正在校验更新包…' });
          sha256 = await this.verifyDownloadedFile(asset, temporaryPath, signal, expectedSha256);
        }
      });
      throwIfAborted(signal);
      if (this.platform === 'linux') await this.fileSystem.chmod(temporaryPath, 0o755);
      if (this.platform === 'darwin') {
        await this.preserveMacPatchBase(asset, this.release?.tag_name ?? this.state.availableVersion,
          temporaryPath, sha256);
      }
      throwIfAborted(signal);
      await this.fileSystem.rename(temporaryPath, targetPath);
      if (store) {
        const record = { id, platform: this.platform, arch: this.arch, fromVersion: this.state.currentVersion,
          toVersion: this.state.availableVersion, targetPath: store.target, ...managed,
          phase: 'prepared', createdAt: new Date().toISOString(), error: '',
          sourcePath: targetPath, downloadPath: targetPath, sha256,
          signature: this.signatureFor(asset) };
        await store.save(record);
        this.transaction = record;
      }
      prepared = true;
      this.updateFilePath = targetPath;
      this.downloadedSha256 = sha256;
      this.setState({
        status: 'downloaded',
        progress: 100,
        installAction: this.platform === 'darwin' && !store ? 'open-folder' : 'relaunch',
        message: this.platform === 'darwin' && !store
          ? '新版本已下载，请解压压缩包并替换旧版本'
          : '新版本已就绪，重启启动器即可完成更新'
      });
      this.onUpdateReady?.(this.state.availableVersion, this.state.installAction);
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        this.setState({ status: 'available', progress: 0, message: '更新下载已取消，可重新下载' });
        return this.publicState();
      }
      const code = errorCode(error);
      const message = String(errorMessage(error));
      const friendly = message.startsWith('更新包校验失败')
        ? message
        : code === 'ENOSPC'
          ? '存储空间不足，无法下载更新'
          : ['EACCES', 'EPERM', 'EROFS'].includes(code)
            ? '没有写入权限，无法保存更新文件'
            : ['SLOW_SOURCE', 'STALL_SOURCE', 'CONNECT_TIMEOUT'].includes(code)
              ? '所有下载源均不可用或速度过慢，请检查网络后重试'
              : isNetworkError(error)
                ? '网络异常，无法下载更新，请检查网络连接'
                : message.startsWith('下载更新失败')
                  ? message
                  : `更新下载失败：${message}`;
      this.setState({ status: 'error', errorCode: code || 'UPDATE_DOWNLOAD_FAILED', message: friendly });
    } finally {
      if (directoryReady && !prepared) {
        if (store) await this.removeOwned(directory, { recursive: true, root: this.downloadRoot(store) });
        else await this.fileSystem.rm?.(temporaryPath, { force: true }).catch(() => {});
      }
      // Once a prepared transaction references the verified target, the resume
      // hint is obsolete. On failure/cancel the staging directory is removed.
      await clearResumeState();
    }
    return this.publicState();
  },

  async finalizeDownload(targetPath) {
    if (this.platform !== 'linux') return targetPath;
    await this.fileSystem.chmod(targetPath, 0o755);
    const currentAppImage = this.env.APPIMAGE;
    if (!currentAppImage) return targetPath;
    if (path.resolve(targetPath) === path.resolve(currentAppImage)) {
      throw new Error('更新包必须位于独立暂存路径');
    }
    const backupPath = `${currentAppImage}.old`;
    let preservedBackup = backupPath;
    try {
      await this.fileSystem.copyFile(currentAppImage, preservedBackup, fsConstants.COPYFILE_EXCL);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      preservedBackup = `${backupPath}-${crypto.randomUUID()}`;
      await this.fileSystem.copyFile(currentAppImage, preservedBackup, fsConstants.COPYFILE_EXCL);
    }
    // Linux rename atomically replaces the pathname; failure leaves the old executable intact.
    // Keep the backup and the verified staged package if committing fails.
    await this.fileSystem.rename(targetPath, currentAppImage);
    return currentAppImage;
  },
};

module.exports = { downloadMethods };
