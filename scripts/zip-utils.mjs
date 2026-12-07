import * as zlib from "node:zlib";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date("2026-11-27T00:00:00Z")) {
  const year = Math.max(1980, date.getUTCFullYear());
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Builds a deterministic standard ZIP archive (DEFLATE method 8, UTF-8 filenames) in memory.
 * @param {Array<{ name: string, data: Buffer }>} entries
 * @returns {Buffer}
 */
export function buildZipBuffer(entries, options = {}) {
  const deflateLevel = options.level ?? 9;
  const forceStore = options.forceStore === true;
  const { dosTime, dosDate } = dosDateTime();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanName = entry.name.replace(/\\/g, "/").replace(/^\/+/, "");
    const nameBuf = Buffer.from(cleanName, "utf8");
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const checksum = crc32(rawData);

    const deflated = forceStore ? null : zlib.deflateRawSync(rawData, { level: deflateLevel });
    const useDeflate = !forceStore && deflated.length < rawData.length;
    const method = useDeflate ? 8 : 0;
    const compressedData = useDeflate ? deflated : rawData;

    const flags = 0x0800;
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6); localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10); localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14); localHeader.writeUInt32LE(compressedData.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22); localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, compressedData);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); centralHeader.writeUInt16LE(0x0314, 4);
    centralHeader.writeUInt16LE(20, 6); centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10); centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14); centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressedData.length, 20); centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28); centralHeader.writeUint32LE?.(0, 30);
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressedData.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10); eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

/**
 * Unzips a ZIP/VSIX buffer strictly in memory and verifies CRC-32 checksums.
 * @param {Buffer} zipBuffer
 * @returns {Map<string, Buffer>}
 */
export function readZipEntriesInMemory(zipBuffer) {
  let eocdOffset = -1;
  const minEocdOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minEocdOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive: End of Central Directory signature not found.");
  }

  const diskEntries = zipBuffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  const commentLenEocd = zipBuffer.readUInt16LE(eocdOffset + 20);

  if (diskEntries !== totalEntries) {
    throw new Error("Invalid ZIP archive: multi-disk entry count mismatch.");
  }
  if (eocdOffset + 22 + commentLenEocd !== zipBuffer.length) {
    throw new Error("Invalid ZIP archive: unexpected trailing bytes after End of Central Directory.");
  }
  if (centralDirOffset + centralDirSize !== eocdOffset) {
    throw new Error("Invalid ZIP archive: Central Directory bounds do not match End of Central Directory.");
  }

  const extracted = new Map();
  const seenCaseInsensitive = new Set();
  let cursor = centralDirOffset;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > eocdOffset || zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid Central Directory header signature at offset ${cursor}.`);
    }
    const method = zipBuffer.readUInt16LE(cursor + 10);
    const expectedCrc = zipBuffer.readUInt32LE(cursor + 16);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const name = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    const lowerName = name.toLowerCase();
    if (extracted.has(name) || seenCaseInsensitive.has(lowerName)) {
      throw new Error(`Duplicate ZIP entry '${name}'.`);
    }
    seenCaseInsensitive.add(lowerName);

    if (localHeaderOffset + 30 > centralDirOffset || zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid Local File header for entry '${name}'.`);
    }
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const localName = zipBuffer.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + localNameLen).toString("utf8");
    if (localName !== name) {
      throw new Error(`Local header filename '${localName}' does not match Central Directory entry '${name}'.`);
    }
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compressedSize > centralDirOffset) {
      throw new Error(`Compressed data slice out of bounds for '${name}'.`);
    }
    const compressedSlice = zipBuffer.subarray(dataStart, dataStart + compressedSize);

    let data;
    if (method === 0) {
      data = Buffer.from(compressedSlice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(compressedSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for '${name}'.`);
    }

    if (data.length !== uncompressedSize) {
      throw new Error(
        `Uncompressed size mismatch for '${name}': expected ${uncompressedSize}, got ${data.length}.`
      );
    }
    const actualCrc = crc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(`CRC-32 mismatch for '${name}'.`);
    }

    extracted.set(name, data);
  }

  if (cursor !== eocdOffset) {
    throw new Error("Invalid ZIP archive: unread Central Directory records remain before End of Central Directory.");
  }

  return extracted;
}

/**
 * Verifies two ZIP/VSIX buffers decode via the hardened reader to the exact same entry names and uncompressed bytes.
 * Tolerates cross-platform zlib DEFLATE bitstream differences (for example macOS vs Linux zlib) while rejecting
 * changed, missing, extra, duplicate, or hidden Central Directory entries.
 * @param {Buffer} zipBufferA
 * @param {Buffer} zipBufferB
 */
export function assertZipEntryParity(zipBufferA, zipBufferB) {
  const entriesA = readZipEntriesInMemory(zipBufferA);
  const entriesB = readZipEntriesInMemory(zipBufferB);

  for (const name of entriesA.keys()) {
    if (!entriesB.has(name)) {
      throw new Error(`ZIP parity mismatch: second archive is missing entry '${name}'.`);
    }
  }
  for (const name of entriesB.keys()) {
    if (!entriesA.has(name)) {
      throw new Error(`ZIP parity mismatch: second archive contains unexpected extra entry '${name}'.`);
    }
  }
  for (const [name, bufA] of entriesA.entries()) {
    const bufB = entriesB.get(name);
    if (Buffer.compare(bufA, bufB) !== 0) {
      throw new Error(`ZIP parity mismatch: entry '${name}' contents differ.`);
    }
  }
}
