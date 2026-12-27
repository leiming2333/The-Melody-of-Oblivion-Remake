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
// The target folder counts as fully used once all of these exist: both stores
// are present with their backups. Anything less is a migration that still has
// something to copy, so these markers decide only whether the folder is done.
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

// Both markers of one store (primary file and its backup) exist.
async function storeEstablished(fileSystem, directory, entry) {
  for (const marker of [entry, `${entry}.bak`]) {
    if (!await pathExists(fileSystem, path.join(directory, marker))) return false;
  }
  return true;
}

// Copies one store and reports what happened. Each store is decided on its own:
// it is finished only when its own primary file and backup exist. A copy that
// stops after accounts.json (say EBUSY) must still bring settings.json over on
// the next start, because the 2.7.0 folder rename gives exactly one chance to
// carry the user's data across.
async function copyOne(fileSystem, entry, from, to, report) {
  if (await storeEstablished(fileSystem, to, entry)) {
    report.skipped.push(entry);
    return;
  }
  const source = path.join(from, entry);
  if (!await pathExists(fileSystem, source)) return;
  const destination = path.join(to, entry);
  if (await pathExists(fileSystem, destination)) {
    // Written by the new version, so the choice recorded there (a re-login, a
    // changed setting) wins over the stale legacy value.
    report.skipped.push(entry);
    return;
  }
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
    // Only a folder that already holds every store in full is left alone. A
    // folder with one store is a partial migration that must be finished.
    let established = true;
    for (const marker of ESTABLISHED_MARKERS) {
      if (!await pathExists(fileSystem, path.join(to, marker))) {
        established = false;
        break;
      }
    }
    if (established) {
      report.reason = 'target-already-used';
      return report;
    }
    await fileSystem.mkdir(to, { recursive: true });
    for (const entry of MIGRATED_ENTRIES) {
      await copyOne(fileSystem, entry, from, to, report);
    }
    report.migrated = report.copied.length > 0;
    // Leftover stores the legacy folder never had mean there was nothing to
    // carry over; a copied or already-present store is a normal result.
    if (report.copied.length === 0 && report.skipped.length === 0) report.reason = 'no-legacy-store';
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
