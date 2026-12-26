const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { AccountStore } = require('../src/main/accounts/account-store');
const {
  DEVICE_CODE_ENDPOINT,
  MICROSOFT_SCOPE,
  MicrosoftAuthManager,
  TOKEN_ENDPOINT,
  exchangeMicrosoftForMinecraft,
  hyphenateUuid,
  validateClientId,
  xstsErrorMessage
} = require('../src/main/accounts/microsoft-auth');

const CLIENT_ID = '11111111-2222-3333-4444-555555555555';

test('过期授权及常见 Microsoft 服务错误提供处理指引且不覆盖已保存账户', async () => {
  const cases = [
    [{ error: 'invalid_grant', error_description: 'AADSTS70000: The grant is expired. The user must sign in again. Trace ID: trace-secret' }, /登录已失效.*无需先删除账户.*AADSTS70000/, true],
    [{ error: 'invalid_grant' }, /登录已失效/, true],
    [{ error_codes: [700082] }, /登录已失效.*AADSTS700082/, true],
    [{ error_description: 'The refresh token expired. The user must sign in again.' }, /登录已失效/, true],
    [{ error: 'interaction_required', error_description: 'AADSTS50076: MFA required' }, /额外验证.*浏览器.*AADSTS50076/, true],
    [{ error: 'invalid_client' }, /配置不可用.*更新启动器/],
    [{ error: 'server_error' }, /服务暂时不可用.*稍后重试/],
    [{ error: 'access_denied' }, /授权被拒绝.*允许授权/],
    [{ error: 'expired_token' }, /登录代码已过期.*新代码/, true]
  ];
  for (const [payload, expected, reauthenticationRequired = false] of cases) {
    let saved = false;
    const manager = new MicrosoftAuthManager({
      clientId: CLIENT_ID,
      accountStore: { upsertMicrosoft() { saved = true; } },
      fetchImpl: async () => jsonResponse(payload, 400)
    });
    await assert.rejects(manager.ensureAccount({
      type: 'microsoft', microsoftClientId: CLIENT_ID,
      microsoftRefreshToken: 'old-refresh', accessTokenExpiresAt: 0
    }), (error) => {
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /trace-secret/);
      assert.equal(error.code === 'MICROSOFT_AUTH_EXPIRED', reauthenticationRequired);
      return true;
    });
    assert.equal(saved, false);
  }
});

test('transient Microsoft refresh failures do not mark the account as signed out', async () => {
  const manager = new MicrosoftAuthManager({
    clientId: CLIENT_ID,
    fetchImpl: async () => jsonResponse({ error: 'server_error' }, 503)
  });
  await assert.rejects(manager.ensureAccount({
    type: 'microsoft', microsoftClientId: CLIENT_ID,
    microsoftRefreshToken: 'refresh', accessTokenExpiresAt: 0
  }), (error) => error.code !== 'MICROSOFT_AUTH_EXPIRED');
});

test('Microsoft refresh preserves a selection change but a late rotated token cannot undo sign-out', async (t) => {
  for (const action of ['select', 'sign-out']) {
    await t.test(action, async (t) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-refresh-selection-'));
      t.after(() => fs.rm(root, { recursive: true, force: true }));
      const accountStore = new AccountStore(path.join(root, 'accounts.json'));
      const offlineId = (await accountStore.addOffline('Steve')).currentId;
      const microsoftId = (await accountStore.upsertMicrosoft({
        uuid: '01234567-89ab-cdef-0123-456789abcdef', name: 'Player_01',
        accessToken: 'old-access', microsoftRefreshToken: 'old-refresh',
        microsoftClientId: CLIENT_ID, accessTokenExpiresAt: 0
      })).currentId;
      let entered, release;
      const requested = new Promise((resolve) => { entered = resolve; });
      const allowed = new Promise((resolve) => { release = resolve; });
      const responses = [
        jsonResponse({ access_token: 'new-ms-token', refresh_token: 'new-refresh' }),
        ...minecraftExchangeResponses()
      ];
      const manager = new MicrosoftAuthManager({
        clientId: CLIENT_ID, accountStore,
        fetchImpl: async (url) => {
          if (url === TOKEN_ENDPOINT) {
            entered();
            await allowed;
          }
          return responses.shift();
        }
      });
      const refreshing = manager.ensureAccount(await accountStore.getCurrentAccount());
      await requested;
      try {
        if (action === 'select') await accountStore.select(offlineId);
        else await accountStore.signOut(microsoftId);
      } finally {
        release();
      }
      if (action === 'select') {
        const refreshed = await refreshing;
        assert.equal(refreshed.id, microsoftId);
        assert.equal(refreshed.accessToken, 'minecraft-token');
        assert.equal(refreshed.microsoftRefreshToken, 'new-refresh');
        assert.equal((await accountStore.getState()).currentId, offlineId);
      } else {
        await assert.rejects(refreshing, { code: 'ACCOUNT_REFRESH_DISCARDED' });
        const state = await accountStore.getState();
        assert.equal(state.currentId, null);
        assert.equal(state.accounts.find((entry) => entry.id === microsoftId).loginRequired, true);
        await assert.rejects(accountStore.getAccount(microsoftId), /已退出登录.*重新登录/);
        const persisted = await Promise.all([accountStore.filePath, `${accountStore.filePath}.bak`].map(async (file) => (
          Buffer.from(await fs.readFile(file, 'utf8'), 'utf8').toString('utf8')
        )));
        assert.ok(persisted.every((text) => !text.includes('new-refresh') && !text.includes('minecraft-token')));
      }
    });
  }
});

test('a late Microsoft refresh cannot resurrect a deleted account or overwrite a newer login', async (t) => {
  for (const action of ['remove', 'new-login']) {
    await t.test(action, async (t) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-refresh-race-'));
      t.after(() => fs.rm(root, { recursive: true, force: true }));
      const accountStore = new AccountStore(path.join(root, 'accounts.json'));
      const offlineId = (await accountStore.addOffline('Steve')).currentId;
      const profile = { uuid: '01234567-89ab-cdef-0123-456789abcdef', name: 'Player_01',
        microsoftClientId: CLIENT_ID, accessToken: 'old-access', microsoftRefreshToken: 'old-refresh',
        accessTokenExpiresAt: 0 };
      const id = (await accountStore.upsertMicrosoft(profile)).currentId;
      let entered, release;
      const requested = new Promise((resolve) => { entered = resolve; });
      const allowed = new Promise((resolve) => { release = resolve; });
      const responses = [jsonResponse({ access_token: 'new-ms-token', refresh_token: 'late-refresh' }),
        ...minecraftExchangeResponses()];
      const manager = new MicrosoftAuthManager({ clientId: CLIENT_ID, accountStore,
        fetchImpl: async (url) => {
          if (url === TOKEN_ENDPOINT) { entered(); await allowed; }
          return responses.shift();
        } });
      const refreshing = manager.ensureAccount(await accountStore.getCurrentAccount());
      await requested;
      try {
        if (action === 'remove') await accountStore.remove(id);
        else await accountStore.upsertMicrosoft({ ...profile, accessToken: 'newer-login-access',
          microsoftRefreshToken: 'newer-login-refresh' });
      } finally { release(); }
      await assert.rejects(refreshing, { code: 'ACCOUNT_REFRESH_DISCARDED' });
      const state = await accountStore.getState();
      if (action === 'remove') {
        assert.deepEqual(state.accounts.map((entry) => entry.id), [offlineId]);
        assert.equal(await accountStore.getAccount(id), null);
        for (const file of [accountStore.filePath, `${accountStore.filePath}.bak`]) {
          assert.equal((await fs.readFile(file, 'utf8')).includes('new-refresh'), false);
          assert.equal((await fs.readFile(file, 'utf8')).includes('minecraft-token'), false);
        }
      } else {
        assert.equal(state.currentId, id);
        const current = await accountStore.getAccount(id);
        assert.equal(current.accessToken, 'newer-login-access');
        assert.equal(current.microsoftRefreshToken, 'newer-login-refresh');
      }
    });
  }
});

test('读取授权响应时保留超时、断网和无效 JSON 错误', async () => {
  for (const [error, expected] of [
    [new DOMException('timed out', 'TimeoutError'), /连接超时/],
    [new TypeError('connection terminated'), /连接失败.*connection terminated/],
    [new SyntaxError('invalid JSON'), /无效的 JSON 响应/]
  ]) {
    const manager = new MicrosoftAuthManager({
      clientId: CLIENT_ID,
      fetchImpl: async () => ({ ok: true, json: async () => { throw error; } })
    });
    await assert.rejects(manager.begin(1), expected);
    assert.equal(manager.sessions.size, 0);
  }
});

test('取消读取令牌响应不会保存账户，并清理登录会话', async () => {
  let manager;
  let sessionId;
  let saved = false;
  manager = new MicrosoftAuthManager({
    clientId: CLIENT_ID,
    accountStore: { upsertMicrosoft() { saved = true; } },
    fetchImpl: async (url) => url === DEVICE_CODE_ENDPOINT
      ? jsonResponse({ device_code: 'device', user_code: 'ABCD-EFGH' })
      : { ok: true, json: async () => {
        manager.cancel(sessionId, 1);
        throw new DOMException('aborted', 'AbortError');
      } }
  });
  sessionId = (await manager.begin(1)).sessionId;
  await assert.rejects(manager.complete(sessionId, 1), /登录已取消/);
  assert.equal(saved, false);
  assert.equal(manager.sessions.size, 0);
});

test('窗口在设备代码请求期间关闭会取消请求并清理登录会话', async () => {
  let requestStarted;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  const manager = new MicrosoftAuthManager({
    clientId: CLIENT_ID,
    fetchImpl: async (_url, options) => new Promise((_resolve, reject) => {
      requestStarted();
      options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    })
  });
  const beginning = manager.begin(7);
  await started;
  manager.cancelOwner(7);
  await assert.rejects(beginning, /登录已取消/);
  assert.equal(manager.sessions.size, 0);
});

test('同一 Microsoft 登录会话不能并发完成', async () => {
  let waiting;
  const enteredWait = new Promise((resolve) => { waiting = resolve; });
  const manager = new MicrosoftAuthManager({
    clientId: CLIENT_ID,
    fetchImpl: async (url) => url === DEVICE_CODE_ENDPOINT
      ? jsonResponse({ device_code: 'device', user_code: 'ABCD-EFGH' })
      : jsonResponse({ error: 'authorization_pending' }, 400),
    wait: (_milliseconds, signal) => new Promise((_resolve, reject) => {
      waiting();
      signal.addEventListener('abort', () => reject(new Error('Microsoft 登录已取消')), { once: true });
    })
  });
  const session = await manager.begin(7);
  const first = manager.complete(session.sessionId, 7);
  await enteredWait;
  await assert.rejects(manager.complete(session.sessionId, 7), /正在处理中/);
  manager.cancel(session.sessionId, 7);
  await assert.rejects(first, /登录已取消/);
});

test('皮肤备用服务失败不影响登录和过期令牌刷新', async () => {
  for (const refresh of [false, true]) {
    const responses = minecraftExchangeResponses();
    responses[4] = jsonResponse({ id: '0123456789abcdef0123456789abcdef', name: 'Player_01', skins: [] });
    if (refresh) responses.unshift(jsonResponse({ access_token: 'new-ms-token', refresh_token: 'rotated-refresh' }));
    const fetchImpl = async () => {
      if (responses.length) return responses.shift();
      throw new TypeError('skin service unavailable');
    };
    let account;
    if (refresh) {
      const manager = new MicrosoftAuthManager({
        clientId: CLIENT_ID, fetchImpl,
        accountStore: {
          async upsertMicrosoft(value) { account = value; },
          async getAccount() { return account; }
        }
      });
      account = await manager.ensureAccount({ type: 'microsoft', microsoftClientId: CLIENT_ID, microsoftRefreshToken: 'old-refresh', accessTokenExpiresAt: 0 });
      assert.equal(account.microsoftRefreshToken, 'rotated-refresh');
    } else {
      account = await exchangeMicrosoftForMinecraft({ clientId: CLIENT_ID, accessToken: 'ms-token', refreshToken: 'refresh', fetchImpl });
    }
    assert.equal(account.name, 'Player_01');
    assert.equal(account.accessToken, 'minecraft-token');
    assert.equal(account.skinUrl, undefined);
  }
});

test('皮肤备用请求期间取消仍然终止登录', async () => {
  const controller = new AbortController();
  const responses = minecraftExchangeResponses();
  responses[4] = jsonResponse({ id: '0123456789abcdef0123456789abcdef', name: 'Player_01', skins: [] });
  await assert.rejects(exchangeMicrosoftForMinecraft({
    clientId: CLIENT_ID, accessToken: 'ms-token', signal: controller.signal,
    fetchImpl: async () => {
      if (responses.length) return responses.shift();
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    }
  }), /登录已取消/);
});

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function minecraftExchangeResponses() {
  return [
    jsonResponse({
      Token: 'xbox-token',
      DisplayClaims: { xui: [{ uhs: 'user-hash' }] }
    }),
    jsonResponse({
      Token: 'xsts-token',
      DisplayClaims: { xui: [{ uhs: 'user-hash', xid: '123456789' }] }
    }),
    jsonResponse({ access_token: 'minecraft-token', expires_in: 3600 }),
    jsonResponse({ items: [{ name: 'game_minecraft' }] }),
    jsonResponse({
      id: '0123456789abcdef0123456789abcdef',
      name: 'Player_01',
      skins: [{
        url: 'http://textures.minecraft.net/texture/012345abcdef',
        variant: 'SLIM'
      }]
    })
  ];
}

test('Microsoft 登录使用 Xbox Live 权限而不是 Graph User.Read', () => {
  assert.equal(MICROSOFT_SCOPE, 'XboxLive.signin offline_access');
  assert.equal(MICROSOFT_SCOPE.includes('User.Read'), false);
  assert.equal(validateClientId(CLIENT_ID.toUpperCase()), CLIENT_ID);
  assert.throws(() => validateClientId('not-a-client-id'), /Client ID/);
});

test('未配置公开 Client ID 时拒绝开始 Microsoft 登录', async () => {
  const manager = new MicrosoftAuthManager({ accountStore: {}, clientId: '' });
  await assert.rejects(manager.begin(1), /MELODY_MICROSOFT_CLIENT_ID/);
});

test('Minecraft UUID 与常见 XSTS 错误会转换为可读结果', () => {
  assert.equal(
    hyphenateUuid('0123456789abcdef0123456789abcdef'),
    '01234567-89ab-cdef-0123-456789abcdef'
  );
  assert.match(xstsErrorMessage({ XErr: 2148916233 }), /Xbox 档案/);
  assert.match(xstsErrorMessage({ XErr: 2148916238 }), /儿童账户/);
});

test('Microsoft 令牌可以依次交换为 Xbox、XSTS 与 Minecraft 档案', async () => {
  const responses = minecraftExchangeResponses();
  const requests = [];
  const progress = [];
  const account = await exchangeMicrosoftForMinecraft({
    accessToken: 'microsoft-token',
    clientId: CLIENT_ID,
    refreshToken: 'refresh-token',
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return responses.shift();
    },
    onProgress: (entry) => progress.push(entry.phase)
  });

  assert.equal(requests.length, 5);
  assert.equal(JSON.parse(requests[0].options.body).Properties.RpsTicket, 'd=microsoft-token');
  assert.equal(JSON.parse(requests[1].options.body).RelyingParty, 'rp://api.minecraftservices.com/');
  assert.equal(JSON.parse(requests[2].options.body).identityToken, 'XBL3.0 x=user-hash;xsts-token');
  assert.equal(account.name, 'Player_01');
  assert.equal(account.uuid, '01234567-89ab-cdef-0123-456789abcdef');
  assert.equal(account.accessToken, 'minecraft-token');
  assert.equal(account.microsoftRefreshToken, 'refresh-token');
  assert.equal(account.skinModel, 'alex');
  assert.equal(account.skinUrl, 'https://textures.minecraft.net/texture/012345abcdef');
  assert.equal(account.xuid, '123456789');
  assert.deepEqual(progress, ['xbox', 'xsts', 'minecraft', 'entitlements', 'profile']);
});

test('XSTS 响应必须携带与其令牌绑定的用户哈希', async () => {
  const responses = [
    jsonResponse({ Token: 'xbox-token', DisplayClaims: { xui: [{ uhs: 'xbox-user-hash' }] } }),
    jsonResponse({ Token: 'xsts-token' })
  ];
  await assert.rejects(exchangeMicrosoftForMinecraft({
    accessToken: 'microsoft-token',
    clientId: CLIENT_ID,
    refreshToken: 'refresh-token',
    fetchImpl: async () => responses.shift()
  }), /没有返回用户标识/);
});

test('Minecraft Services 会明确提示未审核的应用注册', async () => {
  const responses = [
    ...minecraftExchangeResponses().slice(0, 2),
    jsonResponse({
      error: 'UNAUTHORIZED',
      errorMessage: 'Invalid app registration, see https://aka.ms/AppRegInfo for more information'
    }, 401)
  ];

  await assert.rejects(
    exchangeMicrosoftForMinecraft({
      accessToken: 'microsoft-token',
      clientId: CLIENT_ID,
      refreshToken: 'refresh-token',
      fetchImpl: async () => responses.shift()
    }),
    /Minecraft Services 注册审核/
  );
});

test('设备代码登录会等待授权并保存最终 Microsoft 账户', async () => {
  const responses = [
    jsonResponse({
      device_code: 'device-code',
      user_code: 'ABCD-EFGH',
      verification_uri: 'https://microsoft.com/devicelogin',
      expires_in: 900,
      interval: 5
    }),
    jsonResponse({ error: 'authorization_pending' }, 400),
    jsonResponse({
      access_token: 'microsoft-token',
      refresh_token: 'refresh-token'
    }),
    ...minecraftExchangeResponses()
  ];
  const calls = [];
  const progress = [];
  let savedAccount;
  let savedOptions;
  const manager = new MicrosoftAuthManager({
    accountStore: {
      async upsertMicrosoft(account, options) {
        savedAccount = account;
        savedOptions = options;
        return { currentId: account.id, current: account, accounts: [account] };
      }
    },
    clientId: CLIENT_ID,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return responses.shift();
    },
    wait: async () => {}
  });

  const started = await manager.begin(7);
  assert.equal(started.userCode, 'ABCD-EFGH');
  const state = await manager.complete(started.sessionId, 7, (entry) => progress.push(entry.phase));
  assert.equal(state.current.name, 'Player_01');
  assert.equal(savedAccount.accessToken, 'minecraft-token');
  assert.equal(savedOptions, undefined);
  assert.equal(calls[0].url, DEVICE_CODE_ENDPOINT);
  assert.equal(new URLSearchParams(calls[0].options.body).get('client_id'), CLIENT_ID);
  assert.equal(calls[1].url, TOKEN_ENDPOINT);
  assert.equal(calls[2].url, TOKEN_ENDPOINT);
  assert.deepEqual(progress, [
    'waiting',
    'xbox',
    'xsts',
    'minecraft',
    'entitlements',
    'profile',
    'saving'
  ]);
  assert.equal(manager.sessions.size, 0);
});
