const fsPromises = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

// 启动器在 .minecraft 里自用的目录：缓存、实例、配置副本和托管运行时。
// 这些都是启动器内部数据，玩家在资源管理器里浏览存档和 mods 时没有用处，
// 混在里面反而碍事，因此默认设为隐藏。存档、mods、versions、libraries、
// assets 等游戏数据保持可见，不做任何隐藏处理。
const LAUNCHER_INTERNAL_DIRECTORIES = Object.freeze([
  'launcher-cache',
  'melody-instances',
  'melody-profiles',
  'runtime'
]);

// Windows 用文件属性隐藏，其它平台用点号前缀（本模块只处理 Windows）。
const FILE_ATTRIBUTE_HIDDEN = 0x2;
const FILE_ATTRIBUTE_SYSTEM = 0x4;

async function isDirectory(directory) {
  try {
    return (await fsPromises.stat(directory)).isDirectory();
  } catch {
    return false;
  }
}

async function applyHiddenAttribute(directory) {
  // attrib 是 Windows 自带的，且不依赖 Node 扩展模块。只在目录存在时执行，
  // 缺失目录不是错误：这些目录会在首次使用时才创建。
  if (process.platform !== 'win32') return { hidden: false, reason: 'unsupported-platform' };
  if (!(await isDirectory(directory))) return { hidden: false, reason: 'missing' };
  try {
    // +h 隐藏；同时 +s 让资源管理器在「不显示系统文件」时也不列出，
    // 否则仅 +h 在部分默认视图下仍可见。
    await execFileAsync('attrib', ['+h', '+s', directory], { windowsHide: true, timeout: 5000 });
    return { hidden: true };
  } catch (error) {
    // 权限不足或被占用时不要影响启动与安装流程，隐藏只是显示层优化。
    return { hidden: false, reason: error.message };
  }
}

async function clearHiddenAttribute(directory) {
  if (process.platform !== 'win32') return { cleared: false, reason: 'unsupported-platform' };
  if (!(await isDirectory(directory))) return { cleared: false, reason: 'missing' };
  try {
    await execFileAsync('attrib', ['-h', '-s', directory], { windowsHide: true, timeout: 5000 });
    return { cleared: true };
  } catch (error) {
    return { cleared: false, reason: error.message };
  }
}

// 在游戏目录准备完成后调用。逐目录独立处理：单个目录失败（例如被占用）
// 不影响其它目录，也不影响安装流程本身。
async function hideLauncherInternalDirectories(gameDirectory) {
  if (process.platform !== 'win32' || typeof gameDirectory !== 'string' || !gameDirectory) {
    return { applied: [], failed: [] };
  }
  const applied = [];
  const failed = [];
  for (const name of LAUNCHER_INTERNAL_DIRECTORIES) {
    const directory = path.join(gameDirectory, name);
    const result = await applyHiddenAttribute(directory);
    if (result.hidden) applied.push(name);
    else if (result.reason !== 'missing') failed.push({ name, reason: result.reason });
  }
  return { applied, failed };
}

async function showLauncherInternalDirectories(gameDirectory) {
  if (process.platform !== 'win32' || typeof gameDirectory !== 'string' || !gameDirectory) {
    return { cleared: [], failed: [] };
  }
  const cleared = [];
  const failed = [];
  for (const name of LAUNCHER_INTERNAL_DIRECTORIES) {
    const result = await clearHiddenAttribute(path.join(gameDirectory, name));
    if (result.cleared) cleared.push(name);
    else if (result.reason !== 'missing') failed.push({ name, reason: result.reason });
  }
  return { cleared, failed };
}

module.exports = {
  FILE_ATTRIBUTE_HIDDEN,
  FILE_ATTRIBUTE_SYSTEM,
  LAUNCHER_INTERNAL_DIRECTORIES,
  applyHiddenAttribute,
  clearHiddenAttribute,
  hideLauncherInternalDirectories,
  showLauncherInternalDirectories
};
