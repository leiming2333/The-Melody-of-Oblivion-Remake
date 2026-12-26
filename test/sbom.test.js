const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { buildSbom, renderSbom, generateSbom, npmPurl } = require('../scripts/generate-sbom.cjs');
const { hashFile, checksumLines } = require('../scripts/release-assets.cjs');
const { signDirectory } = require('../scripts/sign-release.cjs');
const { verifyPublicationFiles } = require('../scripts/publish-release.cjs');
const { keyFingerprint } = require('../src/main/updater/release-signature');

const repositoryRoot = path.resolve(__dirname, '..');
const packageJson = require('../package.json');
const lockfile = require('../package-lock.json');

test('SBOM is deterministic CycloneDX 1.5 with sorted, complete npm components', () => {
  const sbom = buildSbom({ packageJson, lockfile });
  assert.equal(sbom.bomFormat, 'CycloneDX');
  assert.equal(sbom.specVersion, '1.5');
  assert.equal(sbom.version, 1);
  assert.equal(sbom.metadata.component.type, 'application');
  assert.equal(sbom.metadata.component.name, packageJson.name);
  assert.equal(sbom.metadata.component.version, packageJson.version);
  assert.equal(sbom.metadata.component.purl, `pkg:npm/${packageJson.name}@${packageJson.version}`);
  assert.deepEqual(sbom.metadata.component.licenses, [{ license: { id: 'GPL-3.0-only' } }]);
  assert.ok(Array.isArray(sbom.components) && sbom.components.length > 100);
  const seen = new Set();
  let previous = null;
  for (const component of sbom.components) {
    assert.equal(component.type, 'library');
    assert.ok(component.name && component.version);
    assert.ok(component.purl.startsWith('pkg:npm/'));
    assert.ok(Array.isArray(component.licenses) && component.licenses.length > 0);
    assert.ok(component.licenses.every(entry => entry.license?.id || entry.license?.name || entry.expression));
    assert.equal(component['bom-ref'], component.purl);
    assert.equal(seen.has(component.purl), false, `duplicate component ${component.purl}`);
    seen.add(component.purl);
    if (previous) {
      const order = previous.name < component.name ? -1 : previous.name > component.name ? 1
        : previous.version < component.version ? -1 : previous.version > component.version ? 1 : 0;
      assert.ok(order <= 0, `components must be sorted: ${previous.name}@${previous.version} before ${component.name}@${component.version}`);
    }
    previous = component;
  }
  const blob = sbom.components.find(component => component.name === '@vercel/blob');
  assert.equal(blob.version, '3.0.1');
  assert.equal(blob.purl, 'pkg:npm/%40vercel/blob@3.0.1');
  assert.deepEqual(blob.licenses, [{ license: { id: 'Apache-2.0' } }]);
  assert.ok(sbom.components.some(component => component.licenses.some(entry => entry.expression === 'MIT OR CC0-1.0')));
  assert.equal(npmPurl('@scope/pkg', '1.2.3'), 'pkg:npm/%40scope/pkg@1.2.3');
  assert.equal(npmPurl('left-pad', '1.3.0'), 'pkg:npm/left-pad@1.3.0');
  const first = renderSbom({ packageJson, lockfile });
  const second = renderSbom({ packageJson: structuredClone(packageJson), lockfile: structuredClone(lockfile) });
  assert.equal(first, second);
  assert.ok(!first.includes(repositoryRoot));
  assert.ok(!first.includes(repositoryRoot.replace(/\\/g, '/')));
  assert.ok(!/\b[A-Za-z]:\\/.test(first));
  assert.ok(!/"timestamp"\s*:/.test(first));
  assert.ok(!/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(first));
});

test('generateSbom writes the deterministic document without absolute paths', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-sbom-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const output = path.join(directory, 'sbom.cdx.json');
  const result = await generateSbom({ output });
  assert.equal(result.outputPath, output);
  const contents = await fs.readFile(output, 'utf8');
  assert.equal(contents, renderSbom({ packageJson, lockfile }));
  assert.ok(!contents.includes(directory));
  assert.ok(!contents.includes(repositoryRoot));
});

async function publicationFixture(t, { withSbom = false } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-publication-sbom-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
  const keys = [{ publicKey, keyId: keyFingerprint(publicKey) }];
  const packageBytes = Buffer.from('fixture package');
  await fs.writeFile(path.join(directory, 'package.bin'), packageBytes);
  const digest = await hashFile(path.join(directory, 'package.bin'));
  await fs.writeFile(path.join(directory, 'package.bin.sha256'), `${digest}  package.bin\n`);
  const manifest = {
    schemaVersion: 1, tag: `v${packageJson.version}`, version: packageJson.version,
    commit: 'a'.repeat(40), assets: [{ name: 'package.bin', target: 'windows-x64', size: packageBytes.length, sha256: digest }]
  };
  await fs.writeFile(path.join(directory, 'release-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await fs.writeFile(path.join(directory, 'SHA256SUMS'), checksumLines(manifest.assets));
  if (withSbom) await generateSbom({ output: path.join(directory, 'sbom.cdx.json') });
  const sign = () => signDirectory(directory, { tag: manifest.tag, privateKey, keys });
  await sign();
  return { directory, manifest, keys, sign };
}

test('publication verification accepts older releases without an SBOM', async t => {
  const fixture = await publicationFixture(t);
  const result = await verifyPublicationFiles(fixture.directory, fixture.manifest, fixture.keys);
  assert.deepEqual(result.sbomFiles, []);
  assert.equal(result.bundleFiles.includes('sbom.cdx.json'), false);
  assert.equal(result.bundleFiles.includes('sbom.cdx.json.sig'), false);
});

test('publication verification accepts a signed SBOM and includes it in the bundle', async t => {
  const fixture = await publicationFixture(t, { withSbom: true });
  const result = await verifyPublicationFiles(fixture.directory, fixture.manifest, fixture.keys);
  assert.deepEqual(result.sbomFiles, ['sbom.cdx.json', 'sbom.cdx.json.sig']);
  assert.ok(result.bundleFiles.includes('sbom.cdx.json'));
  assert.ok(result.bundleFiles.includes('sbom.cdx.json.sig'));
});

test('publication verification rejects missing, tampered or orphan SBOM signatures', async t => {
  const fixture = await publicationFixture(t, { withSbom: true });
  await fs.rm(path.join(fixture.directory, 'sbom.cdx.json.sig'));
  await assert.rejects(verifyPublicationFiles(fixture.directory, fixture.manifest, fixture.keys), /sbom\.cdx\.json\.sig/);
  await fixture.sign();
  const sbomPath = path.join(fixture.directory, 'sbom.cdx.json');
  const tampered = await fs.readFile(sbomPath);
  tampered[tampered.length - 2] = tampered[tampered.length - 2] === 0x20 ? 0x0a : 0x20;
  await fs.writeFile(sbomPath, tampered);
  await assert.rejects(verifyPublicationFiles(fixture.directory, fixture.manifest, fixture.keys), /Signed release asset mismatch: sbom\.cdx\.json/);
  await fs.rm(path.join(fixture.directory, 'sbom.cdx.json'));
  await assert.rejects(verifyPublicationFiles(fixture.directory, fixture.manifest, fixture.keys), /missing or unexpected files/);
});
