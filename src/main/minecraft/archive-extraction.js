const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const { safePath } = require('./installation-files');

const inflateRaw = promisify(zlib.inflateRaw);
const { Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const TAR_GZ_LIMITS = Object.freeze({
  maxArchiveBytes: 512 * 1024 * 1024,
  maxExpandedBytes: 2 * 1024 * 1024 * 1024,
  maxEntries: 50000
});

async function readBoundedGunzip(archivePath, limits = TAR_GZ_LIMITS) {
  const bounds = { ...TAR_GZ_LIMITS, ...limits };
  const stat = await fs.stat(archivePath);
  if (!stat.isFile() || stat.size > bounds.maxArchiveBytes) throw new Error('压缩包过大，无法安全解压');
  const chunks = [];
  let expanded = 0;
  const input = fsSync.createReadStream(archivePath);
  const gunzip = zlib.createGunzip();
  try {
    await pipeline(input, gunzip, new Writable({
      write(chunk, _encoding, callback) {
        expanded += chunk.length;
        if (expanded > bounds.maxExpandedBytes) {
          callback(new Error('压缩包解压后的总大小过大'));
          return;
        }
        chunks.push(chunk);
        callback();
      }
    }));
  } catch (error) {
    throw error;
  }
  return { tar: Buffer.concat(chunks, expanded), bounds };
}

function normalizeZipPath(entryName) {
  const normalized = String(entryName).replaceAll('\\', '/').replace(/^\/+/, '');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.some((segment) => segment === '..') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error('原生库中包含不安全的文件路径');
  }
  return segments;
}

async function extractNativeArchive(archivePath, destination, excludes = [], limits = {}) {
  const maxArchiveBytes = limits.maxArchiveBytes ?? 512 * 1024 * 1024;
  const maxEntries = limits.maxEntries ?? 20000;
  const maxEntryBytes = limits.maxEntryBytes ?? 128 * 1024 * 1024;
  const maxTotalBytes = limits.maxTotalBytes ?? 2 * 1024 * 1024 * 1024;
  const archiveStat = await fs.stat(archivePath);
  if (archiveStat.size > maxArchiveBytes) {
    throw new Error('压缩包过大，无法安全解压');
  }
  const archive = await fs.readFile(archivePath);
  if (archive.length > maxArchiveBytes) throw new Error('压缩包过大，无法安全解压');
  const minimumOffset = Math.max(0, archive.length - 65557);
  let endOffset = -1;
  for (let offset = archive.length - 22; offset >= minimumOffset; offset -= 1) {
    if (archive.readUInt32LE(offset) === 0x06054b50) {
      endOffset = offset;
      break;
    }
  }
  if (endOffset < 0) throw new Error(`原生库压缩包无效：${path.basename(archivePath)}`);

  const entryCount = archive.readUInt16LE(endOffset + 10);
  if (entryCount > maxEntries) throw new Error('压缩包包含过多文件');
  let centralOffset = archive.readUInt32LE(endOffset + 16);
  let totalExpandedBytes = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (archive.readUInt32LE(centralOffset) !== 0x02014b50) {
      throw new Error(`原生库目录损坏：${path.basename(archivePath)}`);
    }
    const method = archive.readUInt16LE(centralOffset + 10);
    const compressedSize = archive.readUInt32LE(centralOffset + 20);
    const uncompressedSize = archive.readUInt32LE(centralOffset + 24);
    const nameLength = archive.readUInt16LE(centralOffset + 28);
    const extraLength = archive.readUInt16LE(centralOffset + 30);
    const commentLength = archive.readUInt16LE(centralOffset + 32);
    const localOffset = archive.readUInt32LE(centralOffset + 42);
    const entryName = archive.subarray(
      centralOffset + 46,
      centralOffset + 46 + nameLength
    ).toString('utf8');
    centralOffset += 46 + nameLength + extraLength + commentLength;

    const slashName = entryName.replaceAll('\\', '/');
    if (slashName.endsWith('/') || excludes.some((prefix) => slashName.startsWith(prefix))) continue;
    if (uncompressedSize > maxEntryBytes) throw new Error('压缩包中的单个文件过大');
    totalExpandedBytes += uncompressedSize;
    if (totalExpandedBytes > maxTotalBytes) throw new Error('压缩包解压后的总大小过大');
    const segments = normalizeZipPath(slashName);
    if (segments.length === 0) continue;
    if (archive.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`原生库文件头损坏：${path.basename(archivePath)}`);
    }
    const localNameLength = archive.readUInt16LE(localOffset + 26);
    const localExtraLength = archive.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = archive.subarray(dataOffset, dataOffset + compressedSize);
    let content;
    if (method === 0) content = compressed;
    else if (method === 8) {
      const remainingBytes = maxTotalBytes - (totalExpandedBytes - uncompressedSize);
      content = await inflateRaw(compressed, {
        maxOutputLength: Math.min(maxEntryBytes, remainingBytes)
      });
    }
    else throw new Error(`原生库使用了不支持的压缩格式：${method}`);
    if (content.length !== uncompressedSize) throw new Error('压缩包文件大小信息无效');

    const destinationPath = safePath(destination, ...segments);
    await fs.mkdir(path.dirname(destinationPath), { recursive: true });
    await fs.writeFile(destinationPath, content);
  }
}

function tarText(header, offset, length) {
  return header.subarray(offset, offset + length).toString('utf8').split('\0', 1)[0];
}

function tarOctal(header, offset, length) {
  const value = tarText(header, offset, length).trim();
  if (value && !/^[0-7]+$/.test(value)) throw new Error('TAR 归档数值字段无效');
  const number = value ? parseInt(value, 8) : 0;
  if (!Number.isSafeInteger(number)) throw new Error('TAR 归档数值过大');
  return number;
}

function tarPaxAttributes(content) {
  const attributes = Object.create(null);
  let offset = 0;
  while (offset < content.length) {
    const separator = content.indexOf(32, offset);
    const lengthText = content.subarray(offset, separator).toString('ascii');
    const length = Number(lengthText);
    if (separator < offset || !/^\d+$/.test(lengthText)
      || !Number.isSafeInteger(length) || length <= separator - offset + 2
      || offset + length > content.length || content[offset + length - 1] !== 10) {
      throw new Error('TAR PAX 扩展记录无效');
    }
    const record = content.subarray(separator + 1, offset + length - 1).toString('utf8');
    const equals = record.indexOf('=');
    if (equals < 1) throw new Error('TAR PAX 扩展记录无效');
    attributes[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return attributes;
}

async function assertArchivePathSafe(root, target) {
  let current = path.resolve(root);
  for (const segment of path.relative(current, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      if ((await fs.lstat(current)).isSymbolicLink()) {
        throw new Error('TAR 归档路径不能穿过符号链接');
      }
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
  }
}

async function extractTarGz(archivePath, destination, limits = {}) {
  const { tar, bounds } = await readBoundedGunzip(archivePath, limits);
  const links = [];
  const directories = [];
  let globalAttributes = {};
  let nextAttributes = {};
  let offset = 0;
  let entries = 0;
  while (offset < tar.length) {
    if (offset + 512 > tar.length) throw new Error('TAR 归档文件头不完整');
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    entries += 1;
    if (entries > bounds.maxEntries) throw new Error('压缩包包含过多文件');
    const checksum = header.reduce((sum, byte, index) => (
      sum + (index >= 148 && index < 156 ? 32 : byte)
    ), 0);
    if (checksum !== tarOctal(header, 148, 8)) throw new Error('TAR 归档文件头校验失败');
    const type = String.fromCharCode(header[156] || 48);
    const attributes = { ...globalAttributes, ...nextAttributes };
    let size = tarOctal(header, 124, 12);
    if (!['x', 'g', 'L', 'K'].includes(type) && attributes.size !== undefined) {
      if (!/^\d+$/.test(attributes.size)) throw new Error('TAR PAX 文件大小无效');
      size = Number(attributes.size);
    }
    offset += 512;
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > tar.length) {
      throw new Error('TAR 归档文件内容不完整');
    }
    const content = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (type === 'x' || type === 'g') {
      const pax = tarPaxAttributes(content);
      if (type === 'g') globalAttributes = { ...globalAttributes, ...pax };
      else nextAttributes = { ...nextAttributes, ...pax };
      continue;
    }
    if (type === 'L' || type === 'K') {
      nextAttributes[type === 'L' ? 'path' : 'linkpath'] = tarText(content, 0, content.length);
      continue;
    }
    nextAttributes = {};
    const prefix = tarText(header, 257, 6) === 'ustar' ? tarText(header, 345, 155) : '';
    const name = attributes.path ?? [prefix, tarText(header, 0, 100)].filter(Boolean).join('/');
    if (!name || path.posix.isAbsolute(name) || path.win32.isAbsolute(name)) {
      throw new Error('TAR 归档文件路径无效');
    }
    const destinationPath = safePath(destination, ...normalizeZipPath(name));
    await assertArchivePathSafe(destination, destinationPath);
    const mode = tarOctal(header, 100, 8) & 0o777;
    if (type === '5') {
      await fs.mkdir(destinationPath, { recursive: true });
      directories.push({ destinationPath, mode });
    } else if (type === '0') {
      await fs.mkdir(path.dirname(destinationPath), { recursive: true });
      await fs.writeFile(destinationPath, content, { mode });
      await fs.chmod(destinationPath, mode);
    } else if (type === '1' || type === '2') {
      const linkName = attributes.linkpath ?? tarText(header, 157, 100);
      if (!linkName || path.posix.isAbsolute(linkName) || path.win32.isAbsolute(linkName)) {
        throw new Error('TAR 归档链接路径无效');
      }
      const target = type === '2'
        ? safePath(destination, path.dirname(destinationPath), linkName)
        : safePath(destination, linkName);
      links.push({ destinationPath, linkName, target, type });
    } else {
      throw new Error(`TAR 归档包含不支持的文件类型：${type}`);
    }
  }
  // Create links after file writes so archive symlinks cannot redirect extraction.
  for (const { destinationPath, linkName, target, type } of links) {
    await assertArchivePathSafe(destination, destinationPath);
    await assertArchivePathSafe(destination, target);
    await fs.mkdir(path.dirname(destinationPath), { recursive: true });
    if (type === '2') await fs.symlink(linkName, destinationPath);
    else await fs.link(target, destinationPath);
  }
  for (const { destinationPath, mode } of directories.reverse()) {
    await fs.chmod(destinationPath, mode);
  }
}

async function extractArchive(archivePath, destination, excludes = []) {
  const lower = archivePath.toLowerCase();
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    return extractTarGz(archivePath, destination);
  }
  return extractNativeArchive(archivePath, destination, excludes);
}

module.exports = { extractArchive, extractNativeArchive, extractTarGz };
