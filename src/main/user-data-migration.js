// One-time account/settings migration after the 2.7.0 rename.
//
// The product name changed from "Melody of Oblivion Launcher" to
// "MelodyLauncherRecreation", so Electron derives a different userData folder.
// Copy what a fresh store would otherwise treat as missing, then leave the old
// folder untouched so a downgrade still finds its own data.
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');

const LEGACY_DIRECTORY_NAME = 'Melody of Oblivion Launcher';
const CURRENT_DIRECTORY_NAME = 'MelodyLauncherRecreation';
const MIGRATED_ENTRIES = Object.freeze(['accounts.json', 'settings.json']);
// A store counts as established once any of these exists. Writing the primary
// file or a backup on first prepare is enough to mark the new folder as used.
const ESTABLISHED_MARKERS = Object.freeze([
  'accounts.json', 'accounts.json.bak', 'settings.json', 'settings.json.bak'
]);

async function pathExists(fileSystem, target) {
  try {
    await fileSystem.stat(target);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function copyOne(fileSystem, entry, from, to, report) {
  const source = path.join(from, entry);
  if (!await pathExists(fileSystem, source)) return;
  const destination = path.join(to, entry);
  if (await pathExists(fileSystem, destination)) {
    report.skipped.push(entry);
    return;
  }
  // COPYFILE_EXCL refuses to overwrite a file written while migrating.
  await fileSystem.copyFile(source, destination, constants.COPYFILE_EXCL);
  report.copied.push(entry);
}

async function migrateUserData({ from, to, fileSystem = fs } = {}) {
  const report = { migrated: false, copied: [], skipped: [], reason: null };
  if (!from || !to) {
    report.reason = 'missing-path';
    return report;
  }
  if (path.resolve(from) === path.resolve(to)) {
    report.reason = 'same-path';
    return report;
  }
  try {
    if (!await pathExists(fileSystem, from)) {
      report.reason = 'no-legacy-directory';
      return report;
    }
    for (const marker of ESTABLISHED_MARKERS) {
      if (await pathExists(fileSystem, path.join(to, marker))) {
        report.reason = 'target-already-used';
        return report;
      }
    }
    await fileSystem.mkdir(to, { recursive: true });
    for (const entry of MIGRATED_ENTRIES) {
      await copyOne(fileSystem, entry, from, to, report);
    }
    report.migrated = report.copied.length > 0;
    return report;
  } catch (error) {
    // Migration is a convenience. A failure must not block startup; the
    // launcher then runs on the empty folder exactly as without migration.
    report.copied = [];
    report.reason = error.code ?? error.message;
    return report;
  }
}

async function migrateLegacyUserData({ app, fileSystem = fs } = {}) {
  const current = app.getPath('userData');
  if (path.basename(current) !== CURRENT_DIRECTORY_NAME) {
    return { migrated: false, copied: [], skipped: [], reason: 'unexpected-directory' };
  }
  return migrateUserData({
    from: path.join(path.dirname(current), LEGACY_DIRECTORY_NAME),
    to: current,
    fileSystem
  });
}

module.exports = {
  migrateUserData, migrateLegacyUserData, LEGACY_DIRECTORY_NAME, CURRENT_DIRECTORY_NAME,
  MIGRATED_ENTRIES, ESTABLISHED_MARKERS
};
