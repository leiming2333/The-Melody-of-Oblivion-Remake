const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { UpdateManager } = require('../src/main/updater/update-manager');

const MiB = 1024 * 1024;
const content = Buffer.alloc(5 * MiB, 0x5a);
const digest = crypto.createHash('sha256').update(content).digest('hex');
const assetName = 'The-Melody-of-Oblivion-Remake-Linux-x64.AppImage';

function managerOptions({ root, target, url, version = '1.0.0' }) {
  const asset = { name: assetName, browser_download_url: url, size: content.length, digest: `sha256:${digest}` };
  return {
    app: { isPackaged: true, getVersion: () => version,
      getPath: (name) => name === 'userData' ? path.join(root, 'userData') : path.join(root, name),
      quit() {}, relaunch() {} },
    platform: 'linux', arch: 'x64', installationTarget: target, env: { APPIMAGE: target },
    trustedKeys: [], rankCandidates: null,
    fetchImpl: async () => Response.json({ tag_name: 'v2.0.0', assets: [asset], html_url: 'https://github.com/leiming2333/The-Melody-of-Oblivion-Remake/releases/tag/v2.0.0' })
  };
}

test('an interrupted full-package update resumes completed ranges after the process is killed', { timeout: 30000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-update-resume-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const targetDir = path.join(root, 'games');
  const target = path.join(targetDir, 'Launcher.AppImage');
  await fs.mkdir(targetDir, { recursive: true });
  await fs.writeFile(target, 'old launcher');
  const requests = [];
  let serveAll = false;
  const stalled = new Set();
  const server = http.createServer((request, response) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '');
    if (!range) {
      response.writeHead(200, { 'Content-Length': String(content.length) });
      response.end(content);
      return;
    }
    const start = Number(range[1]);
    const end = Number(range[2]);
    const chunk = content.subarray(start, end + 1);
    requests.push({ range: request.headers.range, complete: serveAll || end === 0 || start === 0 });
    response.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${content.length}`,
      'Content-Length': String(chunk.length)
    });
    if (serveAll || end === 0 || start === 0) response.end(chunk);
    else {
      response.flushHeaders();
      stalled.add(response);
      response.once('close', () => stalled.delete(response));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/update.AppImage`;
  t.after(() => new Promise((resolve) => { for (const response of stalled) response.destroy(); server.close(resolve); server.closeAllConnections?.(); }));

  const runner = path.join(root, 'interrupted-update.cjs');
  await fs.writeFile(runner, [
    `const { UpdateManager } = require(${JSON.stringify(path.resolve(__dirname, '../src/main/updater/update-manager.js'))});`,
    `const root = ${JSON.stringify(root)}; const target = ${JSON.stringify(target)};`,
    `const asset = { name: ${JSON.stringify(assetName)}, browser_download_url: ${JSON.stringify(url)}, size: ${content.length}, digest: 'sha256:${digest}' };`,
    `const manager = new UpdateManager({ app: { isPackaged: true, getVersion: () => '1.0.0',`,
    `  getPath: (name) => name === 'userData' ? require('node:path').join(root, 'userData') : require('node:path').join(root, name),`,
    `  quit() {}, relaunch() {} }, platform: 'linux', arch: 'x64', installationTarget: target, env: { APPIMAGE: target },`,
    `  trustedKeys: [], rankCandidates: null, fetchImpl: async () => Response.json({ tag_name: 'v2.0.0', assets: [asset] }) });`,
    'manager.check({ autoDownload: true }).then(state => console.log(JSON.stringify({ status: state.status, errorCode: state.errorCode })), error => { console.error(error); process.exitCode = 2; });'
  ].join('\n'));
  const child = spawn(process.execPath, [runner], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const sessionsDir = path.join(root, 'userData', 'updates');
  let sessionPath;
  let session;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const names = await fs.readdir(sessionsDir).catch(() => []);
    const name = names.find((entry) => entry.startsWith('download-session-') && entry.endsWith('.json'));
    if (name) {
      sessionPath = path.join(sessionsDir, name);
      try {
        const candidate = JSON.parse(await fs.readFile(sessionPath, 'utf8'));
        if (candidate.completed?.includes(0)) { session = candidate; break; }
      } catch { /* Writer may be renaming the atomic snapshot. */ }
    }
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(session, `resume session with a completed range was not persisted: ${stderr}`);
  assert.equal(session.platform, 'linux');
  assert.equal(session.arch, 'x64');
  assert.equal(session.tag, 'v2.0.0');
  assert.equal(session.assetName, assetName);
  assert.equal(session.sha256, digest);
  assert.equal(session.size, content.length);
  assert.deepEqual(session.completed, [0]);
  assert.equal((await fs.stat(`${session.targetPath}.part`)).size, content.length);
  child.kill('SIGKILL');
  const firstExit = await exited;
  assert.equal(firstExit.signal, 'SIGKILL');
  assert.ok((await fs.stat(target)).size > 0, 'the previous installed launcher is untouched');

  const firstRanges = requests.map((entry) => entry.range);
  assert.ok(firstRanges.includes('bytes=0-0'), 'range support was probed');
  const requestsBeforeRestart = requests.length;
  serveAll = true;
  for (const response of [...stalled]) response.destroy();
  const manager = new UpdateManager(managerOptions({ root, target, url }));
  const state = await manager.check({ autoDownload: true });
  assert.equal(state.status, 'downloaded', state.message);
  assert.equal(state.progress, 100);
  assert.deepEqual(await fs.readFile(manager.updateFilePath), content);
  const resumedRanges = requests.slice(requestsBeforeRestart).map((entry) => entry.range);
  assert.ok(resumedRanges.includes('bytes=0-0'), 'the restarted process probes range support again');
  assert.equal(resumedRanges.some((range) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    return match && Number(match[1]) === 0 && Number(match[2]) > 0;
  }), false, 'the already completed first segment is not downloaded again');
  assert.ok(resumedRanges.some((range) => !/^bytes=0-0$/.test(range)), 'the remaining ranges are fetched');
  assert.equal((await fs.readdir(sessionsDir)).some((name) => name.startsWith('download-session-')), false);
  assert.equal(manager.transaction.phase, 'prepared');
  assert.equal(manager.transaction.sha256, digest);
});
