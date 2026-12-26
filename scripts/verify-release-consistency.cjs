'use strict';

const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');

// Keep the statically displayed release identity aligned. The website and
// launcher version labels are resolved at runtime from GitHub Releases and
// app.getVersion(); these files would otherwise silently drift after a bump.
function verifyReleaseConsistency({ directory = root, tag = process.env.RELEASE_TAG || '' } = {}) {
  const read = (name) => fs.readFileSync(path.join(directory, name), 'utf8');
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version ?? '')) throw new Error(`package.json has an invalid release version: ${pkg.version}`);
  if (pkg.version !== lock.version || pkg.version !== lock.packages?.['']?.version) {
    throw new Error(`package.json (${pkg.version}), package-lock.json (${lock.version}) and its root package (${lock.packages?.['']?.version}) differ`);
  }
  for (const name of ['README.md', 'README.en.md']) {
    const badges = [...read(name).matchAll(/badge\/Source-v(\d+\.\d+\.\d+)-red\.svg/g)].map((match) => match[1]);
    if (badges.length !== 1 || badges[0] !== pkg.version) {
      throw new Error(`${name} source badge (${badges.join(', ') || 'missing'}) does not match package version ${pkg.version}`);
    }
  }
  const patches = read('docs/patch-updates.md');
  if (!patches.includes(`\`v${pkg.version}\``)) {
    throw new Error(`docs/patch-updates.md must use the current release baseline v${pkg.version}`);
  }
  if (tag && tag !== `v${pkg.version}`) throw new Error(`Release tag ${tag} does not match package version ${pkg.version}`);
  return { version: pkg.version, tag: `v${pkg.version}` };
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    const tagIndex = args.indexOf('--tag');
    if (args.some((argument) => argument !== '--tag' && argument !== args[tagIndex + 1])
        || (tagIndex >= 0 && !args[tagIndex + 1])) throw new Error('Usage: verify-release-consistency.cjs [--tag vX.Y.Z]');
    const result = verifyReleaseConsistency({ tag: tagIndex >= 0 ? args[tagIndex + 1] : undefined });
    console.log(`Release metadata is consistent: ${result.tag} (${result.version})`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { verifyReleaseConsistency };
