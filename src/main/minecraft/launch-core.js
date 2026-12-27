const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { extractArchive, extractNativeArchive, extractTarGz } = require('./archive-extraction');
const {
  mavenPathFromName,
  safePath
} = require('./downloader');
const { findJavaExecutable, javaRuntimeDetails } = require('./java-runtime');
const { ManagedJavaRuntime } = require('./managed-java-runtime');
const { validateProfileId } = require('./version-manager');
const { offlineUuidForSkinModel } = require('../accounts/account-store');
const { copyCachedNativeArchive } = require('./native-cache');
const { createGameLog, gameLogSecrets, redactGameOutput } = require('./game-log');
const { prepareJavaArguments } = require('./java-launch-arguments');
const LAUNCHER_NAME = 'melody-of-oblivion';
const LAUNCHER_VERSION = require('../../shared/build-info').version;
const { platformName: minecraftPlatform, ruleMatches, rulesAllow } = require('./platform-rules');
const DEFAULT_FEATURES = Object.freeze({
  has_custom_resolution: false,
  has_quick_plays_support: false,
  is_demo_user: false,
  is_quick_play_multiplayer: false,
  is_quick_play_realms: false,
  is_quick_play_singleplayer: false
});

function expandArgumentEntries(entries, features = DEFAULT_FEATURES) {
  const result = [];
  for (const entry of entries ?? []) {
    if (typeof entry === 'string') {
      result.push(entry);
      continue;
    }
    if (!entry || !rulesAllow(entry.rules, features)) continue;
    if (Array.isArray(entry.value)) result.push(...entry.value.map(String));
    else if (entry.value !== undefined) result.push(String(entry.value));
  }
  return result;
}

function splitLegacyArguments(value) {
  const result = [];
  let current = '';
  let quote = '';
  let started = false;
  const input = String(value ?? '');
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (character === '\\' && quote && input[index + 1] === quote) {
      current += input[++index];
    } else if (quote) {
      if (character === quote) quote = '';
      else current += character;
    } else if (character === '"' || character === "'") {
      quote = character;
      started = true;
    } else if (/\s/.test(character)) {
      if (current || started) {
        result.push(current);
        current = '';
        started = false;
      }
    } else {
      current += character;
    }
  }
  if (quote) throw new Error('旧版启动参数中的引号未闭合');
  if (current || started) result.push(current);
  return result;
}

const { mergeLibraries, mergeMetadata, readVersionMetadata } = require('./version-metadata');

function libraryArtifactPath(gameDirectory, library) {
  const relativePath = library.downloads?.artifact?.path ?? mavenPathFromName(library.name);
  return relativePath ? safePath(gameDirectory, 'libraries', relativePath) : undefined;
}

function nativeClassifier(library) {
  const template = library.natives?.[minecraftPlatform()];
  if (!template) return undefined;
  return template.replace('${arch}', process.arch === 'ia32' ? '32' : '64');
}

function nativeArtifactPath(gameDirectory, library) {
  const classifierName = nativeClassifier(library);
  if (!classifierName) return undefined;
  const classifier = library.downloads?.classifiers?.[classifierName];
  const relativePath = classifier?.path ?? mavenPathFromName(`${library.name}:${classifierName}`);
  return relativePath ? safePath(gameDirectory, 'libraries', relativePath) : undefined;
}

function libraryIsAllowed(library, features = DEFAULT_FEATURES) {
  return rulesAllow(library.rules, features);
}

async function assertFilesExist(files, label) {
  const missing = [];
  for (const filePath of files) {
    try {
      await fs.access(filePath);
    } catch {
      missing.push(filePath);
    }
  }
  if (missing.length > 0) {
    const details = missing.slice(0, 4).map((filePath) => path.basename(filePath)).join('、');
    throw new Error(`${label}缺失：${details}${missing.length > 4 ? ` 等 ${missing.length} 个文件` : ''}`);
  }
}

function replaceVariables(argument, variables) {
  return String(argument).replace(/\$\{([^}]+)\}/g, (match, name) => (
    Object.hasOwn(variables, name) ? String(variables[name]) : match
  ));
}

function usesExpandedDefaultSkins(metadata) {
  // Use the inherited client JAR, since a loader's own version/date need not
  // match the Minecraft client that supplies the default skin table.
  const clientVersion = String(metadata?.clientJarId ?? '');
  const release = /^(\d+)\.(\d+)(?:\.(\d+))?(?:-(?:pre|rc)-?\d+)?$/.exec(clientVersion);
  if (release) {
    const [major, minor, patch] = release.slice(1).map((part) => Number(part ?? 0));
    return major > 1 || (major === 1 && (minor > 19 || (minor === 19 && patch >= 3)));
  }
  const snapshot = /^(\d{2})w(\d{2})[a-z]$/.exec(clientVersion);
  if (snapshot) return Number(snapshot[1]) > 22 || (Number(snapshot[1]) === 22 && Number(snapshot[2]) >= 45);
  const releaseTime = Date.parse(metadata?.clientReleaseTime ?? metadata?.releaseTime ?? metadata?.time ?? '');
  return Number.isFinite(releaseTime) && releaseTime >= Date.parse('2022-11-09T00:00:00Z');
}

function normalizeAccount(account, metadata) {
  if (!account || !['offline', 'microsoft', 'yggdrasil'].includes(account.type)
    || !/^[A-Za-z0-9_]{3,16}$/.test(account.name ?? '')) {
    throw new Error('请先添加并选择一个可用的游戏账户');
  }
  const accountUuid = account.type === 'offline'
    ? offlineUuidForSkinModel(account.uuid, account.skinModel, usesExpandedDefaultSkins(metadata))
    : account.uuid;
  const uuid = String(accountUuid ?? '').replaceAll('-', '');
  if (!/^[a-f0-9]{32}$/i.test(uuid)) throw new Error('当前游戏账户 UUID 无效');
  return {
    name: account.name,
    uuid,
    skinModel: account.skinModel === 'alex' ? 'alex' : 'steve',
    accessToken: account.accessToken || '0',
    userType: account.type === 'microsoft' ? 'msa' : 'legacy',
    xuid: account.xuid || '',
    clientId: account.clientId || ''
  };
}

function launchVariables({
  account,
  assetIndexId,
  classpath,
  gameDirectory,
  instanceDirectory,
  metadata,
  nativesDirectory,
  profileId
}) {
  const normalizedAccount = normalizeAccount(account, metadata);
  const assetsRoot = safePath(gameDirectory, 'assets');
  const legacyAssets = safePath(assetsRoot, 'virtual', assetIndexId || 'legacy');
  return {
    arch: process.arch === 'ia32' ? '32' : '64',
    assets_index_name: assetIndexId || '',
    assets_root: assetsRoot,
    auth_access_token: normalizedAccount.accessToken,
    auth_player_name: normalizedAccount.name,
    auth_session: `token:${normalizedAccount.accessToken}:${normalizedAccount.uuid}`,
    auth_uuid: normalizedAccount.uuid,
    auth_xuid: normalizedAccount.xuid,
    classpath,
    classpath_separator: path.delimiter,
    clientid: normalizedAccount.clientId,
    game_assets: legacyAssets,
    game_directory: instanceDirectory ?? gameDirectory,
    launcher_name: LAUNCHER_NAME,
    launcher_version: LAUNCHER_VERSION,
    library_directory: safePath(gameDirectory, 'libraries'),
    natives_directory: nativesDirectory,
    primary_jar: safePath(gameDirectory, 'versions', metadata.clientJarId, `${metadata.clientJarId}.jar`),
    profile_name: profileId,
    profile_properties: '{}',
    resolution_height: 480,
    resolution_width: 854,
    user_properties: '{}',
    user_type: normalizedAccount.userType,
    version_name: profileId,
    version_type: metadata.type || 'release'
  };
}

async function prepareLaunch({
  gameDirectory,
  profileId,
  account,
  memoryMb = 4096,
  javaPath,
  instanceDirectory,
  authlibInjector,
  findJava = findJavaExecutable,
  inspectJava = findJava === findJavaExecutable ? javaRuntimeDetails : undefined,
  verifyFiles,
  onVerifyProgress = () => {}
}) {
  const validatedId = validateProfileId(profileId);
  const metadata = await readVersionMetadata(gameDirectory, validatedId);
  if (!metadata.mainClass) throw new Error(`游戏版本 ${validatedId} 缺少启动主类`);
  const requiredJavaVersion = metadata.javaVersion?.majorVersion ?? 8;
  const verify = verifyFiles ?? ((id, onProgress) => {
    const { MinecraftDownloader } = require('./downloader');
    const { MinecraftSourceManager } = require('./source-manager');
    return new MinecraftDownloader({ gameDirectory, sourceManager: new MinecraftSourceManager() })
      .verifyVersion(id, onProgress);
  });
  const verification = await verify(validatedId, onVerifyProgress);
  if (!verification.complete) {
    throw Object.assign(new Error(`游戏文件不完整：${verification.missingFiles.slice(0, 4).join('、')}。请验证或补全文件后重试`), {
      code: 'GAME_FILES_INCOMPLETE', phase: 'verifying', retryable: true,
      details: { profileId: validatedId, missingFiles: verification.missingFiles, missingCount: verification.missingCount }
    });
  }
  const javaExecutable = await findJava(javaPath, requiredJavaVersion);
  const javaDetails = await inspectJava?.(javaExecutable);
  if (javaDetails?.architecture && javaDetails.architecture !== process.arch) {
    throw Object.assign(new Error(`Java 架构 ${javaDetails.architecture} 与启动器 ${process.arch} 不匹配，请在设置中选择相同架构的 Java 或使用对应架构的启动器`),
      { code: 'JAVA_ARCHITECTURE_MISMATCH', phase: 'java', retryable: false });
  }

  const allowedLibraries = (metadata.libraries ?? []).filter((library) => libraryIsAllowed(library));
  const classpathEntries = allowedLibraries
    .map((library) => libraryArtifactPath(gameDirectory, library))
    .filter(Boolean);
  const clientJar = safePath(
    gameDirectory,
    'versions',
    metadata.clientJarId,
    `${metadata.clientJarId}.jar`
  );
  classpathEntries.push(clientJar);
  await assertFilesExist(classpathEntries, '游戏依赖文件');

  const nativeLibraries = allowedLibraries
    .map((library) => ({
      archivePath: nativeArtifactPath(gameDirectory, library),
      excludes: library.extract?.exclude ?? []
    }))
    .filter((entry) => entry.archivePath);
  await assertFilesExist(nativeLibraries.map((entry) => entry.archivePath), '游戏原生库');

  const launchId = randomUUID();
  const nativesDirectory = safePath(gameDirectory, 'launcher-cache', 'natives', launchId);
  await fs.mkdir(nativesDirectory, { recursive: true });
  try {
    for (const nativeLibrary of nativeLibraries) {
      await copyCachedNativeArchive({ gameDirectory,
        archivePath: nativeLibrary.archivePath,
        destination: nativesDirectory,
        excludes: nativeLibrary.excludes,
        extract: extractNativeArchive });
    }

    const classpath = [...new Set(classpathEntries)].join(path.delimiter);
    const assetIndexId = metadata.assetIndex?.id ?? metadata.assets ?? '';
    const variables = launchVariables({
      account,
      assetIndexId,
      classpath,
      gameDirectory,
      instanceDirectory,
      metadata,
      nativesDirectory,
      profileId: validatedId
    });
    const features = DEFAULT_FEATURES;
    let jvmArguments = expandArgumentEntries(metadata.arguments?.jvm, features);
    if (jvmArguments.length === 0) {
      jvmArguments = [
        '-Djava.library.path=${natives_directory}',
        '-cp',
        '${classpath}'
      ];
    }
    const is32Bit = javaDetails?.bits === 32 || ['ia32', 'arm'].includes(process.arch);
    const maximumMemory = Math.min(is32Bit ? 1536 : 16384, Math.max(512, Number(memoryMb) || 4096));
    jvmArguments.unshift(`-Xmx${Math.round(maximumMemory)}M`, '-Xms512M');
    if (account?.type === 'yggdrasil') {
      const injectorPath = path.resolve(String(authlibInjector?.path ?? ''));
      if (!authlibInjector?.path || !path.isAbsolute(injectorPath)) {
        throw new Error('LittleSkin 登录组件路径无效');
      }
      await fs.access(injectorPath);
      const authServer = authlibInjector.server === 'littleskin.cn'
        ? authlibInjector.server
        : 'littleskin.cn';
      jvmArguments.unshift(`-javaagent:${injectorPath}=${authServer}`);
    }
    const logging = metadata.logging?.client;
    if (logging?.argument && logging.file?.id) {
      jvmArguments.push(logging.argument.replace(
        '${path}',
        safePath(gameDirectory, 'assets', 'log_configs', logging.file.id)
      ));
    }
    const ignoreListPrefix = '-DignoreList=';
    jvmArguments = jvmArguments.map((argument) => {
      if (metadata.mainClass === 'cpw.mods.bootstraplauncher.BootstrapLauncher'
          && argument.startsWith(ignoreListPrefix)) {
        // BootstrapLauncher matches JAR filenames on the classpath. The client
        // JAR can belong to the inherited version rather than this profile.
        const ignoredJars = argument.slice(ignoreListPrefix.length).split(',').map((entry) => (
          entry === '${version_name}.jar' ? path.basename(clientJar) : replaceVariables(entry, variables)
        ));
        return ignoreListPrefix + ignoredJars.join(',');
      }
      return replaceVariables(argument, variables);
    });

    const modernGameArguments = expandArgumentEntries(metadata.arguments?.game, features);
    const gameArguments = (modernGameArguments.length > 0
      ? modernGameArguments
      : splitLegacyArguments(metadata.minecraftArguments)
    ).map((argument) => replaceVariables(argument, variables));
    const workingDirectory = instanceDirectory
      ? path.resolve(instanceDirectory)
      : gameDirectory;
    await fs.mkdir(workingDirectory, { recursive: true });
    return {
      argumentsList: [...jvmArguments, metadata.mainClass, ...gameArguments],
      jvmArgumentCount: jvmArguments.length + 1,
      gameDirectory: workingDirectory,
      javaExecutable,
      mainClass: metadata.mainClass,
      nativesDirectory,
      profileId: validatedId,
      requiredJavaVersion,
      javaDetails,
      memoryMb: maximumMemory
    };
  } catch (error) {
    await removeNativesDirectory(nativesDirectory);
    throw error;
  }
}

class MinecraftLauncher {
  constructor({ gameDirectory, spawnProcess = spawn, findJava, javaRuntime,
    inspectJava = findJava ? undefined : javaRuntimeDetails, verifyFiles, activeGames = new Map(),
    prepareLaunchImpl = prepareLaunch, createLog = createGameLog } = {}) {
    this.gameDirectory = gameDirectory;
    this.spawnProcess = spawnProcess;
    this.findJava = findJava;
    this.inspectJava = inspectJava;
    this.verifyFiles = verifyFiles;
    this.prepareLaunch = prepareLaunchImpl;
    this.createLog = createLog;
    this.javaRuntime = javaRuntime ?? new ManagedJavaRuntime({
      gameDirectory,
      extractArchive
    });
    this.activeGames = activeGames;
  }

  async launch(options, onStatus = () => {}) {
    const profileId = validateProfileId(options.profileId);
    const targetId = String(options.targetId ?? profileId);
    const existing = this.activeGames.get(targetId);
    if (existing && existing.exitCode == null) throw new Error(`${targetId} 已经在运行中或正在准备启动`);
    const reservation = { exitCode: null, preparing: true };
    this.activeGames.set(targetId, reservation);
    try {
      return await this.startGame(options, (status) => onStatus({ ...status, gameDirectory: this.gameDirectory }));
    } catch (error) {
      if (this.activeGames.get(targetId) === reservation) this.activeGames.delete(targetId);
      throw error;
    }
  }

  async startGame({
    profileId,
    targetId = profileId,
    instanceDirectory,
    account,
    memoryMb,
    javaPath,
    javaRuntimes = [],
    authlibInjector
  }, onStatus = () => {}) {
    const validatedId = validateProfileId(profileId);
    const launchTargetId = String(targetId ?? validatedId);
    onStatus({ phase: 'preparing', profileId: validatedId, targetId: launchTargetId });
    const findJava = this.findJava ?? ((explicitPath, requiredMajorVersion) => (
      this.javaRuntime.resolveForGame(explicitPath, requiredMajorVersion, javaRuntimes, (progress) => {
        onStatus({
          phase: 'java',
          profileId: validatedId,
          targetId: launchTargetId,
          ...progress
        });
      })
    ));
    const prepared = await this.prepareLaunch({
      gameDirectory: this.gameDirectory,
      profileId: validatedId,
      account,
      memoryMb,
      javaPath,
      instanceDirectory,
      authlibInjector,
      findJava,
      inspectJava: this.inspectJava,
      verifyFiles: this.verifyFiles,
      onVerifyProgress: (progress) => onStatus({ phase: 'verifying', profileId: validatedId,
        targetId: launchTargetId, message: `正在检查游戏文件 ${progress.checkedFiles ?? 0}/${progress.totalFiles ?? 0}`, ...progress })
    });
    onStatus({
      phase: 'launching',
      profileId: validatedId,
      targetId: launchTargetId,
      javaPath: prepared.javaExecutable,
      requiredJavaVersion: prepared.requiredJavaVersion
    });

    // Keep startup failures and the tail of a crash log without persisting the
    // command line, which contains the Minecraft access token.
    let logError;
    const gameLog = await this.createLog(this.gameDirectory, validatedId, account).catch((error) => {
      logError = error.code ?? 'LOG_CREATE_FAILED';
      return undefined;
    });
    let child;
    let started = false;
    try {
      const commandArguments = await prepareJavaArguments({
        javaExecutable: prepared.javaExecutable, argumentsList: prepared.argumentsList,
        requiredJavaVersion: prepared.requiredJavaVersion, directory: prepared.nativesDirectory,
        javaDetails: prepared.javaDetails, jvmArgumentCount: prepared.jvmArgumentCount,
        sensitiveValues: gameLogSecrets(account)
      });
      child = this.spawnProcess(prepared.javaExecutable, commandArguments, {
        cwd: prepared.gameDirectory,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      for (const channel of ['stdout', 'stderr']) {
        child[channel]?.on('data', (chunk) => gameLog?.write(channel, chunk));
        child[channel]?.on('error', (error) => gameLog?.append(`[${channel}] ${error.message}`));
      }
      child.once('close', async (code, signal) => {
        await gameLog?.close(`Exited with code ${code ?? 'unknown'}${signal ? `; signal ${signal}` : ''}`);
        await removeNativesDirectory(prepared.nativesDirectory);
        if (!started) return;
        this.activeGames.delete(launchTargetId);
        onStatus({
          phase: 'exited',
          profileId: validatedId,
          targetId: launchTargetId,
          code,
          signal,
          logPath: gameLog?.filePath,
          logError: gameLog?.writeError ?? logError
        });
      });
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
    } catch (error) {
      await gameLog?.close(`Unable to start Java: ${error.message}`);
      await removeNativesDirectory(prepared.nativesDirectory);
      const message = redactGameOutput(error.message, gameLogSecrets(account), {
        playerNames: account?.name ? [account.name] : []
      });
      throw Object.assign(new Error(`无法启动 Java：${message}${gameLog ? `\n游戏日志：${gameLog.filePath}` : ''}`, { cause: error }), {
        code: error.code, phase: error.phase ?? 'launching', retryable: error.retryable,
        details: { ...error.details, logPath: gameLog?.filePath }
      });
    }

    started = true;
    this.activeGames.set(launchTargetId, child);
    child.unref?.();
    onStatus({
      phase: 'running',
      profileId: validatedId,
      targetId: launchTargetId,
      pid: child.pid,
      logPath: gameLog?.filePath,
      logError: gameLog?.writeError ?? logError
    });
    return {
      javaExecutable: prepared.javaExecutable,
      pid: child.pid,
      profileId: validatedId,
      targetId: launchTargetId,
      requiredJavaVersion: prepared.requiredJavaVersion,
      logPath: gameLog?.filePath,
      logError: gameLog?.writeError ?? logError
    };
  }
}

// Native libraries are extracted per launch into launcher-cache/natives/<uuid>.
// Right after the game exits, Windows can still hold those DLLs open for a moment
// (virus scan, shell thumbnail), so the first recursive delete fails. One short
// retry covers that window; cleanup never changes the launch result, and a
// directory that survives both attempts is left behind exactly as before.
const NATIVES_CLEANUP_CODES = ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'];
const NATIVES_CLEANUP_RETRY_DELAY_MS = 250;

async function removeNativesDirectory(directory) {
  try {
    await fs.rm(directory, { recursive: true, force: true });
  } catch (error) {
    if (error?.code === 'ENOENT' || !NATIVES_CLEANUP_CODES.includes(error.code)) return;
    await delay(NATIVES_CLEANUP_RETRY_DELAY_MS);
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  DEFAULT_FEATURES,
  MinecraftLauncher,
  expandArgumentEntries,
  extractArchive,
  extractNativeArchive,
  extractTarGz,
  launchVariables,
  libraryArtifactPath,
  mergeLibraries,
  mergeMetadata,
  prepareLaunch,
  readVersionMetadata,
  replaceVariables,
  ruleMatches,
  rulesAllow,
  splitLegacyArguments
};
