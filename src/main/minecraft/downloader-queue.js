// 文件传输队列：单文件重试与换源、慢速/无数据监控、下载进度上报。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { SOURCES, fetchWithTimeout } = require('./source-manager');
const { fileMatches } = require('./file-integrity');
const { createAbortError, isAbortError, throwIfAborted } = require('./download-cancellation');
const {
  DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_SLOW_CHECK_INTERVAL_MS, DEFAULT_SLOW_GRACE_MS,
  DEFAULT_SLOW_MINIMUM_SIZE, DEFAULT_SLOW_THRESHOLD_BYTES_PER_SECOND, SEGMENT_THRESHOLD_BYTES,
  slowThresholdFor
} = require('./downloader-utils');
const {
  acquireMirrorGate, mirrorGate, mirrorQuarantined, noteMirrorResult, releaseMirrorGate,
  skipQuarantinedUrl, sourceDetailsFromUrl
} = require('./downloader-mirror');
const { downloadFileSegmented, probeRangeDownload } = require('./downloader-range');
const { replaceFileAtomic } = require('./downloader-integrity');

const fsPromises = fs.promises;

function createTransferMonitor(task, controller, canSwitchSource) {
  const minimumSize = task.slowMinimumSize ?? DEFAULT_SLOW_MINIMUM_SIZE;
  const slowEnabled = canSwitchSource && (
    !Number.isFinite(task.size) || task.size >= minimumSize
  );
  const graceMs = task.slowGraceMs ?? DEFAULT_SLOW_GRACE_MS;
  const threshold = task.slowThresholdBytesPerSecond === undefined
    ? slowThresholdFor(DEFAULT_SLOW_THRESHOLD_BYTES_PER_SECOND, task.concurrency)
    : task.slowThresholdBytesPerSecond;
  const intervalMs = task.slowCheckIntervalMs ?? DEFAULT_SLOW_CHECK_INTERVAL_MS;
  const idleTimeoutMs = task.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const windowMs = Math.max(intervalMs * 2, Math.min(5000, graceMs));
  let startedAt = Date.now();
  let lastChunkAt = startedAt;
  const samples = [{ at: startedAt, bytes: 0 }];
  let bytes = 0;
  let slow = false;
  let idle = false;
  let active = true;

  const timer = setInterval(() => {
    if (!active) return;
    const now = Date.now();
    if (now - lastChunkAt >= idleTimeoutMs) {
      idle = true;
      controller.abort();
      return;
    }
    if (!slowEnabled) return;
    samples.push({ at: now, bytes });
    while (samples.length > 2 && samples[1].at < now - windowMs) samples.shift();
    if (now - startedAt < graceMs) return;
    const baseline = samples[0];
    const elapsedSeconds = Math.max(0.001, (now - baseline.at) / 1000);
    const bytesPerSecond = (bytes - baseline.bytes) / elapsedSeconds;
    if (bytesPerSecond < threshold) {
      slow = true;
      controller.abort();
    }
  }, Math.min(intervalMs, idleTimeoutMs));
  timer?.unref?.();

  return {
    addBytes(length) {
      bytes += length;
      if (length > 0) lastChunkAt = Date.now();
      task.onBytes?.(bytes);
    },
    get bytes() {
      return bytes;
    },
    get slow() {
      return slow;
    },
    get idle() {
      return idle;
    },
    get averageBytesPerSecond() {
      return Math.round(bytes / Math.max(0.001, (Date.now() - startedAt) / 1000));
    },
    reset() {
      bytes = 0;
      startedAt = Date.now();
      lastChunkAt = startedAt;
      active = true;
      samples.splice(0, samples.length, { at: startedAt, bytes: 0 });
      task.onBytes?.(0);
    },
    pause() {
      active = false;
    },
    stop() {
      if (timer) clearInterval(timer);
    }
  };
}

async function downloadFile(task) {
  throwIfAborted(task.signal);
  if (!task.force && await fileMatches(task.destination, task)) {
    const bytes = Number.isFinite(task.size)
      ? task.size
      : (await fsPromises.stat(task.destination)).size;
    return { skipped: true, bytes, url: undefined, segmented: false, segments: 0 };
  }

  await fsPromises.mkdir(path.dirname(task.destination), { recursive: true });
  const temporary = `${task.destination}.${process.pid}-${crypto.randomUUID()}.part`;
  const errors = [];
  const retryAfterMs = [];
  let failureStatus;

  const maxFileAttempts = Number.isInteger(task.maxAttempts) && task.maxAttempts > 0
    ? Math.min(task.maxAttempts, 5) : 1;
  let attempt = 0;
  while (attempt < maxFileAttempts) {
    attempt += 1;
    for (let urlIndex = 0; urlIndex < task.urls.length; urlIndex += 1) {
    const url = task.urls[urlIndex];
    const nextUrl = task.urls[urlIndex + 1];

    if (skipQuarantinedUrl(url, task.urls, urlIndex)) {
      errors.push(`${url}: 线路近期连续失败，已临时跳过`);
      continue;
    }

    const gate = mirrorGate(url);
    if (gate) await acquireMirrorGate(gate, task.signal);

    const attemptController = new AbortController();
    const signals = [task.signal, attemptController.signal].filter(Boolean);
    const attemptSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    // 慢速中止的前提是切走后有更可用的线路；剩余候选全被隔离时保留当前连接慢慢下完，
    // 否则会出现“官方源还能走通，却因为切换到已失效镜像而失败”的自毁切换。
    const viableNextUrl = Boolean(nextUrl)
      && task.urls.slice(urlIndex + 1).some((candidate) => !mirrorQuarantined(candidate));
    const monitor = createTransferMonitor(task, attemptController, viableNextUrl);
    const currentSource = sourceDetailsFromUrl(url);
    task.onBytes?.(0);
    task.onSourceChange?.(currentSource);

    try {
      throwIfAborted(task.signal);
      await fsPromises.rm(temporary, { force: true });
      let transferTask = task;
      if (task.probeSize && !Number.isFinite(task.size)) {
        const probe = await probeRangeDownload(url, attemptSignal, task.validateRedirect);
        if (probe.size) {
          transferTask = { ...task, size: probe.size, rangeSupported: probe.rangeSupported };
          task.onTotalBytes?.(probe.size);
        }
      }
      let segmentResult;
      if (Number.isFinite(transferTask.size) && transferTask.size >= SEGMENT_THRESHOLD_BYTES) {
        try {
          segmentResult = await downloadFileSegmented(url, temporary, {
            ...transferTask,
            signal: attemptSignal,
            onChunk: (length) => monitor.addBytes(length),
            onTransferComplete: () => monitor.pause()
          });
        } catch (error) {
          if (task.signal?.aborted || monitor.slow || monitor.idle) throw error;
          await fsPromises.rm(temporary, { force: true });
          monitor.reset();
        }
      }

      if (!segmentResult) {
        const response = await fetchWithTimeout(url, {
          signal: attemptSignal,
          validateRedirect: task.validateRedirect
        }, 20000);
        if (!response.ok || !response.body) {
          throw new Error(`HTTP ${response.status}`);
        }

        const contentLength = Number(response.headers.get('content-length'));
        const contentEncoding = response.headers.get('content-encoding')?.trim().toLowerCase();
        if (Number.isSafeInteger(contentLength) && contentLength > 0
          && response.status !== 206 && !response.headers.has('content-range')
          && (!contentEncoding || contentEncoding === 'identity')) {
          task.onTotalBytes?.(contentLength);
        }

        const readable = Readable.fromWeb(response.body);
        readable.on('data', (chunk) => monitor.addBytes(chunk.length));
        await pipeline(
          readable,
          fs.createWriteStream(temporary),
          { signal: attemptSignal }
        );
      }

      monitor.pause();
      throwIfAborted(task.signal);
      if (!(await fileMatches(temporary, transferTask))) {
        throw new Error('文件校验失败');
      }

      const stat = await fsPromises.stat(temporary);
      await replaceFileAtomic(temporary, task.destination, task.signal);
      noteMirrorResult(url, true);
      return {
        skipped: false,
        bytes: stat.size,
        url,
        sourceId: currentSource.sourceId,
        sourceLabel: currentSource.sourceLabel,
        segmented: segmentResult?.segmented === true,
        segments: segmentResult?.segments ?? 0
      };
    } catch (error) {
      await fsPromises.rm(temporary, { force: true });
      if (task.signal?.aborted) throw createAbortError();
      noteMirrorResult(url, false);
      if ((monitor.slow || monitor.idle) && nextUrl) {
        const nextSource = sourceDetailsFromUrl(nextUrl);
        task.onBytes?.(0);
        task.onSourceSwitch?.({
          ...currentSource,
          nextSourceId: nextSource.sourceId,
          nextSourceLabel: nextSource.sourceLabel,
          nextUrl,
          reason: monitor.idle ? 'idle' : 'slow',
          bytesPerSecond: monitor.averageBytesPerSecond
        });
        errors.push(`${url}: ${monitor.idle ? '下载连接长时间无数据' : '下载速度持续过慢'}，已切换备用源`);
        continue;
      }
      if (monitor.idle) {
        errors.push(`${url}: 下载连接长时间无数据，已中止`);
        continue;
      }
      if (isAbortError(error)) {
        errors.push(`${url}: 下载连接已中止`);
        continue;
      }
      if (['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'ENOTDIR', 'EISDIR', 'EIO', 'EMFILE', 'ENFILE'].includes(error?.code)) {
        // Local disk/permission failures are not mirror health signals and
        // retrying another URL cannot succeed. Preserve the code for callers.
        const local = new Error(`本地写入失败 ${task.label}：${error.message}`, { cause: error });
        local.code = error.code;
        local.retryable = false;
        local.phase = 'downloading';
        throw local;
      }
      if (Number.isInteger(error?.status)) failureStatus = error.status;
      if (error?.status === 429 && error.retryAfterMs) retryAfterMs.push(error.retryAfterMs);
      errors.push(`${url}: ${error.message}`);
      if (error?.status === 429 && error.retryAfterMs) break;
    } finally {
      monitor.stop();
      if (gate) releaseMirrorGate(gate);
    }
    }
    if (attempt >= maxFileAttempts) break;
    if (errors.some((message) => /HTTP (?:401|403|404|410|416)/i.test(message))) break;
    const delay = task.retryDelayMs ?? 100;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay * attempt));
    throwIfAborted(task.signal);
  }

  const failure = new Error(`下载失败 ${task.label}\n${errors.join('\n')}`);
  failure.code = 'DOWNLOAD_FAILED';
  failure.phase = 'downloading';
  if (failureStatus) failure.status = failureStatus;
  if (retryAfterMs.length) failure.retryAfterMs = Math.min(...retryAfterMs);
  throw failure;
}

function createDownloadProgressTracker({
  tasks,
  onProgress,
  phase = 'downloading',
  baseProgress = {},
  initialSourceId,
  emitIntervalMs = 220
}) {
  const taskBytes = new Map(tasks.map((task) => [task.destination, 0]));
  const declaredTaskSizes = new Map(tasks.map((task) => [
    task.destination,
    Number.isSafeInteger(task.size) && task.size >= 0 ? task.size : undefined
  ]));
  const taskSizes = new Map(declaredTaskSizes);
  let knownTotalBytes = 0;
  let unknownTaskSizes = 0;
  for (const size of taskSizes.values()) {
    if (size === undefined) unknownTaskSizes += 1;
    else knownTotalBytes += size;
  }
  let completedFiles = 0;
  let completedBytes = 0;
  let networkBytes = 0;
  let lastEmitAt = 0;
  let currentSourceId = initialSourceId;
  let currentSourceLabel = SOURCES[initialSourceId]?.label;
  const speedSamples = [{ at: Date.now(), bytes: 0 }];

  function totals() {
    const totalBytesKnown = unknownTaskSizes === 0 && Number.isSafeInteger(knownTotalBytes);
    return {
      totalBytesKnown,
      totalBytes: totalBytesKnown ? knownTotalBytes : 0
    };
  }

  function setTaskSize(task, size) {
    const previous = taskSizes.get(task.destination);
    if (previous === undefined) unknownTaskSizes -= 1;
    else knownTotalBytes -= previous;
    taskSizes.set(task.destination, size);
    if (size === undefined) unknownTaskSizes += 1;
    else knownTotalBytes += size;
  }

  function updateSpeedSamples(now) {
    speedSamples.push({ at: now, bytes: networkBytes });
    while (speedSamples.length > 2 && speedSamples[1].at < now - 5000) speedSamples.shift();
    const baseline = speedSamples[0];
    const elapsedSeconds = Math.max(0.001, (now - baseline.at) / 1000);
    return (networkBytes - baseline.bytes) / elapsedSeconds;
  }

  function emit(message, { force = false, extra = {} } = {}) {
    const now = Date.now();
    if (!force && now - lastEmitAt < emitIntervalMs) return;
    lastEmitAt = now;
    const bytesPerSecond = updateSpeedSamples(now);
    const { totalBytes, totalBytesKnown } = totals();
    const remainingBytes = Math.max(0, totalBytes - completedBytes);
    const etaSeconds = totalBytesKnown && bytesPerSecond > 1024 && totalBytes > 0
      ? Math.ceil(remainingBytes / bytesPerSecond)
      : undefined;
    onProgress({
      phase,
      message,
      ...baseProgress,
      source: currentSourceId,
      sourceLabel: currentSourceLabel,
      completedFiles,
      totalFiles: tasks.length,
      completedBytes,
      totalBytes,
      totalBytesKnown,
      bytesPerSecond: Math.round(bytesPerSecond),
      etaSeconds,
      ...extra
    });
  }

  function setTaskBytes(task, absoluteBytes, countAsNetwork = true) {
    const previous = taskBytes.get(task.destination) ?? 0;
    const normalized = Math.max(0, Number(absoluteBytes) || 0);
    taskBytes.set(task.destination, normalized);
    completedBytes = Math.max(0, completedBytes + normalized - previous);
    if (countAsNetwork && normalized >= previous) networkBytes += normalized - previous;
  }

  return {
    start(message) {
      emit(message, { force: true });
    },
    hooks(task) {
      return {
        onBytes: (bytes) => {
          if (bytes === 0 && declaredTaskSizes.get(task.destination) === undefined) {
            setTaskSize(task, undefined);
          }
          setTaskBytes(task, bytes);
          emit(task.label);
        },
        onTotalBytes: (bytes) => {
          if (declaredTaskSizes.get(task.destination) === undefined
            && Number.isSafeInteger(bytes) && bytes > 0) {
            setTaskSize(task, bytes);
            emit(task.label, { force: true });
          }
        },
        onSourceChange: (source) => {
          currentSourceId = source.sourceId;
          currentSourceLabel = source.sourceLabel;
          emit(task.label);
        },
        onSourceSwitch: (source) => {
          currentSourceId = source.nextSourceId;
          currentSourceLabel = source.nextSourceLabel;
          emit(source.reason === 'idle'
            ? '当前线路长时间无响应，正在切换备用线路…'
            : '当前线路速度过慢，正在切换备用线路…', {
            force: true,
            extra: { sourceSwitch: true }
          });
        }
      };
    },
    complete(task, result, message) {
      const bytes = declaredTaskSizes.get(task.destination) ?? result.bytes;
      if (Number.isSafeInteger(bytes) && bytes >= 0) setTaskSize(task, bytes);
      setTaskBytes(
        task,
        bytes,
        result.skipped !== true
      );
      completedFiles += 1;
      if (result.sourceId) {
        currentSourceId = result.sourceId;
        currentSourceLabel = result.sourceLabel;
      }
      emit(message ?? task.label, { force: true });
    },
    snapshot() {
      return { completedFiles, totalFiles: tasks.length, completedBytes, ...totals() };
    }
  };
}

module.exports = {
  createDownloadProgressTracker,
  createTransferMonitor,
  downloadFile
};
