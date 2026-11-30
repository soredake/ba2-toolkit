/**
 * BA2 archive writer: creates new BTDX archives from files or raw data.
 *
 * Mirrors the layout of shipping Fallout 4 / 76 archives (and Starfield v2/v3):
 * 24 byte header (+8 bytes for v2, +12 for v3 with the compression method),
 * fixed size records, payload region and a trailing name table. Entry offsets
 * are absolute file offsets, exactly like the archives the reader accepts.
 *
 * The writer streams: at most one entry's raw data and compressed output are in
 * memory at a time. `addFileEntry` / `addTextureFile` keep only the path until
 * `close()`, which is what `createArchive` uses for directory trees.
 *
 * Chunking follows Archive2: at most `maxChunks` (default 4) chunks per
 * texture, a mip whose width and height both reach `singleMipChunkSize`
 * (default 512) starts its own chunk, remaining small mips share the last
 * chunk. Cubemaps are written as a single chunk covering the face-major
 * payload, which is the only layout that rebuilds byte-identical DDS files.
 *
 * Like Archive2, zero-length inputs are skipped and `-compression=Default`
 * (zlib) compresses every payload even when the stream ends up larger; an
 * entry that is *not* compressed records `packedSize = 0`.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  BA2_ALIGN_SENTINEL,
  BA2_MAGIC,
  DX10_CHUNK_SIZE,
  DX10_RECORD_SIZE,
  GNRL_RECORD_SIZE,
  HEADER_SIZE,
  TILE_MODE_PC,
  type TextureChunk,
} from './format.js';
import { DDS_TOTAL_HEADER_SIZE } from './dds.js';
import { readDdsInfo } from './dds-parse.js';
import { ba2PathHashes } from './hash.js';
import { planTextureChunks, type ChunkRange } from './layout.js';
import { normalizeEntryPath } from './paths.js';

export type CreateFormat = 'GNRL' | 'DX10';
export type CreateCompression = 'zlib' | 'none' | 'lz4';

export interface CreateOptions {
  /**
   * Archive format. Optional for `createArchive` (auto-detected from the
   * input files: any non-empty `.dds` selects DX10); required for `Ba2Writer`.
   */
  format?: CreateFormat;
  /** Payload compression (default: zlib, Archive2's "Default"). */
  compression?: CreateCompression;
  /** Archive version: 1/7/8 (Fallout), 2/3 (Starfield). Default: 8. */
  version?: number;
  /** Base directory the entry paths are relative to (default: input dir). */
  root?: string;
  /** Maximum chunks per texture (default: 4, matches Archive2). */
  maxChunks?: number;
  /** Mip size that starts its own chunk (default: 512, matches Archive2). */
  singleMipChunkSize?: number;
  /** Omit the name table, like Archive2's -nostrings. */
  noStrings?: boolean;
  /**
   * In DX10 mode, skip non-DDS files instead of rejecting the whole create.
   * Off by default: silently dropping inputs is how mod files go missing.
   */
  skipNonDds?: boolean;
}

export interface AddEntryOptions {
  /** Override the stored extension (default: derived from the path). */
  extension?: string;
}

export interface AddTextureOptions extends AddEntryOptions {
  path: string;
  width: number;
  height: number;
  mipCount: number;
  /** DXGI_FORMAT value stored verbatim in the record. */
  dxgiFormat: number;
  isCubemap: boolean;
  /** Tile mode stored verbatim (8 = PC / DDS). */
  tileMode: number;
  /** Complete texture payload (every face/mip, in file order). */
  data?: Buffer;
  /**
   * Per-mip payloads; concatenated they must form the complete texture
   * payload. Convenient for single-face textures.
   */
  mipData?: Buffer[];
}

interface BufferSource {
  kind: 'buffer';
  data: Buffer;
}

interface FileSource {
  kind: 'file';
  path: string;
  size: number;
  /** Byte offset where the payload starts (148 for DDS files). */
  offset: number;
}

type EntrySource = BufferSource | FileSource;

interface PendingEntry {
  kind: 'GNRL';
  path: string;
  extension: string;
  size: number;
  source: EntrySource;
}

interface PendingTexture {
  kind: 'DX10';
  path: string;
  extension: string;
  width: number;
  height: number;
  mipCount: number;
  dxgiFormat: number;
  isCubemap: boolean;
  tileMode: number;
  payloadSize: number;
  source: EntrySource;
  chunks: ChunkRange[];
}

type Pending = PendingEntry | PendingTexture;

/** A chunk range plus its absolute archive offset and stored sizes. */
interface PreparedChunk extends ChunkRange {
  offset: number;
  packedSize: number;
  unpackedSize: number;
}

interface Prepared {
  entry: Pending;
  chunks: PreparedChunk[];
}

const VALID_VERSIONS = [1, 2, 3, 7, 8];

/** The options Ba2Writer actually runs with, after defaults are applied. */
interface ResolvedOptions {
  format: CreateFormat;
  compression: CreateCompression;
  version: number;
  maxChunks: number;
  singleMipChunkSize: number;
  noStrings: boolean;
}

export class Ba2Writer {
  #options: ResolvedOptions;
  #pending: Pending[] = [];
  #seen = new Map<string, string>();
  #fd: number | null = null;
  readonly path: string;
  readonly #tempPath: string;
  #closed = false;

  static open(archivePath: string, options: CreateOptions): Ba2Writer {
    if (options.format !== 'GNRL' && options.format !== 'DX10') {
      throw new Error(`Ba2Writer.open needs an explicit format ('GNRL' or 'DX10'), got ${JSON.stringify(options.format)}`);
    }
    const compression = options.compression ?? 'zlib';
    const version = options.version ?? 8;
    if (!VALID_VERSIONS.includes(version)) {
      throw new Error(`unsupported archive version ${version} (expected one of ${VALID_VERSIONS.join(', ')})`);
    }
    if (compression === 'lz4' && version !== 3) {
      throw new Error('LZ4 compression requires archive version 3 (Starfield)');
    }
    const maxChunks = options.maxChunks ?? 4;
    const singleMipChunkSize = options.singleMipChunkSize ?? 512;
    if (!Number.isInteger(maxChunks) || maxChunks < 1) {
      throw new Error(`maxChunks must be a positive integer, got ${String(options.maxChunks)}`);
    }
    if (!Number.isInteger(singleMipChunkSize) || singleMipChunkSize < 1) {
      throw new Error(`singleMipChunkSize must be a positive integer, got ${String(options.singleMipChunkSize)}`);
    }

    // Write beside the destination, then rename. A failed create must never
    // truncate an archive that already exists.
    const tempPath = `${archivePath}.tmp-${process.pid}-${randomUUID()}`;
    const fd = fs.openSync(tempPath, 'wx');
    return new Ba2Writer(archivePath, tempPath, {
      format: options.format,
      compression,
      version,
      maxChunks,
      singleMipChunkSize,
      noStrings: options.noStrings ?? false,
    }, fd);
  }

  private constructor(
    archivePath: string,
    tempPath: string,
    options: ResolvedOptions,
    fd: number,
  ) {
    this.path = archivePath;
    this.#tempPath = tempPath;
    this.#options = options;
    this.#fd = fd;
  }

  /** Queues one general file. Zero-length data is skipped (Archive2 behavior). */
  addEntry(entryPath: string, data: Buffer | Uint8Array, options?: AddEntryOptions): void {
    this.#assertOpen();
    if (this.#options.format !== 'GNRL') {
      throw new Error(`addEntry requires a GNRL archive (this writer creates ${this.#options.format})`);
    }
    if (data.length === 0) return;
    const clean = cleanEntryPath(entryPath);
    const extension = (options?.extension ?? extensionOf(clean) ?? '').toLowerCase().slice(0, 4);
    this.#claimEntry(clean, extension);
    if (data.length > 0xffffffff) {
      throw new Error(`${clean}: file is ${data.length} bytes, larger than the BA2 u32 size field`);
    }
    this.#pending.push({
      kind: 'GNRL',
      path: clean,
      extension,
      size: data.length,
      source: {
        kind: 'buffer',
        data: Buffer.isBuffer(data) ? data : Buffer.from(data),
      },
    });
  }

  /**
   * Queues a general file by path. The file is read when the archive is
   * closed, one entry at a time, instead of being held in memory.
   */
  addFileEntry(entryPath: string, filePath: string, options?: AddEntryOptions): void {
    this.#assertOpen();
    if (this.#options.format !== 'GNRL') {
      throw new Error(`addFileEntry requires a GNRL archive (this writer creates ${this.#options.format})`);
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error(`${filePath}: not a regular file`);
    if (stat.size === 0) return;
    const clean = cleanEntryPath(entryPath);
    const extension = (options?.extension ?? extensionOf(clean) ?? '').toLowerCase().slice(0, 4);
    if (stat.size > 0xffffffff) {
      throw new Error(`${clean}: file is ${stat.size} bytes, larger than the BA2 u32 size field`);
    }
    this.#claimEntry(clean, extension);
    this.#pending.push({
      kind: 'GNRL',
      path: clean,
      extension,
      size: stat.size,
      source: { kind: 'file', path: filePath, size: stat.size, offset: 0 },
    });
  }

  /** Queues one texture. Zero-length payloads are skipped (Archive2 behavior). */
  async addTexture(options: AddTextureOptions): Promise<void> {
    this.#assertOpen();
    if (this.#options.format !== 'DX10') {
      throw new Error(`addTexture requires a DX10 archive (this writer creates ${this.#options.format})`);
    }
    assertTextureMetadata(
      options.path,
      options.width,
      options.height,
      options.mipCount,
      options.dxgiFormat,
      options.tileMode,
    );
    const payload = options.data ?? Buffer.concat(options.mipData ?? []);
    if (payload.length === 0) return;
    if (payload.length > 0xffffffff) {
      throw new Error(`${options.path}: texture payload is larger than the BA2 u32 size field`);
    }
    const clean = cleanEntryPath(options.path);
    const extension = (options.extension ?? 'dds').toLowerCase().slice(0, 4);
    this.#claimEntry(clean, extension);
    const chunks = planTextureChunks({
      path: options.path,
      width: options.width,
      height: options.height,
      mipCount: options.mipCount,
      dxgiFormat: options.dxgiFormat,
      isCubemap: options.isCubemap,
      payloadSize: payload.length,
      maxChunks: this.#options.maxChunks,
      singleMipChunkSize: this.#options.singleMipChunkSize,
    });
    this.#pending.push({
      kind: 'DX10',
      path: clean,
      extension,
      width: options.width,
      height: options.height,
      mipCount: options.mipCount,
      dxgiFormat: options.dxgiFormat,
      isCubemap: options.isCubemap,
      tileMode: options.tileMode,
      payloadSize: payload.length,
      source: { kind: 'buffer', data: payload },
      chunks,
    });
  }

  /**
   * Queues a DDS file by path. Only its header is read now (128 bytes for a
   * legacy DDS, 148 for DX10); the mip payload is read when the archive is
   * closed, one texture at a time.
   */
  async addTextureFile(entryPath: string, filePath: string, options?: AddEntryOptions): Promise<void> {
    this.#assertOpen();
    if (this.#options.format !== 'DX10') {
      throw new Error(`addTextureFile requires a DX10 archive (this writer creates ${this.#options.format})`);
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error(`${filePath}: not a regular file`);
    const headerLength = Math.min(stat.size, DDS_TOTAL_HEADER_SIZE);
    if (headerLength < DDS_TOTAL_HEADER_SIZE - 20) throw new Error(`${entryPath}: not a DDS file (too small)`);
    const header = Buffer.alloc(headerLength);
    const fd = fs.openSync(filePath, 'r');
    try {
      const read = fs.readSync(fd, header, 0, header.length, 0);
      if (read !== header.length) throw new Error(`${entryPath}: truncated DDS header`);
    } finally {
      fs.closeSync(fd);
    }
    const info = readDdsInfo(header, entryPath);
    const payloadSize = stat.size - info.dataOffset;
    if (payloadSize <= 0) throw new Error(`${entryPath}: DDS has no mip payload`);
    if (payloadSize > 0xffffffff) {
      throw new Error(`${entryPath}: DDS payload is larger than the BA2 u32 size field`);
    }
    if (info.payloadSize !== null && payloadSize !== info.payloadSize) {
      throw new Error(
        `${entryPath}: DDS payload is ${payloadSize} bytes but ${info.payloadSize} bytes were expected`,
      );
    }
    const clean = cleanEntryPath(entryPath);
    const extension = (options?.extension ?? 'dds').toLowerCase().slice(0, 4);
    this.#claimEntry(clean, extension);
    const chunks = planTextureChunks({
      path: entryPath,
      width: info.width,
      height: info.height,
      mipCount: info.mipCount,
      dxgiFormat: info.dxgiFormat,
      isCubemap: info.isCubemap,
      payloadSize,
      maxChunks: this.#options.maxChunks,
      singleMipChunkSize: this.#options.singleMipChunkSize,
    });
    this.#pending.push({
      kind: 'DX10',
      path: clean,
      extension,
      width: info.width,
      height: info.height,
      mipCount: info.mipCount,
      dxgiFormat: info.dxgiFormat,
      isCubemap: info.isCubemap,
      tileMode: info.tileMode,
      payloadSize,
      source: { kind: 'file', path: filePath, size: stat.size, offset: info.dataOffset },
      chunks,
    });
  }

  /** Writes the archive and atomically replaces `archivePath`. Idempotent. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const fd = this.#fd;
    this.#fd = null;
    try {
      if (fd !== null) {
        await this.#writeArchive(fd);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fs.renameSync(this.#tempPath, this.path);
      }
    } catch (error) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // The write error is the useful one.
        }
      }
      fs.rmSync(this.#tempPath, { force: true });
      throw error;
    }
  }

  /** Discards queued work and removes the temporary file. */
  abort(): void {
    if (this.#closed) return;
    this.#closed = true;
    const fd = this.#fd;
    this.#fd = null;
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best effort.
      }
    }
    fs.rmSync(this.#tempPath, { force: true });
  }

  #claimEntry(clean: string, extension: string): void {
    if (Buffer.byteLength(clean, 'utf8') >= 260) {
      throw new Error(`${clean}: entry path is 260 bytes or longer, the engine's lookup limit`);
    }
    const hashes = ba2PathHashes(clean);
    const key = `${hashes.dirHash}:${hashes.nameHash}:${extension}`;
    const existing = this.#seen.get(key);
    if (existing !== undefined) {
      throw new Error(
        `duplicate BA2 lookup key for ${JSON.stringify(clean)} and ${JSON.stringify(existing)} ` +
          `(same directory, file name and extension hash)`,
      );
    }
    this.#seen.set(key, clean);
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('writer is closed');
  }

  async #writeArchive(fd: number): Promise<void> {
    const options = this.#options;
    if (this.#pending.length > 0xffffffff) {
      throw new Error(`archive has ${this.#pending.length} entries, more than the BA2 u32 count field`);
    }
    const sorted = [...this.#pending].sort((a, b) => comparePaths(a.path, b.path));

    const extraHeaderBytes = options.version === 2 ? 8 : options.version === 3 ? 12 : 0;
    const recordTableOffset = HEADER_SIZE + extraHeaderBytes;
    const recordTableSize = sorted.reduce((sum, entry) => {
      if (entry.kind === 'GNRL') return sum + GNRL_RECORD_SIZE;
      return sum + DX10_RECORD_SIZE + DX10_CHUNK_SIZE * entry.chunks.length;
    }, 0);

    // Compress and write payloads one entry at a time. Raw file data is not
    // retained after the entry is written, so a multi-GB create stays near
    // one entry's memory footprint.
    let payloadOffset = recordTableOffset + recordTableSize;
    const prepared: Prepared[] = [];
    for (const entry of sorted) {
      const raw = this.#readSource(entry);
      const expected = entry.kind === 'GNRL' ? entry.size : entry.payloadSize;
      if (raw.length !== expected) {
        throw new Error(`${entry.path}: source is ${raw.length} bytes, expected ${expected}`);
      }
      const ranges: ChunkRange[] = entry.kind === 'GNRL'
        ? [{ startMip: 0, endMip: 0, start: 0, end: entry.size }]
        : entry.chunks;
      const chunks: PreparedChunk[] = [];
      for (const range of ranges) {
        const piece = raw.subarray(range.start, range.end);
        const stored = await this.#compress(piece);
        if (stored.length > 0xffffffff) {
          throw new Error(`${entry.path}: compressed chunk is larger than the BA2 u32 size field`);
        }
        const chunk: PreparedChunk = {
          ...range,
          unpackedSize: piece.length,
          packedSize: options.compression === 'none' ? 0 : stored.length,
          offset: payloadOffset,
        };
        this.#writeAll(fd, stored, payloadOffset);
        payloadOffset += stored.length;
        chunks.push(chunk);
      }
      prepared.push({ entry, chunks });
    }

    const nameTableOffset = options.noStrings ? 0 : payloadOffset;
    const header = this.#buildHeader(sorted.length, nameTableOffset);
    this.#writeAll(fd, header, 0);

    // Record table.
    let recordOffset = recordTableOffset;
    for (const item of prepared) {
      const entry = item.entry;
      const hashes = ba2PathHashes(entry.path);
      if (entry.kind === 'GNRL') {
        const record = Buffer.alloc(GNRL_RECORD_SIZE);
        record.writeUInt32LE(hashes.nameHash, 0);
        Buffer.from(entry.extension, 'latin1').copy(record, 4);
        record.writeUInt32LE(hashes.dirHash, 8);
        record.writeUInt8(0, 12); // data file index
        record.writeUInt8(1, 13); // chunk count
        record.writeUInt16LE(0x10, 14); // chunk header size
        record.writeBigUInt64LE(BigInt(item.chunks[0]!.offset), 16);
        record.writeUInt32LE(item.chunks[0]!.packedSize, 24);
        record.writeUInt32LE(entry.size, 28);
        record.writeUInt32LE(BA2_ALIGN_SENTINEL, 32);
        this.#writeAll(fd, record, recordOffset);
        recordOffset += record.length;
      } else {
        const record = Buffer.alloc(DX10_RECORD_SIZE);
        record.writeUInt32LE(hashes.nameHash, 0);
        Buffer.from(entry.extension, 'latin1').copy(record, 4);
        record.writeUInt32LE(hashes.dirHash, 8);
        record.writeUInt8(0, 12); // unknown, zero in shipping archives
        record.writeUInt8(item.chunks.length, 13);
        record.writeUInt16LE(DX10_CHUNK_SIZE, 14);
        record.writeUInt16LE(entry.height, 16);
        record.writeUInt16LE(entry.width, 18);
        record.writeUInt8(entry.mipCount, 20);
        record.writeUInt8(entry.dxgiFormat, 21);
        record.writeUInt8(entry.isCubemap ? 1 : 0, 22);
        record.writeUInt8(entry.tileMode, 23);
        this.#writeAll(fd, record, recordOffset);
        recordOffset += record.length;

        for (const chunk of item.chunks) {
          const chunkRecord = Buffer.alloc(DX10_CHUNK_SIZE);
          chunkRecord.writeBigUInt64LE(BigInt(chunk.offset), 0);
          chunkRecord.writeUInt32LE(chunk.packedSize, 8);
          chunkRecord.writeUInt32LE(chunk.unpackedSize, 12);
          chunkRecord.writeUInt16LE(chunk.startMip, 16);
          chunkRecord.writeUInt16LE(chunk.endMip, 18);
          chunkRecord.writeUInt32LE(BA2_ALIGN_SENTINEL, 20);
          this.#writeAll(fd, chunkRecord, recordOffset);
          recordOffset += chunkRecord.length;
        }
      }
    }

    // Name table: u16 length + UTF-8 bytes per record, in record order.
    if (!options.noStrings) {
      let nameOffset = nameTableOffset;
      for (const item of prepared) {
        const name = Buffer.from(item.entry.path, 'utf8');
        const length = Buffer.alloc(2);
        length.writeUInt16LE(name.length, 0);
        this.#writeAll(fd, length, nameOffset);
        this.#writeAll(fd, name, nameOffset + 2);
        nameOffset += 2 + name.length;
      }
    }
  }

  #readSource(entry: Pending): Buffer {
    const source = entry.source;
    if (source.kind === 'buffer') return source.data;
    const data = fs.readFileSync(source.path);
    if (data.length !== source.size) {
      throw new Error(`${source.path}: size changed while writing the archive`);
    }
    return source.offset === 0 ? data : data.subarray(source.offset);
  }

  async #compress(data: Buffer): Promise<Buffer> {
    switch (this.#options.compression) {
      case 'none':
        return data;
      case 'lz4':
        return encodeLZ4(data);
      default:
        return deflateAsync(data);
    }
  }

  #writeAll(fd: number, data: Buffer, position: number): void {
    let written = 0;
    while (written < data.length) {
      const n = fs.writeSync(fd, data, written, data.length - written, position + written);
      if (n === 0) throw new Error('short write while creating the archive (disk full?)');
      written += n;
    }
  }

  #buildHeader(fileCount: number, nameTableOffset: number): Buffer {
    const options = this.#options;
    const extraHeaderBytes = options.version === 2 ? 8 : options.version === 3 ? 12 : 0;
    const header = Buffer.alloc(HEADER_SIZE + extraHeaderBytes);
    Buffer.from(BA2_MAGIC, 'latin1').copy(header, 0);
    header.writeUInt32LE(options.version, 4);
    Buffer.from(options.format, 'latin1').copy(header, 8);
    header.writeUInt32LE(fileCount, 12);
    header.writeBigUInt64LE(BigInt(nameTableOffset), 16);
    if (options.version === 3) {
      // 8 unknown zero bytes, then the compression method (0 = zlib, 3 = LZ4).
      header.writeUInt32LE(options.compression === 'lz4' ? 3 : 0, HEADER_SIZE + 8);
    }
    return header;
  }
}

/**
 * High-level helper: creates an archive from a directory tree.
 *
 * - `format` defaults to auto-detection: any non-empty `.dds` file selects
 *   DX10, otherwise GNRL.
 * - In DX10 mode non-DDS files are rejected unless `skipNonDds` is set; a
 *   silent drop is never the default.
 * - Zero-length files are skipped, like Archive2.
 * - DDS files are parsed for dimensions, mip count, DXGI format and cubemap
 *   flag; their 148 byte header is regenerated on extraction.
 */
export async function createArchive(
  outputPath: string,
  inputDir: string,
  options: CreateOptions = {},
): Promise<void> {
  const root = options.root ?? inputDir;
  const outputAbs = path.resolve(outputPath);
  const tempPrefix = path.join(path.dirname(outputAbs), `${path.basename(outputAbs)}.tmp-`);
  const normalise = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);
  const excludedOutput = normalise(outputAbs);
  const excludedPrefix = normalise(tempPrefix);
  const files = findFiles(inputDir, root, (absolute) => {
    const candidate = normalise(absolute);
    return candidate === excludedOutput || candidate.startsWith(excludedPrefix);
  });
  const format = options.format ?? (files.some((file) => file.extension === 'dds' && file.size > 0) ? 'DX10' : 'GNRL');

  const selected = files.filter((file) => file.size > 0 && (format === 'GNRL' || file.extension === 'dds'));
  if (format === 'DX10' && !options.skipNonDds) {
    const skipped = files.filter((file) => file.size > 0 && file.extension !== 'dds');
    if (skipped.length > 0) {
      const sample = skipped.slice(0, 8).map((file) => file.relPath).join(', ');
      throw new Error(
        `DX10 archives can only contain .dds files; refusing to skip ${skipped.length} non-DDS file(s): ` +
          `${sample}${skipped.length > 8 ? ', …' : ''}. ` +
          'Use a GNRL archive for mixed content, or set skipNonDds / --skip-non-dds.',
      );
    }
  }

  const writer = Ba2Writer.open(outputPath, { ...options, format });
  try {
    for (const file of selected) {
      if (format === 'DX10') {
        await writer.addTextureFile(file.relPath, file.fullPath);
      } else {
        writer.addFileEntry(file.relPath, file.fullPath);
      }
    }
    await writer.close();
  } catch (error) {
    writer.abort();
    throw error;
  }
}

interface InputFile {
  relPath: string;
  fullPath: string;
  extension: string;
  size: number;
}

function findFiles(
  dir: string,
  root: string,
  exclude?: (absolutePath: string) => boolean,
): InputFile[] {
  const results: InputFile[] = [];

  const visit = (current: string): void => {
    for (const item of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, item.name);
      if (item.isDirectory()) {
        visit(fullPath);
      } else if (item.isFile()) {
        if (exclude?.(path.resolve(fullPath))) continue;
        const relPath = path.relative(root, fullPath).split(path.sep).join('/');
        results.push({ relPath, fullPath, extension: extensionOf(relPath) ?? '', size: fs.statSync(fullPath).size });
      }
    }
  };

  visit(dir);
  return results.sort((a, b) => comparePaths(a.relPath, b.relPath));
}

function cleanEntryPath(entryPath: string): string {
  const clean = normalizeEntryPath(entryPath);
  if (!clean) throw new Error(`entry path ${JSON.stringify(entryPath)} is empty after normalisation`);
  return clean;
}

function extensionOf(entryPath: string): string | undefined {
  const dot = entryPath.lastIndexOf('.');
  const slash = entryPath.lastIndexOf('/');
  return dot > slash && dot + 1 < entryPath.length ? entryPath.slice(dot + 1).toLowerCase() : undefined;
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertTextureMetadata(
  entryPath: string,
  width: number,
  height: number,
  mipCount: number,
  dxgiFormat: number,
  tileMode: number,
): void {
  if (!Number.isInteger(width) || width < 1 || width > 0xffff) {
    throw new Error(`${entryPath}: width ${width} does not fit a BA2 u16 field`);
  }
  if (!Number.isInteger(height) || height < 1 || height > 0xffff) {
    throw new Error(`${entryPath}: height ${height} does not fit a BA2 u16 field`);
  }
  if (!Number.isInteger(mipCount) || mipCount < 1 || mipCount > 0xff) {
    throw new Error(`${entryPath}: mipCount ${mipCount} does not fit a BA2 u8 field`);
  }
  if (!Number.isInteger(dxgiFormat) || dxgiFormat < 1 || dxgiFormat > 0xff) {
    throw new Error(`${entryPath}: dxgiFormat ${dxgiFormat} does not fit a BA2 u8 field`);
  }
  if (tileMode !== TILE_MODE_PC) {
    throw new Error(`${entryPath}: tile mode ${tileMode} is not PC/DDS data (expected ${TILE_MODE_PC})`);
  }
}

function deflateAsync(data: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zlib.deflate(data, { level: zlib.constants.Z_DEFAULT_COMPRESSION }, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
}

async function encodeLZ4(data: Buffer): Promise<Buffer> {
  const { encodeLZ4Block } = await import('./lz4.js');
  return encodeLZ4Block(data);
}

export type { TextureChunk };
