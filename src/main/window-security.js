'use strict';

const { externalLinkTarget } = require('./external-links');

// The launcher needs no renderer permissions: dialogs, notifications, the
// clipboard and downloads are owned by main-process services. Deny requests
// and checks from this window's session instead of relying on Electron defaults.
function hardenWindowContents(webContents, { rendererUrl, shell, openExternal } = {}) {
  const openApproved = (value) => {
    const target = externalLinkTarget(value);
    if (!target) return false;
    try {
      Promise.resolve((openExternal ?? shell?.openExternal)?.(target)).catch(() => {});
    } catch {
      // A browser launch failure must never turn into renderer navigation.
    }
    return true;
  };

  webContents.setWindowOpenHandler(({ url }) => {
    openApproved(url);
    return { action: 'deny' };
  });

  const guardNavigation = (event, url) => {
    if (url === rendererUrl) return;
    event.preventDefault();
    openApproved(url);
  };
  webContents.on('will-navigate', guardNavigation);
  webContents.on('will-redirect', guardNavigation);
  webContents.on('will-attach-webview', (event) => event.preventDefault());

  const session = webContents.session;
  session?.setPermissionRequestHandler?.((_contents, _permission, callback) => callback(false));
  session?.setPermissionCheckHandler?.(() => false);
}

module.exports = { hardenWindowContents };
