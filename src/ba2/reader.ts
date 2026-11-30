/**
 * BA2 archive reader.
 *
 * The archive is opened once and kept open; every file payload is fetched with
 * positional reads, so multi-gigabyte archives never have to be loaded into
 * memory.
 */
import zlib from 'node:zlib';
import {
  BA2_MAGIC,
  archiveCompression,
  DX10_CHUNK_SIZE,
  DX10_RECORD_SIZE,
  GNRL_RECORD_SIZE,
  HEADER_SIZE,
  TILE_MODE_PC,
  type ArchiveKind,
  type Ba2Entry,
  type Ba2Header,
  type Compression,
  type GnrlEntry,
  type TextureChunk,
  type TextureEntry,
} from './format.js';
import { buildDdsHeader } from './dds.js';
import { dxgiFormatName } from './dxgi.js';
import { decodeLZ4Block } from './lz4.js';
import { normalizeEntryPath } from './paths.js';
import { BufferSource, FileSource, type ArchiveSource } from './source.js';

const MAX_NAME_TABLE_BYTES = 256 * 1024 * 1024;
const MAX_FILE_COUNT = 5_000_000;
/** Reject a hostile declared chunk size before inflating (btdx uses the same 1 GiB cap). */
const MAX_UNPACKED_SIZE = 1 << 30;
const VALID_VERSIONS = new Set([1, 2, 3, 7, 8]);

export interface ArchiveSummary {
  path: string;
  header: Ba2Header;
  fileCount: number;
  /**
   * Bytes of decompressed payload. For textures this counts the mip/face
   * payload only, not the 148-byte DDS header the reader regenerates.
   */
  unpackedBytes: number;
  /** Bytes of payload actually stored in the archive. */
  storedBytes: number;
  /** Codec used by every compressed payload in this archive. */
  compression: Compression;
  /** Number of compressed payload blocks (GNRL files and DX10 chunks). */
  compressedFiles: number;
  formats: { format: number; name: string; count: number }[];
  extensions: { extension: string; count: number }[];
  cubemaps: number;
  nonPcTiling: number;
}

export class Ba2Archive {
  readonly path: string;
  readonly header: Ba2Header;
  readonly entries: Ba2Entry[];
  readonly fileSize: number;
  #source: ArchiveSource | null;

  private constructor(
    path: string,
    header: Ba2Header,
    entries: Ba2Entry[],
    source: ArchiveSource,
  ) {
    this.path = path;
    this.header = header;
    this.entries = entries;
    this.#source = source;
    this.fileSize = source.size;
  }

  static open(path: string): Ba2Archive {
    return Ba2Archive.#openSource(path, FileSource.open(path));
  }

  /** Opens an archive already held in memory, useful for tests and fuzzing. */
  static fromBuffer(buffer: Buffer, label = '<buffer>'): Ba2Archive {
    return Ba2Archive.#openSource(label, new BufferSource(buffer));
  }

  static #openSource(path: string, source: ArchiveSource): Ba2Archive {
    try {
      const header = readHeader(source, path);
      const entries = readRecords(source, header);
      attachNames(source, header, entries);
      return new Ba2Archive(path, header, entries, source);
    } catch (error) {
      source.close();
      throw error;
    }
  }

  close(): void {
    if (this.#source !== null) {
      this.#source.close();
      this.#source = null;
    }
  }

  /** Reads `size` bytes at `offset` without moving a shared file position. */
  readStored(offset: number, size: number): Buffer {
    const source = this.#source;
    if (source === null) throw new Error('archive is closed');
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error(`invalid archive offset ${offset}`);
    }
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error(`invalid read size ${size}`);
    }
    if (offset + size > this.fileSize) {
      throw new Error(
        `read past end of archive: offset ${offset} + ${size} > ${this.fileSize}`,
      );
    }
    return source.read(offset, size);
  }

  /** Decompressed bytes of one stored payload (without the DDS header). */
  readChunks(entry: TextureEntry): Buffer[] {
    if (entry.width === 0 || entry.height === 0) {
      throw new Error(`${entry.path}: texture record has zero dimensions`);
    }
    if (entry.chunks.length === 0) {
      throw new Error(`${entry.path}: texture record has no mip chunks`);
    }
    const method = this.header.compressionMethod;
    return entry.chunks.map((chunk, index) =>
      readPayload(
        this.readStored(chunk.offset, chunk.packedSize || chunk.unpackedSize),
        chunk.packedSize,
        chunk.unpackedSize,
        `${entry.path} chunk ${index}`,
        method,
      ),
    );
  }

  /**
   * Returns the ready-to-write file contents: the raw file for GNRL archives,
   * or a complete DDS file for DX10 texture archives.
   */
  readEntry(entry: Ba2Entry | number): Buffer {
    const resolved = typeof entry === 'number' ? this.entries[entry] : entry;
    if (!resolved) throw new RangeError(`no archive entry at index ${String(entry)}`);
    if (resolved.kind === 'GNRL') {
      return readPayload(
        this.readStored(
          resolved.offset,
          resolved.packedSize || resolved.unpackedSize,
        ),
        resolved.packedSize,
        resolved.unpackedSize,
        resolved.path,
        this.header.compressionMethod,
      );
    }
    if (resolved.tileMode !== TILE_MODE_PC) {
      throw new Error(
        `${resolved.path}: Xbox tiled texture (tile mode ${resolved.tileMode}) cannot be written as DDS`,
      );
    }
    const header = buildDdsHeader(resolved);
    const chunks = this.readChunks(resolved);
    return Buffer.concat([header, ...chunks], header.length + sumUnpacked(resolved));
  }

  /** Parts of a file, avoiding a large concat when writing to disk. */
  readEntryParts(entry: Ba2Entry): { parts: Buffer[]; size: number } {
    if (entry.kind === 'GNRL') {
      const data = this.readEntry(entry);
      return { parts: [data], size: data.length };
    }
    if (entry.tileMode !== TILE_MODE_PC) {
      throw new Error(
        `${entry.path}: Xbox tiled texture (tile mode ${entry.tileMode}) cannot be written as DDS`,
      );
    }
    const parts = [buildDdsHeader(entry), ...this.readChunks(entry)];
    return { parts, size: parts.reduce((sum, part) => sum + part.length, 0) };
  }

  /** Codec of compressed payloads in this archive (`zlib` or `lz4`). */
  get compression(): Compression {
    return archiveCompression(this.header);
  }

  summary(): ArchiveSummary {
    const formats = new Map<number, number>();
    const extensions = new Map<string, number>();
    let unpackedBytes = 0;
    let storedBytes = 0;
    let compressedFiles = 0;
    let cubemaps = 0;
    let nonPcTiling = 0;

    for (const entry of this.entries) {
      extensions.set(entry.extension, (extensions.get(entry.extension) ?? 0) + 1);
      if (entry.kind === 'GNRL') {
        unpackedBytes += entry.unpackedSize;
        storedBytes += entry.packedSize || entry.unpackedSize;
        if (entry.packedSize > 0) compressedFiles++;
      } else {
        formats.set(entry.dxgiFormat, (formats.get(entry.dxgiFormat) ?? 0) + 1);
        if (entry.isCubemap) cubemaps++;
        if (entry.tileMode !== TILE_MODE_PC) nonPcTiling++;
        for (const chunk of entry.chunks) {
          unpackedBytes += chunk.unpackedSize;
          storedBytes += chunk.packedSize || chunk.unpackedSize;
          if (chunk.packedSize > 0) compressedFiles++;
        }
      }
    }

    return {
      path: this.path,
      header: this.header,
      fileCount: this.entries.length,
      compression: this.compression,
      unpackedBytes,
      storedBytes,
      compressedFiles,
      formats: [...formats.entries()]
        .map(([format, count]) => ({ format, name: dxgiFormatName(format), count }))
        .sort((a, b) => b.count - a.count),
      extensions: [...extensions.entries()]
        .map(([extension, count]) => ({ extension, count }))
        .sort((a, b) => b.count - a.count),
      cubemaps,
      nonPcTiling,
    };
  }
}

export function openArchive(path: string): Ba2Archive {
  return Ba2Archive.open(path);
}

export function openArchiveBuffer(buffer: Buffer, label = '<buffer>'): Ba2Archive {
  return Ba2Archive.fromBuffer(buffer, label);
}

function readHeader(source: ArchiveSource, path: string): Ba2Header {
  const fileSize = source.size;
  if (fileSize < HEADER_SIZE) {
    throw new Error(`${path}: file is too small to be a BA2 archive`);
  }
  const base = Buffer.alloc(HEADER_SIZE);
  readExact(source, base, 0, base.length, 0);

  const magic = base.toString('latin1', 0, 4);
  if (magic !== BA2_MAGIC) {
    throw new Error(`${path}: not a BA2 archive (magic ${JSON.stringify(magic)})`);
  }
  const version = base.readUInt32LE(4);
  if (!VALID_VERSIONS.has(version)) {
    throw new Error(
      `${path}: unsupported BA2 version ${version} (supported: ${[...VALID_VERSIONS].join(', ')})`,
    );
  }
  const kind = base.toString('latin1', 8, 12) as ArchiveKind;
  if (kind !== 'GNRL' && kind !== 'DX10' && kind !== 'GNMF') {
    throw new Error(`${path}: unsupported archive type ${JSON.stringify(kind)}`);
  }
  if (kind === 'GNMF') {
    throw new Error(`${path}: GNMF archives (PlayStation textures) are not supported`);
  }

  // Only Starfield extends the header: v2 adds 8 bytes, v3 adds 12. Fallout 4
  // Next Gen reports v7/v8 but keeps the plain 24 byte header.
  const extraHeaderBytes = version === 2 ? 8 : version === 3 ? 12 : 0;
  if (fileSize < HEADER_SIZE + extraHeaderBytes) {
    throw new Error(
      `${path}: truncated ${version === 3 ? 'version 3 ' : ''}header ` +
        `(${fileSize} bytes, need ${HEADER_SIZE + extraHeaderBytes})`,
    );
  }
  let buffer = base;
  if (extraHeaderBytes > 0) {
    const extra = Buffer.alloc(extraHeaderBytes);
    readExact(source, extra, 0, extra.length, HEADER_SIZE);
    buffer = Buffer.concat([base, extra]);
  }

  let compressionMethod = 0;
  if (version === 3) {
    // Starfield v3 appends 2 unknown u32 values and a compression method.
    compressionMethod = buffer.readUInt32LE(HEADER_SIZE + 8);
    if (compressionMethod !== 0 && compressionMethod !== 3) {
      throw new Error(
        `${path}: archive uses compression method ${compressionMethod}; only zlib (0) and LZ4 (3) are supported`,
      );
    }
  }
  const fileCount = buffer.readUInt32LE(12);
  if (fileCount > MAX_FILE_COUNT) {
    throw new Error(`${path}: implausible file count ${fileCount}, archive looks corrupt`);
  }
  const nameTableOffset = readOffset(buffer, 16, `${path}: name table offset`);
  const recordTableOffset = HEADER_SIZE + extraHeaderBytes;
  return {
    magic,
    version,
    kind,
    fileCount,
    nameTableOffset,
    extraHeaderBytes,
    recordTableOffset,
    compressionMethod,
  };
}

function readRecords(source: ArchiveSource, header: Ba2Header): Ba2Entry[] {
  const count = header.fileCount;
  if (count === 0) return [];

  const tableBytes = count * (header.kind === 'GNRL' ? GNRL_RECORD_SIZE : DX10_RECORD_SIZE);
  if (header.recordTableOffset + tableBytes > source.size) {
    throw new Error(
      `${header.kind} record table needs ${tableBytes} bytes at ${header.recordTableOffset}, ` +
        `but the archive is only ${source.size} bytes`,
    );
  }

  if (header.kind === 'GNRL') {
    const table = readExact(
      source,
      Buffer.allocUnsafe(tableBytes),
      0,
      tableBytes,
      header.recordTableOffset,
    );
    const entries: GnrlEntry[] = [];
    for (let i = 0; i < count; i++) {
      const base = i * GNRL_RECORD_SIZE;
      // The record starts with a 16 byte chunk header: hash, extension, dir
      // hash, data file index, chunk count and chunk header size. Every
      // shipping file has exactly one 0x10 byte chunk header, which is what
      // makes the fixed 36 byte stride valid.
      const chunkCount = table.readUInt8(base + 13);
      const chunkHeaderSize = table.readUInt16LE(base + 14);
      if (chunkCount !== 1 || chunkHeaderSize !== 0x10) {
        throw new Error(
          `record ${i}: GNRL entries use ${chunkCount} chunk(s) with ${chunkHeaderSize} byte headers; only single 0x10 byte chunks are supported`,
        );
      }
      entries.push({
        kind: 'GNRL',
        index: i,
        path: '',
        extension: '',
        nameHash: table.readUInt32LE(base),
        dirHash: table.readUInt32LE(base + 8),
        flags: table.readUInt32LE(base + 12),
        chunkCount,
        chunkHeaderSize,
        offset: readOffset(table, base + 16, `record ${i}: payload offset`),
        packedSize: table.readUInt32LE(base + 24),
        unpackedSize: table.readUInt32LE(base + 28),
      });
      entries[i]!.extension = table
        .toString('latin1', base + 4, base + 8)
        .replace(/\0.*$/, '')
        .toLowerCase();
    }
    return entries;
  }

  // DX10: each file record is followed by its own chunk records, so the table
  // has to be walked sequentially.
  const stream = new RecordStream(source, header.recordTableOffset, source.size);
  const entries: TextureEntry[] = [];
  for (let i = 0; i < count; i++) {
    const nameHash = stream.u32();
    const extension = stream.bytes(4).toString('latin1').replace(/\0.*$/, '').toLowerCase();
    const dirHash = stream.u32();
    stream.skip(1); // unknown
    const chunkCount = stream.u8();
    const chunkHeaderSize = stream.u16();
    const height = stream.u16();
    const width = stream.u16();
    const mipCount = stream.u8();
    const dxgiFormat = stream.u8();
    const isCubemap = stream.u8() !== 0;
    const tileMode = stream.u8();
    if (chunkHeaderSize !== DX10_CHUNK_SIZE) {
      throw new Error(
        `record ${i}: unsupported texture chunk header size ${chunkHeaderSize} (expected ${DX10_CHUNK_SIZE})`,
      );
    }
    const chunks: TextureChunk[] = [];
    for (let c = 0; c < chunkCount; c++) {
      chunks.push({
        offset: stream.u64(`record ${i} chunk ${c}: payload offset`),
        packedSize: stream.u32(),
        unpackedSize: stream.u32(),
        startMip: stream.u16(),
        endMip: stream.u16(),
        // trailing u32 is BA2_ALIGN_SENTINEL
      });
      stream.skip(4);
    }
    entries.push({
      kind: 'DX10',
      index: i,
      path: '',
      extension,
      nameHash,
      dirHash,
      width,
      height,
      mipCount,
      dxgiFormat,
      isCubemap,
      tileMode,
      chunks,
    });
  }
  return entries;
}

/** Sequential reader over the record table with a sliding window. */
class RecordStream {
  #source: ArchiveSource;
  #pos: number;
  #end: number;
  #buffer: Buffer = Buffer.alloc(0);
  #start = 0;

  constructor(source: ArchiveSource, start: number, end: number) {
    this.#source = source;
    this.#pos = start;
    this.#end = end;
  }

  #ensure(size: number): void {
    if (this.#pos + size <= this.#start + this.#buffer.length) return;
    if (this.#pos + size > this.#end) {
      throw new Error('unexpected end of archive inside the record table');
    }
    const length = Math.min(Math.max(size, 1 << 20), this.#end - this.#pos);
    this.#buffer = this.#source.read(this.#pos, length);
    this.#start = this.#pos;
  }

  bytes(size: number): Buffer {
    this.#ensure(size);
    const view = this.#buffer.subarray(this.#pos - this.#start, this.#pos - this.#start + size);
    this.#pos += size;
    return view;
  }

  skip(size: number): void {
    this.#pos += size;
  }

  u8(): number {
    this.#ensure(1);
    return this.#buffer[this.#pos++ - this.#start]!;
  }

  u16(): number {
    this.#ensure(2);
    const value = this.#buffer.readUInt16LE(this.#pos - this.#start);
    this.#pos += 2;
    return value;
  }

  u32(): number {
    this.#ensure(4);
    const value = this.#buffer.readUInt32LE(this.#pos - this.#start);
    this.#pos += 4;
    return value;
  }

  u64(label: string): number {
    this.#ensure(8);
    const value = readOffset(this.#buffer, this.#pos - this.#start, label);
    this.#pos += 8;
    return value;
  }
}

function attachNames(
  source: ArchiveSource,
  header: Ba2Header,
  entries: Ba2Entry[],
): void {
  const fileSize = source.size;
  let cursor = 0;
  let table: Buffer | null = null;
  if (header.nameTableOffset > 0) {
    if (header.nameTableOffset > fileSize) {
      throw new Error(
        `name table offset ${header.nameTableOffset} is outside the ${fileSize} byte archive`,
      );
    }
    if (header.nameTableOffset < fileSize) {
      const length = Math.min(fileSize - header.nameTableOffset, MAX_NAME_TABLE_BYTES);
      table = readExact(source, Buffer.allocUnsafe(length), 0, length, header.nameTableOffset);
    }
  }

  for (const entry of entries) {
    let name: string | null = null;
    if (table && cursor + 2 <= table.length) {
      const nameLength = table.readUInt16LE(cursor);
      cursor += 2;
      if (nameLength > 0) {
        if (cursor + nameLength > table.length) {
          throw new Error(`name table is truncated at record ${entry.index}`);
        }
        name = table.toString('utf8', cursor, cursor + nameLength);
        cursor += nameLength;
      }
    }
    const safe = name ? normalizeEntryPath(name) : '';
    entry.path = safe || `unnamed/${entry.index}.${entry.extension || 'bin'}`;
    const dot = entry.path.lastIndexOf('.');
    const slash = entry.path.lastIndexOf('/');
    if (dot > slash) entry.extension = entry.path.slice(dot + 1).toLowerCase();
  }
}

function readPayload(
  stored: Buffer,
  packedSize: number,
  unpackedSize: number,
  label: string,
  method = 0,
): Buffer {
  if (packedSize === 0) return stored;
  if (unpackedSize > MAX_UNPACKED_SIZE) {
    throw new Error(
      `${label}: declared unpacked size ${unpackedSize} exceeds the ${MAX_UNPACKED_SIZE} byte limit`,
    );
  }
  if (method === 3) {
    const out = decodeLZ4Block(stored, { maxOutput: unpackedSize });
    if (out.length !== unpackedSize) {
      throw new Error(
        `${label}: LZ4-decoded ${out.length} bytes but the archive says ${unpackedSize}`,
      );
    }
    return out;
  }
  const limit = Math.max(1, unpackedSize);
  let out: Buffer;
  try {
    out = zlib.inflateSync(stored, { maxOutputLength: limit });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'Z_DATA_ERROR') {
      throw new Error(`${label}: inflate failed (${(error as Error).message})`);
    }
    // Some tools write a raw deflate stream (no zlib framing).
    try {
      out = zlib.inflateRawSync(stored, { maxOutputLength: limit });
    } catch (rawError) {
      throw new Error(
        `${label}: inflate failed (${(error as Error).message}; raw deflate: ${(rawError as Error).message})`,
      );
    }
  }
  if (out.length !== unpackedSize) {
    throw new Error(
      `${label}: inflated ${out.length} bytes but the archive says ${unpackedSize}`,
    );
  }
  return out;
}

function sumUnpacked(entry: TextureEntry): number {
  return entry.chunks.reduce((sum, chunk) => sum + chunk.unpackedSize, 0);
}

/** Reads a u64 at `offset`, rejecting values JavaScript cannot represent. */
function readOffset(buffer: Buffer, offset: number, label: string): number {
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${label}: value ${value} is too large`);
  }
  return Number(value);
}

function readExact(
  source: ArchiveSource,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
): Buffer {
  if (length > buffer.length) {
    throw new RangeError(`read of ${length} bytes does not fit the ${buffer.length} byte buffer`);
  }
  source.read(position, length).copy(buffer, offset);
  return buffer;
}

export { normalizeEntryPath };
export { BA2_ALIGN_SENTINEL, TILE_MODE_PC } from './format.js';
