/**
 * Bethesda's BA2 name hashes.
 *
 * The game looks files up by `(dirHash, nameHash, extension)`, not by the
 * name table, so these values have to match the engine exactly. The algorithm
 * is the one libbsarch calls `CreateHashFO4`: a CRC32 table update over the
 * ASCII-lowercased bytes, with `/` normalised to `\` and bytes above 0x7f
 * skipped. The file hash covers the file name **without** its extension; the
 * directory hash covers the directory part only (the root directory hashes to
 * zero). The extension is stored separately as four Latin-1 bytes.
 *
 * This is deliberately not FNV-1a: archives written with FNV hashes parse, but
 * the game cannot find any of their files.
 */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

/** Bethesda's hash over one path component (or a whole path). */
export function ba2Hash(text: string): number {
  let hash = 0;
  for (const raw of Buffer.from(text, 'utf8')) {
    if (raw > 0x7f) continue;
    let byte = raw;
    if (byte >= 0x41 && byte <= 0x5a) byte += 0x20; // ASCII lowercase
    if (byte === 0x2f) byte = 0x5c; // '/' -> '\'
    hash = ((hash >>> 8) ^ CRC32_TABLE[(hash ^ byte) & 0xff]!) >>> 0;
  }
  return hash >>> 0;
}

export interface Ba2PathHashes {
  /** Hash of the file name with the extension removed. */
  nameHash: number;
  /** Hash of the directory part; zero for files in the archive root. */
  dirHash: number;
}

/**
 * Hashes an archive path (`textures/wall_d.dds`) the way Fallout 4/76 and
 * Starfield look it up. `\` separators are accepted and normalised.
 */
export function ba2PathHashes(entryPath: string): Ba2PathHashes {
  const normalized = entryPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const slash = normalized.lastIndexOf('/');
  const base = slash < 0 ? normalized : normalized.slice(slash + 1);
  const directory = slash < 0 ? '' : normalized.slice(0, slash);
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return {
    nameHash: ba2Hash(stem),
    dirHash: ba2Hash(directory),
  };
}
