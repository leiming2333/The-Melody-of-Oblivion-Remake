const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

// QEMU user mode reports process.arch 'arm' for an armv7l package. The release
// manifest keeps the target architecture so reports stay comparable.
const runtimeArch = (arch) => arch === 'armv7l' ? 'arm' : arch;
const manifestArch = (arch) => arch === 'arm' ? 'armv7l' : arch;
const ARCHITECTURES = ['x64', 'ia32', 'arm64', 'arm', 'armv7l'];
const PROTECTED_LINUX_BACKENDS = new Set(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']);

function hasAcceptedSafeStorage(result) {
  const report = result?.safeStorage;
  if (!report || typeof report !== 'object' || report.available !== true || report.roundTrip !== true) return false;
  if (result.platform === 'linux') return PROTECTED_LINUX_BACKENDS.has(report.backend);
  return result.platform === 'win32' || result.platform === 'darwin';
}

// A timed-out launcher must not outlive its check. Electron ignores SIGTERM while
// it shuts down, and a surviving child keeps the inherited stdout pipe open, so
// the CI step then hangs until the job timeout instead of failing in two minutes.
function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGKILL');
}

async function verify(binary, args = [], {
  timeoutMs = 120000, requirePackaged = true, expectedArch = process.arch, expectedVersion,
  reportPath, artifactPath, emulatedBy = null, requireSafeStorage = requirePackaged
} = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-package-smoke-'));
  const resultFile = path.join(directory, 'result.json');
  const logFile = path.join(directory, 'smoke-output.log');
  const env = { ...process.env, MELODY_SMOKE_RESULT: resultFile };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(path.resolve(binary), [...args, '--smoke-test'], { env, stdio: 'inherit', windowsHide: true });
      // Keep the launcher's own output next to the report so a silent failure
      // still explains itself after the smoke directory is cleaned up. The child
      // still inherits stdio, so console output stays visible in CI logs.
      const captured = [];
      const capture = chunk => captured.push(chunk);
      child.stdout?.on('data', capture);
      child.stderr?.on('data', capture);
      const tail = () => Buffer.concat(captured).toString('utf8').trim().slice(-2000);
      const timer = setTimeout(() => {
        stopChild(child);
        const output = tail();
        reject(new Error(`Packaged application smoke timed out${output ? ` after: ${output}` : ''}`));
      }, timeoutMs);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        void fs.writeFile(logFile, Buffer.concat(captured)).catch(() => {});
        if (code === 0) resolve();
        else {
          const output = tail();
          reject(new Error(`Packaged application failed: code=${code}, signal=${signal}${output ? `: ${output}` : ''}`));
        }
      });
    });
    const result = JSON.parse(await fs.readFile(resultFile, 'utf8'));
    if (!result.ok || result.startupReady !== true || (requirePackaged && !result.packaged) || result.platform !== process.platform
      || result.arch !== runtimeArch(expectedArch)
      || (expectedVersion && result.version !== expectedVersion)) {
      throw new Error('Smoke report does not match the expected packaged application');
    }
    if (requireSafeStorage && !hasAcceptedSafeStorage(result)) {
      throw new Error('Smoke report does not prove a protected OS safeStorage backend round-trip');
    }
    result.reportedArch = result.arch;
    result.arch = manifestArch(result.arch);
    result.native = !emulatedBy;
    result.verification = emulatedBy ? 'emulated' : 'native';
    if (emulatedBy) result.emulatedBy = emulatedBy;
    if (artifactPath) {
      const { hashFile } = require('./release-assets.cjs');
      result.artifactSha256 = await hashFile(artifactPath);
      result.artifact = path.basename(artifactPath);
    }
    if (reportPath) {
      await fs.mkdir(path.dirname(path.resolve(reportPath)), { recursive: true });
      await fs.writeFile(reportPath, `${JSON.stringify(result, null, 2)}\n`);
    }
    console.log(JSON.stringify(result));
    return result;
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

if (require.main === module) {
  const cliArgs = process.argv.slice(2);
  const options = {};
  while (cliArgs[0]?.startsWith('--')) {
    const flag = cliArgs.shift();
    const key = { '--expected-arch': 'expectedArch', '--expected-version': 'expectedVersion', '--report': 'reportPath',
      '--artifact': 'artifactPath', '--emulated': 'emulatedBy' }[flag];
    if (!key || !cliArgs[0] || cliArgs[0].startsWith('--')) {
      console.error(`Invalid verification option: ${flag}`);
      process.exitCode = 1;
      break;
    }
    options[key] = cliArgs.shift();
  }
  const [binary, ...args] = cliArgs;
  if (process.exitCode || !binary || (options.expectedArch && !ARCHITECTURES.includes(options.expectedArch))) {
    console.error('Usage: node scripts/verify-packaged.cjs [--expected-arch <arch>] [--expected-version <version>] [--report <json>] [--artifact <package>] [--emulated <mechanism>] <executable> [arguments]');
    process.exitCode = 1;
  } else verify(binary, args, options).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { verify, runtimeArch, manifestArch, hasAcceptedSafeStorage };
