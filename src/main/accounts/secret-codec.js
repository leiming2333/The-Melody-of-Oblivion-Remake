const PREFIX = 'safe-storage:v1:';

function secretError(code, message) {
  return Object.assign(new Error(message), { code });
}

function createSecretCodec(safeStorage, platform = process.platform) {
  function requireProtectedStorage(action) {
    if (!safeStorage.isEncryptionAvailable()) {
      throw secretError('ACCOUNT_SECRET_STORAGE_UNAVAILABLE',
        `系统凭据存储当前不可用，已拒绝${action}在线账户登录信息`);
    }
    if (platform === 'linux') {
      const backend = safeStorage.getSelectedStorageBackend?.();
      if (!backend || backend === 'basic_text' || backend === 'unknown') {
        throw secretError('ACCOUNT_SECRET_UNPROTECTED_BACKEND',
          `系统凭据存储未使用受保护的密钥后端，已拒绝${action}在线账户登录信息，请启用系统密钥环后重试`);
      }
    }
  }

  return {
    encode(value) {
      requireProtectedStorage('保存');
      return `${PREFIX}${safeStorage.encryptString(value).toString('base64')}`;
    },
    decode(value) {
      if (!String(value).startsWith(PREFIX)) {
        throw secretError('ACCOUNT_CREDENTIAL_LEGACY_PLAINTEXT',
          '检测到未加密的在线账户登录信息，必须迁移或清除后重新登录');
      }
      requireProtectedStorage('读取');
      return safeStorage.decryptString(Buffer.from(String(value).slice(PREFIX.length), 'base64'));
    }
  };
}

module.exports = { createSecretCodec };
