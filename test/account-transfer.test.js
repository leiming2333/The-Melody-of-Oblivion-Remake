const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  ACCOUNT_EXPORT_FORMAT,
  ACCOUNT_EXPORT_INVALID,
  ACCOUNT_EXPORT_PASSPHRASE_WEAK,
  ACCOUNT_EXPORT_VERSION,
  decryptAccountExport,
  encryptAccountExport
} = require('../src/main/accounts/account-transfer');
const { AccountStore, offlineUuid } = require('../src/main/accounts/account-store');

const PASSPHRASE = 'correct horse battery staple';
const MS_UUID = '11111111-1111-4111-8111-111111111111';
const YS_UUID = '22222222-2222-4222-8222-222222222222';
const DAMAGED_UUID = '33333333-3333-4333-8333-333333333333';
const SIGNED_OUT_UUID = '44444444-4444-4444-8444-444444444444';

function createCodec(prefix = 'vault:', { unavailable = false, rejectValue = null } = {}) {
  const encoded = [];
  const decoded = [];
  return {
    encoded,
    decoded,
    encode(value) {
      if (unavailable) {
        throw Object.assign(new Error('受保护凭据存储不可用'), {
          code: 'ACCOUNT_SECRET_STORAGE_UNAVAILABLE'
        });
      }
      encoded.push(value);
      return `${prefix}${Buffer.from(value, 'utf8').toString('base64')}`;
    },
    decode(value) {
      if (typeof value !== 'string' || !value.startsWith(prefix)) {
        throw Object.assign(new Error('plaintext'), {
          code: 'ACCOUNT_CREDENTIAL_LEGACY_PLAINTEXT'
        });
      }
      const plaintext = Buffer.from(value.slice(prefix.length), 'base64').toString('utf8');
      if (rejectValue !== null && plaintext === rejectValue) throw new Error('cannot decrypt');
      decoded.push(plaintext);
      return plaintext;
    }
  };
}

async function temporaryDirectory(t, prefix) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

function assertInvalidExport(promise) {
  return assert.rejects(promise, (error) => (
    error?.code === ACCOUNT_EXPORT_INVALID
    && !error.message.includes('scrypt')
    && !error.message.includes('auth')
  ));
}

test('account transfer envelope round-trips and rejects wrong passphrases, tampering and unsafe KDF bounds', async () => {
  const payload = { schemaVersion: 1, marker: 'encrypted-account-payload', nested: [1, 2, 3] };
  const envelope = await encryptAccountExport(payload, PASSPHRASE);
  assert.equal(envelope.format, ACCOUNT_EXPORT_FORMAT);
  assert.equal(envelope.version, ACCOUNT_EXPORT_VERSION);
  assert.deepEqual(Object.keys(envelope).sort(), ['cipher', 'ciphertext', 'format', 'kdf', 'version']);
  assert.equal(envelope.kdf.name, 'scrypt');
  assert.equal(envelope.kdf.N, 2 ** 17);
  assert.equal(envelope.kdf.r, 8);
  assert.equal(envelope.kdf.p, 1);
  assert.equal(Buffer.from(envelope.kdf.salt, 'base64').length, 16);
  assert.equal(envelope.cipher.name, 'aes-256-gcm');
  assert.equal(Buffer.from(envelope.cipher.iv, 'base64').length, 12);
  assert.equal(Buffer.from(envelope.cipher.tag, 'base64').length, 16);
  assert.equal(Buffer.from(envelope.ciphertext, 'base64').length > 0, true);
  assert.equal(JSON.stringify(envelope).includes('encrypted-account-payload'), false);
  assert.deepEqual(await decryptAccountExport(envelope, PASSPHRASE), payload);

  const wrongPassphrase = await decryptAccountExport(envelope, 'another valid passphrase')
    .catch((error) => error);
  const tamperedCiphertextBytes = Buffer.from(envelope.ciphertext, 'base64');
  tamperedCiphertextBytes[0] ^= 0xff;
  const tamperedCiphertext = { ...envelope, ciphertext: tamperedCiphertextBytes.toString('base64') };
  const ciphertextError = await decryptAccountExport(tamperedCiphertext, PASSPHRASE)
    .catch((error) => error);
  const tamperedSaltBytes = Buffer.from(envelope.kdf.salt, 'base64');
  tamperedSaltBytes[0] ^= 0xff;
  const tamperedHeader = {
    ...envelope,
    kdf: { ...envelope.kdf, salt: tamperedSaltBytes.toString('base64') }
  };
  const headerError = await decryptAccountExport(tamperedHeader, PASSPHRASE)
    .catch((error) => error);
  for (const error of [wrongPassphrase, ciphertextError, headerError]) {
    assert.equal(error?.code, ACCOUNT_EXPORT_INVALID);
    assert.equal(error.message, wrongPassphrase.message);
    assert.equal(error.message.includes('passphrase'), false);
  }

  for (const [label, variant] of [
    ['format', { ...envelope, format: 'other-format' }],
    ['version', { ...envelope, version: 2 }],
    ['extra top key', { ...envelope, extra: true }],
    ['missing ciphertext', { ...envelope, ciphertext: undefined }],
    ['bad kdf name', { ...envelope, kdf: { ...envelope.kdf, name: 'pbkdf2' } }],
    ['N below minimum', { ...envelope, kdf: { ...envelope.kdf, N: 2 ** 13 } }],
    ['N above maximum', { ...envelope, kdf: { ...envelope.kdf, N: 2 ** 19 } }],
    ['N not power of two', { ...envelope, kdf: { ...envelope.kdf, N: 2 ** 17 + 1 } }],
    ['N fractional', { ...envelope, kdf: { ...envelope.kdf, N: 2 ** 16 + 0.5 } }],
    ['r below minimum', { ...envelope, kdf: { ...envelope.kdf, r: 0 } }],
    ['r above maximum', { ...envelope, kdf: { ...envelope.kdf, r: 17 } }],
    ['p below minimum', { ...envelope, kdf: { ...envelope.kdf, p: 0 } }],
    ['p above maximum', { ...envelope, kdf: { ...envelope.kdf, p: 5 } }],
    ['short salt', { ...envelope, kdf: { ...envelope.kdf, salt: crypto.randomBytes(15).toString('base64') } }],
    ['long salt', { ...envelope, kdf: { ...envelope.kdf, salt: crypto.randomBytes(65).toString('base64') } }],
    ['bad salt encoding', { ...envelope, kdf: { ...envelope.kdf, salt: '***' } }],
    ['extra kdf key', { ...envelope, kdf: { ...envelope.kdf, extra: 1 } }],
    ['bad cipher name', { ...envelope, cipher: { ...envelope.cipher, name: 'aes-128-gcm' } }],
    ['short iv', { ...envelope, cipher: { ...envelope.cipher, iv: crypto.randomBytes(11).toString('base64') } }],
    ['long iv', { ...envelope, cipher: { ...envelope.cipher, iv: crypto.randomBytes(13).toString('base64') } }],
    ['short tag', { ...envelope, cipher: { ...envelope.cipher, tag: crypto.randomBytes(15).toString('base64') } }],
    ['long tag', { ...envelope, cipher: { ...envelope.cipher, tag: crypto.randomBytes(17).toString('base64') } }],
    ['extra cipher key', { ...envelope, cipher: { ...envelope.cipher, extra: 1 } }],
    ['bad ciphertext encoding', { ...envelope, ciphertext: 'not base64!' }]
  ]) {
    await assertInvalidExport(decryptAccountExport(variant, PASSPHRASE), label);
  }
  await assertInvalidExport(decryptAccountExport(envelope, ''));
  await assertInvalidExport(decryptAccountExport(envelope, null));

  for (const weak of ['', 'short', '12345678901', '            ', null, 123456789012]) {
    await assert.rejects(encryptAccountExport(payload, weak), (error) => (
      error?.code === ACCOUNT_EXPORT_PASSPHRASE_WEAK
    ));
  }
});

test('export without credentials omits tokens and import flags online accounts as needing login', async (t) => {
  const root = await temporaryDirectory(t, 'melody-account-export-public-');
  const sourceCodec = createCodec('source:');
  const source = new AccountStore(path.join(root, 'source-accounts.json'), { secretCodec: sourceCodec });
  await source.upsertMicrosoft({
    uuid: MS_UUID,
    name: 'Player_MS',
    accessToken: 'source-microsoft-access',
    microsoftRefreshToken: 'source-microsoft-refresh',
    accessTokenExpiresAt: Date.now() + 3600000,
    clientId: 'source-client-id',
    microsoftClientId: 'source-ms-client-id',
    xuid: 'source-xuid',
    skinUrl: 'https://textures.minecraft.net/texture/abcdef0123456789',
    skinModel: 'alex'
  });
  await source.upsertYggdrasil({
    uuid: YS_UUID,
    name: 'Player_YS',
    accessToken: 'source-yggdrasil-access',
    clientToken: 'source-yggdrasil-client',
    skinUrl: 'https://littleskin.cn/textures/skin-hash',
    skinModel: 'alex'
  });
  await source.addOffline('Offline_01', 'alex');

  const envelope = await source.exportEncrypted(PASSPHRASE);
  const payload = await decryptAccountExport(envelope, PASSPHRASE);
  assert.equal(payload.schemaVersion, 1);
  assert.equal(payload.includeCredentials, false);
  assert.equal(Number.isNaN(Date.parse(payload.exportedAt)), false);
  assert.equal(payload.accounts.length, 3);
  const serialized = JSON.stringify(payload);
  for (const secret of [
    'source-microsoft-access', 'source-microsoft-refresh', 'source-yggdrasil-access',
    'source-yggdrasil-client', 'source:'
  ]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  const ms = payload.accounts.find((account) => account.type === 'microsoft');
  assert.equal(ms.requiresLogin, true);
  assert.equal(ms.skinModel, 'alex');
  assert.equal(ms.skinUrl, 'https://textures.minecraft.net/texture/abcdef0123456789');
  for (const field of ['accessToken', 'microsoftRefreshToken', 'accessTokenExpiresAt', 'clientId', 'microsoftClientId', 'xuid']) {
    assert.equal(Object.hasOwn(ms, field), false, field);
  }
  const ys = payload.accounts.find((account) => account.type === 'yggdrasil');
  assert.equal(ys.requiresLogin, true);
  assert.equal(ys.provider, 'littleskin');
  assert.equal(ys.serverName, 'LittleSkin');
  assert.equal(ys.authServer, 'https://littleskin.cn/api/yggdrasil');
  assert.equal(ys.skinUrl, 'https://littleskin.cn/textures/skin-hash');
  assert.equal(Object.hasOwn(ys, 'accessToken'), false);
  assert.equal(Object.hasOwn(ys, 'clientToken'), false);
  const offline = payload.accounts.find((account) => account.type === 'offline');
  assert.equal(offline.requiresLogin, undefined);
  assert.equal(offline.name, 'Offline_01');

  const targetCodec = createCodec('target:');
  const target = new AccountStore(path.join(root, 'target-accounts.json'), { secretCodec: targetCodec });
  const summary = await target.importEncrypted(envelope, PASSPHRASE);
  assert.deepEqual(summary, { imported: 3, replaced: 0, skipped: 0, needsLogin: 2 });
  assert.equal(targetCodec.encoded.length, 0);
  const state = await target.getState();
  assert.equal(state.currentId, null);
  assert.equal(state.current, null);
  assert.equal(state.accounts.find((account) => account.type === 'offline').name, 'Offline_01');
  for (const account of state.accounts.filter((entry) => entry.type !== 'offline')) {
    assert.equal(account.loginRequired, true);
    assert.match(account.loginError, /重新登录/);
    assert.equal(account.accessToken, undefined);
  }
  const targetText = await fs.readFile(path.join(root, 'target-accounts.json'), 'utf8');
  for (const secret of ['source-microsoft-access', 'source-yggdrasil-client', 'target:']) {
    assert.equal(targetText.includes(secret), false, secret);
  }
  await assert.rejects(target.exportEncrypted('short-pass'), { code: ACCOUNT_EXPORT_PASSPHRASE_WEAK });
});

test('credential export includes only usable decrypted secrets and import re-encodes through the local codec', async (t) => {
  const root = await temporaryDirectory(t, 'melody-account-export-credentials-');
  const sourceFile = path.join(root, 'source-accounts.json');
  const sourceCodec = createCodec('source:', { rejectValue: 'damaged-refresh' });
  const encodeSource = (value) => sourceCodec.encode(value);
  const healthyMicrosoft = {
    id: `microsoft:${MS_UUID}`,
    type: 'microsoft',
    name: 'Healthy_MS',
    uuid: MS_UUID,
    skinModel: 'alex',
    skinUrl: 'https://textures.minecraft.net/texture/abcdef0123456789',
    accessToken: encodeSource('ms-access'),
    microsoftRefreshToken: encodeSource('ms-refresh'),
    accessTokenExpiresAt: 1893456000000,
    clientId: 'client-id-value',
    microsoftClientId: 'ms-client-id-value',
    xuid: '987654321'
  };
  const healthyYggdrasil = {
    id: `littleskin:${YS_UUID}`,
    type: 'yggdrasil',
    name: 'Healthy_YS',
    uuid: YS_UUID,
    provider: 'littleskin',
    serverName: 'LittleSkin',
    authServer: 'https://littleskin.cn/api/yggdrasil',
    skinModel: 'steve',
    skinUrl: 'https://littleskin.cn/textures/skin-hash',
    accessToken: encodeSource('ys-access'),
    clientToken: encodeSource('ys-client')
  };
  const damagedMicrosoft = {
    id: `microsoft:${DAMAGED_UUID}`,
    type: 'microsoft',
    name: 'Damaged_MS',
    uuid: DAMAGED_UUID,
    skinModel: 'steve',
    accessToken: encodeSource('damaged-access'),
    microsoftRefreshToken: encodeSource('damaged-refresh')
  };
  const signedOutMicrosoft = {
    id: `microsoft:${SIGNED_OUT_UUID}`,
    type: 'microsoft',
    name: 'Signed_Out',
    uuid: SIGNED_OUT_UUID,
    skinModel: 'steve',
    loginRequired: 'signed-out'
  };
  const offline = {
    id: `offline:${offlineUuid('Offline_01')}`,
    type: 'offline',
    name: 'Offline_01',
    uuid: offlineUuid('Offline_01'),
    skinModel: 'steve'
  };
  await fs.writeFile(sourceFile, JSON.stringify({
    version: 4,
    currentId: healthyMicrosoft.id,
    accounts: [healthyMicrosoft, healthyYggdrasil, damagedMicrosoft, signedOutMicrosoft, offline]
  }));
  const source = new AccountStore(sourceFile, { secretCodec: sourceCodec });
  const envelope = await source.exportEncrypted(PASSPHRASE, { includeCredentials: true });
  const payload = await decryptAccountExport(envelope, PASSPHRASE);
  assert.equal(payload.includeCredentials, true);
  assert.equal(payload.accounts.length, 5);
  const exportedMs = payload.accounts.find((account) => account.id === healthyMicrosoft.id);
  assert.equal(exportedMs.accessToken, 'ms-access');
  assert.equal(exportedMs.microsoftRefreshToken, 'ms-refresh');
  assert.equal(exportedMs.accessTokenExpiresAt, 1893456000000);
  assert.equal(exportedMs.clientId, 'client-id-value');
  assert.equal(exportedMs.microsoftClientId, 'ms-client-id-value');
  assert.equal(exportedMs.xuid, '987654321');
  assert.equal(exportedMs.requiresLogin, undefined);
  const exportedYs = payload.accounts.find((account) => account.id === healthyYggdrasil.id);
  assert.equal(exportedYs.accessToken, 'ys-access');
  assert.equal(exportedYs.clientToken, 'ys-client');
  assert.equal(exportedYs.provider, 'littleskin');
  assert.equal(exportedYs.skinModel, 'steve');
  for (const id of [damagedMicrosoft.id, signedOutMicrosoft.id]) {
    const account = payload.accounts.find((entry) => entry.id === id);
    assert.equal(account.requiresLogin, true);
    for (const field of ['accessToken', 'microsoftRefreshToken', 'clientToken', 'accessTokenExpiresAt', 'clientId', 'microsoftClientId', 'xuid']) {
      assert.equal(Object.hasOwn(account, field), false, `${id} ${field}`);
    }
  }
  const serializedPayload = JSON.stringify(payload);
  assert.equal(serializedPayload.includes('source:'), false);
  assert.equal(serializedPayload.includes('damaged-refresh'), false);
  assert.equal(serializedPayload.includes('damaged-access'), false);
  assert.equal(payload.accounts.find((account) => account.id === offline.id).requiresLogin, undefined);

  const targetFile = path.join(root, 'target-accounts.json');
  const targetCodec = createCodec('target:');
  const target = new AccountStore(targetFile, { secretCodec: targetCodec });
  const summary = await target.importEncrypted(envelope, PASSPHRASE);
  assert.deepEqual(summary, { imported: 5, replaced: 0, skipped: 0, needsLogin: 2 });
  assert.deepEqual(new Set(targetCodec.encoded), new Set([
    'ms-access', 'ms-refresh', 'ys-access', 'ys-client'
  ]));
  for (const savedFile of [targetFile, `${targetFile}.bak`]) {
    const savedText = await fs.readFile(savedFile, 'utf8');
    for (const secret of ['ms-access', 'ms-refresh', 'ys-access', 'ys-client', 'damaged-access']) {
      assert.equal(savedText.includes(secret), false, `${path.basename(savedFile)} ${secret}`);
    }
    assert.equal(savedText.includes('target:'), true);
    const saved = JSON.parse(savedText);
    assert.equal(saved.currentId, null);
    const savedMs = saved.accounts.find((account) => account.id === healthyMicrosoft.id);
    assert.equal(savedMs.accessToken.startsWith('target:'), true);
    assert.equal(savedMs.microsoftRefreshToken.startsWith('target:'), true);
    assert.equal(savedMs.accessTokenExpiresAt, 1893456000000);
    assert.equal(savedMs.clientId, 'client-id-value');
    assert.equal(savedMs.microsoftClientId, 'ms-client-id-value');
    assert.equal(savedMs.xuid, '987654321');
    const savedYs = saved.accounts.find((account) => account.id === healthyYggdrasil.id);
    assert.equal(savedYs.accessToken.startsWith('target:'), true);
    assert.equal(savedYs.clientToken.startsWith('target:'), true);
    for (const id of [damagedMicrosoft.id, signedOutMicrosoft.id]) {
      const savedAccount = saved.accounts.find((account) => account.id === id);
      assert.equal(savedAccount.loginRequired, 'imported-without-credentials');
      assert.equal(savedAccount.accessToken, undefined);
      assert.equal(savedAccount.microsoftRefreshToken, undefined);
    }
  }
  const targetAccount = await target.getAccount(healthyMicrosoft.id);
  assert.equal(targetAccount.accessToken, 'ms-access');
  assert.equal(targetAccount.microsoftRefreshToken, 'ms-refresh');
  assert.equal(targetAccount.xuid, '987654321');
  const targetState = await target.getState();
  for (const id of [damagedMicrosoft.id, signedOutMicrosoft.id]) {
    assert.match(targetState.accounts.find((account) => account.id === id).loginError, /重新登录/);
  }
  await assert.rejects(target.getAccount(damagedMicrosoft.id), { code: 'ACCOUNT_CREDENTIALS_UNAVAILABLE' });

  const failingFile = path.join(root, 'failing-accounts.json');
  const failing = new AccountStore(failingFile, {
    secretCodec: createCodec('failing:', { unavailable: true })
  });
  await failing.addOffline('Existing_01');
  const beforePrimary = await fs.readFile(failingFile);
  const beforeBackup = await fs.readFile(`${failingFile}.bak`);
  await assert.rejects(failing.importEncrypted(envelope, PASSPHRASE), (error) => (
    error?.code === 'ACCOUNT_SECRET_STORAGE_UNAVAILABLE'
  ));
  assert.deepEqual(await fs.readFile(failingFile), beforePrimary);
  assert.deepEqual(await fs.readFile(`${failingFile}.bak`), beforeBackup);
  assert.deepEqual((await failing.getState()).accounts.map((account) => account.name), ['Existing_01']);
});

test('import merge skips or replaces conflicts without stealing an existing selection', async (t) => {
  const root = await temporaryDirectory(t, 'melody-account-import-merge-');
  const source = new AccountStore(path.join(root, 'source.json'));
  await source.addOffline('Steve', 'alex');
  await source.addOffline('Alex', 'steve');
  await source.addOffline('Player_01', 'alex');
  const envelope = await source.exportEncrypted(PASSPHRASE);

  const target = new AccountStore(path.join(root, 'target.json'));
  await target.addOffline('Steve', 'steve');
  const targetCurrentId = (await target.addOffline('Target_01', 'alex')).currentId;
  const steveId = `offline:${offlineUuid('Steve')}`;

  const skipped = await target.importEncrypted(envelope, PASSPHRASE);
  assert.deepEqual(skipped, { imported: 2, replaced: 0, skipped: 1, needsLogin: 0 });
  let state = await target.getState();
  assert.equal(state.currentId, targetCurrentId);
  assert.equal(state.accounts.find((account) => account.id === steveId).skinModel, 'steve');
  assert.deepEqual(
    state.accounts.map((account) => account.name).sort(),
    ['Alex', 'Player_01', 'Steve', 'Target_01']
  );

  const replaced = await target.importEncrypted(envelope, PASSPHRASE, { onConflict: 'replace' });
  assert.deepEqual(replaced, { imported: 0, replaced: 3, skipped: 0, needsLogin: 0 });
  state = await target.getState();
  assert.equal(state.currentId, targetCurrentId);
  assert.equal(state.accounts.find((account) => account.id === steveId).skinModel, 'alex');

  await target.select(steveId);
  const replacedCurrent = await target.importEncrypted(envelope, PASSPHRASE, { onConflict: 'replace' });
  assert.deepEqual(replacedCurrent, { imported: 0, replaced: 3, skipped: 0, needsLogin: 0 });
  state = await target.getState();
  assert.equal(state.currentId, steveId);
  assert.equal(state.accounts.find((account) => account.id === steveId).skinModel, 'alex');

  await assert.rejects(target.importEncrypted(envelope, PASSPHRASE, { onConflict: 'other' }), (error) => (
    error?.code === 'ACCOUNT_IMPORT_INVALID_OPTION'
  ));
});

test('malformed, oversized and truncated import payloads fail without changing stored accounts', async (t) => {
  const root = await temporaryDirectory(t, 'melody-account-import-invalid-');
  const targetFile = path.join(root, 'target.json');
  const target = new AccountStore(targetFile);
  await target.addOffline('Stable_01');
  const beforePrimary = await fs.readFile(targetFile);
  const beforeBackup = await fs.readFile(`${targetFile}.bak`);

  const common = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    includeCredentials: false,
    currentId: null
  };
  const oversized = await encryptAccountExport({
    ...common,
    accounts: new Array(201).fill(null)
  }, PASSPHRASE);
  const tokenInjectionEnvelope = await encryptAccountExport({
    ...common,
    accounts: [{
      id: `microsoft:${MS_UUID}`,
      type: 'microsoft',
      name: 'Injected_MS',
      uuid: MS_UUID,
      skinModel: 'steve',
      accessToken: 'plaintext-token',
      microsoftRefreshToken: 'plaintext-refresh'
    }]
  }, PASSPHRASE);
  const mismatchedId = await encryptAccountExport({
    ...common,
    accounts: [{
      id: `microsoft:${MS_UUID}`,
      type: 'microsoft',
      name: 'Wrong_Type',
      uuid: YS_UUID,
      skinModel: 'steve',
      requiresLogin: true
    }]
  }, PASSPHRASE);
  const truncatedBytes = Buffer.from(tokenInjectionEnvelope.ciphertext, 'base64').subarray(0, -2);
  const truncatedEnvelope = {
    ...tokenInjectionEnvelope,
    ciphertext: truncatedBytes.toString('base64')
  };
  for (const envelope of [oversized, tokenInjectionEnvelope, mismatchedId, truncatedEnvelope]) {
    await assertInvalidExport(target.importEncrypted(envelope, PASSPHRASE));
  }
  assert.deepEqual(await fs.readFile(targetFile), beforePrimary);
  assert.deepEqual(await fs.readFile(`${targetFile}.bak`), beforeBackup);
  const state = await target.getState();
  assert.deepEqual(state.accounts.map((account) => account.name), ['Stable_01']);
  assert.equal(state.currentId, `offline:${offlineUuid('Stable_01')}`);
});
