// Delta patch application: patch manifests, patch signature checks, the macOS
// patch baseline cache and the delta download that yields a verified package.
const path = require('node:path');
const crypto = require('node:crypto');
const { PATCH_MANIFEST_MAX_BYTES, PATCH_MANIFEST_NAME, applyDeltaPatch,
  readPatchManifest, selectPatch } = require('./update-patch');
const { isTrustedObjectStorageUrl } = require('../../shared/release-metadata');
const { OBJECT_STORAGE_ORIGIN, isAbortError, parseSha256, percent, throwIfAborted } = require('./update-utils');

const patchMethods = {
  patchTargetId() {
    const platform = { win32: 'windows', darwin: 'macos', linux: 'linux' }[this.platform];
    const arch = this.arch === 'arm' ? 'armv7l' : this.arch;
    return platform && arch ? `${platform}-${arch}` : null;
  },

  patchCdnUrl(tag, name) {
    if (!/^v\d+\.\d+\.\d+$/.test(String(tag ?? '')) || typeof name !== 'string' || !name) return null;
    try {
      const base = new URL(OBJECT_STORAGE_ORIGIN);
      const url = new URL(`/patches/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`, base);
      return url.origin === base.origin && !url.username && !url.password && !url.port
        && !url.search && !url.hash ? url.href : null;
    } catch { return null; }
  },

  async fetchMirroredPatchSignature(name, signal, size) {
    const tag = this.release?.tag_name;
    const filename = `${name}.sig`;
    const url = `${OBJECT_STORAGE_ORIGIN}/releases/${encodeURIComponent(tag)}/${encodeURIComponent(filename)}`;
    if (!isTrustedObjectStorageUrl(url, OBJECT_STORAGE_ORIGIN, tag, filename)) return null;
    return this.fetchSignedAsset(url, { tag, name, size }, signal);
  },

  async fetchPatchManifest(signal) {
    const asset = this.releaseAsset(PATCH_MANIFEST_NAME);
    const cdnUrl = this.patchCdnUrl(this.release?.tag_name, PATCH_MANIFEST_NAME);
    let expected;
    let expectedSize;
    if (asset?.browser_download_url) {
      expected = this.trustedKeys.length ? await this.expectedSha256For(asset, signal)
        : /^sha256:([a-f\d]{64})$/i.exec(String(asset.digest ?? ''))?.[1]?.toLowerCase();
      if (!expected) {
        const sidecar = this.releaseAsset(`${PATCH_MANIFEST_NAME}.sha256`);
        if (!sidecar?.browser_download_url) return null;
        expected = parseSha256(await this.fetchText(sidecar.browser_download_url, signal));
      }
    } else if (cdnUrl && this.trustedKeys.length) {
      const signature = await this.fetchMirroredPatchSignature(PATCH_MANIFEST_NAME, signal);
      expected = signature?.sha256;
      expectedSize = signature?.size;
    }
    if (!expected) return null;
    const validate = (value) => {
      const size = Buffer.byteLength(value, 'utf8');
      return size <= PATCH_MANIFEST_MAX_BYTES && (expectedSize === undefined || size === expectedSize)
        && crypto.createHash('sha256').update(value).digest('hex') === expected;
    };
    let text;
    if (cdnUrl) {
      try { text = await this.fetchText(cdnUrl, signal, validate, PATCH_MANIFEST_MAX_BYTES); }
      catch (error) { throwIfAborted(signal); }
    }
    if (text === undefined) {
      if (!asset?.browser_download_url) return null;
      text = await this.fetchText(asset.browser_download_url, signal, validate, PATCH_MANIFEST_MAX_BYTES);
    }
    let value;
    try { value = JSON.parse(text); } catch { return null; }
    try {
      return readPatchManifest(value, {
        currentTag: this.state.currentVersion,
        targetTag: this.release?.tag_name
      });
    } catch { return null; }
  },

  macPatchBasePath(version, assetName) {
    if (this.platform !== 'darwin' || !this.app?.getPath) return null;
    const normalized = String(version ?? '').replace(/^v/i, '');
    if (!/^\d+\.\d+\.\d+$/.test(normalized) || typeof assetName !== 'string'
      || !assetName || assetName === '.' || assetName === '..'
      || /[\\/\u0000-\u001f]/.test(assetName)) return null;
    return path.join(this.app.getPath('userData'), 'update-base', normalized, assetName);
  },

  async loadMacPatchBase(asset, version) {
    if (this.platform !== 'darwin') return null;
    const basePath = this.macPatchBasePath(version, asset?.name);
    if (!basePath) return null;
    let metadata;
    try { metadata = JSON.parse(await this.fileSystem.readFile(`${basePath}.json`, 'utf8')); }
    catch { return null; }
    if (metadata?.schemaVersion !== 1 || metadata.asset !== asset.name
      || metadata.version !== String(version).replace(/^v/i, '')
      || !/^[a-f\d]{64}$/i.test(metadata.sha256 ?? '')
      || !Number.isSafeInteger(metadata.size) || metadata.size <= 0) return null;
    try {
      const stat = await this.fileSystem.stat(basePath);
      if (!stat.isFile() || stat.size !== metadata.size) return null;
      const sha256 = await this.hashFile(basePath);
      return sha256 === metadata.sha256.toLowerCase() ? { path: basePath, sha256, size: stat.size } : null;
    } catch { return null; }
  },

  async preserveMacPatchBase(asset, version, sourcePath, sha256) {
    if (this.platform !== 'darwin' || !sha256) return;
    const basePath = this.macPatchBasePath(version, asset?.name);
    if (!basePath) return;
    try {
      const stat = await this.fileSystem.stat(sourcePath);
      if (!stat.isFile() || stat.size !== Number(asset.size)) return;
      await this.fileSystem.mkdir(path.dirname(basePath), { recursive: true });
      const temporary = `${basePath}.${crypto.randomUUID()}.part`;
      try {
        await this.fileSystem.copyFile(sourcePath, temporary);
        await this.hashFile(temporary).then(hash => {
          if (hash !== sha256) throw new Error('增量基线复制校验失败');
        });
        await this.fileSystem.rename(temporary, basePath);
        const metadataPath = `${basePath}.json`;
        const metadataTemporary = `${metadataPath}.${crypto.randomUUID()}.tmp`;
        await this.fileSystem.writeFile(metadataTemporary, `${JSON.stringify({
          schemaVersion: 1, version: String(version).replace(/^v/i, ''), asset: asset.name,
          size: stat.size, sha256
        }, null, 2)}\n`, { mode: 0o600 });
        await this.fileSystem.rename(metadataTemporary, metadataPath);
      } finally {
        await this.fileSystem.rm(temporary, { force: true }).catch(() => {});
      }
      await this.cleanupMacPatchBases(String(version).replace(/^v/i, ''));
    } catch {
      // The cache is optional; a failed copy must never fail an otherwise valid update.
    }
  },

  async cleanupMacPatchBases(keepVersion) {
    if (this.platform !== 'darwin' || !this.app?.getPath) return;
    const root = path.join(this.app.getPath('userData'), 'update-base');
    const entries = await this.fileSystem.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name === keepVersion || !entry.isDirectory?.() || entry.isSymbolicLink?.()) continue;
      await this.fileSystem.rm(path.join(root, entry.name), { recursive: true, force: true }).catch(() => {});
    }
  },

  async currentPatchBase(asset) {
    if (this.platform === 'darwin') {
      return this.loadMacPatchBase(asset, this.state.currentVersion);
    }
    const target = this.getInstallationTarget();
    if (!target) return null;
    try {
      const stat = await this.fileSystem.stat(target);
      if (!stat.isFile()) return null;
      return { path: target, sha256: await this.hashFile(target), size: stat.size };
    } catch { return null; }
  },

  async tryDeltaDownload(asset, signal) {
    let manifest;
    try { manifest = await this.fetchPatchManifest(signal); }
    catch (error) {
      throwIfAborted(signal);
      return null;
    }
    if (!manifest) return null;
    const patch = selectPatch(manifest, {
      from: this.state.currentVersion, assetName: asset.name, target: this.patchTargetId()
    });
    if (!patch) return null;
    let expectedSha256;
    try { expectedSha256 = await this.expectedSha256For(asset, signal); }
    catch (error) {
      throwIfAborted(signal);
      return null;
    }
    if (expectedSha256 !== patch.toSha256 || Number(asset.size) !== patch.toSize) return null;
    const patchAsset = this.releaseAsset(patch.name);
    const patchUrl = patchAsset?.browser_download_url;
    const cdnPatchUrl = this.patchCdnUrl(this.release?.tag_name, patch.name);
    if (!patchUrl && (!cdnPatchUrl || !this.trustedKeys.length)) return null;
    if (this.trustedKeys.length) {
      try {
        const signedDigest = patchUrl ? await this.expectedSha256For(patchAsset, signal)
          : (await this.fetchMirroredPatchSignature(patch.name, signal, patch.size))?.sha256;
        if (signedDigest !== patch.sha256) return null;
      } catch {
        throwIfAborted(signal);
        return null;
      }
    }
    const releasedSize = Number(patchAsset?.size);
    if (Number.isSafeInteger(releasedSize) && releasedSize !== patch.size) return null;
    const releasedDigest = /^sha256:([a-f\d]{64})$/i.exec(String(patchAsset?.digest ?? ''))?.[1]?.toLowerCase();
    if (releasedDigest && releasedDigest !== patch.sha256) return null;
    const base = await this.currentPatchBase(asset);
    if (!base || base.sha256 !== patch.fromSha256) return null;

    const context = this.downloadContext(asset);
    const { store, id, managed, directory, targetPath } = context;
    const temporaryPatch = store ? `${targetPath}.patch.part` : `${targetPath}.${id}.patch.part`;
    const outputPath = store ? targetPath : `${targetPath}.${id}.part`;
    let directoryReady = false;
    let prepared = false;
    this.setState({ status: 'downloading', progress: 0, manualInstallReason: null, recovery: null,
      message: '正在下载增量补丁 0%' });
    try {
      await this.prepareDownloadDirectory(context);
      directoryReady = true;
      await this.assertEnoughStorage(directory, Number(asset.size) + patch.size
        + await this.additionalInstallReserve(asset.size));
      throwIfAborted(signal);
      await this.downloadUpdateFile(cdnPatchUrl ?? patchUrl, patch.name, temporaryPatch, (value) => {
        if (signal.aborted) return;
        const downloaded = percent(value);
        this.setState({ status: 'downloading', progress: downloaded, message: `正在下载增量补丁 ${downloaded}%` });
      }, patchUrl, signal, {
        expectedSize: patch.size, sha256: patch.sha256, segmentThresholdBytes: 1024 * 1024,
        verify: async () => {
          const actual = await this.hashFile(temporaryPatch, signal);
          if (actual !== patch.sha256) {
            throw Object.assign(new Error('增量补丁校验失败'), { code: 'UPDATE_HASH_MISMATCH' });
          }
        }
      });
      throwIfAborted(signal);
      const patchData = await this.fileSystem.readFile(temporaryPatch);
      const removePatch = () => this.fileSystem.rm(temporaryPatch, { force: true });
      await (store ? store.retryFileAccess(removePatch) : removePatch());
      this.setState({ status: 'verifying', progress: 100, message: '正在应用增量补丁…' });
      const result = await applyDeltaPatch({
        oldPath: base.path, patchData, destPath: outputPath,
        expectedSize: asset.size, expectedSha256: expectedSha256, signal,
        onBytes: (bytes) => {
          if (signal.aborted) return;
          const applied = percent(bytes / Math.max(1, asset.size) * 100);
          this.setState({ status: 'verifying', progress: applied, message: `正在应用增量补丁 ${applied}%` });
        }
      });
      const actualSha256 = await this.verifyDownloadedFile(asset, outputPath, signal, expectedSha256);
      if (actualSha256 !== result.sha256) throw new Error('增量补丁输出 SHA-256 不一致');
      if (this.platform === 'linux') await this.fileSystem.chmod(outputPath, 0o755);
      if (this.platform === 'darwin') {
        await this.preserveMacPatchBase(asset, this.release?.tag_name ?? this.state.availableVersion,
          outputPath, actualSha256);
      }
      throwIfAborted(signal);
      if (store) {
        const record = {
          id, platform: this.platform, arch: this.arch, fromVersion: this.state.currentVersion,
          toVersion: this.state.availableVersion, targetPath: store.target, ...managed,
          phase: 'prepared', createdAt: new Date().toISOString(), error: '',
          sourcePath: targetPath, downloadPath: targetPath, sha256: actualSha256,
          signature: this.signatureFor(asset)
        };
        await store.save(record);
        this.transaction = record;
      } else await this.fileSystem.rename(outputPath, targetPath);
      prepared = true;
      this.updateFilePath = targetPath;
      this.downloadedSha256 = actualSha256;
      this.setState({
        status: 'downloaded', progress: 100,
        installAction: this.platform === 'darwin' && !store ? 'open-folder' : 'relaunch',
        message: this.platform === 'darwin' && !store
          ? '增量更新已下载，请解压压缩包并替换旧版本'
          : '增量更新已就绪，重启启动器即可完成更新'
      });
      this.onUpdateReady?.(this.state.availableVersion, this.state.installAction);
      return this.publicState();
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        if (this.transaction?.sha256) {
          this.setState({ status: 'downloaded', progress: 100, installAction: 'relaunch',
            message: '更新已就绪，安装准备已取消' });
        } else {
          this.setState({ status: 'available', progress: 0, message: '更新下载已取消，可重新下载' });
        }
        return this.publicState();
      }
      return null;
    } finally {
      if (directoryReady && !prepared) {
        if (store) await this.removeOwned(directory, { recursive: true, root: this.downloadRoot(store) });
        else {
          await this.fileSystem.rm(temporaryPatch, { force: true }).catch(() => {});
          await this.fileSystem.rm(outputPath, { force: true }).catch(() => {});
        }
      }
    }
  },
};

module.exports = { patchMethods };
