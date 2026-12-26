const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  LAUNCHER_INTERNAL_DIRECTORIES,
  hideLauncherInternalDirectories,
  showLauncherInternalDirectories
} = require('../src/main/minecraft/hidden-directories');

async function attributesOf(directory) {
  // 直接读 Windows 属性，避免依赖 attrib 的输出格式。
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util');
  const { stdout } = await promisify(execFile)('attrib', [directory], { windowsHide: true });
  return stdout.trim().slice(0, 12);
}

test('隐藏只作用于启动器自用目录，不影响游戏数据目录', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-hidden-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // 启动器自用目录
  for (const name of LAUNCHER_INTERNAL_DIRECTORIES) {
    await fs.mkdir(path.join(root, name), { recursive: true });
  }
  // 玩家数据目录：必须保持可见
  const playerDirectories = ['saves', 'mods', 'versions', 'libraries', 'assets', 'logs'];
  for (const name of playerDirectories) {
    await fs.mkdir(path.join(root, name), { recursive: true });
  }

  if (process.platform !== 'win32') {
    // 非 Windows 平台不应用属性，函数应安全返回而不抛错。
    const result = await hideLauncherInternalDirectories(root);
    assert.deepEqual(result.applied, []);
    return;
  }

  const before = await attributesOf(path.join(root, 'saves'));
  assert.doesNotMatch(before, /^.*H/, '游戏数据目录初始不应被隐藏');

  const result = await hideLauncherInternalDirectories(root);
  assert.deepEqual(result.failed, [], `隐藏不应失败：${JSON.stringify(result.failed)}`);
  assert.deepEqual([...result.applied].sort(), [...LAUNCHER_INTERNAL_DIRECTORIES].sort());

  for (const name of LAUNCHER_INTERNAL_DIRECTORIES) {
    const attributes = await attributesOf(path.join(root, name));
    assert.match(attributes, /H/, `${name} 应带隐藏属性，实际 ${attributes}`);
  }
  // 关键回归：游戏数据目录不能被连带隐藏。
  for (const name of playerDirectories) {
    const attributes = await attributesOf(path.join(root, name));
    assert.doesNotMatch(attributes, /H/, `${name} 不应被隐藏，实际 ${attributes}`);
  }

  // 可逆：设置项关闭时应能恢复显示。
  const cleared = await showLauncherInternalDirectories(root);
  assert.deepEqual(cleared.failed, []);
  for (const name of LAUNCHER_INTERNAL_DIRECTORIES) {
    const attributes = await attributesOf(path.join(root, name));
    assert.doesNotMatch(attributes, /H/, `${name} 应恢复可见，实际 ${attributes}`);
  }
});

test('目录不存在时隐藏操作安全跳过', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-hidden-missing-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const result = await hideLauncherInternalDirectories(root);
  assert.deepEqual(result.applied, []);
  // 缺失目录不算失败，不应该产生噪音错误。
  assert.deepEqual(result.failed, []);
});

test('非 Windows 平台与空路径安全返回', async () => {
  const result = await hideLauncherInternalDirectories('');
  assert.deepEqual(result.applied, []);
  assert.deepEqual(result.failed, []);
});
