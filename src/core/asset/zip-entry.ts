import { crc32, inflateRawSync } from "node:zlib";

const END_SIZE = 22;
const CENTRAL_SIZE = 46;
const LOCAL_SIZE = 30;

/** Reads a named entry from a byte-addressable ordinary ZIP without extracting any paths. */
export async function readZipEntry(
  name: string, fileSize: number, read: (offset: number, length: number) => Promise<Buffer>,
): Promise<Buffer | undefined> {
  // An APK entry has a local header before its central directory. Exclude that prefix
  // even for small splits whose entire size would otherwise fit in the EOCD window.
  const tailSize = Math.min(Math.max(END_SIZE, fileSize - LOCAL_SIZE), END_SIZE + 0xffff);
  const tail = await read(fileSize - tailSize, tailSize);
  let end = tail.length - END_SIZE;
  for (; end >= 0; end--) {
    if (tail.readUInt32LE(end) === 0x06054b50 && end + END_SIZE + tail.readUInt16LE(end + 20) === tail.length) break;
  }
  if (end < 0) throw new Error("APK is missing the ZIP end record.");

  const entries = tail.readUInt16LE(end + 10);
  const centralSize = tail.readUInt32LE(end + 12);
  const centralOffset = tail.readUInt32LE(end + 16);
  if (tail.readUInt32LE(end + 4) !== 0 || tail.readUInt16LE(end + 8) !== entries ||
      entries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new Error("Multi-disk and ZIP64 archives are not supported.");
  }
  if (centralOffset + centralSize > fileSize - tailSize + end || entries * CENTRAL_SIZE > centralSize) {
    throw new Error("Invalid ZIP central directory range.");
  }
  if (!entries) return undefined;
  const central = await read(centralOffset, centralSize);
  const target = Buffer.from(name, "utf8");
  let pos = 0;
  for (let index = 0; index < entries; index++) {
    if (pos + CENTRAL_SIZE > central.length || central.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error("Invalid ZIP central directory entry.");
    }
    const nameLength = central.readUInt16LE(pos + 28);
    const next = pos + CENTRAL_SIZE + nameLength + central.readUInt16LE(pos + 30) + central.readUInt16LE(pos + 32);
    if (next > central.length) throw new Error("Truncated ZIP central directory entry.");
    if (!central.subarray(pos + CENTRAL_SIZE, pos + CENTRAL_SIZE + nameLength).equals(target)) {
      pos = next;
      continue;
    }

    const method = central.readUInt16LE(pos + 10);
    const digest = central.readUInt32LE(pos + 16);
    const compressedSize = central.readUInt32LE(pos + 20);
    const size = central.readUInt32LE(pos + 24);
    const localOffset = central.readUInt32LE(pos + 42);
    if (central.readUInt16LE(pos + 8) & 1 || central.readUInt16LE(pos + 34) !== 0 ||
        (method !== 0 && method !== 8) || size === 0xffffffff || localOffset + LOCAL_SIZE > centralOffset) {
      throw new Error("Unsupported or invalid ZIP asset entry.");
    }
    const header = await read(localOffset, LOCAL_SIZE);
    if (header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(8) !== method) {
      throw new Error("Invalid ZIP local header.");
    }
    const offset = localOffset + LOCAL_SIZE + header.readUInt16LE(26) + header.readUInt16LE(28);
    if (offset + compressedSize > centralOffset) throw new Error("ZIP asset data is outside the local file range.");
    const compressed = compressedSize ? await read(offset, compressedSize) : Buffer.alloc(0);
    const content = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: Math.max(1, size) });
    if (content.length !== size || crc32(content) !== digest) throw new Error("ZIP asset length or CRC does not match.");
    return content;
  }
  return undefined;
}
