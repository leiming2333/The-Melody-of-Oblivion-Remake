const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { safePath } = require('./installation-files');
const { redactSensitiveText } = require('../../shared/redaction');

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5;
const activeLogs = new Set();
const TRUNCATED_MESSAGE = Buffer.from('[launcher] Earlier output omitted because the log reached its size limit.\n');

function gameLogSecrets(account) {
  // Only credentials passed into the Java process need to be known by the log
  // writer for exact-match redaction. Long-lived Microsoft refresh tokens never
  // enter launch arguments or game output.
  return ['accessToken', 'clientToken']
    .map((field) => account?.[field]).filter((value) => typeof value === 'string' && value && value !== '0')
    .flatMap((value) => [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)])
    .sort((left, right) => right.length - left.length);
}

function gameLogRedaction(account) {
  return { secrets: gameLogSecrets(account), playerNames: account?.name ? [account.name] : [] };
}

function redactIdentityText(output, { playerNames = [], redactServers = true } = {}) {
  let value = output;
  for (const name of playerNames) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9_]{3,16}$/.test(name)) continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Minecraft names are ASCII identifiers. Keep mod identifiers intact while
    // masking chat, join/leave and authentication lines containing the player.
    value = value.replace(new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi'), '[PLAYER]');
  }
  if (redactServers) {
    value = value
      .replace(/(\bConnecting to (?:the )?(?:server )?)([^\s,;]+)((?:,\s*\d+)?)/gi, '$1[REDACTED-SERVER]$3')
      .replace(/(\b(?:server(?: address| host)?|hostname|remote host)\s*[:=]\s*)([^\s,;]+)/gi, '$1[REDACTED-SERVER]')
      .replace(/(--(?:server|host)\s+)([^\s,;]+)/gi, '$1[REDACTED-SERVER]');
  }
  return value;
}

function redactGameOutput(value, secrets = [], identities = {}) {
  return redactIdentityText(redactSensitiveText(value, { secrets }), identities);
}

async function pruneLogs(directory, maximumFiles) {
  const names = (await fs.readdir(directory))
    .filter((name) => /^game-.*\.log$/.test(name)).sort().reverse();
  const protectedLogs = new Set([...activeLogs].filter((filePath) => path.dirname(filePath) === directory));
  const processStates = new Map();
  for (const name of names) {
    const match = name.match(/-(\d+)-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.log$/i);
    const pid = Number(match?.[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
    if (!processStates.has(pid)) {
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch (error) {
        alive = error.code === 'EPERM';
      }
      processStates.set(pid, alive);
    }
    // The main process and isolated installers keep separate activeLogs sets.
    // A live foreign owner may still be writing, including an older log.
    if (processStates.get(pid)) protectedLogs.add(path.join(directory, name));
  }
  let retained = protectedLogs.size;
  for (const name of names) {
    const filePath = path.join(directory, name);
    if (protectedLogs.has(filePath)) continue;
    if (retained < maximumFiles) retained += 1;
    else await fs.rm(filePath, { force: true }).catch(() => {});
  }
}

class GameLog {
  constructor(filePath, secrets, options = {}) {
    this.filePath = filePath;
    this.secrets = secrets;
    this.identities = { playerNames: options.playerNames ?? [], redactServers: options.redactServers !== false };
    this.maxBytes = Math.max(512, options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.maxLineBytes = Math.min(64 * 1024, Math.floor(this.maxBytes / 2));
    this.maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
    this.flushIntervalMs = options.flushIntervalMs ?? 1000;
    this.chunks = [];
    this.chunkHead = 0;
    this.contentBytes = 0;
    this.cachedContent = Buffer.alloc(0);
    this.streams = new Map();
    this.truncated = false;
    this.dirty = false;
    this.closed = false;
    this.writeError = undefined;
  }

  append(line) {
    const entry = Buffer.from(`${redactGameOutput(line, this.secrets, this.identities)}\n`);
    this.chunks.push(entry);
    this.contentBytes += entry.length;
    this.cachedContent = undefined;
    if (this.contentBytes > this.maxBytes - (this.truncated ? TRUNCATED_MESSAGE.length : 0)) {
      this.truncated = true;
      const budget = this.maxBytes - TRUNCATED_MESSAGE.length;
      while (this.contentBytes > budget && this.chunkHead < this.chunks.length) {
        this.contentBytes -= this.chunks[this.chunkHead].length;
        this.chunks[this.chunkHead++] = undefined;
      }
    }
    // Keep complete redacted lines in a bounded ring. Concatenate only when
    // flushing, rather than copying up to 2 MiB for every installer/game line.
    if (this.chunkHead > 1024 && this.chunkHead >= this.chunks.length / 2) {
      this.chunks = this.chunks.slice(this.chunkHead);
      this.chunkHead = 0;
    }
    this.dirty = true;
    this.scheduleFlush();
  }

  get content() {
    this.cachedContent ??= Buffer.concat(this.chunks.slice(this.chunkHead), this.contentBytes);
    return this.cachedContent;
  }

  scheduleFlush() {
    if (this.closed || this.timer || this.flushing || this.writeError) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.flushIntervalMs);
    this.timer.unref?.();
  }

  write(channel, chunk) {
    if (this.closed) return;
    let stream = this.streams.get(channel);
    if (!stream) {
      stream = { decoder: new StringDecoder('utf8'), pending: '', bytes: 0, dropping: false };
      this.streams.set(channel, stream);
    }
    this.consume(channel, stream, stream.decoder.write(chunk));
  }

  consume(channel, stream, text) {
    let offset = 0;
    while (offset < text.length) {
      const newline = text.indexOf('\n', offset);
      const part = text.slice(offset, newline < 0 ? text.length : newline);
      if (!stream.dropping) {
        stream.bytes += Buffer.byteLength(part);
        if (stream.bytes > this.maxLineBytes) {
          // Never flush a partial credential: discard oversized lines in full.
          stream.pending = '';
          stream.dropping = true;
        } else stream.pending += part;
      }
      if (newline < 0) break;
      this.finishLine(channel, stream);
      offset = newline + 1;
    }
  }

  finishLine(channel, stream) {
    this.append(`[${channel}] ${stream.dropping
      ? '[Oversized output line omitted]'
      : stream.pending.replace(/\r$/, '')}`);
    stream.pending = '';
    stream.bytes = 0;
    stream.dropping = false;
  }

  async flush() {
    if (this.flushing) return this.flushing;
    if (!this.dirty || this.writeError) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const contents = this.truncated
      ? Buffer.concat([TRUNCATED_MESSAGE, this.content]) : this.content;
    this.dirty = false;
    this.flushing = fs.writeFile(this.filePath, contents).catch((error) => {
      this.writeError = error.code ?? 'LOG_WRITE_FAILED';
    });
    await this.flushing;
    this.flushing = undefined;
    if (this.dirty) this.scheduleFlush();
  }

  close(message) {
    if (!this.closing) this.closing = this.finish(message);
    return this.closing;
  }

  async finish(message) {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const [channel, stream] of this.streams) {
      this.consume(channel, stream, stream.decoder.end());
      if (stream.pending || stream.dropping) this.finishLine(channel, stream);
    }
    if (message) this.append(`[launcher] ${message}`);
    await this.flushing;
    await this.flush();
    activeLogs.delete(this.filePath);
    await pruneLogs(path.dirname(this.filePath), this.maxFiles).catch(() => {});
  }
}

async function createGameLog(gameDirectory, profileId, account, options = {}) {
  const directory = safePath(gameDirectory, 'launcher-cache', 'game-logs');
  await fs.mkdir(directory, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filePath = safePath(directory, `game-${stamp}-${process.pid}-${crypto.randomUUID()}.log`);
  await fs.writeFile(filePath, '', { flag: 'wx', mode: 0o600 });
  const log = new GameLog(filePath, options.redaction?.secrets ?? gameLogSecrets(account), {
    ...options,
    playerNames: options.redaction?.playerNames ?? (account?.name ? [account.name] : [])
  });
  activeLogs.add(filePath);
  log.append(`[launcher] Game ${profileId}; started ${new Date().toISOString()}`);
  await log.flush();
  await pruneLogs(directory, log.maxFiles).catch(() => {});
  return log;
}

module.exports = { DEFAULT_MAX_BYTES, DEFAULT_MAX_FILES, createGameLog, gameLogSecrets, gameLogRedaction,
  redactGameOutput, redactIdentityText };
