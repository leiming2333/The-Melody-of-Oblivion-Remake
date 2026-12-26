const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { redactSensitiveText } = require('../shared/redaction');

function redactError(message) {
  return redactSensitiveText(String(message ?? '').slice(0, 8000));
}

class ErrorLog {
  constructor(directory) {
    this.filePath = path.join(directory, 'logs', 'errors-latest.json');
    this.entries = [];
    this.queue = Promise.resolve();
  }

  record(message) {
    this.entries.push({ at: new Date().toISOString(), message: redactError(message) });
    this.entries = this.entries.slice(-50);
    const report = JSON.stringify(this.entries, null, 2);
    this.queue = this.queue.then(async () => {
      const directory = path.dirname(this.filePath);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      await fs.chmod(directory, 0o700).catch(() => {});
      const temporary = `${this.filePath}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, report, { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, this.filePath);
        await fs.chmod(this.filePath, 0o600).catch(() => {});
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => {});
      }
    }).catch(() => {});
    return this.queue;
  }
}

module.exports = { ErrorLog, redactError };
