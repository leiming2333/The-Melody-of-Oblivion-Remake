// CurseForge 整合包处理：manifest.json 清单解析、文件元数据查询与下载地址解析。
const { setTimeout: delay } = require('node:timers/promises');
const { fetchWithTimeout } = require('./source-manager');
const {
  modpackError, requireVersion, safeDownloadUrl, safeRelativePath, withMcimMirrorFirst
} = require('./modpack-common');

const RECOVERY_REASONS = new Set(['metadata-unavailable', 'restricted', 'download-failed']);

function serializeCurseForgeEntry(value, { missing = false } = {}) {
  const projectId = Number(value?.projectId);
  const fileId = Number(value?.fileId);
  if (!Number.isSafeInteger(projectId) || projectId < 1 || !Number.isSafeInteger(fileId) || fileId < 1) return undefined;
  const result = { projectId, fileId, required: value.required !== false };
  if (typeof value.fileName === 'string' && value.fileName
    && safeRelativePath(value.fileName) === value.fileName && !value.fileName.includes('/')) {
    result.fileName = value.fileName;
    result.path = `mods/${value.fileName}`;
  }
  if (Array.isArray(value.urls)) result.urls = value.urls.slice(0, 8).map(safeDownloadUrl);
  else result.urls = [];
  if (/^[0-9a-f]{40}$/i.test(value.sha1 ?? '')) result.sha1 = value.sha1.toLowerCase();
  if (Number.isSafeInteger(value.size) && value.size >= 0) result.size = value.size;
  if (missing && RECOVERY_REASONS.has(value.reason)) result.reason = value.reason;
  if (!missing && (!result.fileName || !result.path)) return undefined;
  return result;
}

function parseCurseForgeManifest(manifest) {
  if (!manifest || manifest.manifestType !== 'minecraftModpack' || !manifest.minecraft) {
    throw new Error('CurseForge 整合包清单格式无效');
  }
  const gameVersion = requireVersion(manifest.minecraft.version);
  const loaders = Array.isArray(manifest.minecraft.modLoaders) ? manifest.minecraft.modLoaders : [];
  const selected = loaders.find((loader) => loader.primary) ?? loaders[0];
  let loaderType = 'vanilla';
  let loaderVersion = gameVersion;
  if (selected?.id) {
    const match = String(selected.id).match(/^(fabric|forge|neoforge|quilt)-(.+)$/i);
    if (!match) throw new Error(`暂不支持整合包加载器：${selected.id}`);
    loaderType = match[1].toLowerCase();
    loaderVersion = requireVersion(match[2], loaderType);
  }
  const files = Array.isArray(manifest.files) ? manifest.files.map((file) => {
    const projectId = Number(file?.projectID);
    const fileId = Number(file?.fileID);
    if (!Number.isSafeInteger(projectId) || projectId < 1 || !Number.isSafeInteger(fileId) || fileId < 1) {
      throw new Error('CurseForge 整合包包含无效的模组编号');
    }
    return { projectId, fileId, required: file.required !== false };
  }) : [];
  return {
    format: 'curseforge',
    name: String(manifest.name ?? 'CurseForge 整合包').slice(0, 100),
    version: String(manifest.version ?? '').slice(0, 100),
    author: String(manifest.author ?? '').slice(0, 100),
    gameVersion,
    loaderType,
    loaderVersion,
    files,
    overrideDirectories: [safeRelativePath(manifest.overrides || 'overrides')]
  };
}

async function queryCurseForgeMetadata(url, options, signal) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let status;
    try {
      const metadata = await fetchWithTimeout(url, options, 12000, async (response) => {
        status = response.status;
        return response.ok ? (await response.json()).data : undefined;
      });
      if (metadata || (status && status < 500 && status !== 429)) return metadata;
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    if (attempt === 0) await delay(150, undefined, { signal });
  }
  return undefined;
}

async function resolveCurseForgeMetadata(entry, signal) {
  const communityUrl = `https://api.curse.tools/v1/cf/mods/${entry.projectId}/files/${entry.fileId}`;
  const apiKey = process.env.CURSEFORGE_API_KEY;
  let metadata;
  // When the operator configured an official CurseForge API key, prefer that
  // authoritative response and keep the community proxy only as a discovery
  // fallback for availability. Without a key, the existing community behavior
  // remains for compatibility but is clearly not an official trust root.
  if (apiKey) {
    metadata = await queryCurseForgeMetadata(
      `https://api.curseforge.com/v1/mods/${entry.projectId}/files/${entry.fileId}`,
      { headers: { 'x-api-key': apiKey }, signal },
      signal
    );
  }
  if (!metadata) metadata = await queryCurseForgeMetadata(communityUrl, { signal }, signal);
  if (!metadata?.fileName) {
    throw modpackError(`无法获取 CurseForge 文件信息（项目 ${entry.projectId}，文件 ${entry.fileId}），请重试查询`,
      'MODPACK_METADATA_UNAVAILABLE', 'resolving-files');
  }
  if ((metadata.id !== undefined && Number(metadata.id) !== entry.fileId)
    || (metadata.modId !== undefined && Number(metadata.modId) !== entry.projectId)
    || (apiKey && metadata.id === undefined && metadata.modId === undefined)
    || typeof metadata.fileName !== 'string' || safeRelativePath(metadata.fileName) !== metadata.fileName
    || metadata.fileName.includes('/')) {
    throw modpackError('CurseForge 返回了不匹配或不安全的文件信息', 'MODPACK_INVALID_METADATA', 'resolving-files', false);
  }
  let urls = [];
  try {
    urls = metadata.downloadUrl ? withMcimMirrorFirst([metadata.downloadUrl]).map(safeDownloadUrl) : [];
  } catch (error) {
    throw modpackError('CurseForge 返回了无效或不安全的文件下载地址', 'MODPACK_INVALID_METADATA',
      'resolving-files', false, error);
  }
  const hashes = Array.isArray(metadata.hashes) ? metadata.hashes : [];
  const sha1 = hashes.find((hash) => Number(hash?.algo) === 1)?.value;
  return {
    ...entry,
    fileName: metadata.fileName,
    path: `mods/${metadata.fileName}`,
    urls,
    sha1: /^[0-9a-f]{40}$/i.test(sha1 ?? '') ? sha1.toLowerCase() : undefined,
    size: Number.isSafeInteger(metadata.fileLength) && metadata.fileLength >= 0 ? metadata.fileLength : undefined,
    officialUrl: `https://www.curseforge.com/projects/${entry.projectId}/files/${entry.fileId}`
  };
}

async function resolveCurseForgeFile(entry, signal) {
  const file = await resolveCurseForgeMetadata(entry, signal);
  if (!file.urls.length) throw modpackError(
    `CurseForge 文件禁止第三方自动下载（项目 ${entry.projectId}，文件 ${entry.fileId}），请从整合包发布页手动获取`,
    'MODPACK_FILE_RESTRICTED', 'resolving-files');
  return file;
}

module.exports = {
  parseCurseForgeManifest,
  resolveCurseForgeFile,
  resolveCurseForgeMetadata,
  serializeCurseForgeEntry
};
