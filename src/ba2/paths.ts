/**
 * Archive path normalisation shared by the reader, writer and extractor.
 *
 * BA2 names come from the archive (or from a caller) and are untrusted: they
 * may use backslashes, absolute drive letters, `..`, characters Windows cannot
 * create, or device names such as `CON`/`NUL`. Normalising here keeps every
 * consumer on one rule set instead of each re-implementing it.
 */

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Makes one path segment safe on every supported platform. */
export function sanitizePathSegment(part: string): string {
  let segment = part.replace(/[\0:*?"<>|]/g, '_').replace(/[. ]+$/g, '');
  if (!segment) return '_';
  if (WINDOWS_RESERVED.test(segment)) segment = `_${segment}`;
  return segment;
}

/** Normalises a stored path into a safe, relative, forward-slash path. */
export function normalizeEntryPath(raw: string): string {
  const parts = raw
    .replace(/\\/g, '/')
    .replace(/^[a-zA-Z]:/, '')
    .split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      out.pop();
      continue;
    }
    out.push(sanitizePathSegment(part));
  }
  return out.join('/');
}
