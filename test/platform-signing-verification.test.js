const test = require('node:test');
const assert = require('node:assert/strict');
const { platformSigningArguments, sanitizeSigningEnvironment } = require('../scripts/platform-signing.cjs');
const { verifyPlatformSignature } = require('../scripts/verify-platform-signing.cjs');
const { createPlatformSignatureReport, requiresPlatformSignatureVerification } = require('../scripts/build.cjs');

const required = { MELODY_REQUIRE_CODE_SIGNING: 'true' };

test('required Windows signing needs certificate and password or WIN_CSC fallback', () => {
  assert.throws(() => platformSigningArguments('win32', { ...required, CSC_LINK: 'certificate.pfx' }), /CSC_KEY_PASSWORD/);
  assert.throws(() => platformSigningArguments('win32', { ...required, CSC_KEY_PASSWORD: 'password' }), /CSC_LINK/);
  assert.throws(() => platformSigningArguments('win32', {
    ...required, CSC_LINK: ' \t', CSC_KEY_PASSWORD: 'password'
  }), /CSC_LINK/);
  assert.throws(() => platformSigningArguments('win32', {
    ...required, CSC_LINK: 'certificate.pfx', CSC_KEY_PASSWORD: '\n'
  }), /CSC_KEY_PASSWORD/);
  assert.deepEqual(platformSigningArguments('win32', {
    ...required, CSC_LINK: 'certificate.pfx', CSC_KEY_PASSWORD: 'password'
  }), ['--config.forceCodeSigning=true']);
  assert.deepEqual(platformSigningArguments('win32', {
    ...required, WIN_CSC_LINK: 'windows-certificate.pfx', WIN_CSC_KEY_PASSWORD: 'windows-password'
  }), ['--config.forceCodeSigning=true']);
  assert.deepEqual(platformSigningArguments('win32', {
    ...required, CSC_LINK: ' \n', WIN_CSC_LINK: 'windows-certificate.pfx',
    CSC_KEY_PASSWORD: ' ', WIN_CSC_KEY_PASSWORD: 'windows-password'
  }), ['--config.forceCodeSigning=true']);
});

test('required macOS signing accepts either Apple ID or API key notarization credentials', () => {
  const base = { ...required, CSC_LINK: 'developer-id.p12', CSC_KEY_PASSWORD: 'certificate-password' };
  const appleId = { ...base, APPLE_ID: 'developer@example.test',
    APPLE_APP_SPECIFIC_PASSWORD: 'app-password', APPLE_TEAM_ID: 'TEAM123' };
  assert.deepEqual(platformSigningArguments('darwin', appleId), ['--config.forceCodeSigning=true']);
  const apiKey = { ...base, APPLE_API_KEY: '/secure/AuthKey.p8',
    APPLE_API_KEY_ID: 'KEY123', APPLE_API_ISSUER: 'ISSUER123' };
  assert.deepEqual(platformSigningArguments('darwin', apiKey), ['--config.forceCodeSigning=true']);
  assert.throws(() => platformSigningArguments('darwin', { ...base, APPLE_ID: 'developer@example.test' }),
    /notarization credentials.*APPLE_API_KEY/);
  assert.throws(() => platformSigningArguments('darwin', {
    ...appleId, APPLE_ID: ' \n'
  }), /notarization credentials/);
  assert.throws(() => platformSigningArguments('darwin', {
    ...apiKey, APPLE_API_ISSUER: '  '
  }), /notarization credentials/);
  assert.throws(() => platformSigningArguments('darwin', {
    ...appleId, CSC_KEY_PASSWORD: ' \t'
  }), /CSC_KEY_PASSWORD/);
  assert.throws(() => platformSigningArguments('darwin', {
    ...appleId, CSC_LINK: ''
  }), /CSC_LINK/);
});

test('sanitizeSigningEnvironment removes blank APPLE_API and MAC_CSC values while preserving configured bytes', () => {
  const environment = Object.freeze({
    CSC_LINK: '', CSC_KEY_PASSWORD: ' \t', WIN_CSC_LINK: '\n', WIN_CSC_KEY_PASSWORD: '\r\n ',
    MAC_CSC_LINK: '  \n', MAC_CSC_KEY_PASSWORD: '\t',
    APPLE_API_KEY: ' ', APPLE_API_KEY_ID: '\n', APPLE_API_ISSUER: '\r\n ',
    APPLE_ID: ' developer@example.test ', APPLE_APP_SPECIFIC_PASSWORD: ' password ',
    APPLE_TEAM_ID: ' TEAM123 ', APPLE_API_KEY_CONFIGURED: ' key.p8 ',
    MELODY_REQUIRE_CODE_SIGNING: 'true', OTHER_SETTING: ''
  });
  const cleaned = sanitizeSigningEnvironment(environment);
  assert.deepEqual(cleaned, {
    APPLE_ID: ' developer@example.test ', APPLE_APP_SPECIFIC_PASSWORD: ' password ',
    APPLE_TEAM_ID: ' TEAM123 ', APPLE_API_KEY_CONFIGURED: ' key.p8 ',
    MELODY_REQUIRE_CODE_SIGNING: 'true', OTHER_SETTING: ''
  });
  assert.equal(environment.MAC_CSC_LINK, '  \n');
});

test('Linux signature verification reports skipped without invoking commands', async () => {
  let called = false;
  const report = await verifyPlatformSignature({
    platform: 'linux', artifactPaths: ['launcher.AppImage'],
    runCommand: async () => { called = true; return ''; }
  });
  assert.equal(called, false);
  assert.equal(report.skipped, true);
  assert.equal(report.required, false);
  assert.equal(report.verified, false);
  assert.equal(report.platform, 'linux');
  assert.deepEqual(report.checks, []);
});

test('Windows signature verification accepts valid PowerShell Authenticode JSON and matching thumbprint', async () => {
  const calls = [];
  const report = await verifyPlatformSignature({
    platform: 'win32',
    artifactPaths: ['release/build/windows-x64/launcher.exe'],
    env: { MELODY_WINDOWS_SIGNER_THUMBPRINT: 'aa bb cc dd ee ff 00 11 22 33 44 55 66 77 88 99 aa bb cc dd' },
    runCommand: async (command, args) => {
      calls.push({ command, args });
      return {
        stdout: JSON.stringify({
          Path: 'release/build/windows-x64/launcher.exe',
          Status: 'Valid',
          StatusMessage: 'Signature verified.',
          SignerThumbprint: 'AABBCCDDEEFF00112233445566778899AABBCCDD',
          SignerSubject: 'CN=Example Publisher'
        }),
        stderr: ''
      };
    }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'powershell.exe');
  assert.match(calls[0].args.join(' '), /Get-AuthenticodeSignature/);
  assert.equal(report.required, true);
  assert.equal(report.verified, true);
  assert.equal(report.platform, 'win32');
  assert.equal(report.checks.length, 2);
  assert.equal(report.checks[0].name, 'authenticode');
  assert.equal(report.checks[0].status, 'Valid');
  assert.equal(report.checks[1].name, 'authenticode-thumbprint');
});

test('Windows signature verification rejects invalid status and thumbprint mismatch', async () => {
  await assert.rejects(verifyPlatformSignature({
    platform: 'win32',
    artifactPaths: ['launcher.exe'],
    env: {},
    runCommand: async () => JSON.stringify({ Path: 'launcher.exe', Status: 'NotSigned', StatusMessage: 'The file is not digitally signed.' })
  }), /not valid.*NotSigned/);
  await assert.rejects(verifyPlatformSignature({
    platform: 'win32',
    artifactPaths: ['launcher.exe'],
    env: { MELODY_WINDOWS_SIGNER_THUMBPRINT: 'AABBCCDDEEFF00112233445566778899AABBCCDD' },
    runCommand: async () => JSON.stringify({
      Path: 'launcher.exe', Status: 'Valid', SignerThumbprint: '1111111111111111111111111111111111111111'
    })
  }), /thumbprint mismatch/);
  await assert.rejects(verifyPlatformSignature({
    platform: 'win32',
    artifactPaths: ['launcher.exe'],
    env: {},
    runCommand: async () => ({ exitCode: 1, stdout: '', stderr: 'PowerShell failed' })
  }), /Authenticode signature check failed/);
});

test('macOS signature verification runs codesign, spctl and stapler with matching TeamIdentifier', async () => {
  const calls = [];
  const artifact = '/tmp/package/Melody of Oblivion Launcher.app';
  const report = await verifyPlatformSignature({
    platform: 'darwin',
    artifactPaths: [artifact],
    env: { APPLE_TEAM_ID: 'TEAM123' },
    runCommand: async (command, args) => {
      calls.push({ command, args });
      if (command === 'codesign' && args.includes('-dv')) {
        return { stdout: '', stderr: `Identifier=com.melodyofoblivion.launcher\nTeamIdentifier=TEAM123\nAuthority=Developer ID Application: Example (TEAM123)\n` };
      }
      if (command === 'spctl') return { stdout: `${artifact}: accepted\n`, stderr: '' };
      if (command === 'xcrun') return { stdout: 'The validate action worked!\n', stderr: '' };
      return { stdout: `${artifact}: valid on disk\n`, stderr: '' };
    }
  });
  assert.deepEqual(calls.map(call => call.command), ['codesign', 'codesign', 'spctl', 'xcrun']);
  assert.deepEqual(calls[0].args, ['--verify', '--deep', '--strict', '--verbose=2', artifact]);
  assert.deepEqual(calls[1].args, ['-dv', '--verbose=4', artifact]);
  assert.deepEqual(calls[2].args, ['--assess', '--type', 'execute', '--verbose', artifact]);
  assert.deepEqual(calls[3].args, ['stapler', 'validate', artifact]);
  assert.equal(report.required, true);
  assert.equal(report.verified, true);
  assert.equal(report.platform, 'darwin');
  assert.deepEqual(report.checks.map(check => check.name), [
    'codesign-verify', 'codesign-team-identifier', 'spctl-assess', 'stapler-validate'
  ]);
  assert.equal(report.checks[1].teamId, 'TEAM123');
});

test('macOS signature verification rejects TeamIdentifier mismatch, missing team id and failed spctl', async () => {
  const artifact = '/tmp/launcher.app';
  const successRunner = async (command, args) => {
    if (command === 'codesign' && args.includes('-dv')) {
      return { stdout: '', stderr: 'TeamIdentifier=OTHERTEAM\n' };
    }
    return { stdout: '', stderr: '' };
  };
  await assert.rejects(verifyPlatformSignature({
    platform: 'darwin', artifactPaths: [artifact], env: { APPLE_TEAM_ID: 'TEAM123' }, runCommand: successRunner
  }), /TeamIdentifier mismatch.*expected TEAM123.*OTHERTEAM/);
  await assert.rejects(verifyPlatformSignature({
    platform: 'darwin', artifactPaths: [artifact], env: {}, runCommand: successRunner
  }), /APPLE_TEAM_ID/);
  await assert.rejects(verifyPlatformSignature({
    platform: 'darwin', artifactPaths: [artifact], env: { APPLE_TEAM_ID: 'TEAM123' },
    runCommand: async (command, args) => {
      if (command === 'codesign' && args.includes('-dv')) return { stderr: 'TeamIdentifier=TEAM123\n' };
      if (command === 'spctl') return { exitCode: 3, stdout: '', stderr: 'rejected' };
      return '';
    }
  }), /spctl assessment failed/);
});

test('artifact existence check uses injected fileSystem and expected overrides env', async () => {
  await assert.rejects(verifyPlatformSignature({
    platform: 'win32', artifactPaths: ['missing.exe'], env: {},
    fileSystem: { stat: async () => { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; } },
    runCommand: async () => JSON.stringify({ Status: 'Valid' })
  }), /missing or unreadable.*missing\.exe/);
  const report = await verifyPlatformSignature({
    platform: 'win32', artifactPaths: ['signed.exe'], env: {},
    fileSystem: { stat: async () => ({ isFile: () => true, isDirectory: () => false }) },
    expected: { signerThumbprint: 'ABCDEF' },
    runCommand: async () => JSON.stringify({ Path: 'signed.exe', Status: 'Valid', SignerThumbprint: 'AB:CD:EF' })
  });
  assert.equal(report.verified, true);
});

test('build metadata platform signature gate is skipped for non-required builds and aborts on verification failure', async () => {
  assert.equal(requiresPlatformSignatureVerification({ platform: 'win32' }, {}), false);
  assert.equal(requiresPlatformSignatureVerification({ platform: 'linux' }, required), false);
  assert.equal(requiresPlatformSignatureVerification({ platform: 'win32', fixtureVersion: '0.0.0' }, required), false);
  assert.equal(requiresPlatformSignatureVerification({ platform: 'darwin' }, required), true);
  const skipped = await createPlatformSignatureReport({ target: { platform: 'win32' }, env: {}, artifactPaths: [] });
  assert.deepEqual(skipped, { required: false, verified: false, skipped: true });
  const calls = [];
  const verified = await createPlatformSignatureReport({
    target: { platform: 'win32' }, env: required, artifactPaths: ['launcher.exe'],
    verify: async options => {
      calls.push(options);
      return { required: true, verified: true, platform: 'win32', checks: [{ name: 'authenticode', ok: true }] };
    }
  });
  assert.deepEqual(calls, [{ platform: 'win32', artifactPaths: ['launcher.exe'], env: required }]);
  assert.equal(verified.verified, true);
  assert.equal(verified.required, true);
  await assert.rejects(createPlatformSignatureReport({
    target: { platform: 'win32' }, env: required, artifactPaths: ['launcher.exe'],
    verify: async () => { throw new Error('Authenticode signature is not valid'); }
  }), /not valid/);
});
