'use strict';

// Shared by persisted error logs, task IPC payloads, Clipboard/export paths and
// game/installer logs. Keep this module free of Electron/Node-specific imports:
// the renderer bundle and isolated workers use the same rules.
const SENSITIVE_KEYS = [
  'proxy[_-]?authorization', 'authorization', 'set[_-]?cookie', 'cookie',
  'x[_-]?amz[_-]?(?:signature|security[_-]?token|credential|algorithm)',
  'x[_-]?api[_-]?key', 'microsoft[_-]?refresh[_-]?token',
  'secret[_-]?access[_-]?key', 'access[_-]?key(?:[_-]?id)?',
  'refresh[_-]?token', 'access[_-]?token', 'session[_-]?token',
  'id[_-]?token', 'auth[_-]?token', 'bearer[_-]?token', 'client[_-]?token',
  'device[_-]?code', 'user[_-]?code', 'oauth[_-]?code', 'authorization[_-]?code',
  'client[_-]?secret', 'api[_-]?key', 'secret[_-]?key', 'private[_-]?key',
  'passphrase', 'password', 'passwd', 'signature', 'secret', 'token', 'sig'
].join('|');

const ASSIGNMENT = new RegExp(
  `((?<![A-Za-z0-9])(?:${SENSITIVE_KEYS})["']?\\s*(?:[:=]|\\s)\\s*)`
  + '(?:"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|(?!\\[REDACTED\\])[^\\s,;&}\\]"\']+)',
  'gi'
);
const AUTHORIZATION_HEADER = /\b((?:proxy[_-]?)?authorization)(["']?\s*[:=]\s*)[^\r\n]+/gi;
const COOKIE_HEADER = /\b((?:set[_-]?)?cookie)(["']?\s*[:=]\s*)[^\r\n]+/gi;
const QUERY_SECRET = /([?&](?:token|access[_-]?token|refresh[_-]?token|id[_-]?token|key|api[_-]?key|sig|signature|code|secret|password|client[_-]?secret|x[_-]?amz[_-]?(?:signature|security[_-]?token|credential|algorithm)))=[^&\s"'#]+/gi;
const BEARER = /\b(Bearer|Basic)\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]+/gi;
const URL_USERINFO = /(\bhttps?:\/\/)[^\s/@:]+:[^\s/@]+@/gi;
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const SENSITIVE_KEY = new RegExp(`^(?:${SENSITIVE_KEYS})$`, 'i');

function isSensitiveKey(key) {
  return SENSITIVE_KEY.test(String(key));
}

function redactSensitiveText(value, { secrets = [] } = {}) {
  let output = String(value ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret && secret !== '0') output = output.split(secret).join('[REDACTED]');
  }
  return output
    .replace(AUTHORIZATION_HEADER, '$1$2[REDACTED]')
    .replace(COOKIE_HEADER, '$1$2[REDACTED]')
    .replace(URL_USERINFO, '$1[REDACTED]@')
    .replace(JWT, '[REDACTED]')
    .replace(BEARER, '$1 [REDACTED]')
    .replace(QUERY_SECRET, '$1=[REDACTED]')
    .replace(ASSIGNMENT, '$1[REDACTED]');
}

module.exports = { redactSensitiveText, isSensitiveKey };
