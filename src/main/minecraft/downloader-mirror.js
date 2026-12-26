// 镜像线路治理：同主机的在途请求额度与连续失败隔离。额度 mirrorGates 与健康
// 状态 mirrorHealth 只在本模块内读写，因此 resetMirrorDownloadState() 清空的
// 就是 downloadFile 实际使用的那一份状态。
const { SOURCES } = require('./source-manager');
const { createAbortError } = require('./download-cancellation');

// BMCLAPI 对单 IP 的并发请求模式敏感：以文件池全并发（32 路）直冲镜像会触发
// 其 WAF 封禁（实测 2026-11-14：全站返回无 Location 的 302，约持续 1 小时），
// 封禁期间镜像完全不可用。镜像线路因此限制同主机在途请求数，并在连续失败时
// 临时隔离，让文件直接改走后续候选源，避免整个安装随镜像一起失败。
const MIRROR_ATTEMPT_CONCURRENCY = 6;
const MIRROR_SEGMENT_CONCURRENCY = 4;
const MIRROR_QUARANTINE_FAILURES = 5;
const MIRROR_QUARANTINE_WINDOW_MS = 60000;
const MIRROR_QUARANTINE_MS = 5 * 60 * 1000;
const mirrorGates = new Map();
const mirrorHealth = new Map();

function sourceDetailsFromUrl(url) {
  let sourceId = 'official';
  let sourceLabel = SOURCES.official.label;
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    if (hostname.includes('bmclapi') || hostname.endsWith('bangbang93.com')) {
      sourceId = 'bmclapi';
      sourceLabel = SOURCES.bmclapi.label;
    } else if (hostname.endsWith('littleservice.cn')) {
      sourceId = 'lss233';
      sourceLabel = "Lss233's Mirror";
    } else if (hostname.endsWith('mcimirror.top')) {
      sourceId = 'mcim';
      sourceLabel = 'MCIM 镜像';
    } else if (hostname === 'neoforged.forgecdn.net') {
      sourceId = 'neoforge-cdn';
      sourceLabel = 'NeoForge CDN';
    }
  } catch {}
  return {
    sourceId,
    sourceLabel,
    url
  };
}

function mirrorHostname(url) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return hostname.includes('bmclapi') || hostname.endsWith('bangbang93.com')
      || hostname.endsWith('littleservice.cn') || hostname === 'neoforged.forgecdn.net'
      ? hostname
      : undefined;
  } catch {
    return undefined;
  }
}

function mirrorGate(url) {
  const hostname = mirrorHostname(url);
  if (!hostname) return undefined;
  let gate = mirrorGates.get(hostname);
  if (!gate) {
    gate = { active: 0, queue: [] };
    mirrorGates.set(hostname, gate);
  }
  return gate;
}

function acquireMirrorGate(gate, signal) {
  if (gate.active < MIRROR_ATTEMPT_CONCURRENCY) {
    gate.active += 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const entry = {
      resolve,
      onAbort: () => {
        const index = gate.queue.indexOf(entry);
        if (index >= 0) {
          gate.queue.splice(index, 1);
          reject(createAbortError());
        }
      },
      signal
    };
    signal?.addEventListener('abort', entry.onAbort, { once: true });
    gate.queue.push(entry);
  });
}

function releaseMirrorGate(gate) {
  const next = gate.queue.shift();
  if (!next) {
    gate.active = Math.max(0, gate.active - 1);
    return;
  }
  next.signal?.removeEventListener('abort', next.onAbort);
  next.resolve();
}

function noteMirrorResult(url, ok) {
  const hostname = mirrorHostname(url);
  if (!hostname) return;
  let health = mirrorHealth.get(hostname);
  if (!health) {
    health = { failures: 0, lastFailureAt: 0, quarantinedUntil: 0 };
    mirrorHealth.set(hostname, health);
  }
  const now = Date.now();
  if (ok) {
    health.failures = 0;
    health.quarantinedUntil = 0;
    return;
  }
  if (now - health.lastFailureAt > MIRROR_QUARANTINE_WINDOW_MS) health.failures = 0;
  health.failures += 1;
  health.lastFailureAt = now;
  if (health.failures >= MIRROR_QUARANTINE_FAILURES) {
    health.quarantinedUntil = now + MIRROR_QUARANTINE_MS;
    health.failures = 0;
  }
}

function mirrorQuarantined(url) {
  const hostname = mirrorHostname(url);
  if (!hostname) return false;
  const health = mirrorHealth.get(hostname);
  return Boolean(health && Date.now() < health.quarantinedUntil);
}

function skipQuarantinedUrl(url, urls, urlIndex) {
  if (!mirrorQuarantined(url)) return false;
  return urls.slice(urlIndex + 1).some((candidate) => !mirrorQuarantined(candidate));
}

function resetMirrorDownloadState() {
  mirrorGates.clear();
  mirrorHealth.clear();
}

module.exports = {
  MIRROR_ATTEMPT_CONCURRENCY,
  MIRROR_QUARANTINE_FAILURES,
  MIRROR_QUARANTINE_MS,
  MIRROR_QUARANTINE_WINDOW_MS,
  MIRROR_SEGMENT_CONCURRENCY,
  acquireMirrorGate,
  mirrorGate,
  mirrorHostname,
  mirrorQuarantined,
  noteMirrorResult,
  releaseMirrorGate,
  resetMirrorDownloadState,
  skipQuarantinedUrl,
  sourceDetailsFromUrl
};
