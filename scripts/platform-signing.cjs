'use strict';

const CERTIFICATE_ENVIRONMENT_NAMES = new Set([
  'CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD',
  'MAC_CSC_LINK', 'MAC_CSC_KEY_PASSWORD'
]);

function sanitizeSigningEnvironment(env = process.env) {
  const sanitized = { ...env };
  for (const [name, value] of Object.entries(sanitized)) {
    if ((CERTIFICATE_ENVIRONMENT_NAMES.has(name) || name.startsWith('APPLE_'))
      && typeof value === 'string' && !value.trim()) delete sanitized[name];
  }
  return sanitized;
}

function platformSigningArguments(platform, env = process.env) {
  env = sanitizeSigningEnvironment(env);
  if (platform === 'linux' || env.MELODY_REQUIRE_CODE_SIGNING !== 'true') return [];
  const hasCertificate = (name) => typeof env[name] === 'string' && env[name].trim().length > 0;
  const link = platform === 'win32' ? (hasCertificate('CSC_LINK') ? 'CSC_LINK' : hasCertificate('WIN_CSC_LINK') ? 'WIN_CSC_LINK' : null)
    : hasCertificate('CSC_LINK') ? 'CSC_LINK' : null;
  if (!link) {
    throw new Error(platform === 'win32'
      ? 'Platform code signing is required but CSC_LINK (or WIN_CSC_LINK) is missing'
      : 'Platform code signing is required but CSC_LINK is missing');
  }
  const password = platform === 'win32'
    ? (hasCertificate('CSC_KEY_PASSWORD') ? 'CSC_KEY_PASSWORD' : hasCertificate('WIN_CSC_KEY_PASSWORD') ? 'WIN_CSC_KEY_PASSWORD' : null)
    : hasCertificate('CSC_KEY_PASSWORD') ? 'CSC_KEY_PASSWORD' : null;
  if (!password) {
    throw new Error(platform === 'win32'
      ? 'Platform code signing is required but CSC_KEY_PASSWORD (or WIN_CSC_KEY_PASSWORD) is missing'
      : 'Platform code signing is required but CSC_KEY_PASSWORD is missing');
  }
  if (platform === 'darwin') {
    const hasIdCredentials = hasCertificate('APPLE_ID')
      && hasCertificate('APPLE_APP_SPECIFIC_PASSWORD') && hasCertificate('APPLE_TEAM_ID');
    const hasApiKeyCredentials = hasCertificate('APPLE_API_KEY')
      && hasCertificate('APPLE_API_KEY_ID') && hasCertificate('APPLE_API_ISSUER');
    if (!hasIdCredentials && !hasApiKeyCredentials) {
      throw new Error('Required macOS notarization credentials are missing: provide APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID or APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER');
    }
  }
  return ['--config.forceCodeSigning=true'];
}

module.exports = { platformSigningArguments, sanitizeSigningEnvironment };
