/**
 * The byte source a BA2 archive is read from.
 *
 * `Ba2Archive` only needs random-access reads of a fixed size. Keeping that
 * behind one small interface gives the reader two adapters: an open file for
 * real archives, and an in-memory buffer for tests and fuzzing (a truncated or
 * mutated archive can be exercised without touching the filesystem).
 */
import fs from 'node:fs';

export interface ArchiveSource {
  readonly size: number;
  /** Reads exactly `length` bytes at `offset`; throws on a short read. */
  read(offset: number, length: number): Buffer;
  close(): void;
}

function checkRange(size: number, offset: number, length: number, label: string): void {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError(`${label}: negative read offset ${offset}`);
  }
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError(`${label}: negative read size ${length}`);
  }
  if (offset + length > size) {
    throw new Error(`${label}: read past end of archive (offset ${offset} + ${length} > ${size})`);
  }
}

/** In-memory archive source, mainly for tests and fuzz harnesses. */
export class BufferSource implements ArchiveSource {
  readonly size: number;
  readonly #buffer: Buffer;

  constructor(buffer: Buffer) {
    this.#buffer = buffer;
    this.size = buffer.length;
  }

  read(offset: number, length: number): Buffer {
    checkRange(this.size, offset, length, '<buffer>');
    return this.#buffer.subarray(offset, offset + length);
  }

  close(): void {
    // Nothing to release.
  }
}

/** Open-file archive source with positional reads. */
export class FileSource implements ArchiveSource {
  readonly size: number;
  readonly #fd: number;
  readonly #path: string;

  static open(path: string): FileSource {
    const fd = fs.openSync(path, 'r');
    try {
      return new FileSource(path, fd, fs.fstatSync(fd).size);
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }

  private constructor(path: string, fd: number, size: number) {
    this.#path = path;
    this.#fd = fd;
    this.size = size;
  }

  read(offset: number, length: number): Buffer {
    checkRange(this.size, offset, length, this.#path);
    const buffer = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const n = fs.readSync(this.#fd, buffer, read, length - read, offset + read);
      if (n === 0) {
        throw new Error(`${this.#path}: unexpected end of archive at offset ${offset + read}`);
      }
      read += n;
    }
    return buffer;
  }

  close(): void {
    fs.closeSync(this.#fd);
  }
}
