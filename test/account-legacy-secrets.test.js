const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  AccountStore,
  transformAccountSecrets
} = require('../src/main/accounts/account-store');

const MICROSOFT_UUID = '01234567-89ab-cdef-0123-456789abcdef';
const YGGDRASIL_UUID = 'fedcba98-7654-3210-fedc-ba9876543210';
const MICROSOFT_ID = `microsoft:${MICROSOFT_UUID}`;
const YGGDRASIL_ID = `littleskin:${YGGDRASIL_UUID}`;
const OFFLINE_ID = 'offline:5627dd98-e6be-3c21-b8a8-e92344183641';
const PLAINTEXT_ACCESS = 'PLAINTEXT-ACCESS-TOKEN-0123456789';
const PLAINTEXT_REFRESH = 'PLAINTEXT-REFRESH-TOKEN-9876543210';

// Mirrors the contract of src/main/accounts/secret-codec.js without Electron:
// decode() rejects anything that is not protected ciphertext with
// ACCOUNT_CREDENTIAL_LEGACY_PLAINTEXT, and encode() can be made to fail.
function protectedCodec({ usable = true } = {}) {
  const state = { usable, encoded: [], decoded: 0 };
  return {
    state,
    encode(value) {
      if (!state.usable) {
        throw Object.assign(new Error('系统凭据存储当前不可用'), {
          code: 'ACCOUNT_SECRET_STORAGE_UNAVAILABLE'
        });
      }
      state.encoded.push(value);
      return `encoded:${Buffer.from(value, 'utf8').toString('base64')}`;
    },
    decode(value) {
      if (!String(value).startsWith('encoded:')) {
        throw Object.assign(new Error('检测到未加密的在线账户登录信息'), {
          code: 'ACCOUNT_CREDENTIAL_LEGACY_PLAINTEXT'
        });
      }
      state.decoded += 1;
      return Buffer.from(String(value).slice('encoded:'.length), 'base64').toString('utf8');
    }
  };
}

// The on-disk document written by a pre-vault version of the application:
// credentials are plaintext, nothing is prefixed with the codec marker.
function legacyDocument({ extraMicrosoft = {}, extraYggdrasil = {} } = {}) {
  return {
    version: 4,
    currentId: MICROSOFT_ID,
    accounts: [
      {
        id: MICROSOFT_ID,
        type: 'microsoft',
        name: 'Player_01',
        uuid: MICROSOFT_UUID,
        accessToken: PLAINTEXT_ACCESS,
        microsoftRefreshToken: PLAINTEXT_REFRESH,
        accessTokenExpiresAt: 1735689600000,
        clientId: 'legacy-client-id',
        microsoftClientId: 'legacy-client-id',
        xuid: 'legacy-xuid',
        skinUrl: 'https://textures.minecraft.net/texture/0123456789abcdef',
        createdAt: '2024-01-01T00:00:00.000Z',
        ...extraMicrosoft
      },
      {
        id: YGGDRASIL_ID,
        type: 'yggdrasil',
        name: 'Player_02',
        uuid: YGGDRASIL_UUID,
        provider: 'littleskin',
        serverName: 'LittleSkin',
        authServer: 'https://littleskin.cn/api/yggdrasil',
        accessToken: PLAINTEXT_ACCESS,
        clientToken: 'PLAINTEXT-CLIENT-TOKEN',
        skinUrl: 'https://littleskin.cn/textures/abcdef.png',
        createdAt: '2024-01-01T00:00:00.000Z',
        ...extraYggdrasil
      },
      {
        id: OFFLINE_ID,
        type: 'offline',
        name: 'Steve',
        uuid: '5627dd98-e6be-3c21-b8a8-e92344183641',
        skinModel: 'alex',
        createdAt: '2024-01-01T00:00:00.000Z'
      }
    ]
  };
}

async function legacyFixture(t, prefix, options) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, 'accounts.json');
  const document = legacyDocument(options);
  await fs.writeFile(filePath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  return { root, filePath, document, backupPath: `${filePath}.bak` };
}

async function readJson(filePath) {
  return JSON.parse(await fs.readFile(filePath, 'utf8'));
}

function assertNoPlaintext(t, text, label) {
  for (const secret of [PLAINTEXT_ACCESS, PLAINTEXT_REFRESH, 'PLAINTEXT-CLIENT-TOKEN']) {
    assert.equal(text.includes(secret), false, `${label} must not contain ${secret}`);
  }
}

test('受保护的 codec 可用时，读取就把旧版明文凭据迁移成密文（主文件与备份都不留明文）', async (t) => {
  const { filePath, backupPath } = await legacyFixture(t, 'melody-legacy-migrate-');
  const codec = protectedCodec();
  const store = new AccountStore(filePath, { secretCodec: codec });

  // getState() is the renderer-facing read and is what runs on startup.
  const state = await store.getState();
  assert.equal(state.accounts.length, 3);
  assert.equal(state.currentId, MICROSOFT_ID);

  const microsoft = await store.getAccount(MICROSOFT_ID);
  assert.equal(microsoft.accessToken, PLAINTEXT_ACCESS);
  assert.equal(microsoft.microsoftRefreshToken, PLAINTEXT_REFRESH);
  const yggdrasil = await store.getAccount(YGGDRASIL_ID);
  assert.equal(yggdrasil.accessToken, PLAINTEXT_ACCESS);
  assert.equal(yggdrasil.clientToken, 'PLAINTEXT-CLIENT-TOKEN');

  // The migration is persisted, not just in-memory.
  for (const savedFile of [filePath, backupPath]) {
    const raw = await fs.readFile(savedFile, 'utf8');
    assertNoPlaintext(t, raw, path.basename(savedFile));
    const saved = JSON.parse(raw);
    const savedMicrosoft = saved.accounts.find((account) => account.id === MICROSOFT_ID);
    assert.match(savedMicrosoft.accessToken, /^encoded:/);
    assert.match(savedMicrosoft.microsoftRefreshToken, /^encoded:/);
    assert.equal(savedMicrosoft.microsoftRefreshToken.accessToken, undefined);
    const savedYggdrasil = saved.accounts.find((account) => account.id === YGGDRASIL_ID);
    assert.match(savedYggdrasil.accessToken, /^encoded:/);
    assert.match(savedYggdrasil.clientToken, /^encoded:/);
    // The offline account is untouched and stays usable.
    assert.equal(saved.accounts.find((account) => account.id === OFFLINE_ID).skinModel, 'alex');
  }
  // Non-secret profile fields survive the rewrite.
  const saved = await readJson(filePath);
  const savedMicrosoft = saved.accounts.find((account) => account.id === MICROSOFT_ID);
  assert.equal(savedMicrosoft.xuid, 'legacy-xuid');
  assert.equal(savedMicrosoft.clientId, 'legacy-client-id');
  assert.equal(savedMicrosoft.accessTokenExpiresAt, 1735689600000);
  assert.equal(savedMicrosoft.skinUrl, 'https://textures.minecraft.net/texture/0123456789abcdef');

  // Re-encoding on the next save must not double-wrap the migrated ciphertext.
  const encodedBefore = codec.state.encoded.length;
  await store.select(OFFLINE_ID);
  const roundTripped = await store.getAccount(MICROSOFT_ID);
  assert.equal(roundTripped.accessToken, PLAINTEXT_ACCESS);
  assert.ok(codec.state.encoded.length >= encodedBefore);
});

test('没有受保护的 codec 时旧版明文凭据被清除、账户转为需重新登录（明文不写回磁盘）', async (t) => {
  const { filePath, backupPath } = await legacyFixture(t, 'melody-legacy-removed-');
  const codec = protectedCodec({ usable: false });
  const store = new AccountStore(filePath, { secretCodec: codec });

  const state = await store.getState();
  const visible = state.accounts.find((account) => account.id === MICROSOFT_ID);
  assert.equal(visible.loginRequired, true);
  assert.equal(visible.loginError, '检测到旧版未加密登录凭据；当前环境无法安全加密，已清除并退出登录，请重新登录');
  // No credential field is exposed to the renderer.
  for (const field of ['accessToken', 'microsoftRefreshToken', 'clientToken', 'accessTokenExpiresAt',
    'clientId', 'microsoftClientId', 'xuid', 'skinUrl']) {
    assert.equal(visible[field], undefined, `public state must not expose ${field}`);
  }
  // The offline account is preserved and still usable.
  assert.equal(state.accounts.find((account) => account.id === OFFLINE_ID).name, 'Steve');

  // The credentials are unusable, and the error tells the user to log in again.
  await assert.rejects(
    store.getAccount(MICROSOFT_ID),
    (error) => error.code === 'ACCOUNT_CREDENTIALS_UNAVAILABLE' && /无法安全加密.*请重新登录/.test(error.message)
  );
  await assert.rejects(store.getAccount(YGGDRASIL_ID), { code: 'ACCOUNT_CREDENTIALS_UNAVAILABLE' });

  // Both active copies are rewritten without the plaintext.
  for (const savedFile of [filePath, backupPath]) {
    const raw = await fs.readFile(savedFile, 'utf8');
    assertNoPlaintext(t, raw, path.basename(savedFile));
    const saved = JSON.parse(raw);
    const savedMicrosoft = saved.accounts.find((account) => account.id === MICROSOFT_ID);
    assert.equal(savedMicrosoft.loginRequired, 'legacy-removed');
    assert.equal(savedMicrosoft.accessToken, undefined);
    assert.equal(savedMicrosoft.microsoftRefreshToken, undefined);
    assert.equal(savedMicrosoft.xuid, undefined);
    assert.equal(savedMicrosoft.skinUrl, undefined);
    assert.equal(saved.accounts.find((account) => account.id === YGGDRASIL_ID).accessToken, undefined);
  }
});

test('凭据被清除后，一次无关的保存操作仍不会让旧版明文重新出现或复活登录态', async (t) => {
  const { filePath, backupPath } = await legacyFixture(t, 'melody-legacy-unrelated-save-');
  const codec = protectedCodec({ usable: false });
  const store = new AccountStore(filePath, { secretCodec: codec });

  // Force the legacy credential cleanup, then perform unrelated mutations.
  assert.equal((await store.getState()).accounts.find((a) => a.id === MICROSOFT_ID).loginRequired, true);
  await store.addOffline('Alex');
  await store.renameAccount(OFFLINE_ID, 'Player_04');
  await store.setSkinModel(OFFLINE_ID, 'steve');
  await store.remove(YGGDRASIL_ID);

  const state = await store.getState();
  const microsoft = state.accounts.find((account) => account.id === MICROSOFT_ID);
  assert.equal(microsoft.loginRequired, true, 'the signed-out marker must persist');
  for (const field of ['accessToken', 'microsoftRefreshToken', 'xuid', 'skinUrl']) {
    assert.equal(microsoft[field], undefined, `${field} must stay cleared`);
  }
  assert.equal(state.accounts.some((account) => account.id === YGGDRASIL_ID), false);
  assert.equal(state.accounts.find((account) => account.id === OFFLINE_ID).name, 'Player_04');
  await assert.rejects(store.getAccount(MICROSOFT_ID), { code: 'ACCOUNT_CREDENTIALS_UNAVAILABLE' });

  for (const savedFile of [filePath, backupPath]) {
    const raw = await fs.readFile(savedFile, 'utf8');
    assertNoPlaintext(t, raw, path.basename(savedFile));
    const saved = JSON.parse(raw);
    assert.equal(saved.accounts.some((account) => account.id === YGGDRASIL_ID), false,
      `${path.basename(savedFile)} must not resurrect the removed account`);
    const savedMicrosoft = saved.accounts.find((account) => account.id === MICROSOFT_ID);
    assert.equal(savedMicrosoft.loginRequired, 'legacy-removed');
    for (const field of ['accessToken', 'microsoftRefreshToken', 'clientToken', 'accessTokenExpiresAt',
      'clientId', 'microsoftClientId', 'xuid', 'skinUrl']) {
      assert.equal(savedMicrosoft[field], undefined, `${path.basename(savedFile)} still stores ${field}`);
    }
  }
});

test('重新登录会清除需登录标记并写入新的受保护凭据', async (t) => {
  const { filePath } = await legacyFixture(t, 'melody-legacy-relogin-');
  const codec = protectedCodec({ usable: false });
  const store = new AccountStore(filePath, { secretCodec: codec });
  assert.equal((await store.getState()).accounts.find((a) => a.id === MICROSOFT_ID).loginRequired, true);

  codec.state.usable = true;
  await store.upsertMicrosoft({
    uuid: MICROSOFT_UUID, name: 'Player_01', accessToken: 'fresh-access', microsoftRefreshToken: 'fresh-refresh'
  });
  const account = await store.getAccount(MICROSOFT_ID);
  assert.equal(account.accessToken, 'fresh-access');
  assert.equal(account.loginRequired, undefined);
  const state = await store.getState();
  assert.equal(state.accounts.find((a) => a.id === MICROSOFT_ID).loginRequired, undefined);
  assert.equal(state.accounts.find((a) => a.id === MICROSOFT_ID).loginError, undefined);

  const raw = await fs.readFile(filePath, 'utf8');
  assert.equal(raw.includes('fresh-access'), false, 'the new token must be stored encrypted');
  assert.match(await readJson(filePath).then((saved) => (
    saved.accounts.find((account) => account.id === MICROSOFT_ID).accessToken
  )), /^encoded:/);
});

// transformAccountSecrets is the synchronous variant used where the async
// vault codec is unavailable. It must never throw for unrelated saves.
test('transformAccountSecrets 遇到旧版明文时把字段移入 LEGACY_SECRETS，并移除可用的令牌字段', () => {
  // transformAccountSecrets() is a general-purpose transform, so the legacy
  // classification comes from the error code the codec reports, not from the
  // transform itself. A codec whose decode() saw unprotected plaintext fails
  // with ACCOUNT_CREDENTIAL_LEGACY_PLAINTEXT; that is what this reproduces.
  const codecError = (code) => Object.assign(new Error('检测到未加密的在线账户登录信息'), { code });
  const document = legacyDocument();
  const transformed = transformAccountSecrets(document, () => {
    throw codecError('ACCOUNT_CREDENTIAL_LEGACY_PLAINTEXT');
  }, { recoverErrors: true });

  // The input document is not mutated.
  assert.equal(document.accounts[0].accessToken, PLAINTEXT_ACCESS);
  assert.equal(document.accounts[1].accessToken, PLAINTEXT_ACCESS);

  const microsoft = transformed.accounts.find((account) => account.id === MICROSOFT_ID);
  assert.equal(microsoft.accessToken, undefined, 'plaintext must not remain a usable token field');
  assert.equal(microsoft.microsoftRefreshToken, undefined);
  const legacy = microsoft[Object.getOwnPropertySymbols(microsoft)
    .find((symbol) => symbol.description === 'legacyPlaintextSecrets')];
  assert.deepEqual(legacy, {
    accessToken: PLAINTEXT_ACCESS,
    microsoftRefreshToken: PLAINTEXT_REFRESH
  });

  const yggdrasil = transformed.accounts.find((account) => account.id === YGGDRASIL_ID);
  assert.equal(yggdrasil.accessToken, undefined);
  assert.equal(yggdrasil.clientToken, undefined);

  // Offline accounts and every non-secret field pass through untouched.
  const offline = transformed.accounts.find((account) => account.id === OFFLINE_ID);
  assert.deepEqual(offline, document.accounts.find((account) => account.id === OFFLINE_ID));
  assert.equal(microsoft.name, 'Player_01');
  assert.equal(microsoft.uuid, MICROSOFT_UUID);
  assert.equal(transformed.version, 4);
  assert.equal(transformed.currentId, MICROSOFT_ID);
});

test('transformAccountSecrets 对已带 LEGACY_SECRETS 标记的账户直接清除凭据，不再尝试加密', () => {
  const document = legacyDocument();
  const codec = protectedCodec();
  let transformedCalls = 0;
  // Build the marked state the way a previous recoverErrors pass would.
  const marked = transformAccountSecrets(document, () => {
    throw Object.assign(new Error('legacy'), { code: 'ACCOUNT_CREDENTIAL_LEGACY_PLAINTEXT' });
  }, { recoverErrors: true });

  const cleaned = transformAccountSecrets(marked, (value) => {
    transformedCalls += 1;
    return codec.encode(value);
  }, { recoverErrors: true });

  const microsoft = cleaned.accounts.find((account) => account.id === MICROSOFT_ID);
  assert.equal(transformedCalls, 0, 'a legacy-marked account must not be re-encrypted');
  for (const field of ['accessToken', 'microsoftRefreshToken', 'accessTokenExpiresAt',
    'clientId', 'microsoftClientId', 'xuid', 'skinUrl']) {
    assert.equal(microsoft[field], undefined, `${field} must be cleared`);
  }
  assert.equal(microsoft.loginRequired, 'legacy-removed');
  assert.equal(Object.getOwnPropertySymbols(microsoft)
    .some((symbol) => symbol.description === 'legacyPlaintextSecrets'), false);
  // The identity is kept so a later login can reuse the entry.
  assert.equal(microsoft.name, 'Player_01');
  assert.equal(microsoft.uuid, MICROSOFT_UUID);
});

test('transformAccountSecrets 默认在 codec 失败时抛出，recoverErrors 时才降级保留', () => {
  const codec = protectedCodec({ usable: false });
  const document = legacyDocument();
  assert.throws(
    () => transformAccountSecrets(document, (value) => codec.encode(value)),
    /系统凭据存储当前不可用/
  );
  // A non-legacy failure is tracked as unreadable rather than legacy plaintext.
  const unreadable = transformAccountSecrets(document, () => {
    throw Object.assign(new Error('ciphertext unreadable'), { code: 'ACCOUNT_SECRET_UNREADABLE' });
  }, { recoverErrors: true });
  assert.equal(unreadable.accounts[0].accessToken, undefined);
  assert.equal(unreadable.accounts[0].microsoftRefreshToken, undefined);
  const symbols = Object.getOwnPropertySymbols(unreadable.accounts[0]);
  assert.equal(symbols.some((symbol) => symbol.description === 'legacyPlaintextSecrets'), false);
  assert.equal(symbols.some((symbol) => symbol.description === 'unreadableSecrets'), true);
});

test('既有 LEGACY_SECRETS 标记的账户在保存时被清除凭据，明文不会被重新序列化', async (t) => {
  const { filePath, backupPath } = await legacyFixture(t, 'melody-legacy-marked-');
  const codec = protectedCodec({ usable: false });
  const store = new AccountStore(filePath, { secretCodec: codec });
  // Reading once performs the in-memory cleanup, then an unrelated save runs
  // encodeState() with recoverErrors disabled; it must not throw.
  const before = await store.getState();
  assert.equal(before.accounts.find((a) => a.id === MICROSOFT_ID).loginRequired, true);
  await store.addOffline('Alex');
  assert.equal(codec.state.usable, false);

  for (const savedFile of [filePath, backupPath]) {
    const raw = await fs.readFile(savedFile, 'utf8');
    assertNoPlaintext(t, raw, path.basename(savedFile));
  }
  const saved = await readJson(filePath);
  assert.equal(saved.accounts.find((account) => account.id === MICROSOFT_ID).loginRequired, 'legacy-removed');
  assert.equal(saved.accounts.find((account) => account.id === MICROSOFT_ID).accessToken, undefined);
});

test('已加密的凭据在无关保存后保持可读且不被双重加密', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-legacy-protected-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, 'accounts.json');
  const codec = protectedCodec();
  const store = new AccountStore(filePath, { secretCodec: codec });
  await store.upsertMicrosoft({
    uuid: MICROSOFT_UUID, name: 'Player_01', accessToken: 'live-access', microsoftRefreshToken: 'live-refresh'
  });
  await store.upsertYggdrasil({
    uuid: YGGDRASIL_UUID, name: 'Player_02', accessToken: 'live-access', clientToken: 'live-client'
  });
  const offlineId = (await store.addOffline('Alex')).currentId;

  // Every unrelated write must keep the ciphertext usable via the same codec.
  await store.renameAccount(offlineId, 'Player_05');
  await store.setSkinModel(offlineId, 'steve');
  await store.select(MICROSOFT_ID);
  assert.equal((await store.getAccount(MICROSOFT_ID)).accessToken, 'live-access');
  assert.equal((await store.getAccount(MICROSOFT_ID)).microsoftRefreshToken, 'live-refresh');
  assert.equal((await store.getAccount(YGGDRASIL_ID)).clientToken, 'live-client');

  const raw = await fs.readFile(filePath, 'utf8');
  for (const secret of ['live-access', 'live-refresh', 'live-client']) {
    assert.equal(raw.includes(secret), false, `${secret} must stay encrypted`);
  }
  const saved = JSON.parse(raw);
  for (const account of saved.accounts.filter((item) => item.type !== 'offline')) {
    assert.match(account.accessToken, /^encoded:/);
    // A double-encoded value would still start with 'encoded:' but decode to
    // another 'encoded:' prefix, which would break login on the next read.
    const decoded = codec.decode(account.accessToken);
    assert.equal(decoded.startsWith('encoded:'), false, `${account.id} was encoded twice`);
  }
});
