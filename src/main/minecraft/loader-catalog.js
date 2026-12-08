const fs = require('node:fs/promises');
const {
  BMCLAPI_BASE,
  SOURCES,
  fetchWithTimeout
} = require('./source-manager');
const { hasInstallationMarker, safePath } = require('./installation-files');
const { fileMatches } = require('./file-integrity');
const { throwIfAborted } = require('./download-cancellation');

const FABRIC_META_BASES = Object.freeze({
  bmclapi: `${BMCLAPI_BASE}/fabric-meta/v2`,
  official: 'https://meta.fabricmc.net/v2'
});
const QUILT_META_BASE = 'https://meta.quiltmc.org/v3';
const FORGE_MAVEN_BASE = 'https://maven.minecraftforge.net';
const NEOFORGE_MAVEN_BASE = 'https://maven.neoforged.net/releases';
const FORGE_METADATA_PATH = 'net/minecraftforge/forge/maven-metadata.xml';
const NEOFORGE_METADATA_PATH = 'net/neoforged/neoforge/maven-metadata.xml';
const LOADER_TYPES = Object.freeze(['vanilla', 'fabric', 'forge', 'neoforge', 'quilt']);
const VERSION_COLLATOR = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const LOADER_METADATA_TIMEOUT_MS = 10000;

function validateGameVersion(gameVersion) {
  if (!/^[0-9A-Za-z._-]{1,80}$/.test(gameVersion)) {
    throw new Error('Minecraft 版本号格式无效');
  }
}

function validateLoaderType(loaderType) {
  if (!LOADER_TYPES.includes(loaderType)) {
    throw new Error('不支持的加载器类型');
  }
}

function parseMavenVersions(xml) {
  return [...xml.matchAll(/<version>\s*([^<\s]+)\s*<\/version>/g)].map((match) => match[1]);
}

function forgeLoaderVersions(gameVersion, versions) {
  const prefix = `${gameVersion}-`;
  return versions
    .filter((version) => version.startsWith(prefix))
    .map((version) => ({
      version: version.slice(prefix.length),
      artifactVersion: version,
      stable: !/-beta|-alpha|-rc/i.test(version)
    }))
    .sort((left, right) => VERSION_COLLATOR.compare(right.version, left.version));
}

function neoForgeVersionPrefix(gameVersion) {
  const segments = gameVersion.split('.');
  if (segments[0] === '1' && segments.length >= 2) {
    return `${segments[1]}.${segments[2] ?? '0'}.`;
  }
  if (segments.length >= 2) {
    return `${segments[0]}.${segments[1]}.`;
  }
  return `${gameVersion}.`;
}

function isNeoForgeUnsupportedGameVersion(gameVersion) {
  const match = /^1\.(\d+)(?:\.(\d+))?(?:-(?:pre|rc)\d+)?$/i.exec(gameVersion);
  if (!match) return false;
  const minor = Number(match[1]);
  const patch = Number(match[2] ?? 0);
  return minor < 20 || (minor === 20 && patch <= 1);
}

function neoForgeLoaderVersions(gameVersion, versions) {
  // Match the official installer catalog, which excludes the historical
  // pre-1.20.2 builds that are still retained in legacy Maven repositories.
  if (isNeoForgeUnsupportedGameVersion(gameVersion)) return [];
  const prefix = neoForgeVersionPrefix(gameVersion);
  return versions
    .filter((version) => version.startsWith(prefix))
    .map((version) => ({
      version,
      artifactVersion: version,
      stable: !/-beta|-alpha|-rc/i.test(version)
    }))
    .sort((left, right) => VERSION_COLLATOR.compare(right.version, left.version));
}

function forgeLoaderVersionsFromBmclapi(gameVersion, records) {
  return records
    .filter((record) => (
      record.mcversion === gameVersion &&
      record.files?.some((file) => file.category === 'installer' && file.format === 'jar')
    ))
    .map((record) => {
      const installer = record.files.find(
        (file) => file.category === 'installer' && file.format === 'jar'
      );
      return {
        version: record.version,
        artifactVersion: `${gameVersion}-${record.version}`,
        stable: !/-beta|-alpha|-rc/i.test(record.version),
        sha1: installer.hash
      };
    })
    .sort((left, right) => VERSION_COLLATOR.compare(right.version, left.version));
}

function loaderProfileCandidates(loaderType, gameVersion, loaderVersion) {
  if (loaderType === 'vanilla') return [gameVersion];
  if (loaderType === 'quilt') return [`quilt-loader-${loaderVersion}-${gameVersion}`];
  if (loaderType === 'fabric') return [`fabric-loader-${loaderVersion}-${gameVersion}`];
  if (loaderType === 'forge') return [`${gameVersion}-forge-${loaderVersion}`];
  // NeoForge's 1.20.1 installers retained Forge's artifact and profile names.
  if (gameVersion === '1.20.1') return [`${gameVersion}-forge-${loaderVersion}`];
  return [`${gameVersion}-neoforge-${loaderVersion}`, `neoforge-${loaderVersion}`];
}

function loaderArtifact(loaderType, gameVersion, loaderVersion) {
  if (loaderType === 'forge') {
    const artifactVersion = `${gameVersion}-${loaderVersion}`;
    const pathName = `net/minecraftforge/forge/${artifactVersion}/forge-${artifactVersion}-installer.jar`;
    return {
      artifactVersion,
      path: pathName,
      officialUrl: `${FORGE_MAVEN_BASE}/${pathName}`
    };
  }

  if (loaderType === 'neoforge') {
    if (gameVersion === '1.20.1') {
      const artifactVersion = `${gameVersion}-${loaderVersion}`;
      const pathName = `net/neoforged/forge/${artifactVersion}/forge-${artifactVersion}-installer.jar`;
      return { artifactVersion, path: pathName, officialUrl: `${NEOFORGE_MAVEN_BASE}/${pathName}` };
    }
    const pathName = `net/neoforged/neoforge/${loaderVersion}/neoforge-${loaderVersion}-installer.jar`;
    return {
      artifactVersion: loaderVersion,
      path: pathName,
      officialUrl: `${NEOFORGE_MAVEN_BASE}/${pathName}`
    };
  }

  throw new Error('该加载器不使用 Java 安装器');
}

async function fetchFirst(candidates, parser, signal) {
  const errors = [];
  for (const candidate of candidates) {
    try {
      throwIfAborted(signal);
      const data = await fetchWithTimeout(
        candidate.url,
        { signal },
        LOADER_METADATA_TIMEOUT_MS,
        async (response) => {
          if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`HTTP ${response.status}`);
          }
          return parser(response, candidate);
        }
      );
      return {
        data,
        source: candidate.source,
        url: candidate.url
      };
    } catch (error) {
      if (signal?.aborted || error.name === 'AbortError') throw error;
      errors.push(`${candidate.url}: ${error.message}`);
    }
  }
  throw new Error(`加载器版本获取失败\n${errors.join('\n')}`);
}

async function fetchFastest(candidates, parser, signal) {
  throwIfAborted(signal);
  const controllers = candidates.map(() => new AbortController());
  const requests = candidates.map(async (candidate, index) => {
    const requestSignal = signal
      ? AbortSignal.any([signal, controllers[index].signal])
      : controllers[index].signal;
    try {
      const data = await fetchWithTimeout(
        candidate.url,
        { signal: requestSignal },
        LOADER_METADATA_TIMEOUT_MS,
        async (response) => {
          if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`HTTP ${response.status}`);
          }
          return parser(response, candidate);
        }
      );
      return {
        data,
        source: candidate.source,
        url: candidate.url
      };
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error(`${candidate.url}: ${error.message}`, { cause: error });
    }
  });

  try {
    return await Promise.any(requests);
  } catch (error) {
    throwIfAborted(signal);
    const errors = error instanceof AggregateError
      ? error.errors.map((item) => item.message)
      : [error.message];
    throw new Error(`加载器版本获取失败\n${errors.join('\n')}`);
  } finally {
    for (const controller of controllers) controller.abort();
  }
}

class MinecraftLoaderCatalog {
  constructor({ gameDirectory, sourceManager }) {
    this.gameDirectory = gameDirectory;
    this.sourceManager = sourceManager;
    this.cache = new Map();
    this.cacheDurationMs = 5 * 60 * 1000;
  }

  fetchMetadata(candidates, parser, signal) {
    return this.sourceManager.downloadPreference === 'auto' && candidates.length > 1
      ? fetchFastest(candidates, parser, signal)
      : fetchFirst(candidates, parser, signal);
  }

  async preferredSource() {
    try {
      return await this.sourceManager.selectSource();
    } catch {
      return SOURCES.official;
    }
  }

  sourceCandidates(urlBySource, preferredSourceId) {
    return this.sourceManager.sourceOrder(preferredSourceId).map((sourceId) => ({
      source: SOURCES[sourceId],
      url: urlBySource(sourceId)
    }));
  }

  async installedProfileIds({ requireMarker = true } = {}) {
    const versionsRoot = safePath(this.gameDirectory, 'versions');
    let entries = [];
    try {
      entries = await fs.readdir(versionsRoot, { withFileTypes: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    const installed = new Set();
    await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
      const metadataPath = safePath(versionsRoot, entry.name, `${entry.name}.json`);
      const valid = requireMarker
        ? await hasInstallationMarker(this.gameDirectory, entry.name)
        : await fileMatches(metadataPath, {});
      if (valid) installed.add(entry.name);
    }));
    return installed;
  }

  findProfileId(installedIds, loaderType, gameVersion, loaderVersion) {
    const candidates = loaderProfileCandidates(loaderType, gameVersion, loaderVersion);
    const exact = candidates.find((candidate) => installedIds.has(candidate));
    if (exact) return exact;

    if (loaderType !== 'neoforge') return undefined;

    return [...installedIds].find((id) => id.toLowerCase().endsWith(`-neoforge-${loaderVersion.toLowerCase()}`));
  }

  async listLoaderVersions(gameVersion, loaderType, { force = false, signal } = {}) {
    throwIfAborted(signal);
    validateGameVersion(gameVersion);
    validateLoaderType(loaderType);
    const cacheKey = `${loaderType}:${gameVersion}`;
    if (loaderType === 'neoforge' && isNeoForgeUnsupportedGameVersion(gameVersion)) {
      this.cache.delete(cacheKey);
      return { gameVersion, loaderType, source: { id: 'official', label: 'NeoForge 官方' }, versions: [] };
    }
    const cached = this.cache.get(cacheKey);
    if (!force && cached && Date.now() - cached.fetchedAt < this.cacheDurationMs) {
      const installedIds = await this.installedProfileIds();
      return this.withInstalledState(cached.result, installedIds);
    }

    const installedIdsPromise = this.installedProfileIds();
    if (loaderType === 'vanilla') {
      const result = {
        gameVersion,
        loaderType,
        source: { id: 'local', label: 'Minecraft' },
        versions: [{ version: gameVersion, artifactVersion: gameVersion, stable: true }]
      };
      return this.withInstalledState(result, await installedIdsPromise);
    }

    const preferred = this.sourceManager.downloadPreference === 'auto'
      ? SOURCES.official
      : await this.preferredSource();
    let fetched;
    let versions;

    if (loaderType === 'fabric' || loaderType === 'quilt') {
      fetched = await this.fetchMetadata(
        this.metaCandidates(loaderType, `/versions/loader/${encodeURIComponent(gameVersion)}`, preferred.id),
        (response) => response.json(),
        signal
      );
      versions = fetched.data.map((entry) => ({
        version: entry.loader.version,
        artifactVersion: entry.loader.version,
        stable: entry.loader.stable === true
      }));
    } else if (loaderType === 'forge') {
      fetched = await this.fetchMetadata(
        this.sourceCandidates(
          (sourceId) => sourceId === 'bmclapi'
            ? `${BMCLAPI_BASE}/forge/minecraft/${encodeURIComponent(gameVersion)}`
            : `${FORGE_MAVEN_BASE}/${FORGE_METADATA_PATH}`,
          preferred.id
        ),
        async (response, candidate) => {
          const parsed = candidate.source.id === 'bmclapi'
            ? forgeLoaderVersionsFromBmclapi(gameVersion, await response.json())
            : forgeLoaderVersions(gameVersion, parseMavenVersions(await response.text()));
          if (parsed.length === 0) throw new Error('未返回 Forge 安装器版本');
          return parsed;
        },
        signal
      );
      versions = fetched.data;
    } else {
      const candidates = this.sourceCandidates(
        (sourceId) => sourceId === 'bmclapi'
          ? `${BMCLAPI_BASE}/maven/${NEOFORGE_METADATA_PATH}`
          : `${NEOFORGE_MAVEN_BASE}/${NEOFORGE_METADATA_PATH}`,
        preferred.id
      );
      const missingSeries = new Map();
      try {
        fetched = await this.fetchMetadata(candidates, async (response, candidate) => {
          const xml = await response.text();
          const mavenVersions = parseMavenVersions(xml);
          if (!/<metadata(?:\s[^>]*)?>[\s\S]*<versioning>[\s\S]*<versions>[\s\S]*<\/versions>[\s\S]*<\/versioning>[\s\S]*<\/metadata>/i.test(xml)
              || mavenVersions.length === 0) {
            throw new Error('未返回有效 NeoForge Maven 版本元数据');
          }
          const parsed = neoForgeLoaderVersions(gameVersion, mavenVersions);
          if (parsed.length === 0) {
            missingSeries.set(candidate.url, { data: [], source: candidate.source, url: candidate.url });
            throw new Error(`元数据中没有 Minecraft ${gameVersion} 的 NeoForge 系列`);
          }
          return parsed;
        }, signal);
      } catch (error) {
        throwIfAborted(signal);
        // An empty or stale fast response must not defeat a usable source.
        // Only agreeing valid metadata can establish an unsupported game.
        if (missingSeries.size !== candidates.length) throw error;
        fetched = missingSeries.get(candidates[0].url);
      }
      versions = fetched.data;
    }

    const result = {
      gameVersion,
      loaderType,
      source: { id: fetched.source.id, label: fetched.source.label },
      versions
    };
    throwIfAborted(signal);
    this.cache.set(cacheKey, { fetchedAt: Date.now(), result });
    return this.withInstalledState(result, await installedIdsPromise);
  }

  withInstalledState(result, installedIds) {
    const baseInstalled = installedIds.has(result.gameVersion);
    return {
      ...result,
      versions: result.versions.map((entry) => {
        const profileId = this.findProfileId(
          installedIds,
          result.loaderType,
          result.gameVersion,
          entry.version
        );
        const installed = Boolean(profileId) && baseInstalled;
        return { ...entry, installed, profileId: installed ? profileId : undefined };
      })
    };
  }

  async validateLoaderVersion(gameVersion, loaderType, loaderVersion, signal) {
    const list = await this.listLoaderVersions(gameVersion, loaderType, { signal });
    throwIfAborted(signal);
    const entry = list.versions.find((version) => version.version === loaderVersion);
    if (!entry) {
      throw new Error(`${loaderType} 不支持 Minecraft ${gameVersion}，或加载器版本不存在`);
    }
    return { entry, source: list.source };
  }

  metaCandidates(loaderType, suffix, preferredSourceId) {
    return loaderType === 'quilt'
      ? [{ url: QUILT_META_BASE + suffix, source: { id: 'official', label: 'Quilt 官方' } }]
      : this.sourceCandidates(sourceId => FABRIC_META_BASES[sourceId] + suffix, preferredSourceId);
  }
}

module.exports = {
  FABRIC_META_BASES,
  FORGE_METADATA_PATH,
  LOADER_TYPES,
  MinecraftLoaderCatalog,
  NEOFORGE_METADATA_PATH,
  forgeLoaderVersions,
  forgeLoaderVersionsFromBmclapi,
  fetchFastest,
  loaderArtifact,
  loaderProfileCandidates,
  neoForgeLoaderVersions,
  isNeoForgeUnsupportedGameVersion,
  neoForgeVersionPrefix,
  validateGameVersion,
  validateLoaderType,
  parseMavenVersions
};
