// 下载器共享常量、慢速阈值换算与并发池。叶子模块：只依赖内置模块与取消信号
// 工具，供各下载域引用，避免相互 require 形成环。
const { throwIfAborted } = require('./download-cancellation');

const DEFAULT_FILE_CONCURRENCY = 32;
const DEFAULT_SEGMENT_CONCURRENCY = 8;
const SEGMENT_THRESHOLD_BYTES = 4 * 1024 * 1024;
const MIN_SEGMENT_SIZE_BYTES = 1 * 1024 * 1024;
const DEFAULT_SLOW_GRACE_MS = 10000;
// 单文件慢速阈值。注意这是「单个连接」的下限，不是「整条线路」的下限：
// 32 路并发共享同一条出口带宽时，每个连接分到的速率约为总量的 1/32。
// 若按 96 KB/s 逐连接判定，一条 1 MB/s 的线路在满并发时每路只有约 32 KB/s，
// 必然被误判为「速度过慢」而中止，最终报「下载失败」。因此实际判定阈值
// 还要按当前并发数缩放，见 slowThresholdFor()。
const DEFAULT_SLOW_THRESHOLD_BYTES_PER_SECOND = 96 * 1024;
const DEFAULT_SLOW_CHECK_INTERVAL_MS = 1000;
// 慢速判定只对「大到值得切换线路」的文件启用。小文件传输时间本来就短，
// 采样噪声远大于信号，切换收益低而误伤成本高。
const DEFAULT_SLOW_MINIMUM_SIZE = 2 * 1024 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 15000;

// 慢速判定必须考虑并发度。32 路并发时单连接只能分到整条线路带宽的约 1/32，
// 用固定的单连接阈值会把「线路正常但并发高」误判成「线路过慢」，从而中止
// 本来能成功的下载。这里把阈值按并发数缩小，同时保留一个绝对下限，避免
// 并发很高时阈值退化成 0 而永远不触发。
const SLOW_THRESHOLD_CONCURRENCY_FLOOR_BYTES_PER_SECOND = 8 * 1024;

function slowThresholdFor(threshold, concurrency, { defaultThreshold = DEFAULT_SLOW_THRESHOLD_BYTES_PER_SECOND } = {}) {
  const lanes = Number.isFinite(concurrency) && concurrency > 0 ? concurrency : 1;
  const scaled = Math.round(threshold / lanes);
  // Preserve explicit per-connection overrides exactly. Only the default
  // pool threshold is scaled and protected by the absolute floor.
  return threshold === defaultThreshold
    ? Math.max(SLOW_THRESHOLD_CONCURRENCY_FLOOR_BYTES_PER_SECOND, scaled)
    : Math.max(1, scaled);
}

async function runPool(items, concurrency, worker, signal) {
  throwIfAborted(signal);
  const controller = new AbortController();
  const poolSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let cursor = 0;
  let failed = false;
  let failure;

  async function runWorker() {
    while (cursor < items.length && !poolSignal.aborted) {
      const itemIndex = cursor;
      cursor += 1;
      try {
        await worker(items[itemIndex], itemIndex, poolSignal);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
          controller.abort(error);
        }
        return;
      }
    }
  }

  const workers = Array.from(
    { length: Math.min(Math.max(concurrency, 1), Math.max(items.length, 1)) },
    () => runWorker()
  );
  await Promise.all(workers);
  throwIfAborted(signal);
  if (failed) throw failure;
}

module.exports = {
  DEFAULT_FILE_CONCURRENCY,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_SEGMENT_CONCURRENCY,
  DEFAULT_SLOW_CHECK_INTERVAL_MS,
  DEFAULT_SLOW_GRACE_MS,
  DEFAULT_SLOW_MINIMUM_SIZE,
  DEFAULT_SLOW_THRESHOLD_BYTES_PER_SECOND,
  MIN_SEGMENT_SIZE_BYTES,
  SEGMENT_THRESHOLD_BYTES,
  SLOW_THRESHOLD_CONCURRENCY_FLOOR_BYTES_PER_SECOND,
  runPool,
  slowThresholdFor
};
