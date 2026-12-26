const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { EventEmitter } = require('node:events');
const {
  GITHUB_MIRRORS,
  UpdateManager,
  downloadToFile,
  isNewerVersion,
  normalizeVersion,
  percent,
  pickAsset
} = require('../src/main/updater/update-manager');

const fixtureHash = 'a'.repeat(64);
function spawnedWindowsHelper(call) {
  const bootstrap = Buffer.from(call.args.at(-1), 'base64').toString('utf16le');
  const encoded = bootstrap.match(/'-EncodedCommand', '([A-Za-z0-9+/=]+)'/);
  return encoded ? Buffer.from(encoded[1], 'base64').toString('utf16le') : bootstrap;
}

test('Windows replacement waits for Electron exit even after its EXE unlocks, preserving old bytes', {
  skip: process.platform !== 'win32'
}, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "melody-update-quote'-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const destination = path.join(directory, 'launcher.exe');
  const source = path.join(directory, 'verified.exe');
  await fs.writeFile(destination, 'previous build');
  await fs.writeFile(source, 'new verified build');
  const quote = (value) => `'${value.replaceAll("'", "''")}'`;
  const holderScript = `$f = [IO.File]::Open(${quote(destination)}, 'Open', 'Read', 'Read'); [Console]::WriteLine('ready'); [Console]::ReadLine() | Out-Null; $f.Dispose(); [Console]::WriteLine('unlocked'); [Console]::ReadLine() | Out-Null`;
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(holderScript, 'utf16le').toString('base64')], { windowsHide: true });
  t.after(() => holder.kill());
  await new Promise((resolve, reject) => {
    holder.stdout.once('data', resolve);
    holder.once('error', reject);
  });
  const { replacementScript } = require('../src/main/updater/windows-replacement');
  // Exercise real file operations without launching a fixture as an application.
  const script = replacementScript(source, destination, holder.pid).replaceAll(
    'Start-Process -FilePath $destination -WindowStyle Hidden', "[Console]::WriteLine('relaunched')");
  const replacement = promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(await fs.readFile(destination, 'utf8'), 'previous build');
  assert.equal(await fs.readFile(source, 'utf8'), 'new verified build');
  const unlocked = new Promise((resolve) => holder.stdout.once('data', resolve));
  holder.stdin.write('\n');
  await unlocked;
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(await fs.readFile(destination, 'utf8'), 'previous build');
  assert.equal(await fs.readFile(source, 'utf8'), 'new verified build');
  holder.stdin.end('\n');
  await replacement;
  assert.equal(await fs.readFile(destination, 'utf8'), 'new verified build');
  assert.equal(await fs.readFile(`${destination}.old`, 'utf8'), 'previous build');
});

test('same-name portable updates stage the download and replace only after quitting', async () => {
  const name = 'The-Melody-of-Oblivion-Remake-Windows-x64.exe';
  const { manager, calls } = fixture({ assets: [{ ...releaseAssets[0], name }] });
  const directory = path.resolve('portable-update-fixture');
  manager.env = { PORTABLE_EXECUTABLE_DIR: directory, PORTABLE_EXECUTABLE_FILE: path.join(directory, name) };
  assert.equal((await manager.check()).status, 'downloaded');
  assert.equal(manager.updateFilePath, path.join(directory, 'Melody', 'updates', manager.transaction.id, name));
  await manager.install();
  assert.equal(calls.spawn[0].command, 'powershell.exe');
  assert.equal(calls.spawn[0].options.windowsHide, true);
  const script = spawnedWindowsHelper(calls.spawn[0]);
  assert.ok(script.includes(manager.env.PORTABLE_EXECUTABLE_FILE));
  assert.ok(script.includes(manager.updateFilePath));
  assert.ok(script.includes(`Get-Process -Id ${process.pid}`));
  assert.ok(script.indexOf('WaitForExit(200)') < script.indexOf('[IO.File]::Replace($source'));
  assert.ok(script.includes(`$expectedSha256 = '${manager.transaction.sha256}'`));
  // Hashing must not depend on the utility module: some hosts report Get-FileHash
  // as missing, so the helper hashes through the cryptography API.
  assert.ok(script.indexOf('Get-FileSha256 $source') < script.indexOf('[IO.File]::Replace($source'));
  assert.ok(!script.includes('Get-FileHash -LiteralPath'));
});

test('renamed portable updates replace the original path without changing the user filename', async () => {
  const { manager, calls } = fixture();
  const directory = path.resolve('renamed-portable-fixture');
  const original = path.join(directory, '我的启动器.exe');
  manager.env = { PORTABLE_EXECUTABLE_DIR: directory, PORTABLE_EXECUTABLE_FILE: original };
  assert.equal((await manager.check()).status, 'downloaded');
  assert.equal(manager.updateFilePath, path.join(directory, 'Melody', 'updates', manager.transaction.id, releaseAssets[0].name));
  assert.equal(manager.transaction.targetPath, original);
  await manager.install();
  const script = spawnedWindowsHelper(calls.spawn[0]);
  assert.ok(script.includes(`$destination = '${original}'`));
  assert.ok(script.includes(`$source = '${manager.updateFilePath}'`));
  assert.ok(script.includes(`Get-Process -Id ${process.pid}`));
  assert.equal(calls.quit, 1);
});

test('Windows launch helper waits for the previous process to exit', {
  skip: process.platform !== 'win32'
}, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-update-launch-wait-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const marker = path.join(directory, 'relaunched.txt');
  const holder = spawn(process.execPath, ['-e',
    "process.stdout.write('ready'); process.stdin.once('data', () => process.exit(0));"], { windowsHide: true });
  t.after(() => holder.kill());
  await new Promise((resolve, reject) => {
    holder.stdout.once('data', resolve);
    holder.once('error', reject);
  });
  const { launchScript } = require('../src/main/updater/windows-replacement');
  const script = launchScript(marker, holder.pid).replace(
    'Start-Process -FilePath $destination -WindowStyle Hidden',
    "[IO.File]::WriteAllText($destination, 'relaunched')");
  const launching = promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
  holder.stdin.end('\n');
  await launching;
  assert.equal(await fs.readFile(marker, 'utf8'), 'relaunched');
});

test('Windows replacement restores the old file if committing the staged update fails', {
  skip: process.platform !== 'win32'
}, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-update-windows-rollback-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const destination = path.join(directory, 'launcher.exe');
  const missingSource = path.join(directory, 'removed-update.exe');
  await fs.writeFile(destination, 'previous build');
  const { replacementScript } = require('../src/main/updater/windows-replacement');
  const script = replacementScript(missingSource, destination, 0x7fffffff)
    .replace('AddMinutes(2)', 'AddMilliseconds(1000)')
    .replaceAll('Start-Process -FilePath $destination -WindowStyle Hidden', "[Console]::WriteLine('relaunched')");
  await assert.rejects(promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true }));
  assert.equal(await fs.readFile(destination, 'utf8'), 'previous build');
});

test('failed Linux replacement restores the original executable', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-update-rollback-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const current = path.join(dir, 'current.AppImage');
  const next = path.join(dir, 'next.AppImage');
  await fs.writeFile(current, 'old');
  await fs.writeFile(next, 'new');
  const failure = Object.assign(new Error('replacement denied'), { code: 'EACCES' });
  const manager = new UpdateManager({ platform: 'linux', env: { APPIMAGE: current }, fileSystem: {
    ...fs,
    rename: async (from, to) => {
      if (from === next) throw failure;
      return fs.rename(from, to);
    }
  } });
  await assert.rejects(manager.finalizeDownload(next), (error) => error === failure);
  assert.equal(await fs.readFile(current, 'utf8'), 'old');
  assert.equal(await fs.readFile(next, 'utf8'), 'new');
  assert.equal(await fs.readFile(`${current}.old`, 'utf8'), 'old');
});

for (const [label, currentName] of [
  ['same-name', 'The-Melody-of-Oblivion-Remake-Linux-x64.AppImage'],
  ['renamed', '我的启动器.AppImage']
]) {
  test(`${label} Linux updates stage independently and preserve the running file as a backup`, async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-appimage-stage-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const current = path.join(directory, currentName);
    await fs.writeFile(current, 'previous build');
    const bytes = Buffer.from('new verified build');
    const asset = { ...releaseAssets[3], name: 'The-Melody-of-Oblivion-Remake-Linux-x64.AppImage',
      size: bytes.length, digest: `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}` };
    let stagedPath = null;
    const { manager } = fixture({ platform: 'linux', assets: [asset],
      downloadFile: async (_url, filePath) => {
        stagedPath = filePath;
        assert.equal(await fs.readFile(current, 'utf8'), 'previous build');
        await fs.writeFile(filePath, bytes);
      } });
    manager.env = { APPIMAGE: current };
    manager.app.getPath = () => path.join(directory, 'user-data');
    manager.fileSystem = fs;
    manager.hashFile = async (filePath) => crypto.createHash('sha256').update(await fs.readFile(filePath)).digest('hex');

    assert.equal((await manager.check()).status, 'downloaded');
    const record = manager.transaction;
    assert.notEqual(manager.updateFilePath, current);
    assert.ok(stagedPath.startsWith(path.join(directory, '.melody-updates') + path.sep));
    assert.notEqual(path.dirname(stagedPath), directory);
    assert.equal(await fs.readFile(current, 'utf8'), 'previous build');
    await manager.install();
    assert.equal(await fs.readFile(current, 'utf8'), bytes.toString());
    assert.equal(await fs.readFile(record.backupPath, 'utf8'), 'previous build');
  });
}

test('failed same-name Linux replacement retains the old AppImage, prior backup and staged update', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-appimage-failure-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const name = 'The-Melody-of-Oblivion-Remake-Linux-x64.AppImage';
  const current = path.join(directory, name);
  await fs.writeFile(current, 'previous build');
  await fs.writeFile(`${current}.old`, 'older backup');
  const bytes = Buffer.from('new verified build');
  const asset = { ...releaseAssets[3], name, size: bytes.length,
    digest: `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}` };
  let stagedPath = null;
  const { manager, calls } = fixture({ platform: 'linux', assets: [asset],
    downloadFile: async (_url, filePath) => {
      stagedPath = filePath.slice(0, -'.part'.length);
      await fs.writeFile(filePath, bytes);
    } });
  manager.env = { APPIMAGE: current };
  manager.app.getPath = () => path.join(directory, 'user-data');
  manager.fileSystem = { ...fs, rename: async (from, to) => {
    if (to === current) throw Object.assign(new Error('replacement denied'), { code: 'EACCES' });
    return fs.rename(from, to);
  } };
  manager.hashFile = async (filePath) => crypto.createHash('sha256').update(await fs.readFile(filePath)).digest('hex');

  assert.equal((await manager.check()).status, 'downloaded');
  assert.equal((await manager.install()).status, 'error');
  assert.equal(await fs.readFile(current, 'utf8'), 'previous build');
  assert.equal(await fs.readFile(`${current}.old`, 'utf8'), 'older backup');
  const preservedBackup = (await fs.readdir(directory)).find((entry) => entry.startsWith(`${name}.old-`));
  assert.ok(preservedBackup);
  assert.equal(await fs.readFile(path.join(directory, preservedBackup), 'utf8'), 'previous build');
  assert.equal(await fs.readFile(stagedPath, 'utf8'), bytes.toString());
  assert.equal(calls.updateReady.length, 1);
  await assert.rejects(manager.install(), /尚未下载完成/);
});

test('manual update checks read the current download policy', async () => {
  const { manager, calls } = fixture();
  const handlers = new Map();
  let policy = 'notify';
  manager.settingsStore = { getState: async () => ({ launcherUpdatePolicy: policy }) };
  manager.ipcMain = { handle: (name, handler) => handlers.set(name, handler) };
  manager.started = false;
  manager.start();
  await handlers.get('updater:check')();
  assert.equal(calls.download.length, 0);
  policy = 'auto';
  await handlers.get('updater:check')();
  assert.equal(calls.download.length, 1);
});
const releaseAssets = [
  { name: 'The-Melody-of-Oblivion-Remake-v9.9.9-Windows-x64.exe', browser_download_url: 'https://example.com/win-x64.exe', size: 1024 },
  { name: 'The-Melody-of-Oblivion-Remake-v9.9.9-Windows-ia32.exe', browser_download_url: 'https://example.com/win-ia32.exe', size: 1024 },
  { name: 'The-Melody-of-Oblivion-Remake-v9.9.9-Windows-arm64.exe', browser_download_url: 'https://example.com/win-arm64.exe', size: 1024 },
  { name: 'The-Melody-of-Oblivion-Remake-v9.9.9-Linux-x64.AppImage', browser_download_url: 'https://example.com/linux-x64.AppImage', size: 1024 },
  { name: 'The-Melody-of-Oblivion-Remake-v9.9.9-Linux-armv7l.AppImage', browser_download_url: 'https://example.com/linux-armv7l.AppImage', size: 1024 },
  { name: 'The-Melody-of-Oblivion-Remake-v9.9.9-macOS-arm64.zip', browser_download_url: 'https://example.com/mac-arm64.zip', size: 1024 }
].map((asset) => ({ ...asset, digest: `sha256:${fixtureHash}` }));

const githubAssets = [
  { name: 'The-Melody-of-Oblivion-Remake-v9.9.9-Windows-x64.exe', browser_download_url: 'https://github.com/leiming2333/The-Melody-of-Oblivion-Remake/releases/download/v9.9.9/The-Melody-of-Oblivion-Remake-v9.9.9-Windows-x64.exe', size: 1024 }
].map((asset) => ({ ...asset, digest: `sha256:${fixtureHash}` }));

function fixture({
  isPackaged = true,
  platform = 'win32',
  arch = 'x64',
  tag = 'v9.9.9',
  httpStatus = 200,
  downloadError = null,
  assets = releaseAssets,
  releaseBody = '## 新版本亮点\n- 修复了若干问题\n- 优化下载速度',
  downloadFile = null,
  fetchImpl = null
} = {}) {
  const calls = { download: [], spawn: [], quit: 0, relaunch: 0, showItemInFolder: [], updateAvailable: [], updateReady: [] };
  const manager = new UpdateManager({
    app: {
      // Lifecycle fixtures inject their hash and transport; signature integration
      // is exercised with real Ed25519 keys in update-signatures.test.js.
      isPackaged,
      getVersion: () => '1.2.0',
      getPath: () => '/tmp/downloads',
      relaunch: () => { calls.relaunch += 1; },
      quit: () => { calls.quit += 1; }
    },
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: { handle: () => {} },
    platform,
    arch,
    trustedKeys: [],
    env: {},
    hashFile: async () => fixtureHash,
    shell: { showItemInFolder: (filePath) => calls.showItemInFolder.push(filePath) },
    onUpdateAvailable: (version, releaseUrl) => calls.updateAvailable.push({ version, releaseUrl }),
    onUpdateReady: (version, installAction) => calls.updateReady.push({ version, installAction }),
    fetchImpl: fetchImpl ?? (async () => ({
      ok: httpStatus >= 200 && httpStatus < 300,
      status: httpStatus,
      json: async () => ({
        tag_name: tag,
        body: releaseBody,
        html_url: 'https://github.com/leiming2333/The-Melody-of-Oblivion-Remake/releases/tag/v9.9.9',
        assets
      })
    })),
    downloadFile: downloadFile ?? (async (url, targetPath, onProgress) => {
      calls.download.push({ url, targetPath });
      if (downloadError) throw downloadError;
      onProgress?.(50);
      onProgress?.(100);
      return targetPath;
    }),
    fileSystem: {
      mkdir: async () => {},
      statfs: async () => ({ bavail: 1024n * 1024n * 8n, bsize: 1024n }),
      stat: async () => ({ size: 1024 }),
      chmod: async () => {},
      copyFile: async () => {},
      rename: async () => {},
      rm: async () => {}
    },
    spawnProcess: (command, args, options) => {
      calls.spawn.push({ command, args, options });
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      child.unref = () => {}; child.kill = () => {};
      queueMicrotask(() => child.stdout.emit('data', Buffer.from('MELODY_UPDATE_READY\n')));
      return child;
    }
  });
  manager.start();
  return { manager, calls };
}

test('更新进度被限制为整数百分比', () => {
  assert.equal(percent(54.6), 55);
  assert.equal(percent(-2), 0);
  assert.equal(percent(120), 100);
});

test('版本号比较忽略 v 前缀并按数字比较', () => {
  assert.equal(isNewerVersion('v1.3.0', '1.2.0'), true);
  assert.equal(isNewerVersion('1.2.0', 'v1.2.0'), false);
  assert.equal(isNewerVersion('1.2.9', '1.2.10'), false);
  assert.equal(isNewerVersion('2.0.0', '1.9.9'), true);
});

test('normalizeVersion 会补齐缺失的版本段', () => {
  assert.deepEqual(normalizeVersion('v1.2'), [1, 2, 0]);
  assert.deepEqual(normalizeVersion(undefined), [0, 0, 0]);
});

test('pickAsset 按平台与架构匹配 Release 附件', () => {
  assert.match(pickAsset(releaseAssets, 'win32', 'x64').name, /Windows-x64\.exe$/);
  assert.match(pickAsset(releaseAssets, 'linux', 'arm').name, /Linux-armv7l\.AppImage$/);
  assert.match(pickAsset(releaseAssets, 'darwin', 'arm64').name, /macOS-arm64\.zip$/);
  assert.equal(pickAsset([], 'win32', 'x64'), null);
});

test('开发模式明确标记为不可更新', async () => {
  const { manager } = fixture({ isPackaged: false });
  assert.equal((await manager.check()).status, 'unavailable');
});

test('检查 Release 发现新版本后自动后台下载', async () => {
  const { manager, calls } = fixture();
  const state = await manager.check();
  assert.equal(state.status, 'downloaded');
  assert.equal(state.availableVersion, '9.9.9');
  assert.equal(state.installAction, 'relaunch');
  assert.equal(state.progress, 100);
  assert.equal(calls.download.length, 1);
  assert.match(calls.download[0].url, /win-x64\.exe$/);
  assert.match(calls.download[0].targetPath, /The-Melody-of-Oblivion-Remake-v9\.9\.9-Windows-x64\.exe\.part$/);
});

test('已是最新版本时不触发下载', async () => {
  const { manager, calls } = fixture({ tag: 'v1.2.0' });
  const state = await manager.check();
  assert.equal(state.status, 'current');
  assert.equal(calls.download.length, 0);
  assert.equal(calls.updateAvailable.length, 0);
});

test('发现新版本时通知回调收到版本号与发布页链接', async () => {
  const { manager, calls } = fixture();
  await manager.check();
  assert.equal(calls.updateAvailable.length, 1);
  assert.equal(calls.updateAvailable[0].version, '9.9.9');
  assert.match(calls.updateAvailable[0].releaseUrl, /releases\/tag\/v9\.9\.9$/);
});

test('Release 接口异常时进入错误状态', async () => {
  const { manager } = fixture({ httpStatus: 500 });
  const state = await manager.check();
  assert.equal(state.status, 'error');
  assert.match(state.message, /HTTP 500/);
});

test('下载失败会报告错误', async () => {
  const { manager } = fixture({ downloadError: new Error('网络中断') });
  const state = await manager.check();
  assert.equal(state.status, 'error');
  assert.match(state.message, /网络中断/);
});

test('Windows 无便携环境的更新也在退出后由隐藏的等待脚本启动', async () => {
  const { manager, calls } = fixture();
  await manager.check();
  assert.equal((await manager.install()).installing, true);
  assert.equal(calls.spawn.length, 1);
  assert.equal(calls.spawn[0].command, 'powershell.exe');
  assert.equal(calls.spawn[0].options.windowsHide, true);
  const script = spawnedWindowsHelper(calls.spawn[0]);
  assert.ok(script.includes(`Get-Process -Id ${process.pid}`));
  assert.ok(script.indexOf('WaitForExit(200)') < script.indexOf('Start-Process'));
  assert.equal(script.includes('Move-Item'), false);
  assert.equal(calls.quit, 1);
});

test('Linux 安装更新会重启自身', async () => {
  const { manager, calls } = fixture({ platform: 'linux', arch: 'x64' });
  await manager.check();
  await manager.install();
  assert.equal(calls.relaunch, 1);
  assert.equal(calls.quit, 1);
  assert.equal(calls.spawn.length, 0);
});

test('macOS 下载完成后打开所在文件夹且不退出', async () => {
  const { manager, calls } = fixture({ platform: 'darwin', arch: 'arm64' });
  const state = await manager.check();
  assert.equal(state.installAction, 'open-folder');
  await manager.install();
  assert.equal(calls.showItemInFolder.length, 1);
  assert.equal(calls.quit, 0);
});

test('未下载完成时不允许安装', async () => {
  const { manager } = fixture();
  await assert.rejects(() => manager.install(), /尚未下载完成/);
});

test('更新下载完成后触发就绪回调', async () => {
  const { manager, calls } = fixture();
  await manager.check();
  assert.equal(calls.updateReady.length, 1);
  assert.equal(calls.updateReady[0].version, '9.9.9');
  assert.equal(calls.updateReady[0].installAction, 'relaunch');
});

test('同一版本重复检查只通知一次', async () => {
  const { manager, calls } = fixture();
  await manager.check();
  await manager.check();
  assert.equal(calls.updateAvailable.length, 1);
});

test('Release 接口直连失败时自动尝试镜像源', async () => {
  const requestedUrls = [];
  const { manager } = fixture({
    fetchImpl: async (url) => {
      requestedUrls.push(url);
      if (!url.startsWith(GITHUB_MIRRORS[0])) {
        throw new Error('fetch failed');
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v9.9.9',
          html_url: 'https://github.com/leiming2333/The-Melody-of-Oblivion-Remake/releases/tag/v9.9.9',
          assets: releaseAssets
        })
      };
    }
  });
  const state = await manager.check();
  assert.equal(state.status, 'downloaded');
  assert.equal(requestedUrls[0], 'https://melodyoblivion.xyz/api/latest-release');
  assert.equal(requestedUrls[1], 'https://api.github.com/repos/leiming2333/The-Melody-of-Oblivion-Remake/releases/latest');
  assert.ok(requestedUrls[2].startsWith(`${GITHUB_MIRRORS[0]}/https://api.github.com/`));
});

test('stale website metadata cannot hide a newer GitHub release', async () => {
  const requested = [];
  const { manager } = fixture({ fetchImpl: async (url) => {
    requested.push(url);
    const tag = url.includes('melodyoblivion.xyz') ? 'v1.2.0' : 'v9.9.9';
    return { ok: true, json: async () => ({ tag_name: tag, assets: releaseAssets }) };
  } });
  const state = await manager.check({ autoDownload: false });
  assert.equal(state.status, 'available');
  assert.equal(state.availableVersion, '9.9.9');
  assert.equal(requested.length, 2);
});

test('updater keeps Blob download URLs only for the verified GitHub version', async () => {
  const asset = githubAssets[0];
  const blobAsset = { ...asset,
    browser_download_url: `https://fixture.public.blob.vercel-storage.com/releases/v9.9.9/${asset.name}` };
  const { manager, calls } = fixture({ fetchImpl: async (url) => ({ ok: true,
    json: async () => ({ tag_name: 'v9.9.9', assets: [url.includes('melodyoblivion.xyz') ? blobAsset : asset] }) }) });
  assert.equal((await manager.check()).status, 'downloaded');
  assert.equal(calls.download[0].url, blobAsset.browser_download_url);
  assert.equal(manager.release.assets[0].github_download_url, asset.browser_download_url);
});

test('updater uses a verified R2 download URL', async () => {
  const asset = githubAssets[0];
  const objectAsset = { ...asset,
    object_storage_download_url: `https://downloads.melodyoblivion.xyz/releases/v9.9.9/${asset.name}`,
    object_storage_verified: true };
  const { manager, calls } = fixture({ fetchImpl: async (url) => ({ ok: true,
    json: async () => ({ tag_name: 'v9.9.9', assets: [url.includes('melodyoblivion.xyz') ? objectAsset : asset] }) }) });
  assert.equal((await manager.check()).status, 'downloaded');
  assert.equal(calls.download[0].url, objectAsset.object_storage_download_url);
  assert.equal(manager.release.assets[0].object_storage_verified, true);
});

test('a failed verified R2 route reaches the official GitHub asset with the same integrity metadata', async () => {
  const asset = githubAssets[0];
  const objectAsset = { ...asset,
    object_storage_download_url: `https://downloads.melodyoblivion.xyz/releases/v9.9.9/${asset.name}`,
    object_storage_verified: true };
  const attempted = [];
  const { manager } = fixture({ fetchImpl: async (url) => ({ ok: true,
    json: async () => ({ tag_name: 'v9.9.9', assets: [url.includes('melodyoblivion.xyz') ? objectAsset : asset] }) }),
  downloadFile: async (url, _target, _onProgress, options) => {
    attempted.push({ url, options });
    if (url !== asset.browser_download_url) throw new Error('source unavailable');
  } });
  assert.equal((await manager.check()).status, 'downloaded');
  assert.equal(attempted[0].url, objectAsset.object_storage_download_url);
  assert.equal(attempted.at(-1).url, asset.browser_download_url);
  assert.ok(attempted.every(({ options }) => options.expectedSize === asset.size && options.sha256 === fixtureHash));
});

test('updater ignores an untrusted R2 download URL', async () => {
  const asset = githubAssets[0];
  const objectAsset = { ...asset,
    object_storage_download_url: `https://evil.example/releases/v9.9.9/${asset.name}`,
    object_storage_verified: true };
  const { manager, calls } = fixture({ fetchImpl: async (url) => ({ ok: true,
    json: async () => ({ tag_name: 'v9.9.9', assets: [url.includes('melodyoblivion.xyz') ? objectAsset : asset] }) }) });
  assert.equal((await manager.check()).status, 'downloaded');
  assert.notEqual(calls.download[0].url, objectAsset.object_storage_download_url);
});

test('website CDN metadata does not send background updates through human verification', async () => {
  const githubAsset = githubAssets[0];
  const websiteAsset = {
    ...githubAsset,
    browser_download_url: `https://fixture.public.blob.vercel-storage.com/releases/v9.9.9/${githubAsset.name}`,
    github_download_url: githubAsset.browser_download_url,
    cdn_download_url: `https://downloads.melodyoblivion.xyz/releases/v9.9.9/${githubAsset.name}`
  };
  const { manager, calls } = fixture({
    fetchImpl: async (url) => ({ ok: true, json: async () => ({
      tag_name: 'v9.9.9',
      assets: [url.includes('melodyoblivion.xyz') ? websiteAsset : githubAsset]
    }) })
  });
  manager.rankCandidates = async (candidates) => {
    assert.ok(candidates.every(({ url }) => !url.startsWith('https://downloads.melodyoblivion.xyz/')));
    return candidates;
  };
  assert.equal((await manager.check()).status, 'downloaded');
  assert.equal(calls.download[0].url, websiteAsset.browser_download_url);
  assert.equal(manager.release.assets[0].cdn_download_url, undefined);
});

for (const suffix of ['', '?expires=1&signature=expired']) {
  test(`a protected CDN primary URL falls back to public update routes without GitHub metadata (${suffix || 'unsigned'})`, async () => {
    const githubAsset = githubAssets[0];
    const websiteAsset = { ...githubAsset,
      browser_download_url: `https://downloads.melodyoblivion.xyz/releases/v9.9.9/${githubAsset.name}${suffix}` };
    const { manager, calls } = fixture({
      fetchImpl: async (url) => {
        if (!url.includes('melodyoblivion.xyz')) throw new Error('fetch failed');
        return { ok: true, json: async () => ({ tag_name: 'v9.9.9', assets: [websiteAsset] }) };
      },
      downloadFile: async (url, targetPath, _progress, options) => {
        calls.download.push({ url, targetPath, options });
        if (url !== githubAsset.browser_download_url) throw new Error('source unavailable');
      }
    });
    manager.rankCandidates = async (candidates) => {
      assert.ok(candidates.every(({ url }) => !url.startsWith('https://downloads.melodyoblivion.xyz/')));
      return candidates;
    };
    assert.equal((await manager.check()).status, 'downloaded');
    const first = new URL(calls.download[0].url);
    assert.equal(first.pathname, '/api/download');
    assert.equal(first.searchParams.get('source'), 'blob');
    assert.equal(first.searchParams.get('tag'), 'v9.9.9');
    assert.equal(first.searchParams.get('asset'), githubAsset.name);
    assert.equal(calls.download.at(-1).url, githubAsset.browser_download_url);
    assert.ok(calls.download.every(({ options }) => options.expectedSize === githubAsset.size
      && options.sha256 === fixtureHash));
  });
}

test('untrusted website CDN URLs are ignored by the launcher updater', async () => {
  const githubAsset = githubAssets[0];
  const websiteAsset = {
    ...githubAsset,
    cdn_download_url: `https://evil.example/releases/v9.9.9/${githubAsset.name}`
  };
  const { manager, calls } = fixture({
    fetchImpl: async (url) => ({ ok: true, json: async () => ({
      tag_name: 'v9.9.9',
      assets: [url.includes('melodyoblivion.xyz') ? websiteAsset : githubAsset]
    }) })
  });
  assert.equal((await manager.check()).status, 'downloaded');
  assert.notEqual(calls.download[0].url, websiteAsset.cdn_download_url);
  assert.equal(manager.release.assets[0].cdn_download_url, undefined);
});

test('stale mirrors cannot hide a known newer website release after GitHub fails', async () => {
  const requested = [];
  const { manager } = fixture({ fetchImpl: async (url) => {
    requested.push(url);
    if (url.startsWith('https://api.github.com/')) throw new Error('fetch failed');
    return { ok: true, json: async () => ({
      tag_name: url.includes('melodyoblivion.xyz') ? 'v9.9.9' : 'v1.2.0', assets: releaseAssets
    }) };
  } });
  const state = await manager.check({ autoDownload: false });
  assert.equal(state.status, 'available');
  assert.equal(state.availableVersion, '9.9.9');
  assert.ok(requested.includes(`${GITHUB_MIRRORS.at(-1)}/https://api.github.com/repos/leiming2333/The-Melody-of-Oblivion-Remake/releases/latest`));
});

test('an outdated mirror is skipped until a later source confirms the website version', async () => {
  const asset = githubAssets[0];
  const blobAsset = { ...asset,
    browser_download_url: `https://fixture.public.blob.vercel-storage.com/releases/v9.9.9/${asset.name}` };
  const requested = [];
  const { manager } = fixture({ fetchImpl: async (url) => {
    requested.push(url);
    if (url.startsWith('https://api.github.com/')) throw new Error('fetch failed');
    if (url.includes('melodyoblivion.xyz')) {
      return { ok: true, json: async () => ({ tag_name: 'v9.9.9', body: 'website notes', assets: [blobAsset] }) };
    }
    const outdated = url.startsWith(`${GITHUB_MIRRORS[0]}/`);
    return { ok: true, json: async () => ({
      tag_name: outdated ? 'v1.2.0' : 'v9.9.9', body: 'verified notes', assets: [asset]
    }) };
  } });
  const state = await manager.check({ autoDownload: false });
  assert.equal(state.status, 'available');
  assert.equal(state.availableVersion, '9.9.9');
  assert.equal(manager.release.assets[0].browser_download_url, blobAsset.browser_download_url);
  assert.equal(requested.length, 4);
  assert.ok(requested.at(-1).startsWith(`${GITHUB_MIRRORS[1]}/`));
});

test('same-tag Blob digests cannot replace missing official digests or bypass official sidecars', async () => {
  for (const digest of [undefined, null, 'sha256:invalid']) {
    const binary = { ...githubAssets[0], digest };
    const sidecar = { name: `${binary.name}.sha256`, browser_download_url: `${binary.browser_download_url}.sha256` };
    const staleBlob = { ...binary, digest: `sha256:${'b'.repeat(64)}`,
      browser_download_url: `https://fixture.public.blob.vercel-storage.com/releases/v9.9.9/${binary.name}` };
    const requested = [];
    const { manager } = fixture({ fetchImpl: async (url) => {
      requested.push(url);
      if (url === sidecar.browser_download_url) {
        return { ok: true, text: async () => `${fixtureHash}  ${binary.name}\n` };
      }
      return { ok: true, json: async () => ({ tag_name: 'v9.9.9',
        assets: url.includes('melodyoblivion.xyz') ? [staleBlob] : [binary, sidecar] }) };
    } });
    assert.equal((await manager.check()).status, 'downloaded');
    assert.equal(manager.release.assets[0].browser_download_url, binary.browser_download_url);
    assert.equal(manager.release.assets[0].digest, digest);
    assert.ok(requested.includes(sidecar.browser_download_url));
  }
});

test('unverified current website metadata reports a failed check when GitHub and mirrors are unavailable', async () => {
  const { manager } = fixture({ fetchImpl: async (url) => {
    if (!url.includes('melodyoblivion.xyz')) throw new Error('fetch failed');
    return { ok: true, json: async () => ({ tag_name: 'v1.2.0', assets: releaseAssets }) };
  } });
  const state = await manager.check({ autoDownload: false });
  assert.equal(state.status, 'error');
  assert.doesNotMatch(state.message, /已是最新版本/);
});

test('known newer website release remains available when GitHub and mirrors are unavailable', async () => {
  const { manager } = fixture({ fetchImpl: async (url) => {
    if (!url.includes('melodyoblivion.xyz')) throw new Error('fetch failed');
    return { ok: true, json: async () => ({ tag_name: 'v9.9.9', assets: releaseAssets }) };
  } });
  const state = await manager.check({ autoDownload: false });
  assert.equal(state.status, 'available');
  assert.equal(state.availableVersion, '9.9.9');
});

// 本机版本比公开版本更新（预发布、本地构建、发布页尚未更新）时，本机就是
// 最新的。原先这种情况会报「发布源返回了较旧版本」，界面看起来像获取启动器
// 版本失败；现在应稳定地报「已是最新」。
test('a released tag older than the installed launcher reports current, not an error', async () => {
  const { manager } = fixture({ tag: 'v1.1.0' });
  const state = await manager.check({ autoDownload: false });
  assert.equal(state.status, 'current');
  assert.equal(state.availableVersion, null);
  assert.match(state.message, /已是最新版本/);
  assert.doesNotMatch(state.message, /较旧版本/);
});

test('an older release can never be offered as a downgrade', async () => {
  // 关键防护：本机版本更新时，旧 tag 不能出现在 availableVersion 里，
  // 否则界面会提示用户「更新」到更旧的版本。
  const { manager } = fixture({ tag: 'v1.1.0' });
  const state = await manager.check({ autoDownload: false });
  assert.equal(state.availableVersion, null);
  assert.notEqual(state.status, 'available');
});

test('Windows portable updates ignore installer assets', () => {
  const setup = { ...releaseAssets[0],
    name: 'The-Melody-of-Oblivion-Remake-v9.9.9-Windows-Setup-x64.exe' };
  const assets = [setup, ...releaseAssets];
  assert.equal(pickAsset(assets, 'win32', 'x64'), releaseAssets[0]);
  assert.equal(pickAsset([setup], 'win32', 'x64'), null);
});

test('镜像下载失败时自动切换下一条镜像', async () => {
  const { manager, calls } = fixture({
    assets: githubAssets,
    downloadFile: async (url, targetPath, onProgress) => {
      calls.download.push({ url, targetPath });
      if (!url.startsWith(`${GITHUB_MIRRORS[1]}/`)) {
        throw new Error('下载更新失败（HTTP 403）');
      }
      onProgress?.(100);
      return targetPath;
    }
  });
  const state = await manager.check();
  assert.equal(state.status, 'downloaded');
  assert.equal(new URL(calls.download[0].url).searchParams.get('source'), 'blob');
  assert.equal(calls.download[1].url, `${GITHUB_MIRRORS[0]}/${githubAssets[0].browser_download_url}`);
  assert.equal(calls.download[2].url, `${GITHUB_MIRRORS[1]}/${githubAssets[0].browser_download_url}`);
});

test('GitHub release metadata uses the website Blob download entry first', async () => {
  const { manager, calls } = fixture({
    assets: githubAssets,
    downloadFile: async (url) => {
      calls.download.push({ url });
      if (!url.startsWith('https://melodyoblivion.xyz/')) throw new Error('镜像不可用');
    }
  });
  assert.equal((await manager.check()).status, 'downloaded');
  assert.equal(calls.download.length, 1);
  const url = new URL(calls.download[0].url);
  assert.equal(url.pathname, '/api/download');
  assert.equal(url.searchParams.get('source'), 'blob');
  assert.equal(url.searchParams.get('tag'), 'v9.9.9');
  assert.equal(url.searchParams.get('asset'), githubAssets[0].name);
});

test('Blob manifests download the matching platform directly without a client token', async () => {
  const assets = releaseAssets.map((asset) => ({
    ...asset,
    browser_download_url: `https://fixture.public.blob.vercel-storage.com/releases/v9.9.9/${asset.name}`,
    github_download_url: `https://github.com/leiming2333/The-Melody-of-Oblivion-Remake/releases/download/v9.9.9/${asset.name}`
  }));
  for (const [platform, arch] of [['win32', 'x64'], ['win32', 'ia32'], ['win32', 'arm64'], ['linux', 'x64'], ['linux', 'arm'], ['darwin', 'arm64']]) {
    const { manager, calls } = fixture({ assets, platform, arch });
    assert.equal((await manager.check()).status, 'downloaded');
    assert.equal(calls.download.length, 1);
    assert.equal(calls.download[0].url, pickAsset(assets, platform, arch).browser_download_url);
    assert.equal(calls.updateReady.length, 1);
  }
});

test('failed Blob and mirrors fall back to the matching GitHub asset with relaxed speed', async () => {
  const asset = {
    ...githubAssets[0],
    browser_download_url: `https://fixture.public.blob.vercel-storage.com/releases/v9.9.9/${githubAssets[0].name}`,
    github_download_url: githubAssets[0].browser_download_url
  };
  const { manager, calls } = fixture({
    assets: [asset],
    downloadFile: async (url, targetPath, _onProgress, options) => {
      calls.download.push({ url, targetPath, options });
      if (options.enforceMinSpeed) throw Object.assign(new Error('当前下载源速度过慢'), { code: 'SLOW_SOURCE' });
    }
  });
  assert.equal((await manager.check()).status, 'downloaded');
  assert.equal(calls.download[0].url, asset.browser_download_url);
  assert.deepEqual(calls.download.slice(1, 1 + GITHUB_MIRRORS.length).map((call) => call.url),
    GITHUB_MIRRORS.map((mirror) => `${mirror}/${asset.github_download_url}`));
  assert.equal(calls.download.at(-1).url, asset.github_download_url);
  assert.equal(calls.download.at(-1).options.enforceMinSpeed, false);
  assert.ok(calls.download.every((call) => call.targetPath === calls.download[0].targetPath));
});

test('Blob manifests without a GitHub URL reconstruct the versioned fallback', async () => {
  const asset = {
    ...githubAssets[0],
    browser_download_url: `https://fixture.public.blob.vercel-storage.com/releases/v9.9.9/${githubAssets[0].name}`
  };
  const { manager, calls } = fixture({
    assets: [asset],
    downloadFile: async (url) => {
      calls.download.push({ url });
      if (url === asset.browser_download_url) throw new Error('下载更新失败（HTTP 404）');
    }
  });
  assert.equal((await manager.check()).status, 'downloaded');
  assert.equal(calls.download[1].url, `${GITHUB_MIRRORS[0]}/${githubAssets[0].browser_download_url}`);
});

test('所有下载源均失败时报告聚合错误', async () => {
  const { manager, calls } = fixture({
    assets: githubAssets,
    downloadFile: async (url) => {
      calls.download.push({ url });
      throw new Error('下载更新失败（HTTP 403）');
    }
  });
  const state = await manager.check();
  assert.equal(state.status, 'error');
  assert.match(state.message, /HTTP 403/);
  assert.equal(calls.download.length, GITHUB_MIRRORS.length + 3);
});

test('updates use the measured route and pass asset identity to resumable transfers', async () => {
  let selected;
  const { manager, calls } = fixture({
    assets: githubAssets,
    downloadFile: async (url, targetPath, _progress, options) => {
      calls.download.push({ url, targetPath, options });
    }
  });
  manager.rankCandidates = async (candidates, options) => {
    assert.equal(options.expectedSize, githubAssets[0].size);
    assert.ok(options.signal instanceof AbortSignal);
    selected = { ...candidates[2], minSpeedBytesPerSecond: 20000 };
    return [selected, ...candidates.filter((candidate) => candidate !== candidates[2])];
  };
  assert.equal((await manager.check()).status, 'downloaded');
  assert.equal(calls.download.length, 1);
  assert.equal(calls.download[0].url, selected.url);
  assert.equal(calls.download[0].options.minSpeedBytesPerSecond, 20000);
  assert.equal(calls.download[0].options.expectedSize, githubAssets[0].size);
  assert.equal(calls.download[0].options.sha256, fixtureHash);
});

test('network source changes share completed ranges for exactly one update attempt', async () => {
  let previousState;
  let attempts = 0;
  const { manager } = fixture({ assets: githubAssets,
    downloadFile: async (_url, _target, _progress, { resumeState }) => {
      if (attempts++ === 0) {
        previousState = resumeState;
        resumeState.marker = 'completed first range';
        throw Object.assign(new Error('slow'), { code: 'SLOW_SOURCE' });
      }
      assert.equal(resumeState, previousState);
      assert.equal(resumeState.marker, 'completed first range');
    }
  });
  assert.equal((await manager.check()).status, 'downloaded');
  assert.equal(attempts, 2);
});

test('bad mirror bytes clear completed ranges before retrying the next source', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-update-mirror-integrity-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const valid = Buffer.from('valid update');
  const invalid = Buffer.from('wrong update');
  const asset = { ...githubAssets[0], size: valid.length,
    digest: `sha256:${crypto.createHash('sha256').update(valid).digest('hex')}` };
  let attempts = 0;
  let poisonedState;
  const { manager } = fixture({ assets: [asset],
    downloadFile: async (_url, target, _progress, { resumeState }) => {
      if (attempts++ === 0) {
        poisonedState = resumeState;
        resumeState.marker = 'bad completed range';
        await fs.writeFile(target, invalid);
      } else {
        assert.notEqual(resumeState, poisonedState);
        assert.equal(resumeState.marker, undefined);
        await assert.rejects(fs.stat(target), { code: 'ENOENT' });
        await fs.writeFile(target, valid);
      }
    }
  });
  manager.fileSystem = fs;
  manager.env = { PORTABLE_EXECUTABLE_DIR: directory };
  manager.hashFile = async (file) => crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
  assert.equal((await manager.check()).status, 'downloaded');
  assert.equal(attempts, 2);
  assert.deepEqual(await fs.readFile(manager.updateFilePath), valid);
});

test('local storage failures stop immediately without trying more download sources', async () => {
  for (const code of ['ENOSPC', 'EACCES', 'EIO']) {
    let attempts = 0;
    const { manager } = fixture({ assets: githubAssets,
      downloadFile: async () => { attempts += 1; throw Object.assign(new Error('storage failed'), { code }); }
    });
    const state = await manager.check();
    assert.equal(state.status, 'error');
    assert.equal(state.errorCode, code);
    assert.equal(attempts, 1);
  }
});

test('download storage checks reserve Linux backup copies and the macOS baseline/extraction peak', async () => {
  for (const [platform, assets, expectedReserve, expectedCheck, arch = 'x64'] of [
    ['win32', githubAssets, 0, 1024],
    ['linux', [{ ...releaseAssets[3] }], 2048, 3072],
    ['darwin', [{ ...releaseAssets[5] }], 3072, 4096, 'arm64']
  ]) {
    const target = platform === 'linux' ? path.resolve('reserved.AppImage')
      : platform === 'darwin' ? path.resolve('Reserved.app') : path.resolve('reserved.exe');
    const { manager } = fixture({ platform, arch, assets, downloadFile: async (_url, targetPath) => targetPath });
    manager.installationTarget = target;
    manager.fileSystem.stat = async (filePath) => ({ size: filePath === target ? 2048 : 1024 });
    assert.equal(await manager.additionalInstallReserve(1024), expectedReserve);
    const checked = [];
    const original = manager.assertEnoughStorage.bind(manager);
    manager.assertEnoughStorage = async (directory, size) => { checked.push(Number(size)); return original(directory, size); };
    assert.equal((await manager.check()).status, 'downloaded');
    assert.equal(checked[0], expectedCheck);
  }
});

test('a healthy mirror retries from scratch when inherited ranges fail verification', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-update-mixed-ranges-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const valid = Buffer.from('valid update');
  const asset = { ...githubAssets[0], size: valid.length,
    digest: `sha256:${crypto.createHash('sha256').update(valid).digest('hex')}` };
  const attempted = [];
  const { manager } = fixture({ assets: [asset],
    downloadFile: async (url, target, _progress, { resumeState }) => {
      attempted.push(url);
      if (attempted.length === 1) {
        resumeState.completed = new Set([0]);
        throw new Error('first source disconnected after writing a corrupt range');
      }
      await fs.writeFile(target, resumeState.completed?.size ? 'wrong update' : valid);
    }
  });
  manager.fileSystem = fs;
  manager.env = { PORTABLE_EXECUTABLE_DIR: directory };
  manager.hashFile = async (file) => crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
  assert.equal((await manager.check()).status, 'downloaded');
  assert.equal(attempted.length, 3);
  assert.equal(attempted[1], attempted[2]);
  assert.deepEqual(await fs.readFile(manager.updateFilePath), valid);
});

test('missing trusted checksums stop before probing or downloading an update', async () => {
  const { manager, calls } = fixture({ assets: githubAssets.map(({ digest: _digest, ...asset }) => asset) });
  manager.rankCandidates = async () => { throw new Error('must not probe'); };
  assert.match((await manager.check()).message, /缺少 SHA-256/);
  assert.equal(calls.download.length, 0);
});

test('仅提示策略下发现新版本但不自动下载', async () => {
  const { manager, calls } = fixture();
  const state = await manager.check({ autoDownload: false });
  assert.equal(state.status, 'available');
  assert.equal(state.availableVersion, '9.9.9');
  assert.equal(calls.download.length, 0);
  assert.equal(calls.updateReady.length, 0);
  assert.equal(calls.updateAvailable.length, 1);
});

test('update selection ignores checksums and refuses another architecture', () => {
  const binary = releaseAssets[0];
  const checksum = { ...binary, name: `${binary.name}.sha256` };
  assert.equal(pickAsset([checksum, binary], 'win32', 'x64'), binary);
  assert.equal(pickAsset([binary], 'win32', 'arm64'), null);
});

test('missing or mismatched SHA-256 never makes an update installable', async () => {
  const { manager: missing } = fixture({
    assets: releaseAssets.map(({ digest: _digest, ...asset }) => asset)
  });
  assert.match((await missing.check()).message, /缺少 SHA-256/);
  await assert.rejects(missing.install(), /尚未下载完成/);

  const { manager, calls } = fixture();
  manager.hashFile = async () => 'b'.repeat(64);
  const state = await manager.check();
  assert.equal(state.status, 'error');
  assert.match(state.message, /SHA-256 不匹配/);
  assert.equal(calls.updateReady.length, 0);
  await assert.rejects(manager.install(), /尚未下载完成/);
});

test('sidecar SHA-256 is used when release metadata has no digest', async () => {
  const binary = { ...releaseAssets[0], digest: null };
  const sidecar = { name: `${binary.name}.sha256`, browser_download_url: 'https://example.com/checksum' };
  const { manager } = fixture({
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => ({ tag_name: 'v9.9.9', assets: [sidecar, binary] }),
      text: async () => {
        assert.equal(url, sidecar.browser_download_url);
        return `${fixtureHash}  ${binary.name}\n`;
      }
    })
  });
  assert.equal((await manager.check()).status, 'downloaded');
});

test('real file verification accepts valid bytes and removes a tampered update', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-update-integrity-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const expected = Buffer.from('valid update bytes');
  const binary = {
    name: 'Launcher-v9.9.9-Windows-x64.exe',
    browser_download_url: 'https://fixture.public.blob.vercel-storage.com/releases/v9.9.9/update.exe',
    github_download_url: 'https://github.com/leiming2333/The-Melody-of-Oblivion-Remake/releases/download/v9.9.9/update.exe',
    size: expected.length,
    digest: `sha256:${crypto.createHash('sha256').update(expected).digest('hex')}`
  };
  let bytes = Buffer.from('wrong update bytes');
  let ready = 0;
  const manager = new UpdateManager({
    app: { isPackaged: true, getVersion: () => '1.0.0' },
    trustedKeys: [],
    platform: 'win32',
    arch: 'x64',
    env: { PORTABLE_EXECUTABLE_DIR: directory },
    fetchImpl: async () => ({ ok: true, json: async () => ({ tag_name: 'v9.9.9', assets: [binary] }) }),
    downloadFile: async (_url, filePath) => fs.writeFile(filePath, bytes),
    onUpdateReady: () => { ready += 1; }
  });
  assert.equal(bytes.length, expected.length);
  assert.match((await manager.check()).message, /SHA-256 不匹配/);
  assert.deepEqual(await fs.readdir(directory), []);
  assert.equal(ready, 0);

  bytes = expected;
  assert.equal((await manager.check()).status, 'downloaded');
  assert.deepEqual(await fs.readFile(manager.updateFilePath), expected);
  assert.deepEqual(await fs.readdir(directory), [binary.name]);
  assert.equal(ready, 1);
});

async function updateDownloadServer(t, handler) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-update-stream-'));
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { url: `http://127.0.0.1:${server.address().port}`, target: path.join(directory, 'update.part') };
}

test('real update downloads select a responding source, assemble ranges and verify before ready', async (t) => {
  const bytes = Buffer.alloc(4 * 1024 * 1024, 37);
  const requested = [];
  const { url, target } = await updateDownloadServer(t, (request, response) => {
    requested.push(request.url);
    if (request.url === '/unavailable') { response.writeHead(503); response.end(); return; }
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range || '');
    assert.ok(range);
    const start = Number(range[1]);
    const end = Number(range[2]);
    response.writeHead(206, {
      'content-range': `bytes ${start}-${end}/${bytes.length}`,
      'content-length': end - start + 1
    });
    response.end(bytes.subarray(start, end + 1));
  });
  const asset = { ...githubAssets[0], size: bytes.length,
    digest: `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}` };
  const { manager, calls } = fixture({ assets: [asset], downloadFile: downloadToFile });
  manager.fileSystem = fs;
  manager.env = { PORTABLE_EXECUTABLE_DIR: path.dirname(target) };
  manager.hashFile = async (file) => crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
  manager.downloadCandidates = () => [
    { url: `${url}/unavailable`, enforceMinSpeed: true },
    { url: `${url}/healthy`, enforceMinSpeed: true },
    { url: `${url}/unavailable`, enforceMinSpeed: false }
  ];
  assert.equal((await manager.check()).status, 'downloaded');
  assert.equal(requested.filter((pathname) => pathname === '/unavailable').length, 1);
  assert.equal(requested.filter((pathname) => pathname === '/healthy').length, 6);
  assert.equal(calls.updateReady.length, 1);
  assert.deepEqual(await fs.readFile(manager.updateFilePath), bytes);
});

test('an active update stream can outlast its connection timeout', async (t) => {
  const { url, target } = await updateDownloadServer(t, (_request, response) => {
    response.writeHead(200, { 'content-length': 5 });
    response.write('a');
    let count = 1;
    const timer = setInterval(() => {
      response.write('a');
      if (++count === 5) {
        clearInterval(timer);
        response.end();
      }
    }, 600);
    response.on('close', () => clearInterval(timer));
  });
  await downloadToFile(url, target, undefined, {
    // Keep the body slower than the connection deadline, allowing enough time
    // for a cold native fetch connection on the slower macOS Intel runner.
    enforceMinSpeed: false, connectTimeoutMs: 2000, stallTimeoutMs: 5000
  });
  assert.equal(await fs.readFile(target, 'utf8'), 'aaaaa');
});

test('update downloads still abort a missing response or stalled body', async (t) => {
  const { url, target } = await updateDownloadServer(t, (request, response) => {
    if (request.url === '/stall') {
      response.writeHead(200, { 'content-length': 5 });
      response.write('a');
    }
  });
  await assert.rejects(downloadToFile(`${url}/connect`, target, undefined, {
    enforceMinSpeed: false, connectTimeoutMs: 100, stallTimeoutMs: 200
  }), { code: 'CONNECT_TIMEOUT' });
  await assert.rejects(downloadToFile(`${url}/stall`, target, undefined, {
    enforceMinSpeed: false, connectTimeoutMs: 1000, stallTimeoutMs: 100
  }), { code: 'STALL_SOURCE' });
});
