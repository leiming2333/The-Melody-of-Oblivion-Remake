const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { hardenWindowContents } = require('../src/main/window-security');

function fixture() {
  const rendererUrl = 'file:///launcher/index.html';
  const opened = [];
  let openHandler;
  let permissionRequestHandler;
  let permissionCheckHandler;
  const contents = new EventEmitter();
  contents.session = {
    setPermissionRequestHandler(handler) { permissionRequestHandler = handler; },
    setPermissionCheckHandler(handler) { permissionCheckHandler = handler; }
  };
  contents.setWindowOpenHandler = (handler) => { openHandler = handler; };
  hardenWindowContents(contents, { rendererUrl, openExternal: async (url) => opened.push(url) });
  return {
    contents, rendererUrl, opened,
    open: (url) => openHandler({ url }),
    requestPermission: () => new Promise((resolve) => permissionRequestHandler({}, 'media', resolve)),
    checkPermission: () => permissionCheckHandler({}, 'media'),
    navigate: (eventName, url) => {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      contents.emit(eventName, event, url);
      return event;
    }
  };
}

test('new windows are always denied and only allowlisted HTTPS links reach the browser', async () => {
  const f = fixture();
  assert.deepEqual(f.open('https://github.com/leiming2333/The-Melody-of-Oblivion-Remake/releases'), { action: 'deny' });
  assert.deepEqual(f.open('https://evil.example/phishing'), { action: 'deny' });
  assert.deepEqual(f.open('file:///Windows/System32/cmd.exe'), { action: 'deny' });
  assert.deepEqual(f.open('javascript:alert(1)'), { action: 'deny' });
  await Promise.resolve();
  assert.deepEqual(f.opened, ['https://github.com/leiming2333/The-Melody-of-Oblivion-Remake/releases']);
});

test('the owned document may stay loaded but navigation and redirects away are cancelled', async () => {
  const f = fixture();
  assert.equal(f.navigate('will-navigate', f.rendererUrl).defaultPrevented, false);
  for (const eventName of ['will-navigate', 'will-redirect']) {
    assert.equal(f.navigate(eventName, 'https://github.com/leiming2333/The-Melody-of-Oblivion-Remake').defaultPrevented, true);
    assert.equal(f.navigate(eventName, 'https://evil.example/').defaultPrevented, true);
    assert.equal(f.navigate(eventName, 'file:///evil/index.html').defaultPrevented, true);
  }
  const webview = f.navigate('will-attach-webview', '');
  assert.equal(webview.defaultPrevented, true);
  await Promise.resolve();
  assert.deepEqual(f.opened, [
    'https://github.com/leiming2333/The-Melody-of-Oblivion-Remake',
    'https://github.com/leiming2333/The-Melody-of-Oblivion-Remake'
  ]);
});

test('renderer permission requests and checks are denied by default', async () => {
  const f = fixture();
  assert.equal(await f.requestPermission(), false);
  assert.equal(f.checkPermission(), false);
});
