const path = require('node:path');
const { BMCLAPI_BASE } = require('./source-manager');
const { createDownloadProgressTracker, downloadFile, safePath, throwIfAborted } = require('./downloader');
const { readLocalInstallerChecksum, verifyInstallerChecksum } = require('./installer-support');
const { readInstallerChecksumCache, writeInstallerChecksumCache } = require('./installer-checksum-cache');

async function downloadInstaller({
  artifact, gameDirectory, loaderType, loaderVersion, preferredSourceId, sourceManager,
  fetchInstallerChecksum, segmentConcurrency, onProgress, signal, log
}) {
  throwIfAborted(signal);
  const installerPath = safePath(gameDirectory, 'launcher-cache', 'installers', loaderType,
    artifact.artifactVersion, path.basename(artifact.path));
  const mirrorUrls = [`${BMCLAPI_BASE}/maven/${artifact.path}`];
  if (loaderType === 'neoforge') mirrorUrls.push(`https://neoforged.forgecdn.net/releases/${artifact.path}`);
  const useMirror = ['auto', 'bmclapi'].includes(sourceManager.downloadPreference);

  async function transfer(urls, checksum) {
    const task = { label: `${loaderType} ${loaderVersion} 安装器`, destination: installerPath,
      urls, force: !checksum, probeSize: !checksum, ...(checksum ? { [checksum.algorithm]: checksum.digest } : {}) };
    const progress = createDownloadProgressTracker({ tasks: [task], onProgress,
      phase: 'downloading-loader', baseProgress: { loaderType, logPath: log.filePath },
      initialSourceId: checksum ? preferredSourceId : 'bmclapi' });
    progress.start(`正在下载 ${loaderType === 'forge' ? 'Forge' : 'NeoForge'} 安装器…`);
    const startedAt = Date.now();
    const result = await downloadFile({ ...task, signal, segmentConcurrency, ...progress.hooks(task) });
    log.append(`[launcher] Installer download finished: source=${result.skipped ? 'cache' : result.sourceId}; url: ${result.url ?? installerPath}; segmented=${result.segmented === true}; segments=${result.segments ?? 0}; elapsedMs=${Date.now() - startedAt}`);
    progress.complete(task, result);
    return result;
  }

  // Mirrors are an explicitly supported installation source. A fresh mirror
  // download must not depend on reaching the official Maven for a sidecar.
  // The local digest below detects changes before execution; it is not an
  // independently authenticated official checksum.
  if (useMirror) {
    try {
      const result = await transfer(mirrorUrls);
      const checksum = await readLocalInstallerChecksum(installerPath, signal);
      log.append(`[launcher] Mirror installer downloaded: ${result.url}; official checksum skipped; local ${checksum.algorithm}: ${checksum.digest}`);
      return { installerPath, checksum, source: result.sourceId, verification: 'mirror-local-integrity' };
    } catch (error) {
      throwIfAborted(signal);
      log.append(`[launcher] Mirror installer download failed: ${error.message}; trying official checksum and download`);
    }
  }

  onProgress({ phase: 'verifying-installer', loaderType,
    message: '正在获取安装器官方校验信息…', logPath: log.filePath });
  let checksum = await readInstallerChecksumCache(gameDirectory, artifact.officialUrl, signal);
  if (checksum) {
    log.append(`[launcher] Reusing cached official ${checksum.algorithm}: ${checksum.digest}; artifact: ${artifact.officialUrl}`);
  } else {
    checksum = await fetchInstallerChecksum(artifact.officialUrl, signal, (progress) => {
      log.append(`[launcher] Official checksum retry ${progress.attempt}/${progress.attempts}: ${progress.reason}; url: ${progress.url}`);
      onProgress({ ...progress, loaderType, logPath: log.filePath });
    });
    await writeInstallerChecksumCache(gameDirectory, artifact.officialUrl, checksum, signal);
    log.append(`[launcher] Official ${checksum.algorithm}: ${checksum.digest}; artifact: ${artifact.officialUrl}`);
  }
  try {
    await verifyInstallerChecksum(installerPath, checksum, signal);
  } catch (error) {
    if (!['ENOENT', 'CHECKSUM_MISMATCH'].includes(error.code)) throw error;
    if (error.code === 'CHECKSUM_MISMATCH') log.append('[launcher] Removed corrupt installer cache before download');
  }
  const urls = sourceManager.getCandidateUrls('library',
    { originalUrl: artifact.officialUrl, path: artifact.path }, preferredSourceId)
    .filter(url => !useMirror || !mirrorUrls.includes(url));
  const result = await transfer(urls, checksum);
  await verifyInstallerChecksum(installerPath, checksum, signal);
  return { installerPath, checksum, source: result.sourceId ?? preferredSourceId, verification: 'official-checksum' };
}

module.exports = { downloadInstaller };
