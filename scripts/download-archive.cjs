'use strict';

const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { createHash } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { crc32 } = require('node:zlib');
const path = require('node:path');

const LOCAL_HEADER_SIZE = 30;
const DIRECTORY_HEADER_SIZE = 46;
const END_RECORD_SIZE = 22;

function archiveLayout(name, size) {
  const filename = Buffer.from(name, 'utf8');
  const dataOffset = LOCAL_HEADER_SIZE + filename.length;
  const directorySize = DIRECTORY_HEADER_SIZE + filename.length;
  const directoryOffset = dataOffset + size;
  const archiveSize = directoryOffset + directorySize + END_RECORD_SIZE;
  if (!/^[\w.-]+$/.test(name) || filename.length > 0xffff
    || !Number.isInteger(size) || size <= 0 || archiveSize >= 0xffffffff) {
    throw new Error(`Invalid launcher ZIP entry: ${name}`);
  }
  return { filename, dataOffset, directoryOffset, directorySize, archiveSize };
}

function archiveRecords(layout, size, checksum, executable) {
  // ZIP method 0 stores the Electron installer bytes as-is. A fixed DOS date
  // keeps archive bytes independent of the runner's filesystem and timezone.
  const local = Buffer.alloc(layout.dataOffset);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(0x0021, 12);
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(size, 18);
  local.writeUInt32LE(size, 22);
  local.writeUInt16LE(layout.filename.length, 26);
  layout.filename.copy(local, LOCAL_HEADER_SIZE);

  const directory = Buffer.alloc(layout.directorySize + END_RECORD_SIZE);
  directory.writeUInt32LE(0x02014b50, 0);
  directory.writeUInt16LE(0x0314, 4); // ZIP 2.0 with Unix file attributes.
  local.copy(directory, 6, 4, LOCAL_HEADER_SIZE);
  directory.writeUInt32LE((executable ? 0o100755 : 0o100644) * 0x10000, 38);
  layout.filename.copy(directory, DIRECTORY_HEADER_SIZE);

  const end = directory.subarray(layout.directorySize);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(layout.directorySize, 12);
  end.writeUInt32LE(layout.directoryOffset, 16);
  return { local, directory };
}

async function createDownloadArchive(source, archive, { executable = false } = {}) {
  const { size } = await fs.stat(source);
  const layout = archiveLayout(path.basename(source), size);
  let checksum = 0;
  for await (const chunk of createReadStream(source)) checksum = crc32(chunk, checksum);
  const { local, directory } = archiveRecords(layout, size, checksum, executable);
  const output = await fs.open(archive, 'wx');
  try {
    await pipeline((async function* () {
      yield local;
      yield* createReadStream(source);
      yield directory;
    })(), output.createWriteStream());
  } catch (error) {
    await output.close().catch(() => {});
    await fs.rm(archive, { force: true });
    throw error;
  }
}

async function verifyDownloadArchive(archive, { name, size, sha256, executable = false }) {
  const layout = archiveLayout(name, size);
  const file = await fs.open(archive, 'r');
  const invalid = () => new Error(`Download ZIP does not match its launcher: ${path.basename(archive)}`);
  try {
    if ((await file.stat()).size !== layout.archiveSize) throw invalid();
    const hash = createHash('sha256');
    let checksum = 0;
    for await (const chunk of file.createReadStream({
      start: layout.dataOffset, end: layout.directoryOffset - 1, autoClose: false
    })) {
      hash.update(chunk);
      checksum = crc32(chunk, checksum);
    }
    if (hash.digest('hex') !== sha256) throw invalid();
    const { local, directory } = archiveRecords(layout, size, checksum, executable);
    for (const [position, expected] of [[0, local], [layout.directoryOffset, directory]]) {
      const { bytesRead, buffer } = await file.read({ buffer: Buffer.alloc(expected.length), position });
      if (bytesRead !== expected.length || !buffer.equals(expected)) throw invalid();
    }
  } finally {
    await file.close();
  }
}

module.exports = { createDownloadArchive, verifyDownloadArchive };
