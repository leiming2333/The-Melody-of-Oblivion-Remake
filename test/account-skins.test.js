const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createModule } = require('../src/main/worker-modules/account-skins');
const { AccountStore, skinUrlFromProfile } = require('../src/main/accounts/account-store');

const MICROSOFT_UUID = '01234567-89ab-cdef-0123-456789abcdef';
const YGGDRASIL_UUID = 'fedcba98-7654-3210-fedc-ba9876543210';
const MOJANG_TEXTURE = 'https://textures.minecraft.net/texture/0123456789abcdef';
const LITTLESKIN_TEXTURE = 'https://littleskin.cn/textures/0123456789abcdef';

// The worker module only ever talks to the main process through callMain().
// These fixtures use the real AccountStore so that updateSkin's own token
// comparison runs instead of being replaced by a mock of the caller.
function textureProfile(url) {
  return {
    properties: [{
      name: 'textures',
      value: Buffer.from(JSON.stringify({ textures: { SKIN: { url } } })).toString('base64')
    }]
  };
}

function jsonResponse(profile, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: async () => {
      if (profile instanceof Error) throw profile;
      return profile;
    }
  };
}

function harness(store, account, { response } = {}) {
  const calls = [];
  const module = createModule({
    callMain(method, args) {
      calls.push([method, ...args]);
      if (method === 'getAccount') return Promise.resolve(account);
      if (method === 'updateSkin') return store.updateSkin(args[0], args[1], args[2]);
      throw new Error(`unexpected main call: ${method}`);
    }
  });
  return {
    calls,
    refreshSkin: (accountId = account?.id, signal = new AbortController().signal) => (
      module.refreshSkin(accountId, { signal, response })
    ),
    module
  };
}

// The worker forks with stdio: ['ignore', ...], so capture fetch through a
// scoped replacement that is always restored before the test ends.
async function withFetch(t, respond) {
  const requested = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    requested.push([url, options]);
    return respond(url, options);
  };
  t.after(() => { globalThis.fetch = realFetch; });
  return requested;
}

async function storeFixture(t, prefix) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, 'accounts.json');
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`sealed:${value}`, 'utf8'),
    decryptString: (value) => value.toString('utf8').replace(/^sealed:/, '')
  };
  const store = new AccountStore(filePath, {
    secretCodec: {
      encode: (value) => `encoded:${Buffer.from(safeStorage.encryptString(value)).toString('base64')}`,
      decode: (value) => safeStorage.decryptString(Buffer.from(value.slice('encoded:'.length), 'base64'))
    }
  });
  return { root, filePath, store };
}

test('Microsoft 账户走 sessionserver.mojang.com 且选用 textures.minecraft.net 白名单', async (t) => {
  const { store, filePath } = await storeFixture(t, 'melody-skins-provider-ms-');
  const state = await store.upsertMicrosoft({
    uuid: MICROSOFT_UUID, name: 'Player_01', accessToken: 'ms-token', microsoftRefreshToken: 'ms-refresh'
  });
  const accountId = state.currentId;
  // Cookies/caches must survive the skin update untouched.
  const account = await store.getAccount(accountId);

  const requested = await withFetch(t, () => jsonResponse(textureProfile(MOJANG_TEXTURE)));
  const h = harness(store, account);

  const result = await h.refreshSkin(accountId);
  assert.equal(requested.length, 1);
  assert.equal(
    requested[0][0],
    'https://sessionserver.mojang.com/session/minecraft/profile/0123456789abcdef0123456789abcdef?unsigned=false'
  );
  assert.ok(requested[0][1].signal, 'fetch must be cancellable with a timeout signal');
  assert.deepEqual(h.calls.map(([method]) => method), ['getAccount', 'updateSkin']);
  assert.equal(h.calls[1][1], accountId);
  assert.equal(h.calls[1][2], MOJANG_TEXTURE);
  assert.equal(result.current.skinUrl, MOJANG_TEXTURE);
  assert.equal((await store.getAccount(accountId)).skinUrl, MOJANG_TEXTURE);
  assert.match(await fs.readFile(filePath, 'utf8'), /textures\.minecraft\.net/);
  assert.equal(account.uuid, MICROSOFT_UUID);
});

test('LittleSkin 账户走 littleskin.cn sessionserver 且选用 littleskin.cn 白名单', async (t) => {
  const { store } = await storeFixture(t, 'melody-skins-provider-ls-');
  const state = await store.upsertYggdrasil({
    uuid: YGGDRASIL_UUID, name: 'Player_02', accessToken: 'ls-token', clientToken: 'ls-client'
  });
  const accountId = state.currentId;
  const account = await store.getAccount(accountId);

  const requested = await withFetch(t, () => jsonResponse(textureProfile(LITTLESKIN_TEXTURE)));
  const h = harness(store, account);

  const result = await h.refreshSkin(accountId);
  assert.deepEqual(requested.map(([url]) => url), [
    'https://littleskin.cn/api/yggdrasil/sessionserver/session/minecraft/profile/fedcba9876543210fedcba9876543210?unsigned=false'
  ]);
  assert.ok(requested[0][1].signal);
  assert.deepEqual(h.calls.map(([method]) => method), ['getAccount', 'updateSkin']);
  assert.equal(h.calls[1][2], LITTLESKIN_TEXTURE);
  assert.equal(result.current.skinUrl, LITTLESKIN_TEXTURE);
  assert.equal(account.type, 'yggdrasil');
});

test('两条 provider 分支各自拒绝对方的皮肤域名', async (t) => {
  const { store } = await storeFixture(t, 'melody-skins-cross-domain-');
  const microsoftId = (await store.upsertMicrosoft({
    uuid: MICROSOFT_UUID, name: 'Player_01', accessToken: 'ms-token', microsoftRefreshToken: 'ms-refresh'
  })).currentId;
  const yggdrasilId = (await store.upsertYggdrasil({
    uuid: YGGDRASIL_UUID, name: 'Player_02', accessToken: 'ls-token', clientToken: 'ls-client'
  })).currentId;
  const microsoft = await store.getAccount(microsoftId);
  const yggdrasil = await store.getAccount(yggdrasilId);

  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  // A Microsoft profile advertising a LittleSkin texture must not be trusted.
  globalThis.fetch = async () => jsonResponse(textureProfile(LITTLESKIN_TEXTURE));
  await assert.rejects(
    harness(store, microsoft).refreshSkin(microsoftId),
    /玩家档案没有可用皮肤/
  );
  assert.equal((await store.getState()).accounts.find((a) => a.id === microsoftId).skinUrl, undefined);

  // A LittleSkin profile advertising a Mojang texture must not be trusted either.
  globalThis.fetch = async () => jsonResponse(textureProfile(MOJANG_TEXTURE));
  await assert.rejects(
    harness(store, yggdrasil).refreshSkin(yggdrasilId),
    /玩家档案没有可用皮肤/
  );
  assert.equal((await store.getState()).accounts.find((a) => a.id === yggdrasilId).skinUrl, undefined);
});

test('离线账户与未知账户类型在发出任何网络请求前就被拒绝', async (t) => {
  const { store } = await storeFixture(t, 'melody-skins-unsupported-');
  const offlineId = (await store.addOffline('Player_01')).currentId;
  const offline = await store.getAccount(offlineId);

  let fetched = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetched = true; return jsonResponse(textureProfile(MOJANG_TEXTURE)); };
  t.after(() => { globalThis.fetch = realFetch; });

  const offlineHarness = harness(store, offline);
  await assert.rejects(offlineHarness.refreshSkin(offlineId), /当前账户不支持在线皮肤同步/);
  assert.equal(fetched, false);
  assert.deepEqual(offlineHarness.calls, [['getAccount', offlineId]]);

  // getAccount() may resolve null for an account removed between calls.
  for (const missing of [null, undefined]) {
    const h = harness(store, missing);
    await assert.rejects(h.refreshSkin('microsoft:gone'), /当前账户不支持在线皮肤同步/);
    assert.deepEqual(h.calls, [['getAccount', 'microsoft:gone']]);
  }
  // Any other type value (including the offline one carried by an unexpected record) is unsupported.
  const odd = harness(store, { ...offline, type: 'offline', accessToken: 'token' });
  await assert.rejects(odd.refreshSkin(offlineId), /当前账户不支持在线皮肤同步/);
  assert.equal(fetched, false);
});

test('HTTP 非 2xx 响应抛出带状态码的错误且不写账户', async (t) => {
  const { store } = await storeFixture(t, 'melody-skins-http-error-');
  const microsoftId = (await store.upsertMicrosoft({
    uuid: MICROSOFT_UUID, name: 'Player_01', accessToken: 'ms-token', microsoftRefreshToken: 'ms-refresh'
  })).currentId;
  const microsoft = await store.getAccount(microsoftId);

  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  for (const status of [401, 403, 404, 500]) {
    globalThis.fetch = async () => jsonResponse(undefined, { ok: false, status });
    const h = harness(store, microsoft);
    await assert.rejects(h.refreshSkin(microsoftId), new RegExp(`皮肤同步失败：HTTP ${status}`));
    assert.deepEqual(h.calls.map(([method]) => method), ['getAccount']);
  }
  assert.equal((await store.getAccount(microsoftId)).skinUrl, undefined);
  assert.equal(microsoft.accessToken, 'ms-token');
});

test('档案里没有可用皮肤时抛出明确错误', async (t) => {
  const { store } = await storeFixture(t, 'melody-skins-no-skin-');
  const microsoftId = (await store.upsertMicrosoft({
    uuid: MICROSOFT_UUID, name: 'Player_01', accessToken: 'ms-token', microsoftRefreshToken: 'ms-refresh'
  })).currentId;
  const microsoft = await store.getAccount(microsoftId);

  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const profiles = [
    {},
    { properties: [] },
    { properties: [{ name: 'textures' }] },
    textureProfile('https://evil.com/steve.png'),
    textureProfile('javascript:alert(1)'),
    textureProfile('//evil.com/steve.png'),
    textureProfile('data:image/png;base64,iVBORw0KGgo='),
    textureProfile('https://textures.minecraft.net.evil.com/texture/abc'),
    textureProfile('https://user:pass@textures.minecraft.net/texture/abc'),
    textureProfile('https://textures.minecraft.net/not-a-texture/abc')
  ];
  for (const profile of profiles) {
    globalThis.fetch = async () => jsonResponse(profile);
    const h = harness(store, microsoft);
    await assert.rejects(h.refreshSkin(microsoftId), /玩家档案没有可用皮肤/);
    assert.deepEqual(h.calls.map(([method]) => method), ['getAccount'], JSON.stringify(profile));
  }
  // Malformed JSON in the textures property is rejected, not thrown upward.
  globalThis.fetch = async () => jsonResponse({ properties: [{ name: 'textures', value: '!!!not-base64!!!' }] });
  await assert.rejects(harness(store, microsoft).refreshSkin(microsoftId), /玩家档案没有可用皮肤/);
  assert.equal((await store.getAccount(microsoftId)).skinUrl, undefined);
});

test('profile 里混入其它属性时仍取 textures 属性里的皮肤地址', async (t) => {
  const { store } = await storeFixture(t, 'melody-skins-property-order-');
  const microsoftId = (await store.upsertMicrosoft({
    uuid: MICROSOFT_UUID, name: 'Player_01', accessToken: 'ms-token', microsoftRefreshToken: 'ms-refresh'
  })).currentId;
  const microsoft = await store.getAccount(microsoftId);

  await withFetch(t, () => jsonResponse({
    id: '0123456789abcdef0123456789abcdef',
    name: 'Player_01',
    properties: [
      { name: 'other', value: 'anything' },
      { name: 'uploadableTextures', value: 'skin,cape' },
      { name: 'textures', value: textureProfile(MOJANG_TEXTURE).properties[0].value }
    ]
  }));
  const result = await harness(store, microsoft).refreshSkin(microsoftId);
  assert.equal(result.current.skinUrl, MOJANG_TEXTURE);

  // The Mojang profile format carries exactly one 'textures' property. If a
  // server sends duplicates, only the first one is ever read: a malformed
  // first property yields "no usable skin" instead of falling back to a later
  // valid property. This is current behaviour, asserted here so a change is
  // deliberate.
  const malformedFirst = { properties: [{
    name: 'textures',
    value: Buffer.from(JSON.stringify({ textures: { SKIN: { url: 'https://evil.com/x.png' } } })).toString('base64')
  }, { name: 'textures', value: textureProfile(MOJANG_TEXTURE).properties[0].value }] };
  await withFetch(t, () => jsonResponse(malformedFirst));
  await assert.rejects(harness(store, microsoft).refreshSkin(microsoftId), /玩家档案没有可用皮肤/);
  assert.equal((await store.getAccount(microsoftId)).skinUrl, MOJANG_TEXTURE);
});

test('token 已变更时 updateSkin 不写入皮肤（竞态防护）', async (t) => {
  const { store } = await storeFixture(t, 'melody-skins-token-race-');
  const before = await store.upsertMicrosoft({
    uuid: MICROSOFT_UUID, name: 'Player_01', accessToken: 'stale-token', microsoftRefreshToken: 'ms-refresh'
  });
  const accountId = before.currentId;
  const stale = await store.getAccount(accountId);
  assert.equal(stale.accessToken, 'stale-token');

  // Another login refreshes credentials while the skin request is in flight.
  await store.upsertMicrosoft({
    uuid: MICROSOFT_UUID, name: 'Player_01', accessToken: 'fresh-token', microsoftRefreshToken: 'ms-refresh'
  });

  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async () => jsonResponse(textureProfile(MOJANG_TEXTURE));

  const h = harness(store, stale);
  const result = await h.refreshSkin(accountId);
  assert.deepEqual(h.calls.map(([method]) => method), ['getAccount', 'updateSkin']);
  assert.equal(h.calls[1][3], 'stale-token', 'the capture-time token is the expected token');
  // The stale write is silently dropped: same shape as a successful call, but no skin change.
  assert.equal(result.current.skinUrl, undefined);
  assert.equal(result.accounts.find((a) => a.id === accountId).skinUrl, undefined);
  assert.equal((await store.getAccount(accountId)).skinUrl, undefined);
  assert.equal((await store.getAccount(accountId)).accessToken, 'fresh-token');
});

test('token 未变更时 updateSkin 写入皮肤并使 fresh token 保持不变', async (t) => {
  const { store } = await storeFixture(t, 'melody-skins-token-match-');
  const state = await store.upsertMicrosoft({
    uuid: MICROSOFT_UUID, name: 'Player_01', accessToken: 'current-token', microsoftRefreshToken: 'ms-refresh'
  });
  const accountId = state.currentId;
  const account = await store.getAccount(accountId);

  const updated = await store.updateSkin(accountId, MOJANG_TEXTURE, account.accessToken);
  assert.equal(updated.current.skinUrl, MOJANG_TEXTURE);
  assert.equal((await store.getAccount(accountId)).accessToken, 'current-token');

  // Only the current token authorizes a write; an older one is ignored.
  const ignored = await store.updateSkin(accountId, 'https://textures.minecraft.net/texture/ffffffffffffffff', 'older-token');
  assert.equal(ignored.current.skinUrl, MOJANG_TEXTURE);
  assert.equal((await store.getAccount(accountId)).skinUrl, MOJANG_TEXTURE);
});

test('token 已变更时非法皮肤地址也不会抛错（匹配失败先于校验）', async (t) => {
  const { store } = await storeFixture(t, 'melody-skins-race-invalid-');
  const accountId = (await store.upsertMicrosoft({
    uuid: MICROSOFT_UUID, name: 'Player_01', accessToken: 'stale-token', microsoftRefreshToken: 'ms-refresh'
  })).currentId;
  const stale = await store.getAccount(accountId);
  await store.upsertMicrosoft({
    uuid: MICROSOFT_UUID, name: 'Player_01', accessToken: 'fresh-token', microsoftRefreshToken: 'ms-refresh'
  });

  const result = await store.updateSkin(accountId, 'javascript:alert(1)', stale.accessToken);
  assert.equal(result.current.skinUrl, undefined);
  assert.equal((await store.getAccount(accountId)).skinUrl, undefined);

  // With the current token the same URL is rejected as unusable instead.
  await assert.rejects(
    store.updateSkin(accountId, 'javascript:alert(1)', 'fresh-token'),
    /玩家档案没有可用皮肤/
  );
  await assert.rejects(
    store.updateSkin(accountId, 'https://littleskin.cn/textures/x.png', 'fresh-token'),
    /玩家档案没有可用皮肤/
  );
  assert.equal((await store.getAccount(accountId)).skinUrl, undefined);
});

test('updateSkin 对不存在或已登出的账户静默返回当前状态', async (t) => {
  const { store } = await storeFixture(t, 'melody-skins-missing-');
  const accountId = (await store.upsertMicrosoft({
    uuid: MICROSOFT_UUID, name: 'Player_01', accessToken: 'ms-token', microsoftRefreshToken: 'ms-refresh'
  })).currentId;

  const missing = await store.updateSkin('microsoft:nonexistent', MOJANG_TEXTURE, 'ms-token');
  assert.equal(missing.accounts.length, 1);
  assert.equal(missing.current.skinUrl, undefined);

  // Signing out rewrites the file; a late skin write with the old token must be dropped.
  await store.signOut(accountId);
  const afterSignOut = await store.updateSkin(accountId, MOJANG_TEXTURE, 'ms-token');
  assert.equal(afterSignOut.accounts[0].skinUrl, undefined);
  assert.equal(afterSignOut.accounts[0].loginRequired, true);
});

test('skinUrlFromProfile 域名白名单：合法域名通过，欺骗性地址全部被拒', () => {
  const allowed = [
    'https://textures.minecraft.net/texture/0123456789abcdef',
    'http://textures.minecraft.net/texture/0123456789abcdef',
    'https://TEXTURES.MINECRAFT.NET/texture/0123456789ABCDEF',
    'https://textures.minecraft.net/texture/0123456789abcdef?width=64#frag'
  ];
  for (const url of allowed) {
    const resolved = skinUrlFromProfile(textureProfile(url));
    assert.equal(typeof resolved, 'string', url);
    assert.match(resolved, /^https:\/\/textures\.minecraft\.net\/texture\//i);
    assert.equal(new URL(resolved).protocol, 'https:', `${url} must be upgraded to https`);
    assert.equal(new URL(resolved).hash, '', `${url} must drop the fragment`);
  }

  const rejected = [
    'https://evil.com/steve.png',
    'http://evil.com/texture/0123456789abcdef',
    'javascript:alert(1)',
    'javascript:fetch("https://textures.minecraft.net/texture/a")',
    '//evil.com/steve.png',
    '//textures.minecraft.net/texture/0123456789abcdef',
    'data:image/png;base64,iVBORw0KGgo=',
    'data:text/html,<img src=x>',
    'https://textures.minecraft.net.evil.com/texture/0123456789abcdef',
    'https://eviltxtures.minecraft.net/texture/0123456789abcdef',
    'https://evil.com/?u=https://textures.minecraft.net/texture/abc',
    'https://user:pass@textures.minecraft.net/texture/0123456789abcdef',
    'https://textures.minecraft.net:8443/texture/0123456789abcdef',
    'ftp://textures.minecraft.net/texture/0123456789abcdef',
    'file:///etc/passwd',
    '',
    '   ',
    'not a url at all'
  ];
  for (const url of rejected) {
    assert.equal(skinUrlFromProfile(textureProfile(url)), undefined, `${JSON.stringify(url)} must be rejected`);
  }

  // Non-string and missing urls are rejected without throwing.
  for (const value of [undefined, null, 42, {}, []]) {
    assert.equal(skinUrlFromProfile(textureProfile(value)), undefined, JSON.stringify(value));
  }
});

test('skinUrlFromProfile 允许 littleskin.cn 及其子域，但拒绝相似域名', () => {
  const allow = ['littleskin.cn'];
  assert.equal(
    skinUrlFromProfile(textureProfile('https://littleskin.cn/textures/abc.png'), allow),
    'https://littleskin.cn/textures/abc.png'
  );
  assert.equal(
    skinUrlFromProfile(textureProfile('https://tex.littleskin.cn/textures/abc.png'), allow),
    'https://tex.littleskin.cn/textures/abc.png'
  );
  for (const url of [
    'https://evillittleskin.cn/textures/abc.png',
    'https://littleskin.cn.evil.com/textures/abc.png',
    'https://evil.com/littleskin.cn/textures/abc.png',
    'https://littleskin.cn:8443/textures/abc.png',
    'https://u:p@littleskin.cn/textures/abc.png',
    'javascript:alert(1)',
    '//littleskin.cn/textures/abc.png',
    'data:image/png;base64,iVBORw0KGgo='
  ]) {
    assert.equal(skinUrlFromProfile(textureProfile(url), allow), undefined, `${url} must be rejected`);
  }
  // The default allow-list never accepts a LittleSkin texture.
  assert.equal(
    skinUrlFromProfile(textureProfile('https://littleskin.cn/textures/abc.png')),
    undefined
  );
});

test('skinUrlFromProfile 只读取 textures 属性，不读其它属性或字段', () => {
  const value = textureProfile(MOJANG_TEXTURE).properties[0].value;
  const variants = [
    {},
    { properties: undefined },
    { properties: null },
    { properties: [{ name: 'other', value }] },
    { properties: [{ value }] },
    { properties: [{ name: 'textures', value: 123 }] },
    { properties: [{ name: 'textures', value: '' }] },
    { properties: [{ name: 'textures', value: Buffer.from('not json').toString('base64') }] },
    { properties: [{ name: 'textures', value: Buffer.from('{"textures":{}}').toString('base64') }] },
    { properties: [{ name: 'textures', value: Buffer.from('{"textures":{"CAPE":{"url":"' + MOJANG_TEXTURE + '"}}}').toString('base64') }] },
    // A plain top-level skinUrl is not part of the Mojang profile format.
    { skinUrl: MOJANG_TEXTURE },
    { properties: [], textures: { SKIN: { url: MOJANG_TEXTURE } } }
  ];
  for (const profile of variants) {
    assert.equal(skinUrlFromProfile(profile), undefined, JSON.stringify(profile));
  }
  assert.equal(skinUrlFromProfile(undefined), undefined);
  assert.equal(skinUrlFromProfile(null), undefined);
});

test('skinUrlFromProfile 在 properties 不是数组时抛 TypeError（当前行为，见交付说明）', () => {
  // `profile?.properties?.find(...)` is not guarded against a non-array
  // `properties`. A hostile or corrupted profile therefore escapes
  // skinUrlFromProfile as a TypeError instead of the documented
  // "no usable skin" result. Asserted as current behaviour; see report.
  const valid = textureProfile(MOJANG_TEXTURE).properties[0].value;
  assert.throws(() => skinUrlFromProfile({ properties: valid }), TypeError);
  assert.throws(() => skinUrlFromProfile({ properties: { name: 'textures', value: valid } }), TypeError);
  assert.throws(() => skinUrlFromProfile({ properties: 'textures' }), TypeError);
  // An array containing null entries is still tolerated.
  assert.equal(skinUrlFromProfile({ properties: [null, { name: 'textures', value: valid }] }), MOJANG_TEXTURE);
});
