const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');

// electron-builder only embeds an executable icon when the platform block names
// one. Without build.win.icon the packaged EXE keeps Electron's default icon and
// the launcher shows that in Explorer and the Windows taskbar, which is easy to
// miss because the build still succeeds.
test('every build target declares an icon that exists in the repository', () => {
  for (const [platform, key] of [['win', 'icon'], ['linux', 'icon'], ['mac', 'icon']]) {
    const declared = pkg.build?.[platform]?.[key];
    assert.equal(typeof declared, 'string', `build.${platform}.${key} must be set`);
    assert.ok(declared.trim().length > 0, `build.${platform}.${key} must not be empty`);
    const filename = path.join(root, declared);
    const stat = fs.statSync(filename);
    assert.ok(stat.isFile() && stat.size > 0, `build.${platform}.${key} must point at a nonempty file: ${declared}`);
  }
});

test('the Windows icon is unpacked so the running window can reuse it', () => {
  const icon = pkg.build.win.icon;
  assert.ok(Array.isArray(pkg.build.win.asarUnpack), 'build.win.asarUnpack must be an array');
  assert.ok(pkg.build.win.asarUnpack.includes(icon),
    `build.win.asarUnpack must include ${icon} so BrowserWindow.setIcon can read it from app.asar.unpacked`);
});

test('the Windows icon file ships the small sizes the shell asks for', () => {
  const buffer = fs.readFileSync(path.join(root, pkg.build.win.icon));
  assert.equal(buffer.readUInt16LE(0), 0, 'ICO files start with a reserved 0 field');
  assert.equal(buffer.readUInt16LE(2), 1, 'the file must be an icon (type 1)');
  const images = buffer.readUInt16LE(4);
  assert.ok(images > 0, 'the icon must contain at least one image');
  const sizes = [];
  for (let index = 0; index < images; index += 1) {
    const entry = 6 + index * 16;
    sizes.push(buffer[entry] || 256);
  }
  // The taskbar and Alt-Tab list use 16/24/32 px variants; a single 256 px image
  // gets downscaled badly or ignored on some Windows versions.
  for (const required of [16, 32]) {
    assert.ok(sizes.includes(required), `the icon must embed a ${required}x${required} image; found ${sizes.join(', ')}`);
  }
});

test('main resolves the packaged window icon from an unpacked path', () => {
  const source = fs.readFileSync(path.join(root, 'src/main/main.js'), 'utf8');
  assert.match(source, /process\.platform === 'win32' \? 'app-icon\.ico'/,
    'Windows must load the .ico variant, which is the only format that carries the small sizes');
  assert.match(source, /renderer\/assets|'\.\.\/renderer\/assets'/,
    'the Windows and macOS icons are read from src/renderer/assets');
});
