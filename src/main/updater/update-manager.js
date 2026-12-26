const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { TransactionStore, identity } = require('./transaction-store');
const { startInstallHelper } = require('./install-helper');
const { downloadToFile } = require('./update-downloader');
const { rankDownloadCandidates } = require('./update-source-selector');
const { sourceSelectionMethods } = require('./update-release-source');
const { downloadMethods } = require('./update-download-manager');
const { patchMethods } = require('./update-patch-manager');
const { installMethods } = require('./update-install-manager');
const {
  GITHUB_MIRRORS, errorMessage, isNetworkError, isNewerVersion, normalizeVersion,
  percent, pickAsset, sha256File
} = require('./update-utils');

const UPDATE_CHANNEL = 'updater:state';

class UpdateManager {
  constructor({
    app,
    BrowserWindow,
    ipcMain,
    settingsStore = null,
    fetchImpl = globalThis.fetch,
    downloadFile = downloadToFile,
    rankCandidates = downloadFile === downloadToFile ? rankDownloadCandidates : null,
    fileSystem = fs,
    hashFile = sha256File,
    trustedKeys = require('./release-trust.json').keys,
    spawnProcess = spawn,
    runCommand = promisify(execFile),
    startHelper = startInstallHelper,
    installationTarget = null,
    shell = null,
    onUpdateAvailable = null,
    onUpdateReady = null,
    onStateChange = null,
    parentPid = process.pid,
    startLegacyHelper = null,
    platform = process.platform,
    arch = process.arch,
    env = process.env
  } = {}) {
    this.app = app;
    this.BrowserWindow = BrowserWindow;
    this.ipcMain = ipcMain;
    this.settingsStore = settingsStore;
    this.fetchImpl = fetchImpl;
    this.downloadFile = downloadFile;
    this.rankCandidates = rankCandidates;
    this.fileSystem = fileSystem;
    this.hashFile = hashFile;
    this.trustedKeys = trustedKeys;
    this.verifiedSignatures = new Map();
    this.spawnProcess = spawnProcess;
    this.runCommand = runCommand;
    this.startHelper = startHelper;
    this.installationTarget = installationTarget;
    this.shell = shell;
    this.onUpdateAvailable = onUpdateAvailable;
    this.onUpdateReady = onUpdateReady;
    this.onStateChange = onStateChange;
    this.parentPid = parentPid;
    this.startLegacyHelper = startLegacyHelper;
    this.platform = platform;
    this.arch = arch;
    this.env = env;
    this.started = false;
    this.release = null;
    this.updateFilePath = null;
    this.notifiedVersion = null;
    this.store = null;
    this.initialized = false;
    this.initializing = null;
    this.transaction = null;
    this.operation = null;
    this.operationPromise = null;
    this.state = {
      platform,
      status: app?.isPackaged ? 'idle' : 'unavailable',
      currentVersion: app?.getVersion?.() ?? '0.0.0',
      availableVersion: null,
      progress: 0,
      installAction: null,
      canCancel: false,
      recovery: null,
      manualInstallReason: null,
      rollbackAvailable: false,
      rollbackVersion: null,
      message: app?.isPackaged ? '尚未检查更新' : '开发模式不检查更新'
    };
  }

  publicState() {
    return { ...this.state, recovery: this.state.recovery ? { ...this.state.recovery,
      actions: [...this.state.recovery.actions] } : null };
  }

  getInstallationTarget() {
    if (this.installationTarget) return path.resolve(this.installationTarget);
    if (this.platform === 'win32') return this.env.PORTABLE_EXECUTABLE_FILE ? path.resolve(this.env.PORTABLE_EXECUTABLE_FILE) : null;
    if (this.platform === 'linux') return this.env.APPIMAGE ? path.resolve(this.env.APPIMAGE) : null;
    if (this.platform === 'darwin') {
      const executable = this.app.getPath?.('exe');
      if (executable && path.basename(path.dirname(executable)) === 'MacOS'
        && path.basename(path.dirname(path.dirname(executable))) === 'Contents') {
        const bundle = path.resolve(executable, '..', '..', '..');
        if (bundle.endsWith('.app')) return bundle;
      }
    }
    return null;
  }

  ensureStore() {
    const target = this.getInstallationTarget();
    if (!target) return null;
    if (!this.store || identity(this.store.target, this.platform) !== identity(target, this.platform)) {
      this.store = new TransactionStore({ directory: path.join(this.app.getPath('userData'), 'updates'),
        target, platform: this.platform, fileSystem: this.fileSystem });
    }
    return this.store;
  }

  async initialize() {
    if (this.initialized) return this.publicState();
    if (this.initializing) return this.initializing;
    this.initializing = (async () => {
      try {
        const store = this.ensureStore();
        if (!store) { this.initialized = true; return this.publicState(); }
        await store.load();
        const record = store.latest();
        if (record?.phase === 'confirmed') {
          const backup = await this.findBackup(record);
          this.setState({ rollbackAvailable: Boolean(backup), rollbackVersion: record.fromVersion });
        }
        if (record && !['confirmed', 'rolled-back', 'abandoned'].includes(record.phase)) {
          this.transaction = record;
          this.updateFilePath = record.downloadPath || record.sourcePath;
          this.setState({ status: record.phase === 'prepared' ? 'downloaded' : 'error',
            availableVersion: record.toVersion, progress: record.phase === 'prepared' ? 100 : 0,
            installAction: 'relaunch', recovery: this.recoveryFor(record),
            message: record.phase === 'prepared' ? '已保留上次下载的更新，可继续安装' : '上次更新尚未确认完成，请选择恢复操作' });
        }
        this.initialized = true;
      } catch (error) {
        this.setState({ status: 'error', errorCode: 'UPDATE_RECOVERY_INVALID', message: error.message,
          recovery: null, canCancel: false });
        throw error;
      }
      return this.publicState();
    })().finally(() => { this.initializing = null; });
    return this.initializing;
  }

  recoveryFor(record) {
    return { transactionId: record.id, phase: record.phase,
      actions: record.phase === 'prepared' ? ['retry', 'keep-current']
        : record.phase === 'awaiting-health' ? ['rollback', 'keep-current'] : ['retry', 'rollback', 'keep-current'],
      message: record.error || '更新尚未确认完成，备份与更新包已保留' };
  }

  async withOperation(runner) {
    if (this.operationPromise) return this.operationPromise;
    const controller = new AbortController();
    this.operation = controller;
    this.setState({ canCancel: true, errorCode: null });
    this.operationPromise = (async () => {
      let result;
      try { result = await runner(controller.signal); }
      finally {
        if (this.operation === controller) {
          this.operation = null;
          this.operationPromise = null;
          this.setState({ canCancel: false });
        }
      }
      return result?.status ? this.publicState() : result;
    })();
    return this.operationPromise;
  }

  async cancel() {
    if (!this.operation || !this.state.canCancel) return this.publicState();
    this.operation.abort();
    await this.operationPromise;
    return this.publicState();
  }

  setState(patch) {
    this.state = { ...this.state, ...patch };
    const state = this.publicState();
    this.onStateChange?.(state);
    for (const window of this.BrowserWindow?.getAllWindows?.() ?? []) {
      if (!window.isDestroyed?.()) window.webContents.send(UPDATE_CHANNEL, state);
    }
    return state;
  }

  start() {
    if (this.started) return;
    this.started = true;
    require('./ipc').registerUpdateIpc({ ipcMain: this.ipcMain, getUpdateManager: () => this });
  }

  async check({ autoDownload = true } = {}) {
    if (!this.app.isPackaged) {
      return this.setState({ status: 'unavailable', message: '开发模式不检查更新' });
    }
    await this.initialize();
    if (this.state.recovery || ['checking', 'downloading', 'verifying', 'downloaded', 'preparing', 'installing'].includes(this.state.status)) return this.publicState();
    this.setState({ status: 'checking', progress: 0, message: '正在检查启动器更新…' });
    try {
      const release = await this.fetchLatestRelease();
      const latest = String(release?.tag_name ?? '').trim();
      if (!latest) throw new Error('Release 信息缺少版本标签');
      this.release = release;
      // 发布源的 tag 比本机旧有两种完全不同的情况：
      // 1. 本机运行的版本比公开版本更新（预发布、本地构建、或发布页尚未更新）。
      //    这时本机就是最新的，应报「已是最新」，而不是报「发布源返回了较旧版本」
      //    让用户以为获取启动器版本失败。
      // 2. 多个发布源互相矛盾（官网缓存比 GitHub 旧），说明本次结果不可信，
      //    这一种仍按失败处理，由 fetchLatestRelease 的重试与回退解决。
      // fetchLatestRelease 已经在多源不一致时抛错，所以走到这里的旧 tag 属于
      // 情况 1。
      if (!isNewerVersion(latest, this.state.currentVersion)) {
        const ahead = isNewerVersion(this.state.currentVersion, latest);
        this.setState({
          status: 'current',
          availableVersion: null,
          progress: 100,
          message: ahead
            ? `已是最新版本 ${this.state.currentVersion}（公开版本为 ${latest.replace(/^v/i, '')}）`
            : `已是最新版本 ${this.state.currentVersion}`
        });
      } else {
        const version = latest.replace(/^v/i, '');
        if (!pickAsset(release.assets, this.platform, this.arch)) {
          throw new Error('Release 中未找到适用于当前系统且签名有效的更新文件，请稍后重试');
        }
        this.setState({
          status: 'available',
          availableVersion: version,
          progress: 0,
          message: `发现新版本 ${version}`
        });
        if (this.notifiedVersion !== version) {
          this.notifiedVersion = version;
          this.onUpdateAvailable?.(version, release?.html_url ?? null, autoDownload);
        }
        if (autoDownload) await this.download();
      }
    } catch (error) {
      const message = isNetworkError(error)
        ? '网络异常，无法检查更新，请检查网络连接'
        : `更新检查失败：${errorMessage(error)}`;
      this.setState({ status: 'error', message });
    }
    return this.publicState();
  }
}

// The other update domains live in their own modules. Their methods are installed
// as non-enumerable prototype members, so every instance keeps exactly the same
// API (and property descriptors) as when they were declared inside this class.
for (const methods of [sourceSelectionMethods, downloadMethods, patchMethods, installMethods]) {
  for (const [name, method] of Object.entries(methods)) {
    Object.defineProperty(UpdateManager.prototype, name, {
      value: method, writable: true, enumerable: false, configurable: true
    });
  }
}

module.exports = {
  GITHUB_MIRRORS,
  UPDATE_CHANNEL,
  UpdateManager,
  downloadToFile,
  isNewerVersion,
  normalizeVersion,
  percent,
  pickAsset
};
