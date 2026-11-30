/**
 * Pure texture chunk planning.
 *
 * The writer needs the chunk ranges before it can size the record table, and
 * the reader needs the same rules to validate a record. This module has no
 * I/O so both sides (and tests) share one implementation.
 */
import { isKnownDxgiFormat, mipDimensions, mipLevelSize } from './dxgi.js';

export interface ChunkRange {
  startMip: number;
  endMip: number;
  /** Byte offset of the chunk inside the face-major payload. */
  start: number;
  /** Byte offset one past the chunk. */
  end: number;
}

export interface TextureLayoutInput {
  path: string;
  width: number;
  height: number;
  mipCount: number;
  dxgiFormat: number;
  isCubemap: boolean;
  payloadSize: number;
  maxChunks: number;
  singleMipChunkSize: number;
}

/** Expected payload size of a known texture format, or `null` if unknown. */
export function texturePayloadSize(
  dxgiFormat: number,
  width: number,
  height: number,
  mipCount: number,
  isCubemap: boolean,
): number | null {
  if (!isKnownDxgiFormat(dxgiFormat)) return null;
  const faces = isCubemap ? 6 : 1;
  let chain = 0;
  for (let level = 0; level < Math.max(1, mipCount); level++) {
    const dims = mipDimensions(width, height, level);
    chain += mipLevelSize(dxgiFormat, dims.width, dims.height);
  }
  return chain * faces;
}

/**
 * Splits a texture payload into the chunk ranges Archive2 writes.
 *
 * - Cubemaps stay in one chunk: their payload is face-major, so a mip-range
 *   chunk cannot be expressed as one contiguous byte range.
 * - A mip whose width and height both reach `singleMipChunkSize` starts its
 *   own chunk, up to `maxChunks - 1` splits; the remaining mips share the last
 *   chunk.
 * - A single-mip payload is accepted at any size (the chunk covers it whole).
 * - Unknown DXGI formats stay in one chunk because their mip sizes cannot be
 *   verified.
 */
export function planTextureChunks(input: TextureLayoutInput): ChunkRange[] {
  const expected = texturePayloadSize(
    input.dxgiFormat,
    input.width,
    input.height,
    input.mipCount,
    input.isCubemap,
  );
  if (expected !== null && input.payloadSize !== expected) {
    if (input.mipCount > 1) {
      throw new Error(
        `${input.path}: payload is ${input.payloadSize} bytes but ${expected} bytes were expected for ` +
          `${input.width}x${input.height}, ${input.mipCount} mip(s), DXGI format ${input.dxgiFormat}` +
          (input.isCubemap ? ', 6 faces' : ''),
      );
    }
    return [{ startMip: 0, endMip: 0, start: 0, end: input.payloadSize }];
  }

  const faces = input.isCubemap ? 6 : 1;
  if (expected === null || faces > 1 || input.maxChunks <= 1 || input.mipCount <= 1) {
    return [{ startMip: 0, endMip: Math.max(0, input.mipCount - 1), start: 0, end: input.payloadSize }];
  }

  const offsets: number[] = [];
  const sizes: number[] = [];
  let chainSize = 0;
  for (let level = 0; level < input.mipCount; level++) {
    offsets.push(chainSize);
    const dims = mipDimensions(input.width, input.height, level);
    const size = mipLevelSize(input.dxgiFormat, dims.width, dims.height);
    sizes.push(size);
    chainSize += size;
  }

  const ranges: ChunkRange[] = [];
  let startMip = 0;
  for (let level = 1; level < input.mipCount; level++) {
    const dims = mipDimensions(input.width, input.height, level);
    const bigEnough =
      dims.width >= input.singleMipChunkSize && dims.height >= input.singleMipChunkSize;
    if (bigEnough && ranges.length < input.maxChunks - 1) {
      ranges.push(range(startMip, level - 1, offsets, sizes));
      startMip = level;
    }
  }
  ranges.push(range(startMip, input.mipCount - 1, offsets, sizes));
  return ranges;
}

function range(
  startMip: number,
  endMip: number,
  offsets: number[],
  sizes: number[],
): ChunkRange {
  return {
    startMip,
    endMip,
    start: offsets[startMip]!,
    end: offsets[endMip]! + sizes[endMip]!,
  };
}
