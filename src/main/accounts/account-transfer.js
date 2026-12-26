const crypto = require('node:crypto');

const ACCOUNT_EXPORT_FORMAT = 'melody-account-export';
const ACCOUNT_EXPORT_VERSION = 1;
const ACCOUNT_EXPORT_INVALID = 'ACCOUNT_EXPORT_INVALID';
const ACCOUNT_EXPORT_PASSPHRASE_WEAK = 'ACCOUNT_EXPORT_PASSPHRASE_WEAK';
const KDF_NAME = 'scrypt';
const CIPHER_NAME = 'aes-256-gcm';
const DEFAULT_N = 2 ** 17;
const DEFAULT_R = 8;
const DEFAULT_P = 1;
const MIN_N = 2 ** 14;
const MAX_N = 2 ** 18;
const MIN_R = 1;
const MAX_R = 16;
const MIN_P = 1;
const MAX_P = 4;
const MIN_SALT_LENGTH = 16;
const MAX_SALT_LENGTH = 64;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const BASE_MAXMEM = 256 * 1024 * 1024;
const MAX_CIPHERTEXT_LENGTH = 8 * 1024 * 1024;

function invalidExportError() {
  return Object.assign(new Error('账户导出文件无效、已损坏或口令不正确'), {
    code: ACCOUNT_EXPORT_INVALID
  });
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value, expected) {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  return keys.length === sortedExpected.length
    && keys.every((key, index) => key === sortedExpected[index]);
}

function decodeBase64Strict(value, { minLength = 0, maxLength = Infinity } = {}) {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) return null;
  if (Number.isFinite(maxLength) && value.length > Math.ceil(maxLength / 3) * 4) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  const bytes = Buffer.from(value, 'base64');
  // Reject non-canonical trailing bits and alternative encodings.
  if (bytes.toString('base64') !== value) return null;
  if (bytes.length < minLength || bytes.length > maxLength) return null;
  return bytes;
}

function assertExportPassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < 12 || passphrase.trim().length === 0) {
    throw Object.assign(new Error('导出口令至少需要 12 个字符'), {
      code: ACCOUNT_EXPORT_PASSPHRASE_WEAK
    });
  }
}

function deriveKey(passphrase, salt, N, r, p) {
  // Bound memory explicitly; the configured maximum is always at least 256 MiB
  // and grows only enough for the validated upper KDF bounds.
  const maxmem = Math.max(BASE_MAXMEM, 128 * N * r + 1024 * 1024);
  return new Promise((resolve, reject) => {
    crypto.scrypt(passphrase, salt, KEY_LENGTH, { N, r, p, maxmem }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function buildAadHeader({ format, version, kdf, cipher }) {
  // The authentication tag is produced by GCM and therefore cannot be part of
  // its own AAD. Every other header field is authenticated in canonical form.
  return {
    format,
    version,
    kdf: {
      name: kdf.name,
      N: kdf.N,
      r: kdf.r,
      p: kdf.p,
      salt: kdf.salt
    },
    cipher: {
      name: cipher.name,
      iv: cipher.iv
    }
  };
}

function validateEnvelope(envelope) {
  if (!hasExactKeys(envelope, ['format', 'version', 'kdf', 'cipher', 'ciphertext'])) {
    throw invalidExportError();
  }
  if (envelope.format !== ACCOUNT_EXPORT_FORMAT || envelope.version !== ACCOUNT_EXPORT_VERSION) {
    throw invalidExportError();
  }
  const { kdf, cipher } = envelope;
  if (!hasExactKeys(kdf, ['name', 'N', 'r', 'p', 'salt']) || kdf.name !== KDF_NAME) {
    throw invalidExportError();
  }
  if (!Number.isInteger(kdf.N) || kdf.N < MIN_N || kdf.N > MAX_N || (kdf.N & (kdf.N - 1)) !== 0) {
    throw invalidExportError();
  }
  if (!Number.isInteger(kdf.r) || kdf.r < MIN_R || kdf.r > MAX_R) throw invalidExportError();
  if (!Number.isInteger(kdf.p) || kdf.p < MIN_P || kdf.p > MAX_P) throw invalidExportError();
  const salt = decodeBase64Strict(kdf.salt, {
    minLength: MIN_SALT_LENGTH,
    maxLength: MAX_SALT_LENGTH
  });
  if (!salt) throw invalidExportError();

  if (!hasExactKeys(cipher, ['name', 'iv', 'tag']) || cipher.name !== CIPHER_NAME) {
    throw invalidExportError();
  }
  const iv = decodeBase64Strict(cipher.iv, { minLength: IV_LENGTH, maxLength: IV_LENGTH });
  const tag = decodeBase64Strict(cipher.tag, { minLength: TAG_LENGTH, maxLength: TAG_LENGTH });
  if (!iv || !tag) throw invalidExportError();

  const ciphertext = decodeBase64Strict(envelope.ciphertext, {
    minLength: 1,
    maxLength: MAX_CIPHERTEXT_LENGTH
  });
  if (!ciphertext) throw invalidExportError();

  return {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    salt,
    iv,
    tag,
    ciphertext,
    kdf: { ...kdf },
    cipher: { ...cipher }
  };
}

async function encryptAccountExport(payload, passphrase) {
  assertExportPassphrase(passphrase);
  let serialized;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    throw Object.assign(new Error('账户导出数据无法序列化'), { code: ACCOUNT_EXPORT_INVALID });
  }
  if (typeof serialized !== 'string') {
    throw Object.assign(new Error('账户导出数据无法序列化'), { code: ACCOUNT_EXPORT_INVALID });
  }
  const plaintext = Buffer.from(serialized, 'utf8');
  const salt = crypto.randomBytes(MIN_SALT_LENGTH);
  const iv = crypto.randomBytes(IV_LENGTH);
  const kdf = {
    name: KDF_NAME,
    N: DEFAULT_N,
    r: DEFAULT_R,
    p: DEFAULT_P,
    salt: salt.toString('base64')
  };
  const aad = Buffer.from(canonicalJson(buildAadHeader({
    format: ACCOUNT_EXPORT_FORMAT,
    version: ACCOUNT_EXPORT_VERSION,
    kdf,
    cipher: { name: CIPHER_NAME, iv: iv.toString('base64') }
  })), 'utf8');
  let key;
  try {
    key = await deriveKey(passphrase, salt, DEFAULT_N, DEFAULT_R, DEFAULT_P);
    const cipher = crypto.createCipheriv(CIPHER_NAME, key, iv, { authTagLength: TAG_LENGTH });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      format: ACCOUNT_EXPORT_FORMAT,
      version: ACCOUNT_EXPORT_VERSION,
      kdf,
      cipher: {
        name: CIPHER_NAME,
        iv: iv.toString('base64'),
        tag: tag.toString('base64')
      },
      ciphertext: ciphertext.toString('base64')
    };
  } finally {
    if (key) key.fill(0);
    plaintext.fill(0);
  }
}

async function decryptAccountExport(envelope, passphrase) {
  const validated = validateEnvelope(envelope);
  if (typeof passphrase !== 'string' || passphrase.length === 0) throw invalidExportError();
  const aad = Buffer.from(canonicalJson(buildAadHeader({
    format: ACCOUNT_EXPORT_FORMAT,
    version: ACCOUNT_EXPORT_VERSION,
    kdf: validated.kdf,
    cipher: validated.cipher
  })), 'utf8');
  let key;
  let plaintext;
  try {
    key = await deriveKey(passphrase, validated.salt, validated.N, validated.r, validated.p);
    const decipher = crypto.createDecipheriv(CIPHER_NAME, key, validated.iv, {
      authTagLength: TAG_LENGTH
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(validated.tag);
    plaintext = Buffer.concat([decipher.update(validated.ciphertext), decipher.final()]);
    try {
      return JSON.parse(plaintext.toString('utf8'));
    } catch {
      throw invalidExportError();
    }
  } catch (error) {
    if (error?.code === ACCOUNT_EXPORT_INVALID) throw error;
    throw invalidExportError();
  } finally {
    if (key) key.fill(0);
    if (plaintext) plaintext.fill(0);
  }
}

module.exports = {
  ACCOUNT_EXPORT_FORMAT,
  ACCOUNT_EXPORT_INVALID,
  ACCOUNT_EXPORT_PASSPHRASE_WEAK,
  ACCOUNT_EXPORT_VERSION,
  canonicalJson,
  decryptAccountExport,
  encryptAccountExport
};
