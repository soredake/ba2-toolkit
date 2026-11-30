/**
 * Parses the DDS files that `createArchive` imports as DX10 textures.
 *
 * BA2 stores raw mip data only, so the writer needs the dimensions, mip count,
 * DXGI format and cubemap flag from the DDS header and must reject inputs whose
 * payload does not match that metadata. Legacy DDS files are mapped through
 * their FourCC; uncompressed DDS and texture arrays are rejected instead of
 * being written with a wrong format.
 */
import { DDS_TOTAL_HEADER_SIZE } from './dds.js';
import { TILE_MODE_PC } from './format.js';
import { texturePayloadSize } from './layout.js';

export interface DdsInfo {
  width: number;
  height: number;
  mipCount: number;
  dxgiFormat: number;
  isCubemap: boolean;
  tileMode: number;
  /** Byte offset where the mip payload starts: 128 for legacy DDS, 148 for DX10. */
  dataOffset: number;
  /**
   * Expected payload bytes, or `null` when the DXGI format is unknown and the
   * size cannot be derived safely.
   */
  payloadSize: number | null;
}

export interface ParsedDds extends DdsInfo {
  /** Raw mip data (the DDS header is removed). */
  data: Buffer;
}

const DDSD_MIPMAPCOUNT = 0x20000;
const DDSCAPS2_CUBEMAP = 0x200;
const DDS_RESOURCE_MISC_TEXTURECUBE = 0x4;
const D3D10_RESOURCE_DIMENSION_TEXTURE2D = 3;

const LEGACY_FOURCC: Record<string, number> = {
  DXT1: 71,
  DXT3: 74,
  DXT5: 77,
  BC4U: 80,
  BC5U: 83,
  ATI1: 80,
  ATI2: 83,
};

/** Reads metadata from a DDS header (128 bytes, or 148 with the DX10 extension). */
export function readDdsInfo(header: Buffer, label: string): DdsInfo {
  const LEGACY_HEADER_SIZE = DDS_TOTAL_HEADER_SIZE - 20;
  if (header.length < LEGACY_HEADER_SIZE || header.toString('latin1', 0, 4) !== 'DDS ') {
    throw new Error(`${label}: not a DDS file`);
  }

  const flags = header.readUInt32LE(8);
  const declaredMips = header.readUInt32LE(28);
  const mipCount = flags & DDSD_MIPMAPCOUNT ? Math.max(1, declaredMips) : 1;
  const caps2 = header.readUInt32LE(112);
  const legacyCube = (caps2 & DDSCAPS2_CUBEMAP) !== 0;

  const fourCC = header.toString('latin1', 84, 88).replace(/\0+$/, '');
  let dxgiFormat: number;
  let isCubemap = legacyCube;
  let dataOffset = LEGACY_HEADER_SIZE;

  if (fourCC === 'DX10') {
    if (header.length < DDS_TOTAL_HEADER_SIZE) {
      throw new Error(`${label}: truncated DDS DX10 header`);
    }
    dataOffset = DDS_TOTAL_HEADER_SIZE;
    dxgiFormat = header.readUInt32LE(128);
    const dimension = header.readUInt32LE(132);
    const miscFlag = header.readUInt32LE(136);
    const arraySize = header.readUInt32LE(140) || 1;
    isCubemap = isCubemap || (miscFlag & DDS_RESOURCE_MISC_TEXTURECUBE) !== 0;
    if (dimension !== D3D10_RESOURCE_DIMENSION_TEXTURE2D) {
      throw new Error(`${label}: DDS resource dimension ${dimension} is not a 2D texture`);
    }
    if (isCubemap ? arraySize !== 6 : arraySize !== 1) {
      throw new Error(`${label}: DDS texture arrays are not supported (array size ${arraySize})`);
    }
  } else {
    if (fourCC === '' || fourCC === '0') {
      throw new Error(`${label}: uncompressed DDS files are not supported; use a BC format`);
    }
    const format = LEGACY_FOURCC[fourCC];
    if (format === undefined) {
      throw new Error(`${label}: unsupported DDS pixel format ${JSON.stringify(fourCC)}`);
    }
    dxgiFormat = format;
  }

  const height = header.readUInt32LE(12);
  const width = header.readUInt32LE(16);
  if (width === 0 || height === 0) {
    throw new Error(`${label}: DDS has zero extent`);
  }
  if (width > 0xffff || height > 0xffff) {
    throw new Error(`${label}: DDS extent ${width}x${height} does not fit a BA2 u16 field`);
  }
  if (!Number.isInteger(dxgiFormat) || dxgiFormat < 1 || dxgiFormat > 0xff) {
    throw new Error(`${label}: DXGI format ${dxgiFormat} does not fit a BA2 u8 field`);
  }
  if (mipCount > 0xff) {
    throw new Error(`${label}: mip count ${mipCount} does not fit a BA2 u8 field`);
  }

  return {
    width,
    height,
    mipCount,
    dxgiFormat,
    isCubemap,
    tileMode: TILE_MODE_PC,
    dataOffset,
    payloadSize: texturePayloadSize(dxgiFormat, width, height, mipCount, isCubemap),
  };
}

/** Parses a complete DDS file and returns its metadata plus raw mip data. */
export function parseDdsForWriter(data: Buffer, label: string): ParsedDds & { payloadSize: number } {
  const info = readDdsInfo(data, label);
  const payload = data.subarray(info.dataOffset);
  if (payload.length === 0) throw new Error(`${label}: DDS has no mip payload`);
  if (info.payloadSize !== null && payload.length !== info.payloadSize) {
    throw new Error(
      `${label}: DDS payload is ${payload.length} bytes but ${info.payloadSize} bytes were expected`,
    );
  }
  return { ...info, payloadSize: payload.length, data: payload };
}
