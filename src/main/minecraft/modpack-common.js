// 整合包清单、路径与下载地址的公共校验工具，以及安装域共用的错误与文件辅助。
// 作为底层工具模块只依赖 downloader，让清单、会话与安装编排之间不产生循环 require。
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const net = require('node:net');
const path = require('node:path');
const streamFs = require('node:fs');
const { throwIfAborted } = require('./downloader');

const MODPACK_EXTENSIONS = Object.freeze(['.mrpack', '.zip']);

const PRIVATE_NETWORKS = new net.BlockList();
for (const [address, prefix, family] of [
  ['0.0.0.0', 8, 'ipv4'], ['10.0.0.0', 8, 'ipv4'], ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'], ['169.254.0.0', 16, 'ipv4'], ['172.16.0.0', 12, 'ipv4'],
  ['192.0.0.0', 24, 'ipv4'], ['192.0.2.0', 24, 'ipv4'], ['192.168.0.0', 16, 'ipv4'],
  ['198.18.0.0', 15, 'ipv4'], ['198.51.100.0', 24, 'ipv4'], ['203.0.113.0', 24, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'], ['240.0.0.0', 4, 'ipv4'], ['::', 128, 'ipv6'],
  ['::1', 128, 'ipv6'], ['fc00::', 7, 'ipv6'], ['fe80::', 10, 'ipv6'], ['ff00::', 8, 'ipv6']
]) PRIVATE_NETWORKS.addSubnet(address, prefix, family);

function isBlockedAddress(address) {
  const family = net.isIP(address);
  if (!family || (family === 6 && address.toLowerCase().startsWith('::ffff:'))) return true;
  return PRIVATE_NETWORKS.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

function requireVersion(value, label = 'Minecraft') {
  const version = String(value ?? '');
  if (!/^[0-9A-Za-z._+-]{1,100}$/.test(version)) {
    throw new Error(`整合包缺少有效的 ${label} 版本`);
  }
  return version;
}

function safeRelativePath(value) {
  const normalized = String(value ?? '').replaceAll('\\', '/').replace(/^\/+/, '');
  const segments = normalized.split('/').filter((segment) => segment && segment !== '.');
  if (
    !normalized || segments.length === 0
    || /^[A-Za-z]:/.test(normalized)
    || segments.some((segment) => segment === '..' || /[\u0000-\u001f\u007f]/.test(segment) || /[<>:"|?*]/.test(segment)
      || /[. ]$/.test(segment) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment))
  ) {
    throw new Error(`整合包包含不安全的文件路径：${value}`);
  }
  return segments.join('/');
}

function safeDownloadUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('整合包包含无效的模组下载地址');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:'
    || parsed.username
    || parsed.password
    || hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || (net.isIP(hostname) && isBlockedAddress(hostname))
  ) {
    throw new Error(`整合包包含不安全的模组下载地址：${parsed.hostname}`);
  }
  return parsed.toString();
}

// MCIM 文件镜像（https://mcimirror.top）按官方规则替换域名：cdn.modrinth.com 与
// edge/mediafilez.forgecdn.net 的路径原样拼到 mod.mcimirror.top 下，官方直链保留在候选列表里回退。
const MCIM_MIRROR_BASE = 'https://mod.mcimirror.top';
const MCIM_MIRRORED_HOSTS = Object.freeze(['cdn.modrinth.com', 'edge.forgecdn.net', 'mediafilez.forgecdn.net']);

function withMcimMirrorFirst(urls) {
  const mirrored = new Set();
  for (const url of urls) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'https:' || !MCIM_MIRRORED_HOSTS.includes(parsed.hostname.toLowerCase())) continue;
    mirrored.add(`${MCIM_MIRROR_BASE}${parsed.pathname}${parsed.search}`);
  }
  return [...mirrored, ...urls];
}

function validateModpackFile(filePath) {
  const resolved = path.resolve(String(filePath ?? ''));
  if (!MODPACK_EXTENSIONS.includes(path.extname(resolved).toLowerCase())) {
    throw new Error('请拖入 Modrinth .mrpack 或 CurseForge .zip 整合包');
  }
  return resolved;
}

function modpackError(message, code, phase, retryable = true, cause) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code, phase, retryable });
}

function isRemoteFailure(error) {
  if (error.name === 'AbortError' || error.retryable === false) return false;
  const diagnostic = `${error.code ?? ''} ${error.message}`;
  if (/EACCES|EPERM|ENOSPC|EDQUOT|EROFS|EISDIR|ENOTDIR|ENOENT|EBUSY|EMFILE|ENFILE|EIO|EEXIST|EINVAL|EFBIG|ENAMETOOLONG|ETXTBSY|ENOTEMPTY|不安全|无效的.*路径|目标路径|链接/i
    .test(diagnostic)) return false;
  return /下载失败|HTTP \d{3}|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR|连接|校验失败|network|timeout/i
    .test(diagnostic);
}

async function archiveFingerprint(filePath, signal) {
  throwIfAborted(signal);
  const stat = await fs.stat(filePath);
  if (!stat.isFile() || stat.size > 512 * 1024 * 1024) throw new Error('整合包归档无效或过大');
  const hash = crypto.createHash('sha256');
  const input = streamFs.createReadStream(filePath, { signal });
  for await (const chunk of input) { throwIfAborted(signal); hash.update(chunk); }
  throwIfAborted(signal);
  return hash.digest('hex');
}

module.exports = {
  MODPACK_EXTENSIONS,
  archiveFingerprint,
  isBlockedAddress,
  isRemoteFailure,
  modpackError,
  requireVersion,
  safeDownloadUrl,
  safeRelativePath,
  validateModpackFile,
  withMcimMirrorFirst
};
