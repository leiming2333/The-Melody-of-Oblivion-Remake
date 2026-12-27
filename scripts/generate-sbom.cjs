'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const DEFAULT_OUTPUT = 'sbom.cdx.json';
const GENERATOR_TOOL = Object.freeze({ vendor: 'Melody of Oblivion', name: 'generate-sbom.cjs', version: '1.0.0' });

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// CycloneDX requires a serialNumber in urn:uuid form, and the attest action
// rejects a document without one ("Unsupported SBOM format"). A random UUID
// would make two runs of the same inputs produce different bytes, so derive it
// from the document body instead: still unique per content, still reproducible.
function serialNumberFor(body) {
  const digest = crypto.createHash('sha256').update(JSON.stringify(body)).digest();
  // Shape the first 16 bytes as a version-4 UUID for validators that check it.
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function packageNameFromLockPath(lockPath) {
  const marker = 'node_modules/';
  const index = lockPath.lastIndexOf(marker);
  return index >= 0 ? lockPath.slice(index + marker.length) : lockPath;
}

function npmPurl(name, version) {
  let pathPart;
  if (name.startsWith('@')) {
    const slash = name.indexOf('/');
    const scope = slash === -1 ? name.slice(1) : name.slice(1, slash);
    const base = slash === -1 ? '' : `/${name.slice(slash + 1)}`;
    pathPart = `%40${scope}${base}`;
  } else {
    pathPart = name;
  }
  return `pkg:npm/${pathPart}@${encodeURIComponent(version)}`;
}

function licenseEntry(license) {
  const value = typeof license === 'string' ? license.trim()
    : license && typeof license.name === 'string' ? license.name.trim() : '';
  if (!value) return [{ license: { name: 'UNKNOWN' } }];
  let cleaned = value;
  while (cleaned.startsWith('(') && cleaned.endsWith(')')) {
    const inner = cleaned.slice(1, -1);
    let depth = 0;
    let balanced = true;
    for (const character of inner) {
      if (character === '(') depth++;
      else if (character === ')') depth--;
      if (depth < 0) { balanced = false; break; }
    }
    if (!balanced || depth !== 0) break;
    cleaned = inner.trim();
  }
  if (/\s+(?:OR|AND|WITH)\s+/i.test(cleaned) || cleaned.includes('(') || cleaned.includes(')')) {
    return [{ expression: cleaned }];
  }
  if (/^[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(cleaned)) return [{ license: { id: cleaned } }];
  return [{ license: { name: value } }];
}

function buildSbom({ packageJson, lockfile } = {}) {
  if (!packageJson || typeof packageJson.name !== 'string' || typeof packageJson.version !== 'string') {
    throw new Error('package.json name and version are required for SBOM generation');
  }
  if (!lockfile || typeof lockfile.packages !== 'object' || lockfile.packages === null) {
    throw new Error('package-lock.json packages map is required for SBOM generation');
  }
  const rootPurl = npmPurl(packageJson.name, packageJson.version);
  const rootComponent = {
    type: 'application',
    'bom-ref': rootPurl,
    name: packageJson.name,
    version: packageJson.version,
    licenses: licenseEntry(packageJson.license),
    purl: rootPurl
  };
  const components = new Map();
  for (const [lockPath, entry] of Object.entries(lockfile.packages)) {
    if (!lockPath || lockPath === '' || !entry || typeof entry !== 'object' || entry.link) continue;
    if (!lockPath.startsWith('node_modules/')) continue;
    const name = typeof entry.name === 'string' && entry.name ? entry.name : packageNameFromLockPath(lockPath);
    const version = typeof entry.version === 'string' ? entry.version : '';
    if (!name || !version) continue;
    const purl = npmPurl(name, version);
    if (components.has(purl)) continue;
    components.set(purl, {
      type: 'library',
      'bom-ref': purl,
      name,
      version,
      licenses: licenseEntry(entry.license),
      purl
    });
  }
  const sortedComponents = [...components.values()].sort((a, b) => (
    compareStrings(a.name, b.name) || compareStrings(a.version, b.version) || compareStrings(a.purl, b.purl)
  ));
  const body = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    metadata: {
      tools: [{ ...GENERATOR_TOOL }],
      component: rootComponent
    },
    components: sortedComponents
  };
  // Built last so the serial derives from the full document it identifies.
  return { ...body, serialNumber: serialNumberFor(body) };
}

function renderSbom(input) {
  return `${JSON.stringify(buildSbom(input), null, 2)}\n`;
}

async function generateSbom({
  output = DEFAULT_OUTPUT,
  root = path.resolve(__dirname, '..'),
  packageJson,
  lockfile
} = {}) {
  const resolvedPackage = packageJson ?? JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const resolvedLock = lockfile ?? JSON.parse(await fs.readFile(path.join(root, 'package-lock.json'), 'utf8'));
  const sbom = buildSbom({ packageJson: resolvedPackage, lockfile: resolvedLock });
  const outputPath = path.resolve(output);
  await fs.writeFile(outputPath, `${JSON.stringify(sbom, null, 2)}\n`);
  return { sbom, outputPath };
}

if (require.main === module) {
  const arguments_ = process.argv.slice(2);
  if (arguments_.length > 1) {
    console.error('Usage: node scripts/generate-sbom.cjs [output-path]');
    process.exitCode = 1;
  } else {
    generateSbom({ output: arguments_[0] ?? DEFAULT_OUTPUT })
      .then(({ sbom, outputPath }) => console.log(
        `Wrote deterministic CycloneDX ${sbom.specVersion} SBOM with ${sbom.components.length} components to ${path.basename(outputPath)}`
      ))
      .catch(error => { console.error(error.message); process.exitCode = 1; });
  }
}

module.exports = { DEFAULT_OUTPUT, buildSbom, renderSbom, generateSbom, npmPurl, licenseEntry };
