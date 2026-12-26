'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  canonicalRendererUrl, createSenderValidator, senderGuard, guardIpcMain
} = require('../src/main/ipc-sender');
const { registerTaskHandler } = require('../src/shared/task-errors');

const rendererUrl = 'file:///C:/app/src/renderer/index.html';

function senderEvent(overrides = {}) {
  const mainFrame = { url: rendererUrl };
  const sender = {
    mainFrame,
    isDestroyed: () => false,
    getURL: () => rendererUrl,
    ...overrides.sender
  };
  return { sender, senderFrame: overrides.senderFrame ?? mainFrame, ...overrides.event };
}

test('canonicalRendererUrl strips query and hash and rejects malformed values', () => {
  assert.equal(canonicalRendererUrl(`${rendererUrl}?x=1#frag`), rendererUrl);
  assert.equal(canonicalRendererUrl('not a url'), null);
  assert.equal(canonicalRendererUrl(undefined), null);
});

test('createSenderValidator accepts only the trusted top-level launcher frame', () => {
  const window = { isDestroyed: () => false };
  const BrowserWindow = { fromWebContents: (sender) => (sender.trusted ? window : null) };
  const isTrusted = createSenderValidator({ BrowserWindow, rendererUrl });

  const trusted = senderEvent({ sender: { trusted: true } });
  assert.equal(isTrusted(trusted), true);
  assert.equal(isTrusted(senderEvent({ sender: { trusted: true, getURL: () => `${rendererUrl}?v=1#top` } })), true);

  assert.equal(isTrusted(null), false);
  assert.equal(isTrusted(senderEvent({ sender: { trusted: true, isDestroyed: () => true } })), false);
  assert.equal(isTrusted(senderEvent({ sender: { trusted: true }, senderFrame: { url: rendererUrl } })), false);
  assert.equal(isTrusted(senderEvent({ sender: { trusted: true, getURL: () => 'file:///C:/app/other.html' } })), false);
  assert.equal(isTrusted(senderEvent()), false);
  assert.equal(isTrusted(senderEvent({ sender: { trusted: true }, event: { senderFrame: null } })), false);
});

test('createSenderValidator requires an existing BrowserWindow unless disabled', () => {
  const BrowserWindow = { fromWebContents: () => ({ isDestroyed: () => true }) };
  assert.equal(createSenderValidator({ BrowserWindow, rendererUrl })(senderEvent()), false);
  assert.equal(createSenderValidator({ rendererUrl, allowMissingWindow: true })(senderEvent()), true);
  assert.equal(createSenderValidator({ rendererUrl: 'not a url' })(senderEvent()), false);
});

test('senderGuard rejects invoke callers and can emit task error envelopes', async () => {
  const denied = senderGuard(() => false, () => 'ok');
  await assert.rejects(denied({}), (error) => error.code === 'IPC_UNAUTHORIZED_SENDER');
  const envelope = await senderGuard(() => false, () => 'ok', { channel: 'startup:prepare', envelope: true })({});
  assert.equal(envelope.__launcherTaskError.code, 'IPC_UNAUTHORIZED_SENDER');
  assert.equal(envelope.__launcherTaskError.phase, 'prepare');
  assert.equal(await senderGuard(() => true, (event, value) => value + 1)({}, 2), 3);
});

test('guardIpcMain patches every registration surface and drops unauthorized events silently', async () => {
  const calls = [];
  const ipcMain = {
    handle: (channel, handler) => calls.push(['handle', channel, handler]),
    handleOnce: (channel, handler) => calls.push(['handleOnce', channel, handler]),
    on: (channel, handler) => calls.push(['on', channel, handler]),
    once: (channel, handler) => calls.push(['once', channel, handler]),
    addListener: (channel, handler) => calls.push(['addListener', channel, handler])
  };
  guardIpcMain(ipcMain, (event) => Boolean(event?.trusted));
  assert.equal(ipcMain.handle.length, 2);

  ipcMain.handle('demo:invoke', (event, value) => value);
  registerTaskHandler(ipcMain, 'demo:task', (event, value) => value);
  ipcMain.handleOnce('demo:once-invoke', (event, value) => value);
  for (const method of ['on', 'once', 'addListener']) {
    ipcMain[method](`demo:${method}`, (event, value) => calls.push([method, value]));
  }

  const byChannel = new Map(calls.map(([, channel, handler]) => {
    const method = calls.find((entry) => entry[2] === handler)?.[0];
    return [channel, { method, handler }];
  }));
  assert.equal(calls.length, 6);

  await assert.rejects(byChannel.get('demo:invoke').handler({ trusted: false }), { code: 'IPC_UNAUTHORIZED_SENDER' });
  assert.equal(await byChannel.get('demo:invoke').handler({ trusted: true }, 42), 42);
  assert.equal(await byChannel.get('demo:once-invoke').handler({ trusted: true }, 7), 7);

  const invalidTask = await byChannel.get('demo:task').handler({ trusted: false });
  assert.equal(invalidTask.__launcherTaskError.code, 'IPC_UNAUTHORIZED_SENDER');
  assert.equal(invalidTask.__launcherTaskError.phase, 'task');
  assert.equal(await byChannel.get('demo:task').handler({ trusted: true }, 'fine'), 'fine');

  const before = calls.length;
  for (const method of ['on', 'once', 'addListener']) {
    const result = byChannel.get(`demo:${method}`).handler({ trusted: false }, 'drop');
    assert.equal(result, undefined);
    byChannel.get(`demo:${method}`).handler({ trusted: true }, method);
  }
  assert.deepEqual(calls.slice(before), [
    ['on', 'on'], ['once', 'once'], ['addListener', 'addListener']
  ]);
});

test('registerTaskHandler marks wrappers so guardIpcMain preserves task envelopes', async () => {
  let registered;
  registerTaskHandler({ handle: (channel, handler) => { registered = handler; } }, 'demo:work', () => {
    throw Object.assign(new Error('boom'), { code: 'DEMO' });
  });
  assert.equal(registered[Symbol.for('melody.ipcTaskHandler')], true);
});
