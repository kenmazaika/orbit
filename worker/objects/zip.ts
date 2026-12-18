// Streaming ZIP writer (ARCHITECTURE.md D20, §2.6).
//
// A folder is streamed as a ZIP built entirely in the Worker: local headers,
// entry data and the central directory are produced in one pass, one entry
// resident at a time. Already-compressed kinds are STOREd (method 0); text
// kinds use deflate-raw (method 8) and fall back to STORE when compression
// does not shrink them. Entry names come from sanitized row titles, so no
// caller-controlled path ever reaches the archive.

export type ZipInputEntry = {
  name: string;
  directory?: boolean;
  bytes?: Uint8Array;
  compressible?: boolean;
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const encoder = new TextEncoder();

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(date.getUTCFullYear(), 1980);
  const time = ((date.getUTCHours() & 0x1f) << 11)
    | ((date.getUTCMinutes() & 0x3f) << 5)
    | ((Math.floor(date.getUTCSeconds() / 2)) & 0x1f);
  const day = (((year - 1980) & 0x7f) << 9)
    | (((date.getUTCMonth() + 1) & 0x0f) << 5)
    | (date.getUTCDate() & 0x1f);
  return { time, date: day };
}

export function sanitizeZipEntryName(raw: string): string {
  // Belt-and-braces: rows already hold sanitized titles, but a ZIP entry must
  // never carry a traversal segment, an absolute path or a control character.
  const cleaned = String(raw || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => seg.replace(/[\u0000-\u001f\u007f]/g, '').trim())
    .filter(Boolean)
    .join('/');
  return cleaned || 'file';
}

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array | null> {
  try {
    const cs: any = new CompressionStream('deflate-raw');
    const stream = new Blob([bytes as any]).stream().pipeThrough(cs as any);
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

type PreparedEntry = {
  nameBytes: Uint8Array;
  method: number;
  crc: number;
  uncompressedSize: number;
  compressed: Uint8Array;
  directory: boolean;
  offset: number;
};

async function prepareEntry(entry: ZipInputEntry, offset: number): Promise<PreparedEntry> {
  const rawName = sanitizeZipEntryName(entry.name);
  const isDir = Boolean(entry.directory) || rawName.endsWith('/');
  const cleanName = isDir ? (rawName.endsWith('/') ? rawName : `${rawName}/`) : rawName;
  const nameBytes = encoder.encode(cleanName);
  if (isDir) {
    return {
      nameBytes, method: 0, crc: 0, uncompressedSize: 0,
      compressed: new Uint8Array(0), directory: true, offset,
    };
  }
  const bytes = entry.bytes || new Uint8Array(0);
  const crc = crc32(bytes);
  let method = 0;
  let compressed = bytes;
  if (entry.compressible && bytes.length > 0) {
    const deflated = await deflateRaw(bytes);
    if (deflated && deflated.length < bytes.length) {
      method = 8;
      compressed = deflated;
    }
  }
  return {
    nameBytes, method, crc, uncompressedSize: bytes.length,
    compressed, directory: false, offset,
  };
}

function localHeader(entry: PreparedEntry, dt: { time: number; date: number }): Uint8Array {
  const header = new Uint8Array(30 + entry.nameBytes.length);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 0x0800, true); // UTF-8 names
  view.setUint16(8, entry.method, true);
  view.setUint16(10, dt.time, true);
  view.setUint16(12, dt.date, true);
  view.setUint32(14, entry.crc, true);
  view.setUint32(18, entry.compressed.length, true);
  view.setUint32(22, entry.uncompressedSize, true);
  view.setUint16(26, entry.nameBytes.length, true);
  view.setUint16(28, 0, true);
  header.set(entry.nameBytes, 30);
  return header;
}

function centralHeader(entry: PreparedEntry, dt: { time: number; date: number }): Uint8Array {
  const header = new Uint8Array(46 + entry.nameBytes.length);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 20, true);
  view.setUint16(8, 0x0800, true);
  view.setUint16(10, entry.method, true);
  view.setUint16(12, dt.time, true);
  view.setUint16(14, dt.date, true);
  view.setUint32(16, entry.crc, true);
  view.setUint32(20, entry.compressed.length, true);
  view.setUint32(24, entry.uncompressedSize, true);
  view.setUint16(28, entry.nameBytes.length, true);
  view.setUint16(30, 0, true);
  view.setUint16(32, 0, true);
  view.setUint16(34, 0, true);
  view.setUint16(36, 0, true);
  view.setUint32(38, entry.directory ? 0x10 : 0, true);
  view.setUint32(42, entry.offset, true);
  header.set(entry.nameBytes, 46);
  return header;
}

function endOfCentralDirectory(entryCount: number, cdSize: number, cdOffset: number): Uint8Array {
  const eocd = new Uint8Array(22);
  const view = new DataView(eocd.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(4, 0, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, entryCount, true);
  view.setUint16(10, entryCount, true);
  view.setUint32(12, cdSize, true);
  view.setUint32(16, cdOffset, true);
  view.setUint16(20, 0, true);
  return eocd;
}

/**
 * Build a streaming ZIP body. Total entry count must already be within the
 * cap (the API counts before calling this), so offsets stay 32-bit safe.
 */
export function zipStream(entries: ZipInputEntry[], options: { now?: Date } = {}): ReadableStream<Uint8Array> {
  const dt = dosDateTime(options.now || new Date());
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        let offset = 0;
        const prepared: PreparedEntry[] = [];
        for (const entry of entries) {
          const p = await prepareEntry(entry, offset);
          const local = localHeader(p, dt);
          controller.enqueue(local);
          offset += local.length;
          if (p.compressed.length) {
            controller.enqueue(p.compressed);
            offset += p.compressed.length;
          }
          prepared.push(p);
        }
        const cdOffset = offset;
        let cdSize = 0;
        for (const p of prepared) {
          const central = centralHeader(p, dt);
          controller.enqueue(central);
          cdSize += central.length;
        }
        controller.enqueue(endOfCentralDirectory(prepared.length, cdSize, cdOffset));
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
}
