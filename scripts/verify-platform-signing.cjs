'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

async function defaultRunCommand(command, args, options = {}) {
  const { stdout, stderr } = await execFileAsync(command, args, {
    windowsHide: true, maxBuffer: 32 * 1024 * 1024, ...options
  });
  return { stdout, stderr, exitCode: 0 };
}

function normalizeCommandResult(result) {
  if (typeof result === 'string' || Buffer.isBuffer(result)) return { exitCode: 0, output: String(result) };
  if (result == null) return { exitCode: 0, output: '' };
  const rawCode = result.exitCode ?? result.code ?? result.status ?? 0;
  const parsedCode = typeof rawCode === 'number' ? rawCode : Number(rawCode);
  const output = [result.stdout, result.stderr]
    .filter(part => part != null && part !== '')
    .map(String)
    .join('\n');
  return { exitCode: Number.isFinite(parsedCode) ? parsedCode : 1, output };
}

async function runCommandChecked(runCommand, command, args, artifact, label) {
  let result;
  try {
    result = await runCommand(command, args);
  } catch (error) {
    throw new Error(`${label} failed for ${artifact}: ${error.message}`);
  }
  const { exitCode, output } = normalizeCommandResult(result);
  if (exitCode !== 0) {
    const detail = output.trim().split(/\r?\n/).slice(-5).join(' ');
    throw new Error(`${label} failed for ${artifact} (exit ${exitCode})${detail ? `: ${detail}` : ''}`);
  }
  return output;
}

async function assertArtifactsExist(fileSystem, artifactPaths) {
  if (!fileSystem) return;
  for (const artifact of artifactPaths) {
    try {
      if (typeof fileSystem.stat === 'function') {
        const stat = await fileSystem.stat(artifact);
        if (stat && typeof stat.isFile === 'function' && typeof stat.isDirectory === 'function'
          && !stat.isFile() && !stat.isDirectory()) {
          throw new Error('not a regular file or bundle');
        }
      } else if (typeof fileSystem.access === 'function') {
        await fileSystem.access(artifact);
      } else if (typeof fileSystem.existsSync === 'function') {
        if (!fileSystem.existsSync(artifact)) throw new Error('ENOENT');
      } else {
        throw new Error('unsupported fileSystem implementation');
      }
    } catch (error) {
      throw new Error(`Signature verification artifact is missing or unreadable: ${artifact} (${error.message})`);
    }
  }
}

function normalizeThumbprint(value) {
  return String(value ?? '').replace(/[\s:]/g, '').toUpperCase();
}

function powershellLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function buildAuthenticodeScript(artifact) {
  const literal = powershellLiteral(artifact);
  return [
    "$ErrorActionPreference = 'Stop'",
    `$sig = Get-AuthenticodeSignature -LiteralPath ${literal}`,
    '$thumbprint = $null',
    '$subject = $null',
    'if ($sig.SignerCertificate) { $thumbprint = [string]$sig.SignerCertificate.Thumbprint; $subject = [string]$sig.SignerCertificate.Subject }',
    `[pscustomobject]@{ Path = ${literal}; Status = [string]$sig.Status; StatusMessage = [string]$sig.StatusMessage; SignerThumbprint = $thumbprint; SignerSubject = $subject } | ConvertTo-Json -Compress`
  ].join('; ');
}

function parseAuthenticodeOutput(output, artifact) {
  const trimmed = output.replace(/^\uFEFF/, '').trim();
  if (!trimmed) throw new Error(`PowerShell returned no Authenticode result for ${artifact}`);
  let parsed;
  const objectStart = trimmed.indexOf('{');
  const arrayStart = trimmed.indexOf('[');
  const start = [objectStart, arrayStart].filter(index => index >= 0).sort((a, b) => a - b)[0];
  if (start === undefined) throw new Error(`PowerShell returned invalid Authenticode JSON for ${artifact}`);
  try {
    parsed = JSON.parse(trimmed.slice(start));
  } catch (error) {
    throw new Error(`PowerShell returned invalid Authenticode JSON for ${artifact}: ${error.message}`);
  }
  const candidates = Array.isArray(parsed) ? parsed : [parsed];
  const match = candidates.find(item => String(item?.Path ?? item?.path ?? '') === artifact);
  const result = match ?? candidates[0];
  if (!result || typeof result !== 'object') throw new Error(`PowerShell returned no Authenticode entry for ${artifact}`);
  return result;
}

async function verifyWindowsSignature({ artifactPaths, env, runCommand, expected }) {
  const checks = [];
  const expectedThumbprintRaw = expected?.signerThumbprint ?? expected?.thumbprint ?? env.MELODY_WINDOWS_SIGNER_THUMBPRINT;
  const expectedThumbprint = typeof expectedThumbprintRaw === 'string' && expectedThumbprintRaw.trim()
    ? normalizeThumbprint(expectedThumbprintRaw) : null;
  for (const artifact of artifactPaths) {
    const script = buildAuthenticodeScript(artifact);
    const output = await runCommandChecked(
      runCommand, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      artifact, 'Authenticode signature check'
    );
    const result = parseAuthenticodeOutput(output, artifact);
    const status = String(result.Status ?? result.status ?? '');
    const message = String(result.StatusMessage ?? result.statusMessage ?? '');
    if (status !== 'Valid') {
      throw new Error(`Authenticode signature is not valid for ${artifact}: ${status || 'unknown'}${message ? ` (${message})` : ''}`);
    }
    const thumbprint = result.SignerThumbprint ?? result.signerThumbprint ?? result.Thumbprint ?? result.thumbprint ?? null;
    if (expectedThumbprint) {
      const actualThumbprint = normalizeThumbprint(thumbprint);
      if (!actualThumbprint || actualThumbprint !== expectedThumbprint) {
        throw new Error(`Authenticode signer thumbprint mismatch for ${artifact}: expected ${expectedThumbprint}, received ${actualThumbprint || 'none'}`);
      }
    }
    checks.push({ name: 'authenticode', ok: true, artifact, status });
    if (expectedThumbprint) {
      checks.push({ name: 'authenticode-thumbprint', ok: true, artifact, signerThumbprint: normalizeThumbprint(thumbprint) });
    }
  }
  return checks;
}

async function verifyDarwinSignature({ artifactPaths, env, runCommand, expected }) {
  const checks = [];
  const expectedTeamIdRaw = expected?.teamId ?? expected?.appleTeamId ?? env.APPLE_TEAM_ID;
  const expectedTeamId = typeof expectedTeamIdRaw === 'string' ? expectedTeamIdRaw.trim() : '';
  if (!expectedTeamId) throw new Error('APPLE_TEAM_ID is required to verify the macOS code signature TeamIdentifier');
  for (const artifact of artifactPaths) {
    await runCommandChecked(runCommand, 'codesign', ['--verify', '--deep', '--strict', '--verbose=2', artifact],
      artifact, 'codesign verification');
    checks.push({ name: 'codesign-verify', ok: true, artifact });
    const details = await runCommandChecked(runCommand, 'codesign', ['-dv', '--verbose=4', artifact],
      artifact, 'codesign identity check');
    const match = /^TeamIdentifier=(.+)$/m.exec(details);
    const teamId = match ? match[1].trim() : '';
    if (!teamId || teamId === 'not set') throw new Error(`codesign did not report a TeamIdentifier for ${artifact}`);
    if (teamId !== expectedTeamId) {
      throw new Error(`codesign TeamIdentifier mismatch for ${artifact}: expected ${expectedTeamId}, received ${teamId}`);
    }
    checks.push({ name: 'codesign-team-identifier', ok: true, artifact, teamId });
    await runCommandChecked(runCommand, 'spctl', ['--assess', '--type', 'execute', '--verbose', artifact],
      artifact, 'spctl assessment');
    checks.push({ name: 'spctl-assess', ok: true, artifact });
    await runCommandChecked(runCommand, 'xcrun', ['stapler', 'validate', artifact],
      artifact, 'notarization ticket validation');
    checks.push({ name: 'stapler-validate', ok: true, artifact });
  }
  return checks;
}

async function verifyPlatformSignature({
  platform = process.platform,
  artifactPaths = [],
  env = process.env,
  runCommand = defaultRunCommand,
  fileSystem,
  expected = {}
} = {}) {
  if (platform === 'linux') {
    return { required: false, verified: false, skipped: true, platform, checks: [],
      reason: 'Platform code signing verification is not applicable on Linux' };
  }
  if (platform !== 'win32' && platform !== 'darwin') {
    throw new Error(`Unsupported platform for code signing verification: ${platform}`);
  }
  if (!Array.isArray(artifactPaths) || artifactPaths.length === 0) {
    throw new Error(`At least one artifact is required to verify ${platform} code signing`);
  }
  const artifacts = artifactPaths.map(artifact => String(artifact));
  await assertArtifactsExist(fileSystem, artifacts);
  const context = { artifactPaths: artifacts, env, runCommand, expected };
  const checks = platform === 'win32'
    ? await verifyWindowsSignature(context)
    : await verifyDarwinSignature(context);
  return { required: true, verified: true, platform, checks };
}

module.exports = { verifyPlatformSignature, defaultRunCommand };
