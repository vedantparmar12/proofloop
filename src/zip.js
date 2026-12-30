import { deflateRawSync, inflateRawSync, crc32 } from 'node:zlib';

// Minimal ZIP reader/writer for Overleaf project exports, so no extra
// dependency is needed. Untrusted archives are bounded and path-checked.

export const ZIP_LIMITS = { maxEntries: 500, maxTotalBytes: 50 * 1024 * 1024, maxEntryBytes: 20 * 1024 * 1024 };

/** Returns a Map of safe relative path -> Buffer. Directories are skipped. */
export function readZip(buffer, limits = ZIP_LIMITS) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new Error('This is not a ZIP file');
  const eocd = findEndOfCentralDirectory(buffer);
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const directorySize = buffer.readUInt32LE(eocd + 12);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || directoryOffset === 0xffffffff) throw new Error('ZIP64 archives are not supported');
  if (entryCount > limits.maxEntries) throw new Error(`The ZIP has more than ${limits.maxEntries} files`);
  if (directoryOffset + directorySize > buffer.length) throw new Error('The ZIP file is truncated');

  const files = new Map();
  let total = 0;
  let pointer = directoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (buffer.readUInt32LE(pointer) !== 0x02014b50) throw new Error('The ZIP directory is damaged');
    const flags = buffer.readUInt16LE(pointer + 8);
    const method = buffer.readUInt16LE(pointer + 10);
    const compressedSize = buffer.readUInt32LE(pointer + 20);
    const size = buffer.readUInt32LE(pointer + 24);
    const nameLength = buffer.readUInt16LE(pointer + 28);
    const extraLength = buffer.readUInt16LE(pointer + 30);
    const commentLength = buffer.readUInt16LE(pointer + 32);
    const externalAttributes = buffer.readUInt32LE(pointer + 38);
    const localOffset = buffer.readUInt32LE(pointer + 42);
    const rawName = buffer.subarray(pointer + 46, pointer + 46 + nameLength).toString('utf8');
    pointer += 46 + nameLength + extraLength + commentLength;

    if (rawName.endsWith('/')) continue;
    if (flags & 0x1) throw new Error('Password-protected ZIP files are not supported');
    const unixMode = externalAttributes >>> 16;
    if ((unixMode & 0o170000) === 0o120000) throw new Error(`The ZIP contains a symbolic link: ${rawName}`);
    const name = safeRelativePath(rawName);
    if (size > limits.maxEntryBytes) throw new Error(`${name} is too large`);
    total += size;
    if (total > limits.maxTotalBytes) throw new Error('The ZIP is too large once unpacked');

    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('The ZIP file is damaged');
    const localName = buffer.readUInt16LE(localOffset + 26);
    const localExtra = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localName + localExtra;
    const data = buffer.subarray(dataStart, dataStart + compressedSize);
    let content;
    if (method === 0) content = Buffer.from(data);
    else if (method === 8) content = inflateRawSync(data, { maxOutputLength: limits.maxEntryBytes });
    else throw new Error(`Unsupported compression in ${name}`);
    if (content.length !== size) throw new Error(`${name} did not unpack cleanly`);
    if (files.has(name)) throw new Error(`The ZIP lists ${name} twice`);
    files.set(name, content);
  }
  return stripSharedFolder(files);
}

/** Builds a deflated ZIP from a Map or object of path -> Buffer|string. */
export function writeZip(entries) {
  const list = entries instanceof Map ? [...entries] : Object.entries(entries);
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [rawName, value] of list) {
    const name = Buffer.from(safeRelativePath(rawName), 'utf8');
    const content = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
    const compressed = deflateRawSync(content);
    const checksum = crc32(content) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(8, 10);
    header.writeUInt32LE(checksum, 16);
    header.writeUInt32LE(compressed.length, 20);
    header.writeUInt32LE(content.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);
    offset += local.length + name.length + compressed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(list.length, 8);
  end.writeUInt16LE(list.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

export function safeRelativePath(value) {
  const normalized = String(value).replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized) || normalized.includes('\0')) {
    throw new Error(`Unsafe path in ZIP: ${value}`);
  }
  const parts = normalized.split('/').filter((part) => part && part !== '.');
  if (!parts.length || parts.some((part) => part === '..')) throw new Error(`Unsafe path in ZIP: ${value}`);
  return parts.join('/');
}

function findEndOfCentralDirectory(buffer) {
  const stop = Math.max(0, buffer.length - 22 - 0xffff);
  for (let index = buffer.length - 22; index >= stop; index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) return index;
  }
  throw new Error('This is not a ZIP file');
}

// Some exports wrap everything in one folder; Overleaf's usually do not.
function stripSharedFolder(files) {
  const names = [...files.keys()].filter((name) => !name.startsWith('__MACOSX/'));
  const clean = new Map(names.map((name) => [name, files.get(name)]));
  const first = names[0]?.split('/')[0];
  if (!first || !names.every((name) => name.includes('/') && name.split('/')[0] === first)) return clean;
  return new Map(names.map((name) => [name.slice(first.length + 1), clean.get(name)]));
}
