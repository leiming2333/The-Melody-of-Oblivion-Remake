const crypto = require('node:crypto');
const { RecoverableJsonStore, isJsonObject } = require('../recoverable-json-store');
const {
  ACCOUNT_EXPORT_PASSPHRASE_WEAK,
  decryptAccountExport,
  encryptAccountExport
} = require('./account-transfer');

const OFFLINE_NAME_PATTERN = /^[A-Za-z0-9_]{3,16}$/;
const SKIN_MODELS = Object.freeze(['steve', 'alex']);
const MICROSOFT_SECRET_FIELDS = Object.freeze(['accessToken', 'microsoftRefreshToken']);
const YGGDRASIL_SECRET_FIELDS = Object.freeze(['accessToken', 'clientToken']);
const ONLINE_ACCOUNT_TYPES = Object.freeze(['microsoft', 'yggdrasil']);
const UNREADABLE_SECRETS = Symbol('unreadableSecrets');
const LEGACY_SECRETS = Symbol('legacyPlaintextSecrets');
const QUARANTINE_SECRET_FIELDS = Object.freeze([
  'accessToken', 'microsoftRefreshToken', 'clientToken', 'accessTokenExpiresAt',
  'xuid', 'clientId', 'microsoftClientId', 'skinUrl'
]);
const CREDENTIALS_UNAVAILABLE_MESSAGE = '登录凭据不可用，请重新登录或删除该账户';
const LOGIN_REQUIRED_MESSAGES = Object.freeze({
  'signed-out': '已退出登录，登录凭据与缓存已清除，请重新登录',
  'legacy-removed': '检测到旧版未加密登录凭据；当前环境无法安全加密，已清除并退出登录，请重新登录',
  'imported-without-credentials': '导入的账户没有可用登录凭据，请重新登录'
});
const ACCOUNT_EXPORT_INVALID = 'ACCOUNT_EXPORT_INVALID';
const ACCOUNT_EXPORT_SCHEMA_VERSION = 1;
const MAX_EXPORT_ACCOUNTS = 200;
const EXPORT_ID_PREFIXES = Object.freeze({ offline: 'offline', microsoft: 'microsoft', yggdrasil: 'littleskin' });
const EXPORT_UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const LITTLE_SKIN_PROVIDER = Object.freeze({
  provider: 'littleskin',
  serverName: 'LittleSkin',
  authServer: 'https://littleskin.cn/api/yggdrasil'
});
const EXPORT_PAYLOAD_KEYS = Object.freeze([
  'schemaVersion', 'exportedAt', 'includeCredentials', 'currentId', 'accounts'
]);
const EXPORT_COMMON_ACCOUNT_KEYS = Object.freeze(['id', 'type', 'name', 'uuid', 'skinModel']);
const EXPORT_CREDENTIAL_FIELDS = Object.freeze({
  microsoft: Object.freeze(['accessToken', 'microsoftRefreshToken', 'accessTokenExpiresAt', 'clientId', 'microsoftClientId', 'xuid']),
  yggdrasil: Object.freeze(['accessToken', 'clientToken'])
});
const EXPORT_CREDENTIAL_STRING_LIMITS = Object.freeze({
  accessToken: 8192,
  microsoftRefreshToken: 8192,
  clientToken: 512,
  clientId: 256,
  microsoftClientId: 256,
  xuid: 128
});

const passthroughSecretCodec = Object.freeze({
  decode: (value) => value,
  encode: (value) => value
});

function transformAccountSecrets(value, transform, { recoverErrors = false } = {}) {
  if (!Array.isArray(value?.accounts)) return value;
  return {
    ...value,
    accounts: value.accounts.map((account) => {
      if (!ONLINE_ACCOUNT_TYPES.includes(account?.type)) return account;
      const copy = { ...account };
      const fields = account.type === 'microsoft'
        ? MICROSOFT_SECRET_FIELDS
        : YGGDRASIL_SECRET_FIELDS;
      if (copy[UNREADABLE_SECRETS]) {
        Object.assign(copy, copy[UNREADABLE_SECRETS]);
        return copy;
      }
      if (copy[LEGACY_SECRETS] || copy.loginRequired) {
        clearStoredCredentials(copy, copy.loginRequired || 'legacy-removed');
        return copy;
      }
      try {
        for (const field of fields) {
          if (typeof copy[field] === 'string' && copy[field]) copy[field] = transform(copy[field]);
        }
      } catch (error) {
        if (!recoverErrors) throw error;
        // Preserve the original ciphertext for unrelated saves without exposing it as a usable token.
        for (const field of fields) delete copy[field];
        if (error?.code === 'ACCOUNT_CREDENTIAL_LEGACY_PLAINTEXT') {
          copy[LEGACY_SECRETS] = Object.fromEntries(fields
            .filter((field) => typeof account[field] === 'string' && account[field])
            .map((field) => [field, account[field]]));
        } else {
          copy[UNREADABLE_SECRETS] = Object.fromEntries(fields
            .filter((field) => typeof account[field] === 'string' && account[field])
            .map((field) => [field, account[field]]));
        }
      }
      return copy;
    })
  };
}

const transformMicrosoftSecrets = transformAccountSecrets;

function clearStoredCredentials(account, reason = 'signed-out') {
  for (const field of [...MICROSOFT_SECRET_FIELDS, ...YGGDRASIL_SECRET_FIELDS,
    'accessTokenExpiresAt', 'clientId', 'microsoftClientId', 'xuid', 'skinUrl']) {
    delete account[field];
  }
  delete account[UNREADABLE_SECRETS];
  delete account[LEGACY_SECRETS];
  account.loginRequired = reason;
  return account;
}

// The desktop credential vault lives in Electron's main process. Awaiting its
// codec lets this store own its files in an isolated process without ever
// writing decrypted tokens or weakening the unreadable-credential recovery.
async function transformStoredSecrets(value, transform, { recoverErrors = false } = {}) {
  if (!Array.isArray(value?.accounts)) return value;
  const accounts = [];
  for (const account of value.accounts) {
    if (!ONLINE_ACCOUNT_TYPES.includes(account?.type)) { accounts.push(account); continue; }
    const copy = { ...account };
    const fields = account.type === 'microsoft' ? MICROSOFT_SECRET_FIELDS : YGGDRASIL_SECRET_FIELDS;
    if (copy[UNREADABLE_SECRETS]) {
      // The value was already ciphertext that this codec could not open.
      // Keep those bytes untouched on unrelated saves: encoding ciphertext as
      // if it were plaintext would double-wrap it and make recovery harder.
      // Other fields from the same account may have been readable (including
      // plaintext successfully migrated during read) and still need encoding.
      for (const field of fields) {
        if (Object.hasOwn(copy[UNREADABLE_SECRETS], field)) continue;
        if (typeof copy[field] === 'string' && copy[field]) copy[field] = await transform(copy[field]);
      }
      Object.assign(copy, copy[UNREADABLE_SECRETS]);
      delete copy[LEGACY_SECRETS];
      accounts.push(copy);
      continue;
    }
    if (copy[LEGACY_SECRETS] || copy.loginRequired) {
      // Never serialize detected plaintext or credentials for an explicitly
      // signed-out account. A successful migration restores plaintext fields
      // and removes LEGACY_SECRETS before this function is called.
      clearStoredCredentials(copy, copy.loginRequired || 'legacy-removed');
      accounts.push(copy);
      continue;
    }
    const unreadable = {};
    const legacy = {};
    for (const field of fields) {
      const raw = copy[field];
      if (typeof raw !== 'string' || !raw) continue;
      try {
        copy[field] = await transform(raw);
      } catch (error) {
        if (!recoverErrors) throw error;
        delete copy[field];
        if (error?.code === 'ACCOUNT_CREDENTIAL_LEGACY_PLAINTEXT') legacy[field] = raw;
        else unreadable[field] = raw;
      }
    }
    if (Object.keys(unreadable).length) copy[UNREADABLE_SECRETS] = unreadable;
    if (Object.keys(legacy).length) copy[LEGACY_SECRETS] = legacy;
    accounts.push(copy);
  }
  return { ...value, accounts };
}

function normalizeSkinUrl(value, allowedDomains = ['textures.minecraft.net']) {
  try {
    const parsed = new URL(String(value ?? ''));
    const hostname = parsed.hostname.toLowerCase();
    const domainAllowed = allowedDomains.some((domain) => (
      hostname === domain || hostname.endsWith(`.${domain}`)
    ));
    if (!domainAllowed || !['http:', 'https:'].includes(parsed.protocol)) return undefined;
    if (parsed.username || parsed.password || parsed.port) return undefined;
    if (hostname === 'textures.minecraft.net'
      && !/^\/texture\/[a-f0-9]+$/i.test(parsed.pathname)) return undefined;
    parsed.protocol = 'https:';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function validateSkinModel(skinModel) {
  const normalized = String(skinModel ?? 'steve').toLowerCase();
  if (!SKIN_MODELS.includes(normalized)) throw new Error('不支持的离线皮肤模型');
  return normalized;
}

function offlineUuid(playerName) {
  const bytes = crypto.createHash('md5').update(`OfflinePlayer:${playerName}`, 'utf8').digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x30;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function javaUuidHashCode(uuid) {
  const hex = String(uuid ?? '').replaceAll('-', '');
  if (!/^[a-f0-9]{32}$/i.test(hex)) throw new Error('离线账户 UUID 无效');
  const blocks = [0, 8, 16, 24]
    .map((offset) => Number.parseInt(hex.slice(offset, offset + 8), 16));
  return (blocks[0] ^ blocks[1] ^ blocks[2] ^ blocks[3]) | 0;
}

function offlineUuidForSkinModel(uuid, skinModel, expandedDefaults = false) {
  const model = validateSkinModel(skinModel);
  const hex = String(uuid ?? '').replaceAll('-', '').toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(hex)) throw new Error('离线账户 UUID 无效');
  const blocks = [0, 8, 16]
    .map((offset) => Number.parseInt(hex.slice(offset, offset + 8), 16));
  // Before 22w45a the UUID hash parity selects Steve/Alex. Newer clients index
  // 18 defaults instead: slim Alex is entry 0 and wide Steve is entry 15.
  const desiredHash = expandedDefaults
    ? (model === 'alex' ? 0 : 15)
    : (model === 'alex' ? 1 : 0);
  const finalBlock = (blocks[0] ^ blocks[1] ^ blocks[2] ^ desiredHash) >>> 0;
  const adjusted = `${hex.slice(0, 24)}${finalBlock.toString(16).padStart(8, '0')}`;
  return `${adjusted.slice(0, 8)}-${adjusted.slice(8, 12)}-${adjusted.slice(12, 16)}-${adjusted.slice(16, 20)}-${adjusted.slice(20)}`;
}

function validateOfflineName(playerName) {
  const normalized = String(playerName ?? '').trim();
  if (!OFFLINE_NAME_PATTERN.test(normalized)) {
    throw new Error('离线用户名需为 3–16 位英文字母、数字或下划线');
  }
  return normalized;
}

function normalizeState(value) {
  const accounts = Array.isArray(value?.accounts)
    ? value.accounts.filter(
        (account) =>
          account &&
          (account.type === 'offline' || ONLINE_ACCOUNT_TYPES.includes(account.type)) &&
          typeof account.id === 'string' &&
          typeof account.name === 'string' &&
          typeof account.uuid === 'string'
      ).map((account) => ({
        ...account,
        skinModel: SKIN_MODELS.includes(account.skinModel) ? account.skinModel : 'steve',
        skinUrl: account.type === 'microsoft'
          ? normalizeSkinUrl(account.skinUrl, ['textures.minecraft.net'])
          : account.type === 'yggdrasil'
            ? normalizeSkinUrl(account.skinUrl, ['littleskin.cn'])
            : undefined
      }))
    : [];
  const currentId = value?.currentId === null
    ? null
    : accounts.some((account) => account.id === value?.currentId)
      ? value.currentId
      : accounts[0]?.id ?? null;
  return { version: 4, currentId, accounts };
}

function validateStoredState(value) {
  if (!isJsonObject(value) || !Array.isArray(value.accounts)
      || (value.version !== undefined && (!Number.isInteger(value.version) || value.version < 1 || value.version > 4))
      || (value.currentId !== undefined && value.currentId !== null && typeof value.currentId !== 'string')
      || value.accounts.some((account) => !isJsonObject(account)
        || !['offline', ...ONLINE_ACCOUNT_TYPES].includes(account.type)
        || typeof account.id !== 'string' || typeof account.name !== 'string' || typeof account.uuid !== 'string'
        || [...MICROSOFT_SECRET_FIELDS, ...YGGDRASIL_SECRET_FIELDS].some((field) => (
          account[field] !== undefined && typeof account[field] !== 'string'
        )))) {
    throw new Error('账户文件结构无效');
  }
}

function accountExportInvalid() {
  return Object.assign(new Error('账户导出数据无效'), { code: ACCOUNT_EXPORT_INVALID });
}

function exportAccountRecord(account, includeCredentials) {
  const exported = {
    id: account.id,
    type: account.type,
    name: account.name,
    uuid: account.uuid,
    skinModel: SKIN_MODELS.includes(account.skinModel) ? account.skinModel : 'steve'
  };
  if (account.type === 'microsoft') {
    const skinUrl = normalizeSkinUrl(account.skinUrl, ['textures.minecraft.net']);
    if (skinUrl) exported.skinUrl = skinUrl;
  } else if (account.type === 'yggdrasil') {
    const skinUrl = normalizeSkinUrl(account.skinUrl, ['littleskin.cn']);
    if (skinUrl) exported.skinUrl = skinUrl;
    exported.provider = typeof account.provider === 'string' && account.provider
      ? account.provider : LITTLE_SKIN_PROVIDER.provider;
    exported.serverName = typeof account.serverName === 'string' && account.serverName
      ? account.serverName : LITTLE_SKIN_PROVIDER.serverName;
    exported.authServer = typeof account.authServer === 'string' && account.authServer
      ? account.authServer : LITTLE_SKIN_PROVIDER.authServer;
  }
  if (account.type === 'offline') return exported;
  const secretFields = account.type === 'microsoft' ? MICROSOFT_SECRET_FIELDS : YGGDRASIL_SECRET_FIELDS;
  const usable = includeCredentials
    && !account[UNREADABLE_SECRETS]
    && !account[LEGACY_SECRETS]
    && !account.loginRequired
    && secretFields.every((field) => (
      typeof account[field] === 'string'
      && account[field].length > 0
      && account[field].length <= EXPORT_CREDENTIAL_STRING_LIMITS[field]
    ));
  if (!usable) {
    exported.requiresLogin = true;
    return exported;
  }
  for (const field of secretFields) exported[field] = account[field];
  if (account.type === 'microsoft') {
    if (typeof account.accessTokenExpiresAt === 'number'
        && Number.isFinite(account.accessTokenExpiresAt)
        && account.accessTokenExpiresAt >= 0
        && account.accessTokenExpiresAt <= Number.MAX_SAFE_INTEGER) {
      exported.accessTokenExpiresAt = account.accessTokenExpiresAt;
    }
    for (const field of ['clientId', 'microsoftClientId', 'xuid']) {
      if (typeof account[field] === 'string'
          && account[field].length > 0
          && account[field].length <= EXPORT_CREDENTIAL_STRING_LIMITS[field]) {
        exported[field] = account[field];
      }
    }
  }
  return exported;
}

function validateExportSecretField(record, field, { required = false } = {}) {
  if (!Object.hasOwn(record, field)) {
    if (required) throw accountExportInvalid();
    return undefined;
  }
  const value = record[field];
  if (typeof value !== 'string' || value.length === 0
      || value.length > EXPORT_CREDENTIAL_STRING_LIMITS[field]) {
    throw accountExportInvalid();
  }
  return value;
}

function validateImportPayload(payload) {
  if (!isJsonObject(payload)) throw accountExportInvalid();
  const keys = Object.keys(payload).sort();
  const expectedKeys = [...EXPORT_PAYLOAD_KEYS].sort();
  if (keys.length !== expectedKeys.length
      || keys.some((key, index) => key !== expectedKeys[index])) {
    throw accountExportInvalid();
  }
  if (payload.schemaVersion !== ACCOUNT_EXPORT_SCHEMA_VERSION) throw accountExportInvalid();
  if (typeof payload.exportedAt !== 'string' || payload.exportedAt.length === 0
      || payload.exportedAt.length > 64 || Number.isNaN(Date.parse(payload.exportedAt))) {
    throw accountExportInvalid();
  }
  if (typeof payload.includeCredentials !== 'boolean') throw accountExportInvalid();
  if (!Array.isArray(payload.accounts) || payload.accounts.length > MAX_EXPORT_ACCOUNTS) {
    throw accountExportInvalid();
  }
  const includeCredentials = payload.includeCredentials;
  const seenIds = new Set();
  const records = [];
  for (const raw of payload.accounts) {
    if (!isJsonObject(raw)) throw accountExportInvalid();
    const type = raw.type;
    if (!['offline', ...ONLINE_ACCOUNT_TYPES].includes(type)) throw accountExportInvalid();
    if (!EXPORT_COMMON_ACCOUNT_KEYS.every((key) => Object.hasOwn(raw, key))) {
      throw accountExportInvalid();
    }
    if (typeof raw.id !== 'string' || raw.id.length > 128) throw accountExportInvalid();
    if (typeof raw.uuid !== 'string' || !EXPORT_UUID_PATTERN.test(raw.uuid)) {
      throw accountExportInvalid();
    }
    const uuid = raw.uuid.toLowerCase();
    const id = `${EXPORT_ID_PREFIXES[type]}:${uuid}`;
    if (raw.id !== id || seenIds.has(id)) throw accountExportInvalid();
    seenIds.add(id);
    if (typeof raw.name !== 'string' || !OFFLINE_NAME_PATTERN.test(raw.name)) {
      throw accountExportInvalid();
    }
    if (typeof raw.skinModel !== 'string' || !SKIN_MODELS.includes(raw.skinModel)) {
      throw accountExportInvalid();
    }
    const allowedKeys = [...EXPORT_COMMON_ACCOUNT_KEYS];
    if (type !== 'offline') {
      allowedKeys.push('skinUrl', 'requiresLogin', ...EXPORT_CREDENTIAL_FIELDS[type]);
    }
    if (type === 'yggdrasil') allowedKeys.push('provider', 'serverName', 'authServer');
    if (!Object.keys(raw).every((key) => allowedKeys.includes(key))) {
      throw accountExportInvalid();
    }
    if (Object.hasOwn(raw, 'requiresLogin') && typeof raw.requiresLogin !== 'boolean') {
      throw accountExportInvalid();
    }
    const publicAccount = {
      id,
      type,
      name: raw.name,
      uuid,
      skinModel: raw.skinModel
    };
    if (type !== 'offline' && Object.hasOwn(raw, 'skinUrl')) {
      if (typeof raw.skinUrl !== 'string' || raw.skinUrl.length === 0
          || raw.skinUrl.length > 2048) {
        throw accountExportInvalid();
      }
      const normalized = type === 'microsoft'
        ? normalizeSkinUrl(raw.skinUrl, ['textures.minecraft.net'])
        : normalizeSkinUrl(raw.skinUrl, ['littleskin.cn']);
      if (!normalized) throw accountExportInvalid();
      publicAccount.skinUrl = normalized;
    }
    if (type === 'yggdrasil') {
      for (const key of ['provider', 'serverName', 'authServer']) {
        if (raw[key] !== LITTLE_SKIN_PROVIDER[key]) throw accountExportInvalid();
      }
      Object.assign(publicAccount, LITTLE_SKIN_PROVIDER);
    }
    if (type === 'offline') {
      if (Object.hasOwn(raw, 'requiresLogin')) throw accountExportInvalid();
      records.push({ id, account: publicAccount, requiresLogin: false });
      continue;
    }
    const credentialFields = EXPORT_CREDENTIAL_FIELDS[type];
    const hasCredentialFields = credentialFields.some((field) => Object.hasOwn(raw, field));
    if (raw.requiresLogin === false && !includeCredentials) throw accountExportInvalid();
    if (!includeCredentials || raw.requiresLogin === true) {
      if (hasCredentialFields) throw accountExportInvalid();
      records.push({
        id,
        account: { ...publicAccount, loginRequired: 'imported-without-credentials' },
        requiresLogin: true
      });
      continue;
    }
    const secretFields = type === 'microsoft' ? MICROSOFT_SECRET_FIELDS : YGGDRASIL_SECRET_FIELDS;
    const credentials = {};
    for (const field of secretFields) {
      credentials[field] = validateExportSecretField(raw, field, { required: true });
    }
    if (type === 'microsoft') {
      if (Object.hasOwn(raw, 'accessTokenExpiresAt')) {
        const expiresAt = raw.accessTokenExpiresAt;
        if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)
            || expiresAt < 0 || expiresAt > Number.MAX_SAFE_INTEGER) {
          throw accountExportInvalid();
        }
        credentials.accessTokenExpiresAt = expiresAt;
      }
      for (const field of ['clientId', 'microsoftClientId', 'xuid']) {
        if (Object.hasOwn(raw, field)) {
          credentials[field] = validateExportSecretField(raw, field);
        }
      }
    }
    records.push({ id, account: { ...publicAccount, ...credentials }, requiresLogin: false });
  }
  if (payload.currentId !== null) {
    if (typeof payload.currentId !== 'string' || payload.currentId.length > 128
        || !seenIds.has(payload.currentId)) {
      throw accountExportInvalid();
    }
  }
  return records;
}

// Corrupt account JSON may still contain a plaintext or encrypted credential
// even though it cannot be parsed as a valid state. Keep a forensic copy for
// diagnostics, but never copy token-like values into `.corrupt-*` files.
// This deliberately operates on text so even truncated JSON cannot leak its
// prefix. The original corrupt primary remains untouched for manual recovery.
function scrubQuarantineSecrets(bytes) {
  let text = Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes ?? '');
  if (!text) return Buffer.from(bytes);
  for (const field of QUARANTINE_SECRET_FIELDS) {
    const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Match JSON key/value pairs, including truncated values without a closing
    // quote, while avoiding unrelated nested objects named "accessToken" inside
    // a legitimate public profile. Account credentials are flat strings.
    text = text.replace(new RegExp(`("${escaped}"\\s*:\\s*)"(?:\\\\.|[^"\\\\])*"`, 'g'), '$1"[REDACTED]"');
    text = text.replace(new RegExp(`("${escaped}"\\s*:\\s*)([^"\\s,}\\]]+)`, 'g'), '$1"[REDACTED]"');
  }
  // Defense in depth for truncated/escaped JSON: redact values for common
  // credential key spellings even when the document is not parseable.
  const redacted = require('../../shared/redaction').redactSensitiveText(text);
  return Buffer.from(redacted, 'utf8');
}

function skinUrlFromProfile(profile, allowedDomains = ['textures.minecraft.net']) {
  const encoded = profile?.properties?.find((property) => property?.name === 'textures')?.value;
  if (typeof encoded !== 'string') return undefined;
  try {
    const textures = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    const skinUrl = textures?.textures?.SKIN?.url;
    return normalizeSkinUrl(skinUrl, allowedDomains);
  } catch {
    return undefined;
  }
}

class AccountStore {
  constructor(filePath, { secretCodec = passthroughSecretCodec } = {}) {
    this.filePath = filePath;
    this.secretCodec = secretCodec;
    this.queue = Promise.resolve();
    this.storage = new RecoverableJsonStore(filePath, {
      validate: validateStoredState, label: '账户文件', scrubQuarantine: scrubQuarantineSecrets
    });
  }

  async encodeState(state) {
    const encoded = await transformStoredSecrets(normalizeState(state), (value) => (
      this.secretCodec.encode(value)
    ));
    return encoded;
  }

  async decodePersisted(persisted) {
    return transformStoredSecrets(persisted, (value) => (
      this.secretCodec.decode(value)
    ), { recoverErrors: true });
  }

  async migrateLegacySecrets(_decoded) {
    return this.runExclusive(async () => {
      // Another reader may have completed the migration while this one waited.
      const current = await this.decodePersisted(await this.storage.read());
      let migrate = false;
      for (const account of current?.accounts ?? []) {
        if (!account?.[LEGACY_SECRETS]) continue;
        migrate = true;
        const fields = account.type === 'microsoft' ? MICROSOFT_SECRET_FIELDS : YGGDRASIL_SECRET_FIELDS;
        const plaintext = { ...account[LEGACY_SECRETS] };
        try {
          // Verify the protected backend can encrypt every legacy field before
          // changing anything. This is a write-only migration path: plaintext
          // is never returned as readable credentials unless it was persisted
          // successfully as protected ciphertext.
          for (const field of fields) {
            if (typeof plaintext[field] === 'string' && plaintext[field]) {
              await this.secretCodec.encode(plaintext[field]);
            }
          }
          delete account[LEGACY_SECRETS];
          for (const [field, value] of Object.entries(plaintext)) account[field] = value;
        } catch {
          // No protected backend (including Linux basic_text): remove the
          // legacy secrets and require a fresh login. Offline accounts remain.
          clearStoredCredentials(account, 'legacy-removed');
        }
      }
      if (!migrate) return normalizeState(current);
      const migrated = normalizeState(current);
      const encoded = await this.encodeState(migrated);
      // Both active copies must be free of the old plaintext. The generic
      // write() would otherwise copy the plaintext primary into .bak.
      await this.storage.write(encoded, { backupValue: encoded });
      return migrated;
    });
  }

  async read() {
    const decoded = await this.decodePersisted(await this.storage.read());
    let migrate = false;
    for (const account of decoded?.accounts ?? []) {
      if (account?.[LEGACY_SECRETS]) { migrate = true; break; }
    }
    if (!migrate) return normalizeState(decoded);
    // Only legacy plaintext requires an exclusive read-modify-write. Ordinary
    // reads must remain wait-free while a slow atomic replacement is pending.
    return this.migrateLegacySecrets(decoded);
  }

  async write(state, { rotateBackup = false } = {}) {
    const encoded = await this.encodeState(state);
    await this.storage.write(encoded, rotateBackup ? { backupValue: encoded } : undefined);
  }

  async exportEncrypted(passphrase, { includeCredentials = false } = {}) {
    if (typeof passphrase !== 'string' || passphrase.length < 12 || passphrase.trim().length === 0) {
      throw Object.assign(new Error('导出口令至少需要 12 个字符'), {
        code: ACCOUNT_EXPORT_PASSPHRASE_WEAK
      });
    }
    const include = Boolean(includeCredentials);
    const payload = await this.runExclusive(async () => {
      const state = await this.read();
      return {
        schemaVersion: ACCOUNT_EXPORT_SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        includeCredentials: include,
        currentId: state.currentId,
        accounts: state.accounts.map((account) => exportAccountRecord(account, include))
      };
    });
    return encryptAccountExport(payload, passphrase);
  }

  async importEncrypted(envelope, passphrase, { onConflict = 'skip' } = {}) {
    if (onConflict !== 'skip' && onConflict !== 'replace') {
      throw Object.assign(new Error('账户导入冲突处理方式无效'), {
        code: 'ACCOUNT_IMPORT_INVALID_OPTION'
      });
    }
    const payload = await decryptAccountExport(envelope, passphrase);
    const records = validateImportPayload(payload);
    return this.runExclusive(async () => {
      // Decode like read(), but defer legacy credential migration to the final
      // atomic write so an encoding failure cannot leave a partial update.
      const decoded = await this.decodePersisted(await this.storage.read());
      for (const account of decoded?.accounts ?? []) {
        if (!account?.[LEGACY_SECRETS]) continue;
        const fields = account.type === 'microsoft' ? MICROSOFT_SECRET_FIELDS : YGGDRASIL_SECRET_FIELDS;
        const plaintext = { ...account[LEGACY_SECRETS] };
        delete account[LEGACY_SECRETS];
        for (const [field, value] of Object.entries(plaintext)) {
          if (fields.includes(field)) account[field] = value;
        }
      }
      const state = normalizeState(decoded);
      const accounts = [...state.accounts];
      let imported = 0;
      let replaced = 0;
      let skipped = 0;
      let needsLogin = 0;
      let changed = false;
      for (const record of records) {
        const index = accounts.findIndex((account) => account.id === record.id);
        if (index >= 0) {
          if (onConflict === 'skip') {
            skipped += 1;
            continue;
          }
          accounts[index] = record.account;
          replaced += 1;
          changed = true;
          if (record.requiresLogin) needsLogin += 1;
        } else {
          accounts.push(record.account);
          imported += 1;
          changed = true;
          if (record.requiresLogin) needsLogin += 1;
        }
      }
      if (changed) {
        // Keep the target's current selection untouched (including explicit null).
        const merged = normalizeState({ ...state, accounts });
        await this.write(merged, { rotateBackup: true });
      }
      return { imported, replaced, skipped, needsLogin };
    });
  }

  get recovery() { return this.storage.recovery; }

  publicState(state) {
    const publicAccount = (account) => {
      if (!account) return null;
      const {
        accessToken: _accessToken,
        accessTokenExpiresAt: _accessTokenExpiresAt,
        clientId: _clientId,
        microsoftClientId: _microsoftClientId,
        microsoftRefreshToken: _microsoftRefreshToken,
        clientToken: _clientToken,
        xuid: _xuid,
        [UNREADABLE_SECRETS]: unreadableSecrets,
        [LEGACY_SECRETS]: legacySecrets,
        loginRequired: _loginRequired,
        ...visible
      } = account;
      if (unreadableSecrets || legacySecrets) visible.loginError = CREDENTIALS_UNAVAILABLE_MESSAGE;
      else if (_loginRequired) visible.loginError = LOGIN_REQUIRED_MESSAGES[_loginRequired] ?? CREDENTIALS_UNAVAILABLE_MESSAGE;
      if (_loginRequired) visible.loginRequired = true;
      return visible;
    };
    return {
      currentId: state.currentId,
      current: publicAccount(state.accounts.find((account) => account.id === state.currentId)),
      accounts: state.accounts.map(publicAccount)
    };
  }

  runExclusive(operation) {
    const next = this.storage.runExclusive(operation);
    this.queue = next.catch(() => {});
    return next;
  }

  async getState() {
    const state = this.publicState(await this.read());
    return this.recovery ? { ...state, recovery: { ...this.recovery } } : state;
  }

  async getCurrentAccount() {
    const state = await this.read();
    return this.requireReadableAccount(state.accounts.find((account) => account.id === state.currentId));
  }

  async getAccount(accountId) {
    const state = await this.read();
    return this.requireReadableAccount(state.accounts.find((account) => account.id === accountId));
  }

  requireReadableAccount(account) {
    if (account?.[UNREADABLE_SECRETS] || account?.[LEGACY_SECRETS]) {
      throw Object.assign(new Error(`${account.name}：${CREDENTIALS_UNAVAILABLE_MESSAGE}`),
        { code: 'ACCOUNT_CREDENTIALS_UNAVAILABLE' });
    }
    if (account?.loginRequired) {
      throw Object.assign(new Error(`${account.name}：${LOGIN_REQUIRED_MESSAGES[account.loginRequired] ?? CREDENTIALS_UNAVAILABLE_MESSAGE}`),
        { code: 'ACCOUNT_CREDENTIALS_UNAVAILABLE' });
    }
    return account ?? null;
  }

  async addOffline(playerName, skinModel = 'steve') {
    const name = validateOfflineName(playerName);
    const selectedSkinModel = validateSkinModel(skinModel);
    return this.runExclusive(async () => {
      const state = await this.read();
      const existing = state.accounts.find(
        (account) => account.type === 'offline' && account.name.toLowerCase() === name.toLowerCase()
      );

      if (existing) {
        existing.skinModel = selectedSkinModel;
        state.currentId = existing.id;
        await this.write(state);
        return this.publicState(state);
      }

      const uuid = offlineUuid(name);
      const account = {
        id: `offline:${uuid}`,
        type: 'offline',
        name,
        uuid,
        skinModel: selectedSkinModel,
        createdAt: new Date().toISOString()
      };
      state.accounts.push(account);
      state.currentId = account.id;
      await this.write(state);
      return this.publicState(state);
    });
  }

  async upsertMicrosoft(credentials, { select = true } = {}) {
    const uuid = String(credentials?.uuid ?? '').toLowerCase();
    const name = String(credentials?.name ?? '');
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(uuid)) {
      throw new Error('Microsoft 账户 UUID 无效');
    }
    if (!OFFLINE_NAME_PATTERN.test(name) || !credentials?.accessToken) {
      throw new Error('Microsoft Minecraft 档案无效');
    }
    return this.runExclusive(async () => {
      const state = await this.read();
      const id = `microsoft:${uuid}`;
      const existingIndex = state.accounts.findIndex((account) => account.id === id);
      const existing = existingIndex >= 0 ? state.accounts[existingIndex] : undefined;
      const account = {
        ...existing,
        ...credentials,
        id,
        type: 'microsoft',
        name,
        uuid,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      delete account[UNREADABLE_SECRETS];
      delete account[LEGACY_SECRETS];
      delete account.loginRequired;
      delete account.revokedAt;
      if (existingIndex >= 0) state.accounts[existingIndex] = account;
      else state.accounts.push(account);
      if (select) state.currentId = id;
      await this.write(state);
      return this.publicState(state);
    });
  }

  async upsertYggdrasil(credentials, { select = true } = {}) {
    const uuid = String(credentials?.uuid ?? '').toLowerCase();
    const name = String(credentials?.name ?? '');
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(uuid)) {
      throw new Error('LittleSkin 角色 UUID 无效');
    }
    if (!OFFLINE_NAME_PATTERN.test(name) || !credentials?.accessToken || !credentials?.clientToken) {
      throw new Error('LittleSkin 角色档案无效');
    }
    return this.runExclusive(async () => {
      const state = await this.read();
      const id = `littleskin:${uuid}`;
      const existingIndex = state.accounts.findIndex((account) => account.id === id);
      const existing = existingIndex >= 0 ? state.accounts[existingIndex] : undefined;
      const account = {
        ...existing,
        ...credentials,
        id,
        type: 'yggdrasil',
        provider: 'littleskin',
        serverName: 'LittleSkin',
        authServer: 'https://littleskin.cn/api/yggdrasil',
        name,
        uuid,
        skinUrl: credentials.skinUrl === undefined
          ? existing?.skinUrl : normalizeSkinUrl(credentials.skinUrl, ['littleskin.cn']),
        skinModel: credentials.skinModel ?? existing?.skinModel ?? 'steve',
        createdAt: existing?.createdAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      delete account[UNREADABLE_SECRETS];
      delete account[LEGACY_SECRETS];
      delete account.loginRequired;
      delete account.revokedAt;
      if (existingIndex >= 0) state.accounts[existingIndex] = account;
      else state.accounts.push(account);
      if (select) state.currentId = id;
      await this.write(state);
      return this.publicState(state);
    });
  }

  async refreshMicrosoft(credentials, { expectedAccessToken, expectedRefreshToken } = {}) {
    const uuid = String(credentials?.uuid ?? '').toLowerCase();
    const name = String(credentials?.name ?? '');
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(uuid)
        || !OFFLINE_NAME_PATTERN.test(name) || !credentials?.accessToken || !credentials?.microsoftRefreshToken) {
      throw new Error('Microsoft 刷新后的账户档案无效');
    }
    return this.runExclusive(async () => {
      const state = await this.read();
      const id = `microsoft:${uuid}`;
      const existing = state.accounts.find((account) => account.id === id && account.type === 'microsoft');
      // Compare-and-swap on the credentials the refresh started with. A
      // concurrent logout, deletion, newer login or second refresh wins; a late
      // response must never recreate or overwrite that newer local state.
      if (!existing || existing.loginRequired
          || existing.accessToken !== expectedAccessToken
          || existing.microsoftRefreshToken !== expectedRefreshToken) return null;
      const account = {
        ...existing,
        ...credentials,
        id,
        type: 'microsoft',
        name,
        uuid,
        skinUrl: credentials.skinUrl ?? existing.skinUrl,
        skinModel: credentials.skinModel ?? existing.skinModel,
        createdAt: existing.createdAt,
        updatedAt: new Date().toISOString()
      };
      for (const key of [UNREADABLE_SECRETS, LEGACY_SECRETS, 'loginRequired', 'revokedAt']) delete account[key];
      state.accounts[state.accounts.findIndex((entry) => entry.id === id)] = account;
      await this.write(state);
      return this.publicState(state);
    });
  }

  async refreshYggdrasil(credentials, { expectedAccessToken, expectedClientToken } = {}) {
    const uuid = String(credentials?.uuid ?? '').toLowerCase();
    const name = String(credentials?.name ?? '');
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(uuid)
        || !OFFLINE_NAME_PATTERN.test(name) || !credentials?.accessToken || !credentials?.clientToken) {
      throw new Error('LittleSkin 刷新后的角色档案无效');
    }
    return this.runExclusive(async () => {
      const state = await this.read();
      const id = `littleskin:${uuid}`;
      const existing = state.accounts.find((account) => account.id === id && account.type === 'yggdrasil');
      if (!existing || existing.loginRequired
          || existing.accessToken !== expectedAccessToken
          || existing.clientToken !== expectedClientToken) return null;
      const account = {
        ...existing,
        ...credentials,
        id,
        type: 'yggdrasil',
        provider: 'littleskin',
        serverName: 'LittleSkin',
        authServer: 'https://littleskin.cn/api/yggdrasil',
        name,
        uuid,
        skinUrl: credentials.skinUrl ?? existing.skinUrl,
        skinModel: credentials.skinModel ?? existing.skinModel,
        createdAt: existing.createdAt,
        updatedAt: new Date().toISOString()
      };
      for (const key of [UNREADABLE_SECRETS, LEGACY_SECRETS, 'loginRequired', 'revokedAt']) delete account[key];
      state.accounts[state.accounts.findIndex((entry) => entry.id === id)] = account;
      await this.write(state);
      return this.publicState(state);
    });
  }

  async select(accountId) {
    return this.runExclusive(async () => {
      const state = await this.read();
      if (!state.accounts.some((account) => account.id === accountId)) {
        throw new Error('账户不存在');
      }
      state.currentId = accountId;
      await this.write(state);
      return this.publicState(state);
    });
  }

  async updateYggdrasilTexture(accountId, { skinUrl, skinModel }) {
    const normalizedUrl = normalizeSkinUrl(skinUrl, ['littleskin.cn']);
    const normalizedModel = validateSkinModel(skinModel);
    return this.runExclusive(async () => {
      const state = await this.read();
      const account = state.accounts.find((item) => item.id === accountId && item.type === 'yggdrasil');
      // Optional lookup must not resurrect a deleted account or overwrite newer tokens.
      if (account && !account.loginRequired && normalizedUrl) {
        account.skinUrl = normalizedUrl;
        account.skinModel = normalizedModel;
        await this.write(state);
      }
      return this.publicState(state);
    });
  }

  async signOut(accountId) {
    return this.runExclusive(async () => {
      const state = await this.read();
      const account = state.accounts.find((item) => item.id === accountId);
      if (!account || !ONLINE_ACCOUNT_TYPES.includes(account.type)) throw new Error('在线账户不存在');
      if (state.currentId === accountId) state.currentId = null;
      clearStoredCredentials(account, 'signed-out');
      account.revokedAt = new Date().toISOString();
      // Rotate .bak to the sanitized state rather than copying the old primary
      // (which still contains the refresh/access tokens) into the backup.
      await this.write(state, { rotateBackup: true });
      return this.publicState(state);
    });
  }

  async setSkinModel(accountId, skinModel) {
    const selectedSkinModel = validateSkinModel(skinModel);
    return this.runExclusive(async () => {
      const state = await this.read();
      const account = state.accounts.find((item) => item.id === accountId);
      if (!account) throw new Error('账户不存在');
      if (account.type !== 'offline') throw new Error('只有离线账户可以切换默认皮肤');
      account.skinModel = selectedSkinModel;
      await this.write(state);
      return this.publicState(state);
    });
  }

  async renameAccount(accountId, newName) {
    const name = validateOfflineName(newName);
    return this.runExclusive(async () => {
      const state = await this.read();
      const account = state.accounts.find((item) => item.id === accountId);
      if (!account) throw new Error('账户不存在');
      if (account.type !== 'offline') throw new Error('仅离线账户支持修改玩家 ID');
      account.name = name;
      account.updatedAt = new Date().toISOString();
      await this.write(state);
      return this.publicState(state);
    });
  }

  async refreshMicrosoftSkin(accountId, fetchImpl = fetch) {
    return this.runExclusive(async () => {
      const state = await this.read();
      const account = state.accounts.find((item) => item.id === accountId);
      if (!account || account.type !== 'microsoft') throw new Error('Microsoft 账户不存在');
      const profileUuid = String(account.uuid).replaceAll('-', '');
      const response = await fetchImpl(
        `https://sessionserver.mojang.com/session/minecraft/profile/${profileUuid}?unsigned=false`,
        { signal: AbortSignal.timeout(8000) }
      );
      if (!response.ok) throw new Error(`正版皮肤同步失败：HTTP ${response.status}`);
      const skinUrl = skinUrlFromProfile(await response.json(), ['textures.minecraft.net']);
      if (!skinUrl) throw new Error('正版档案没有可用皮肤');
      account.skinUrl = skinUrl;
      await this.write(state);
      return this.publicState(state);
    });
  }

  async refreshYggdrasilSkin(accountId, fetchImpl = fetch) {
    return this.runExclusive(async () => {
      const state = await this.read();
      const account = state.accounts.find((item) => item.id === accountId);
      if (!account || account.type !== 'yggdrasil') throw new Error('LittleSkin 账户不存在');
      const profileUuid = String(account.uuid).replaceAll('-', '');
      const response = await fetchImpl(
        `https://littleskin.cn/api/yggdrasil/sessionserver/session/minecraft/profile/${profileUuid}?unsigned=false`,
        { signal: AbortSignal.timeout(8000) }
      );
      if (!response.ok) throw new Error(`LittleSkin 皮肤同步失败：HTTP ${response.status}`);
      const skinUrl = skinUrlFromProfile(await response.json(), ['littleskin.cn']);
      if (!skinUrl) throw new Error('LittleSkin 角色没有可用皮肤');
      account.skinUrl = skinUrl;
      await this.write(state);
      return this.publicState(state);
    });
  }

  async refreshSkin(accountId, fetchImpl = fetch) {
    const account = await this.getAccount(accountId);
    if (account?.type === 'microsoft') return this.refreshMicrosoftSkin(accountId, fetchImpl);
    if (account?.type === 'yggdrasil') return this.refreshYggdrasilSkin(accountId, fetchImpl);
    throw new Error('当前账户不支持在线皮肤同步');
  }

  async updateSkin(accountId, skinUrl, expectedToken) {
    return this.runExclusive(async () => {
      const state = await this.read();
      const account = state.accounts.find((entry) => entry.id === accountId);
      if (!account || account.accessToken !== expectedToken) return this.publicState(state);
      const normalized = normalizeSkinUrl(skinUrl, account.type === 'microsoft' ? ['textures.minecraft.net'] : ['littleskin.cn']);
      if (!normalized) throw new Error('玩家档案没有可用皮肤');
      account.skinUrl = normalized;
      await this.write(state);
      return this.publicState(state);
    });
  }

  async remove(accountId) {
    return this.runExclusive(async () => {
      const state = await this.read();
      state.accounts = state.accounts.filter((account) => account.id !== accountId);
      if (state.currentId === accountId) {
        state.currentId = state.accounts[0]?.id ?? null;
      }
      // Deletion is a credential revocation. Keep a valid .bak, but make it the
      // sanitized post-deletion state so recovery cannot resurrect the account.
      await this.write(state, { rotateBackup: true });
      return this.publicState(state);
    });
  }
}

module.exports = {
  AccountStore,
  OFFLINE_NAME_PATTERN,
  SKIN_MODELS,
  MICROSOFT_SECRET_FIELDS,
  YGGDRASIL_SECRET_FIELDS,
  javaUuidHashCode,
  normalizeSkinUrl,
  offlineUuid,
  offlineUuidForSkinModel,
  skinUrlFromProfile,
  transformAccountSecrets,
  transformMicrosoftSecrets,
  validateSkinModel,
  validateOfflineName,
  scrubQuarantineSecrets
};
