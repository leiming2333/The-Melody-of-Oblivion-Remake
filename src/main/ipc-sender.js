'use strict';

// Electron IPC handlers must only trust the single launcher renderer's main
// frame. Checking only that a BrowserWindow exists is not enough: a stale
// window, an iframe, a detached webContents, or a different local file can
// otherwise call privileged handlers. Services remain the authority for their
// own state; this is the shared sender boundary enforced before dispatch.
const { TASK_HANDLER, taskFailure } = require('../shared/task-errors');

function canonicalRendererUrl(value) {
  try {
    const url = new URL(value);
    url.hash = '';
    url.search = '';
    return url.href;
  } catch {
    return null;
  }
}

function createSenderValidator({ BrowserWindow, rendererUrl, allowMissingWindow = false } = {}) {
  const expected = canonicalRendererUrl(rendererUrl);
  return function isTrustedSender(event) {
    if (!expected || !event?.sender || !event.senderFrame) return false;
    if (event.sender.isDestroyed?.()) return false;
    if (event.senderFrame !== event.sender.mainFrame) return false;
    const actualUrl = canonicalRendererUrl(event.sender.getURL?.() ?? event.senderFrame.url);
    if (actualUrl !== expected) return false;
    // A destroyed/detached sender must not be accepted even if its last URL
    // still matches. In tests BrowserWindow may be omitted; production passes it.
    if (allowMissingWindow) return true;
    const window = BrowserWindow?.fromWebContents?.(event.sender);
    return Boolean(window && !window.isDestroyed?.());
  };
}

function unauthorizedSenderError() {
  const error = new Error('拒绝来自非启动器页面的请求');
  error.code = 'IPC_UNAUTHORIZED_SENDER';
  return error;
}

function senderGuard(validator, handler, { channel, envelope = false, silent = false } = {}) {
  // `on` channels have no response path. Rejecting them from an async wrapper
  // would surface as an unhandled rejection in the main process, so they are
  // dropped synchronously instead.
  if (silent) {
    return (event, ...args) => {
      if (!validator(event)) return undefined;
      return handler(event, ...args);
    };
  }
  return async (event, ...args) => {
    if (!validator(event)) {
      const error = unauthorizedSenderError();
      if (envelope) return taskFailure(error, { phase: String(channel ?? '').split(':').at(-1) });
      throw error;
    }
    return handler(event, ...args);
  };
}

function guardIpcMain(ipcMain, validator) {
  const methods = ['handle', 'handleOnce', 'on', 'once', 'addListener'];
  const raw = new Map();
  for (const method of methods) {
    if (typeof ipcMain?.[method] === 'function') raw.set(method, ipcMain[method].bind(ipcMain));
  }
  for (const method of ['handle', 'handleOnce']) {
    const original = raw.get(method);
    if (!original) continue;
    ipcMain[method] = (channel, handler) => {
      if (typeof handler !== 'function') return original(channel, handler);
      const guarded = senderGuard(validator, handler, {
        channel, envelope: Boolean(handler[TASK_HANDLER])
      });
      return original(channel, guarded);
    };
  }
  for (const method of ['on', 'once', 'addListener']) {
    const original = raw.get(method);
    if (!original) continue;
    ipcMain[method] = (channel, handler) => {
      if (typeof handler !== 'function') return original(channel, handler);
      return original(channel, senderGuard(validator, handler, { channel, silent: true }));
    };
  }
  return ipcMain;
}

module.exports = { canonicalRendererUrl, createSenderValidator, senderGuard, guardIpcMain };
