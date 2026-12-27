// 分段与 HTTP Range：分段边界计算、Range 探针、按段下载与分段下载编排。
const fs = require('node:fs');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { fetchWithTimeout } = require('./source-manager');
const { createAbortError, isAbortError, throwIfAborted } = require('./download-cancellation');
const { DEFAULT_SEGMENT_CONCURRENCY, MIN_SEGMENT_SIZE_BYTES, runPool } = require('./downloader-utils');
const { MIRROR_SEGMENT_CONCURRENCY, mirrorHostname } = require('./downloader-mirror');

const fsPromises = fs.promises;

function createDownloadSegments(
  totalSize,
  concurrency = DEFAULT_SEGMENT_CONCURRENCY,
  minSegmentSize = MIN_SEGMENT_SIZE_BYTES
) {
  if (!Number.isFinite(totalSize) || totalSize <= 0) return [];
  const segmentCount = Math.min(
    Math.max(1, Math.floor(concurrency)),
    Math.max(1, Math.ceil(totalSize / Math.max(1, minSegmentSize)))
  );
  const segmentSize = Math.ceil(totalSize / segmentCount);
  return Array.from({ length: segmentCount }, (_value, index) => {
    const start = index * segmentSize;
    return {
      index,
      start,
      end: Math.min(totalSize - 1, start + segmentSize - 1)
    };
  }).filter((segment) => segment.start <= segment.end);
}

async function probeRangeDownload(url, signal, validateRedirect) {
  throwIfAborted(signal);
  try {
    const response = await fetchWithTimeout(url, {
      headers: {
        Range: 'bytes=0-0',
        'Accept-Encoding': 'identity'
      },
      signal,
      validateRedirect
    }, 20000);
    const range = /^bytes 0-0\/([1-9]\d*)$/i.exec(response.headers.get('content-range') ?? '');
    const rangeSize = range ? Number(range[1]) : undefined;
    const contentLength = Number(response.headers.get('content-length'));
    const encoding = response.headers.get('content-encoding')?.trim().toLowerCase();
    const rangeSupported = response.status === 206 && Number.isSafeInteger(rangeSize) && rangeSize > 0;
    const size = rangeSupported ? rangeSize
      : response.status === 200 && Number.isSafeInteger(contentLength) && contentLength > 0
        && (!encoding || encoding === 'identity') ? contentLength : undefined;
    if (response.body) await response.body.cancel().catch(() => {});
    return { size, rangeSupported };
  } catch (error) {
    if (isAbortError(error, signal)) throw createAbortError();
    return { rangeSupported: false };
  }
}

async function supportsRangeDownloads(url, totalSize, signal, validateRedirect) {
  const probe = await probeRangeDownload(url, signal, validateRedirect);
  return probe.rangeSupported && probe.size === totalSize;
}

async function downloadSegment(url, segment, destination, signal, onChunk, validateRedirect) {
  throwIfAborted(signal);
  const response = await fetchWithTimeout(url, {
    headers: {
      Range: `bytes=${segment.start}-${segment.end}`,
      'Accept-Encoding': 'identity'
    },
    signal,
    validateRedirect
  }, 30000);
  if (response.status !== 206 || !response.body) {
    throw new Error(`服务器不支持分段请求：HTTP ${response.status}`);
  }

  const readable = Readable.fromWeb(response.body);
  readable.on('data', (chunk) => onChunk?.(chunk.length));
  await pipeline(
    readable,
    fs.createWriteStream(destination),
    { signal }
  );
  const stat = await fsPromises.stat(destination);
  if (stat.size !== segment.end - segment.start + 1) {
    throw new Error('分段大小校验失败');
  }
}

async function downloadFileSegmented(url, temporary, task) {
  // 限制镜像分段数，避免文件池与分段叠加后产生过多连接。
  const segmentConcurrency = mirrorHostname(url)
    ? Math.min(task.segmentConcurrency ?? DEFAULT_SEGMENT_CONCURRENCY, MIRROR_SEGMENT_CONCURRENCY)
    : task.segmentConcurrency;
  const segments = createDownloadSegments(task.size, segmentConcurrency);
  if (segments.length < 2 || task.rangeSupported === false
      || (task.rangeSupported !== true && !(await supportsRangeDownloads(url, task.size, task.signal, task.validateRedirect)))) {
    return undefined;
  }

  const chunkPaths = segments.map((segment) => `${temporary}.chunk-${segment.index}`);
  try {
    await runPool(segments, segments.length, async (segment, _index, poolSignal) => {
      await fsPromises.rm(chunkPaths[segment.index], { force: true });
      await downloadSegment(
        url,
        segment,
        chunkPaths[segment.index],
        poolSignal,
        task.onChunk,
        task.validateRedirect
      );
    }, task.signal);

    task.onTransferComplete?.();
    await fsPromises.rm(temporary, { force: true });
    for (const chunkPath of chunkPaths) {
      throwIfAborted(task.signal);
      await pipeline(
        fs.createReadStream(chunkPath),
        fs.createWriteStream(temporary, { flags: 'a' }),
        { signal: task.signal }
      );
    }
    return { segmented: true, segments: segments.length };
  } finally {
    await Promise.all(chunkPaths.map((chunkPath) => fsPromises.rm(chunkPath, { force: true })));
  }
}

module.exports = {
  createDownloadSegments,
  downloadFileSegmented,
  downloadSegment,
  probeRangeDownload,
  supportsRangeDownloads
};
