async function prepareStore(store) {
  return store.storage.runExclusive(async () => {
    const state = await store.read();
    const primary = await store.storage.snapshot(store.filePath);
    if (primary.missing) await store.write(state);
    else if ((await store.storage.snapshot(store.storage.backupPath)).missing) {
      await store.storage.atomicWrite(store.storage.backupPath, primary.bytes, primary.mode);
    }
    if (typeof store.storage.pruneQuarantine === 'function') {
      try {
        await store.storage.pruneQuarantine();
      } catch {
        // Quarantine cleanup is best-effort and must never block preparation.
      }
    }
    return state;
  });
}

module.exports = { prepareStore };
