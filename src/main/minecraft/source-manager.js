const BMCLAPI_BASE = 'https://bmclapi2.bangbang93.com';
const { verifyJsonBytes } = require('./metadata-schema');
const { userAgent } = require('../../shared/build-info');
const OFFICIAL_MANIFEST = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const BMCLAPI_MANIFEST = `${BMCLAPI_BASE}/mc/game/version_manifest_v2.json`;
const OFFICIAL_ASSETS = 'https://resources.download.minecraft.net';
const LSS233_LIBRARY_BASE = 'https://lss233.littleservice.cn/repositories/minecraft';

const SOURCES = Object.freeze({
  bmclapi: Object.freeze({
    id: 'bmclapi',
    label: 'BMCLAPI',
    manifestUrl: BMCLAPI_MANIFEST
  }),
  official: Object.freeze({
    id: 'official',
    label: 'Mojang 官方',
    manifestUrl: OFFICIAL_MANIFEST
  })
});

const DEFAULT_HEADERS = Object.freeze({
  Accept: 'application/json, application/octet-stream;q=0.9, */*;q=0.8',
  'User-Agent': userAgent
});

const DOWNLOAD_SOURCE_OPTIONS = Object.freeze(['auto', 'bmclapi', 'official']);
// BMCLAPI 代理清单、版本 JSON、客户端、资源、依赖库和资源索引；日志配置
// 仍位于 piston-data.mojang.com 的 /v1/objects 下，BMCLAPI 没有对应缓存。
const BMCLAPI_MIRRORED_TYPES = Object.freeze([
  'manifest',
  'version-json',
  'client',
  'asset',
  'library',
  'asset-index'
]);
const BENCHMARK_SAMPLE_BYTES = 128 * 1024;
const BENCHMARK_CONCURRENCY = 3;

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function createTimeoutSignal(timeoutMs) {
  const controller = new AbortController();
  const reason = Object.assign(new Error(`请求超时（${timeoutMs / 1000} 秒）`), {
    name: 'TimeoutError', code: 'ETIMEDOUT', timeoutMs
  });
  const timer = setTimeout(() => controller.abort(reason), timeoutMs);
  return { controller, timer };
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const error = new Error('下载已取消');
  error.name = 'AbortError';
  throw error;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000, consumeResponse) {
  const { controller, timer } = createTimeoutSignal(timeoutMs);
  const { validateRedirect, ...fetchOptions } = options;
  const signals = [controller.signal, fetchOptions.signal].filter(Boolean);
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

  try {
    let currentUrl = String(url);
    let response;
    for (let redirects = 0; redirects <= 10; redirects += 1) {
      if (validateRedirect) await validateRedirect(currentUrl);
      response = await fetch(currentUrl, {
        redirect: validateRedirect ? 'manual' : 'follow',
        ...fetchOptions,
        headers: {
          ...DEFAULT_HEADERS,
          ...fetchOptions.headers
        },
        signal
      });
      const location = response.headers?.get?.('location');
      if (!validateRedirect || ![301, 302, 303, 307, 308].includes(response.status) || !location) break;
      await response.body?.cancel().catch(() => {});
      currentUrl = new URL(location, currentUrl).href;
    }
    if (response?.status >= 300 && response.status < 400 && response.headers?.get?.('location')) {
      throw new Error('下载地址重定向次数过多');
    }
    return consumeResponse ? await consumeResponse(response) : response;
  } catch (error) {
    // Reading an aborted response body can throw a generic AbortError instead
    // of the signal's reason. Keep our deadline distinct from user cancellation.
    if (controller.signal.aborted && !fetchOptions.signal?.aborted) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, timeoutMs = 15000, signal) {
  throwIfAborted(signal);
  return fetchWithTimeout(url, { signal }, timeoutMs, async (response) => {
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`请求失败：HTTP ${response.status} ${url}`);
    }
    return response.json();
  });
}

async function fetchJsonDocument(url, timeoutMs, { signal, sha1, size, validate } = {}) {
  throwIfAborted(signal);
  return fetchWithTimeout(url, { signal }, timeoutMs, async (response) => {
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`请求失败：HTTP ${response.status} ${url}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    verifyJsonBytes(bytes, { sha1, size });
    const data = JSON.parse(bytes.toString('utf8'));
    validate?.(data);
    return { data, bytes };
  });
}

function officialAssetUrl(hash) {
  return `${OFFICIAL_ASSETS}/${hash.slice(0, 2)}/${hash}`;
}

function mirrorUrl(type, context) {
  if (!BMCLAPI_MIRRORED_TYPES.includes(type)) {
    return undefined;
  }

  switch (type) {
    case 'manifest':
      return BMCLAPI_MANIFEST;
    case 'version-json':
      return `${BMCLAPI_BASE}/version/${encodeURIComponent(context.versionId)}/json`;
    case 'client':
      return `${BMCLAPI_BASE}/version/${encodeURIComponent(context.versionId)}/client`;
    case 'asset':
      return `${BMCLAPI_BASE}/assets/${context.hash.slice(0, 2)}/${context.hash}`;
    case 'library': {
      // BMCLAPI 的 Maven 代理覆盖 Mojang、Forge、NeoForge、Fabric 与 Central，
      // 但不覆盖 Quilt 自己的仓库；直接回退官方，避免每次都先吃一个 404。
      if (context.originalUrl) {
        try {
          if (new URL(context.originalUrl).hostname.toLowerCase() === 'maven.quiltmc.org') {
            return undefined;
          }
        } catch {}
      }
      return `${BMCLAPI_BASE}/maven/${context.path.replace(/^\/+/, '')}`;
    }
    case 'asset-index': {
      if (!context.originalUrl) {
        return undefined;
      }
      const parsed = new URL(context.originalUrl);
      return `${BMCLAPI_BASE}${parsed.pathname}${parsed.search}`;
    }
    default:
      return undefined;
  }
}

function officialUrl(type, context) {
  switch (type) {
    case 'manifest':
      return OFFICIAL_MANIFEST;
    case 'asset':
      return officialAssetUrl(context.hash);
    default:
      return context.originalUrl;
  }
}

function resolveSourceUrl(sourceId, type, context) {
  return sourceId === 'bmclapi' ? mirrorUrl(type, context) : officialUrl(type, context);
}

class MinecraftSourceManager {
  constructor({
    probeTimeoutMs = 6500,
    cacheDurationMs = 5 * 60 * 1000,
    benchmarkTimeoutMs = 6000,
    benchmarkCacheDurationMs = 2 * 60 * 1000,
    metadataTimeoutMs = 15000
  } = {}) {
    this.probeTimeoutMs = probeTimeoutMs;
    this.cacheDurationMs = cacheDurationMs;
    this.benchmarkTimeoutMs = benchmarkTimeoutMs;
    this.benchmarkCacheDurationMs = benchmarkCacheDurationMs;
    this.metadataTimeoutMs = metadataTimeoutMs;
    this.downloadPreference = 'auto';
    this.selectionCache = undefined;
    this.downloadSelectionCache = undefined;
    this.assetSelectionCache = undefined;
    this.manifestCache = undefined;
  }

  setDownloadPreference(preference) {
    const normalized = DOWNLOAD_SOURCE_OPTIONS.includes(preference) ? preference : 'auto';
    if (normalized !== this.downloadPreference) {
      this.downloadPreference = normalized;
      this.selectionCache = undefined;
      this.downloadSelectionCache = undefined;
      this.assetSelectionCache = undefined;
      this.manifestCache = undefined;
    }
    return normalized;
  }

  async probe(source, signal) {
    const startedAt = Date.now();
    const response = await fetchWithTimeout(
      source.manifestUrl,
      { method: 'HEAD', headers: { Accept: 'application/json' }, signal },
      this.probeTimeoutMs
    );

    if (!response.ok) {
      throw new Error(`${source.label}不可用：HTTP ${response.status}`);
    }

    return {
      ...source,
      latency: Date.now() - startedAt,
      checkedAt: Date.now()
    };
  }

  async selectSource({ force = false, signal } = {}) {
    throwIfAborted(signal);
    if (this.downloadPreference !== 'auto') {
      return { ...SOURCES[this.downloadPreference], checkedAt: Date.now() };
    }

    if (
      !force &&
      this.selectionCache &&
      Date.now() - this.selectionCache.checkedAt < this.cacheDurationMs
    ) {
      return this.selectionCache;
    }

    const probes = Object.values(SOURCES).map((source) => this.probe(source, signal));

    try {
      this.selectionCache = await Promise.any(probes);
      return this.selectionCache;
    } catch {
      throwIfAborted(signal);
      throw new Error('BMCLAPI 与 Mojang 官方源均无法连接，请检查网络后重试');
    }
  }

  sourceOrder(preferredSourceId) {
    const configured = this.downloadPreference === 'auto' ? undefined : this.downloadPreference;
    const preferred = SOURCES[preferredSourceId]
      ? preferredSourceId
      : configured ?? 'official';
    return preferred === 'bmclapi' ? ['bmclapi', 'official'] : ['official', 'bmclapi'];
  }

  async benchmarkUrl(
    url,
    { signal, sampleBytes = BENCHMARK_SAMPLE_BYTES, rangeStart = 0 } = {}
  ) {
    const controller = new AbortController();
    const signals = [controller.signal, signal].filter(Boolean);
    const combinedSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    const timer = setTimeout(() => controller.abort(), this.benchmarkTimeoutMs);
    const startedAt = performance.now();
    let reader;
    let receivedBytes = 0;

    try {
      const response = await fetchWithTimeout(url, {
        headers: {
          Range: `bytes=${rangeStart}-${Math.max(rangeStart, rangeStart + sampleBytes - 1)}`,
          'Accept-Encoding': 'identity'
        },
        signal: combinedSignal
      }, this.benchmarkTimeoutMs);
      if (!response.ok || !response.body) {
        throw new Error(`测速失败：HTTP ${response.status}`);
      }

      reader = response.body.getReader();
      while (receivedBytes < sampleBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        receivedBytes += Math.min(value.byteLength, sampleBytes - receivedBytes);
      }

      if (receivedBytes <= 0) throw new Error('测速未收到数据');
      const elapsedMs = Math.max(1, performance.now() - startedAt);
      return {
        url,
        bytes: receivedBytes,
        elapsedMs,
        bytesPerSecond: Math.round((receivedBytes * 1000) / elapsedMs)
      };
    } finally {
      clearTimeout(timer);
      await reader?.cancel().catch(() => {});
    }
  }

  async benchmarkSource(url, { signal } = {}) {
    const startedAt = performance.now();
    const results = await Promise.allSettled(Array.from(
      { length: BENCHMARK_CONCURRENCY },
      (_value, index) => this.benchmarkUrl(url, {
        signal,
        sampleBytes: BENCHMARK_SAMPLE_BYTES,
        rangeStart: index * BENCHMARK_SAMPLE_BYTES
      })
    ));
    if (signal?.aborted) {
      const error = new Error('下载已取消');
      error.name = 'AbortError';
      throw error;
    }

    const successful = results
      .filter((result) => result.status === 'fulfilled')
      .map((result) => result.value);
    if (successful.length === 0) throw new Error('下载源测速失败');

    const bytes = successful.reduce((sum, result) => sum + result.bytes, 0);
    const elapsedMs = Math.max(1, performance.now() - startedAt);
    return {
      url,
      bytes,
      elapsedMs,
      connections: successful.length,
      bytesPerSecond: Math.round((bytes * 1000) / elapsedMs)
    };
  }

  async selectDownloadSource({ versionId, originalUrl, force = false, signal } = {}) {
    throwIfAborted(signal);
    if (this.downloadPreference !== 'auto') {
      return {
        ...SOURCES[this.downloadPreference],
        preference: this.downloadPreference,
        checkedAt: Date.now()
      };
    }

    if (
      !force &&
      this.downloadSelectionCache &&
      Date.now() - this.downloadSelectionCache.checkedAt < this.benchmarkCacheDurationMs
    ) {
      return this.downloadSelectionCache;
    }

    if (signal?.aborted) {
      const error = new Error('下载已取消');
      error.name = 'AbortError';
      throw error;
    }

    const candidates = Object.values(SOURCES).map((source) => ({
      source,
      url: resolveSourceUrl(source.id, 'client', { versionId, originalUrl })
    })).filter((candidate) => candidate.url);
    const settled = await Promise.allSettled(candidates.map(async (candidate) => ({
      ...candidate,
      benchmark: await this.benchmarkSource(candidate.url, { signal })
    })));
    if (signal?.aborted) {
      const error = new Error('下载已取消');
      error.name = 'AbortError';
      throw error;
    }

    const successful = settled
      .filter((result) => result.status === 'fulfilled')
      .map((result) => result.value)
      .sort((left, right) => right.benchmark.bytesPerSecond - left.benchmark.bytesPerSecond);

    if (successful.length === 0) {
      const fallback = await this.selectSource({ force, signal });
      this.downloadSelectionCache = {
        ...fallback,
        preference: 'auto',
        benchmarkFailed: true,
        checkedAt: Date.now()
      };
      return this.downloadSelectionCache;
    }

    const fastest = successful[0];
    this.downloadSelectionCache = {
      ...fastest.source,
      preference: 'auto',
      throughput: fastest.benchmark.bytesPerSecond,
      speeds: Object.fromEntries(successful.map((candidate) => [
        candidate.source.id,
        candidate.benchmark.bytesPerSecond
      ])),
      checkedAt: Date.now()
    };
    return this.downloadSelectionCache;
  }

  async selectAssetSource({ hash, force = false, signal } = {}) {
    throwIfAborted(signal);
    if (typeof hash !== 'string' || !/^[a-f0-9]{40}$/i.test(hash)) {
      throw new Error('资源文件哈希格式无效');
    }
    if (this.downloadPreference !== 'auto') {
      return { ...SOURCES[this.downloadPreference], preference: this.downloadPreference, checkedAt: Date.now() };
    }
    if (!force && this.assetSelectionCache
        && Date.now() - this.assetSelectionCache.checkedAt < this.benchmarkCacheDurationMs) {
      return this.assetSelectionCache;
    }

    const candidates = Object.values(SOURCES).map(source => ({
      source, url: resolveSourceUrl(source.id, 'asset', { hash: hash.toLowerCase() })
    }));
    const settled = await Promise.allSettled(candidates.map(async candidate => ({
      ...candidate, benchmark: await this.benchmarkSource(candidate.url, { signal })
    })));
    throwIfAborted(signal);
    const successful = settled.filter(result => result.status === 'fulfilled').map(result => result.value)
      .sort((left, right) => right.benchmark.bytesPerSecond - left.benchmark.bytesPerSecond);
    if (successful.length === 0) {
      const fallback = await this.selectSource({ force, signal });
      throwIfAborted(signal);
      this.assetSelectionCache = { ...fallback, preference: 'auto', benchmarkFailed: true, checkedAt: Date.now() };
      return this.assetSelectionCache;
    }
    const fastest = successful[0];
    this.assetSelectionCache = { ...fastest.source, preference: 'auto',
      throughput: fastest.benchmark.bytesPerSecond,
      speeds: Object.fromEntries(successful.map(candidate => [candidate.source.id, candidate.benchmark.bytesPerSecond])),
      checkedAt: Date.now() };
    return this.assetSelectionCache;
  }

  getCandidateUrls(type, context, preferredSourceId) {
    const standardUrls = unique(
      this.sourceOrder(preferredSourceId).map((sourceId) =>
        resolveSourceUrl(sourceId, type, context)
      )
    );
    if (type !== 'library' || !context.path) return standardUrls;

    const lss233Url = `${LSS233_LIBRARY_BASE}/${context.path.replace(/^\/+/, '')}`;
    const libraryUrls = this.downloadPreference === 'auto'
      ? this.sourceOrder('bmclapi').map((sourceId) => resolveSourceUrl(sourceId, type, context))
      : standardUrls;
    let neoForgeCdn;
    try {
      const original = new URL(context.originalUrl);
      if (original.protocol === 'https:' && original.hostname === 'maven.neoforged.net'
          && !original.username && !original.password && !original.port) {
        original.hostname = 'neoforged.forgecdn.net';
        neoForgeCdn = original.href;
      }
    } catch { /* Libraries without an original Maven URL use their existing candidates. */ }
    const candidates = neoForgeCdn
      ? libraryUrls.flatMap(url => url === context.originalUrl
        ? this.downloadPreference === 'official' ? [url, neoForgeCdn] : [neoForgeCdn, url]
        : [url])
      : libraryUrls;
    return unique([...candidates, lss233Url]);
  }

  async fetchJsonFromSources(type, context, preferredSourceId, { signal, sha1, size, validate } = {}) {
    throwIfAborted(signal);
    const sourceOrder = this.sourceOrder(preferredSourceId);
    const errors = [];

    for (const sourceId of sourceOrder) {
      throwIfAborted(signal);
      const url = resolveSourceUrl(sourceId, type, context);
      if (!url) {
        continue;
      }

      try {
        return {
          ...await fetchJsonDocument(url, this.metadataTimeoutMs, { signal, sha1, size, validate }),
          source: SOURCES[sourceId],
          url
        };
      } catch (error) {
        throwIfAborted(signal);
        errors.push(error);
      }
    }

    throw errors.at(-1) ?? new Error('没有可用的下载地址');
  }

  async getVersionManifest({ force = false, signal } = {}) {
    throwIfAborted(signal);
    if (
      !force &&
      this.manifestCache &&
      Date.now() - this.manifestCache.fetchedAt < this.cacheDurationMs
    ) {
      return this.manifestCache;
    }

    let result;
    let latency;
    if (this.downloadPreference === 'auto') {
      const startedAt = Date.now();
      const selectionController = new AbortController();
      const selectionSignal = signal
        ? AbortSignal.any([signal, selectionController.signal])
        : selectionController.signal;
      try {
        result = await Promise.any(Object.values(SOURCES).map(async (source) => ({
          data: await fetchJson(source.manifestUrl, this.metadataTimeoutMs, selectionSignal),
          source,
          url: source.manifestUrl
        })));
      } catch {
        throwIfAborted(signal);
        throw new Error('BMCLAPI 与 Mojang 官方源均无法连接，请检查网络后重试');
      } finally {
        selectionController.abort();
      }
      latency = Date.now() - startedAt;
      this.selectionCache = {
        ...result.source,
        latency,
        checkedAt: Date.now()
      };
    } else {
      const selected = await this.selectSource({ force, signal });
      const startedAt = Date.now();
      result = await this.fetchJsonFromSources('manifest', {}, selected.id, { signal });
      latency = Date.now() - startedAt;
    }
    throwIfAborted(signal);
    this.manifestCache = {
      manifest: result.data,
      source: {
        ...result.source,
        latency
      },
      fetchedAt: Date.now()
    };
    return this.manifestCache;
  }
}

module.exports = {
  BENCHMARK_SAMPLE_BYTES,
  BMCLAPI_BASE,
  BMCLAPI_MIRRORED_TYPES,
  DOWNLOAD_SOURCE_OPTIONS,
  LSS233_LIBRARY_BASE,
  OFFICIAL_MANIFEST,
  SOURCES,
  MinecraftSourceManager,
  fetchJson,
  fetchWithTimeout,
  officialAssetUrl,
  resolveSourceUrl
};
