// Modrinth .mrpack 索引处理：加载器依赖判定、文件清单与 MCIM 镜像地址。
const {
  requireVersion, safeDownloadUrl, safeRelativePath, withMcimMirrorFirst
} = require('./modpack-common');

function loaderFromModrinthDependencies(dependencies = {}) {
  if (dependencies['fabric-loader']) {
    return { loaderType: 'fabric', loaderVersion: requireVersion(dependencies['fabric-loader'], 'Fabric') };
  }
  if (dependencies.forge) {
    return { loaderType: 'forge', loaderVersion: requireVersion(dependencies.forge, 'Forge') };
  }
  if (dependencies.neoforge) {
    return { loaderType: 'neoforge', loaderVersion: requireVersion(dependencies.neoforge, 'NeoForge') };
  }
  if (dependencies['quilt-loader']) {
    return { loaderType: 'quilt', loaderVersion: requireVersion(dependencies['quilt-loader'], 'Quilt') };
  }
  return { loaderType: 'vanilla', loaderVersion: requireVersion(dependencies.minecraft) };
}

function parseModrinthIndex(index) {
  if (!index || index.formatVersion !== 1 || index.game !== 'minecraft') {
    throw new Error('Modrinth 整合包索引格式无效');
  }
  const gameVersion = requireVersion(index.dependencies?.minecraft);
  const loader = loaderFromModrinthDependencies(index.dependencies);
  const files = Array.isArray(index.files) ? index.files
    .filter((file) => file?.env?.client !== 'unsupported')
    .map((file) => {
      if (!file || typeof file.path !== 'string' || !Array.isArray(file.downloads)) {
        throw new Error('Modrinth 整合包包含无效的文件记录');
      }
      if (file.hashes?.sha1 !== undefined && !/^[0-9a-f]{40}$/i.test(file.hashes.sha1)) {
        throw new Error('Modrinth 整合包包含无效的文件校验信息');
      }
      return {
        path: safeRelativePath(file.path),
        urls: withMcimMirrorFirst(file.downloads).map(safeDownloadUrl),
        sha1: file.hashes?.sha1?.toLowerCase(),
        size: Number.isSafeInteger(file.fileSize) && file.fileSize >= 0 ? file.fileSize : undefined,
        required: file.env?.client !== 'optional'
      };
    }) : [];
  if (files.some((file) => file.urls.length === 0)) {
    throw new Error('Modrinth 整合包中存在没有下载地址的文件');
  }
  return {
    format: 'modrinth',
    name: String(index.name ?? index.versionId ?? 'Modrinth 整合包').slice(0, 100),
    version: String(index.versionId ?? '').slice(0, 100),
    gameVersion,
    ...loader,
    files,
    overrideDirectories: ['overrides', 'client-overrides']
  };
}

module.exports = { parseModrinthIndex };
