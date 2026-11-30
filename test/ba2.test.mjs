import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import zlib from 'node:zlib';
import {
  Ba2Archive,
  Ba2Writer,
  compileFilter,
  entryCompression,
  extractArchive,
  mipChainSize,
  mipLevelSize,
  openArchiveBuffer,
} from '../dist/index.js';

const FIXTURE_DIR = path.join(import.meta.dirname, 'fixtures');
const manifest = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'manifest.json'), 'utf8'));
const gnrlPath = path.join(FIXTURE_DIR, manifest.gnrl.file);
const dx10Path = path.join(FIXTURE_DIR, manifest.dx10.file);
const lz4Path = path.join(FIXTURE_DIR, manifest.lz4.file);
const rawDeflatePath = path.join(FIXTURE_DIR, manifest.rawDeflate.file);
const DDS_HEADER_SIZE = 148;

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ba2-${label}-`));
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** Relative POSIX path -> absolute path for every file below `root`. */
function walk(root) {
  const files = new Map();
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else files.set(path.relative(root, full).split(path.sep).join('/'), full);
    }
  };
  visit(root);
  return files;
}

function patchedFixture(source, label, patch) {
  const target = path.join(tempDir(label), 'broken.ba2');
  const data = fs.readFileSync(source);
  patch(data);
  fs.writeFileSync(target, data);
  return target;
}

test('fixtures: GNRL header, records and name table', () => {
  const archive = Ba2Archive.open(gnrlPath);
  try {
    assert.equal(archive.header.kind, 'GNRL');
    assert.equal(archive.header.version, 1);
    assert.equal(archive.header.fileCount, manifest.gnrl.entries.length);
    assert.deepEqual(
      archive.entries.map((entry) => entry.path),
      manifest.gnrl.entries.map((entry) => entry.path),
    );
    const recordBytes = 36;
    for (const [index, entry] of archive.entries.entries()) {
      const expected = manifest.gnrl.entries[index];
      assert.equal(entry.kind, 'GNRL');
      assert.equal(entry.unpackedSize, expected.size);
      assert.equal(entry.packedSize > 0, expected.compressed);
      assert.equal(entry.extension, path.posix.extname(entry.path).slice(1));
      assert.ok(entry.offset >= 24 + recordBytes * archive.entries.length);
      assert.ok(
        entry.offset + (entry.packedSize || entry.unpackedSize) <= archive.header.nameTableOffset,
        `${entry.path} must stay inside the payload region`,
      );
    }

    const last = archive.entries.at(-1);
    assert.equal(
      last.offset + (last.packedSize || last.unpackedSize),
      archive.header.nameTableOffset,
      'payloads must end where the name table starts',
    );
  } finally {
    archive.close();
  }
});

test('fixtures: GNRL payloads are stored or zlib streams', () => {
  const archive = Ba2Archive.open(gnrlPath);
  try {
    for (const [index, entry] of archive.entries.entries()) {
      const expected = manifest.gnrl.entries[index];
      const data = archive.readEntry(entry);
      assert.equal(data.length, expected.size);
      assert.equal(sha256(data), expected.sha256, entry.path);
    }

    const stored = archive.entries.find((entry) => entry.packedSize === 0 && entry.unpackedSize > 0);
    assert.ok(stored, 'the fixture contains one entry stored without compression');

    const text = archive.entries.find((entry) => entry.path.endsWith('.txt'));
    assert.ok(text.packedSize > 0, 'the text entry is zlib compressed');
    const lines = archive.readEntry(text).toString('utf8').split('\n');
    assert.equal(lines[0], 'BA2 fixture archive');
    assert.equal(lines[1], 'format=GNRL');

    const empty = archive.entries.find((entry) => entry.path.endsWith('empty.bin'));
    assert.equal(empty.unpackedSize, 0);
    assert.equal(archive.readEntry(empty).length, 0);
  } finally {
    archive.close();
  }
});

test('fixtures: DX10 records, chunks and generated DDS headers', () => {
  const archive = Ba2Archive.open(dx10Path);
  try {
    assert.equal(archive.header.kind, 'DX10');
    assert.equal(archive.entries.length, manifest.dx10.entries.length);

    for (const [index, entry] of archive.entries.entries()) {
      const expected = manifest.dx10.entries[index];
      assert.equal(entry.kind, 'DX10');
      assert.equal(entry.path, expected.path);
      assert.equal(entry.width, expected.width);
      assert.equal(entry.height, expected.height);
      assert.equal(entry.mipCount, expected.mips);
      assert.equal(entry.dxgiFormat, expected.format);
      assert.equal(entry.isCubemap, expected.cubemap);
      assert.equal(entry.tileMode, 8);
      assert.deepEqual(
        entry.chunks.map((chunk) => [chunk.startMip, chunk.endMip, chunk.packedSize > 0]),
        expected.chunks.map((chunk) => [chunk.startMip, chunk.endMip, chunk.compressed]),
      );

      const chunkBytes = entry.chunks.reduce((sum, chunk) => sum + chunk.unpackedSize, 0);
      assert.equal(chunkBytes, expected.payloadSize);
      if (entry.isCubemap) {
        assert.equal(
          chunkBytes,
          6 * mipChainSize(entry.dxgiFormat, entry.width, entry.height, entry.mipCount),
          'cubemaps store six faces',
        );
      } else {
        assert.equal(
          chunkBytes,
          mipChainSize(entry.dxgiFormat, entry.width, entry.height, entry.mipCount),
        );
      }

      const dds = archive.readEntry(entry);
      assert.equal(dds.length, DDS_HEADER_SIZE + expected.payloadSize);
      assert.equal(sha256(dds.subarray(DDS_HEADER_SIZE)), expected.payloadSha256);
      assert.equal(dds.toString('latin1', 0, 4), 'DDS ');
      assert.equal(dds.readUInt32LE(4), 124);
      assert.equal(dds.readUInt32LE(12), entry.height);
      assert.equal(dds.readUInt32LE(16), entry.width);
      assert.equal(dds.readUInt32LE(20), mipLevelSize(entry.dxgiFormat, entry.width, entry.height));
      assert.equal(dds.readUInt32LE(28), entry.mipCount);
      assert.equal(dds.toString('latin1', 84, 88), 'DX10');
      assert.equal(dds.readUInt32LE(128), entry.dxgiFormat);
      assert.equal(dds.readUInt32LE(132), 3); // D3D10_RESOURCE_DIMENSION_TEXTURE2D
      assert.equal(dds.readUInt32LE(136), entry.isCubemap ? 0x4 : 0);
      assert.equal(dds.readUInt32LE(140), entry.isCubemap ? 6 : 1);
      assert.equal(dds.readUInt32LE(112), entry.isCubemap ? 0xfe00 : 0); // caps2
    }
  } finally {
    archive.close();
  }
});

test('fixtures: summary reports formats, cubemaps and compression', () => {
  const textures = Ba2Archive.open(dx10Path);
  try {
    const summary = textures.summary();
    assert.equal(summary.fileCount, 3);
    assert.equal(summary.cubemaps, 1);
    assert.equal(summary.nonPcTiling, 0);
    assert.deepEqual(
      summary.formats.map((format) => format.name).sort(),
      ['BC1_UNORM', 'BC3_UNORM', 'BC5_UNORM'],
    );
    assert.equal(
      summary.unpackedBytes,
      manifest.dx10.entries.reduce((sum, entry) => sum + entry.payloadSize, 0),
    );
  } finally {
    textures.close();
  }

  const general = Ba2Archive.open(gnrlPath);
  try {
    const summary = general.summary();
    assert.equal(summary.fileCount, 4);
    assert.equal(summary.compressedFiles, 2);
    assert.deepEqual(
      summary.extensions.map((item) => item.extension),
      ['swf', 'bgsm', 'txt', 'bin'],
    );
  } finally {
    general.close();
  }
});

test('fixtures: extraction writes exactly the manifest bytes', async () => {
  for (const [file, expected] of [
    [gnrlPath, manifest.gnrl.entries],
    [dx10Path, manifest.dx10.entries],
  ]) {
    const out = tempDir(path.basename(file, '.ba2'));
    const result = await extractArchive(file, { outDir: out, threads: 1 });
    assert.equal(result.errors.length, 0);
    assert.equal(result.extracted, expected.length);
    assert.equal(result.selected, expected.length);
    assert.equal(result.bytes, expected.reduce((sum, entry) => sum + entry.size, 0));

    const files = walk(out);
    assert.equal(files.size, expected.length);
    for (const entry of expected) {
      const written = files.get(entry.path);
      assert.ok(written, `${entry.path} should exist`);
      const data = fs.readFileSync(written);
      assert.equal(data.length, entry.size);
      if (entry.kind === 'DX10') {
        // The DDS header is generated; the mip payload must match byte for byte.
        assert.equal(sha256(data.subarray(DDS_HEADER_SIZE)), entry.payloadSha256, entry.path);
      } else {
        assert.equal(sha256(data), entry.sha256, entry.path);
      }
    }
  }
});

test('fixtures: parallel workers produce byte identical files', async () => {
  const single = tempDir('single');
  const parallel = tempDir('parallel');
  const a = await extractArchive(dx10Path, { outDir: single, threads: 1 });
  const b = await extractArchive(dx10Path, { outDir: parallel, threads: 4 });
  assert.equal(a.errors.length, 0);
  assert.equal(b.errors.length, 0);
  assert.equal(a.extracted, b.extracted);
  assert.equal(b.threads, 3, 'worker count is capped by the entry count');

  const left = walk(single);
  const right = walk(parallel);
  assert.deepEqual([...left.keys()].sort(), [...right.keys()].sort());
  for (const [name, file] of left) {
    assert.deepEqual(fs.readFileSync(file), fs.readFileSync(right.get(name)), name);
  }
});

test('fixtures: filters match nested paths and are case insensitive', async () => {
  assert.equal(compileFilter('*.txt')({ path: 'scripts/config.txt' }), true);
  assert.equal(compileFilter('*.txt')({ path: 'textures/wall.dds' }), false);
  assert.equal(compileFilter('TEXTURES/*.DDS')({ path: 'textures/wall_d.dds' }), true);
  assert.equal(compileFilter('materials/*.bgsm')({ path: 'materials/steel.bgsm' }), true);

  const out = tempDir('filter');
  const textures = await extractArchive(dx10Path, {
    outDir: out,
    filter: '*.dds',
    threads: 2,
  });
  assert.equal(textures.errors.length, 0);
  assert.equal(textures.selected, 3);
  assert.equal(textures.extracted, 3);
  assert.equal(walk(out).size, 3);

  const text = await extractArchive(gnrlPath, { outDir: tempDir('filter-txt'), filter: '*.txt' });
  assert.equal(text.selected, 1);
  assert.equal(text.extracted, 1);

  const none = await extractArchive(gnrlPath, { outDir: tempDir('filter-none'), filter: '*.nif' });
  assert.equal(none.selected, 0);
  assert.equal(none.extracted, 0);
  assert.equal(none.errors.length, 0);
});

test('fixtures: flat, overwrite and dry run', async () => {
  const out = tempDir('flat');
  const flat = await extractArchive(gnrlPath, { outDir: out, flat: true, threads: 1 });
  assert.equal(flat.extracted, 4);
  assert.deepEqual(
    [...walk(out).keys()].sort(),
    ['config.txt', 'empty.bin', 'panel.swf', 'steel.bgsm'],
  );

  const nested = tempDir('overwrite');
  const first = await extractArchive(gnrlPath, { outDir: nested, threads: 1 });
  assert.equal(first.extracted, 4);
  const second = await extractArchive(gnrlPath, { outDir: nested, threads: 1 });
  assert.equal(second.extracted, 0);
  assert.equal(second.skipped, 4);
  const forced = await extractArchive(gnrlPath, { outDir: nested, threads: 1, overwrite: true });
  assert.equal(forced.extracted, 4);
  assert.equal(forced.skipped, 0);

  const dry = tempDir('dry');
  const dryRun = await extractArchive(dx10Path, { outDir: dry, dryRun: true });
  assert.equal(dryRun.extracted, 3);
  assert.equal(dryRun.errors.length, 0);
  assert.equal(dryRun.threads, 0);
  assert.equal(walk(dry).size, 0);
});

test('fixtures: archives can be read from memory', () => {
  const source = fs.readFileSync(dx10Path);
  const fromBuffer = openArchiveBuffer(source);
  const fromFile = Ba2Archive.open(dx10Path);
  try {
    assert.equal(fromBuffer.header.kind, 'DX10');
    assert.equal(fromBuffer.readEntry(0).length, fromFile.readEntry(0).length);
  } finally {
    fromBuffer.close();
    fromFile.close();
  }

  // The buffer adapter must reject the same truncations as the file adapter.
  assert.throws(() => openArchiveBuffer(source.subarray(0, 100)), /record table|truncated|end of archive/);
});

test('fixtures: extraction refuses a symlinked parent directory', async () => {
  const work = tempDir('symlink');
  const outside = tempDir('symlink-outside');
  const archivePath = path.join(work, 'link.ba2');
  const writer = Ba2Writer.open(archivePath, { format: 'GNRL', compression: 'none' });
  writer.addEntry('link/evil.txt', Buffer.from('escaped'));
  await writer.close();

  const out = path.join(work, 'out');
  fs.mkdirSync(out);
  try {
    fs.symlinkSync(outside, path.join(out, 'link'), 'junction');
  } catch (error) {
    const code = error.code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'UNKNOWN') return;
    throw error;
  }

  const result = await extractArchive(archivePath, { outDir: out, threads: 1 });
  assert.equal(result.extracted, 0);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0].message, /outside the output directory/);
  assert.equal(fs.existsSync(path.join(outside, 'evil.txt')), false);
});

test('fixtures: malformed archives fail with clear errors', async () => {
  const badMagic = patchedFixture(gnrlPath, 'magic', (data) => data.write('XXXX', 0, 'latin1'));
  assert.throws(() => Ba2Archive.open(badMagic), /not a BA2 archive/);

  const truncated = patchedFixture(gnrlPath, 'truncated', (data) => data.fill(0));
  fs.truncateSync(truncated, 12);
  assert.throws(() => Ba2Archive.open(truncated), /too small/);

  const wrongChunkHeader = patchedFixture(dx10Path, 'chunk-header', (data) =>
    data.writeUInt16LE(0x20, 0x18 + 14),
  );
  assert.throws(() => Ba2Archive.open(wrongChunkHeader), /unsupported texture chunk header size/);

  const tiled = patchedFixture(dx10Path, 'tiled', (data) => data.writeUInt8(4, 0x18 + 23));
  const tiledArchive = Ba2Archive.open(tiled);
  try {
    assert.equal(tiledArchive.entries[0].tileMode, 4);
    assert.throws(() => tiledArchive.readEntry(0), /Xbox tiled texture/);
  } finally {
    tiledArchive.close();
  }
  const tiledOut = tempDir('tiled');
  const tiledResult = await extractArchive(tiled, { outDir: tiledOut, threads: 1 });
  assert.equal(tiledResult.extracted, 2, 'the other two entries are still extractable');
  assert.equal(tiledResult.errors.length, 1);
  assert.equal(tiledResult.errors[0].path, 'textures/wall_d.dds');
  assert.match(tiledResult.errors[0].message, /Xbox tiled texture/);

  const badSizes = patchedFixture(gnrlPath, 'sizes', (data) => {
    const unpacked = data.readUInt32LE(0x18 + 28);
    data.writeUInt32LE(unpacked + 1, 0x18 + 28);
  });
  const badSizesArchive = Ba2Archive.open(badSizes);
  try {
    assert.throws(() => badSizesArchive.readEntry(0));
  } finally {
    badSizesArchive.close();
  }

  // A declared chunk size above the shared 1 GiB cap is rejected before
  // inflate/LZ4 starts allocating the destination buffer.
  const tooLarge = patchedFixture(gnrlPath, 'too-large', (data) => {
    data.writeUInt32LE(1073741825, 0x18 + 28);
  });
  const tooLargeArchive = Ba2Archive.open(tooLarge);
  try {
    assert.throws(() => tooLargeArchive.readEntry(0), /exceeds the .* byte limit/);
  } finally {
    tooLargeArchive.close();
  }

  // A payload whose declared size is far below its real inflated size must be
  // stopped by maxOutputLength instead of allocating first and checking later.
  const bomb = patchedFixture(gnrlPath, 'bomb', (data) => data.writeUInt32LE(8, 0x18 + 28));
  const bombArchive = Ba2Archive.open(bomb);
  try {
    assert.throws(() => bombArchive.readEntry(0), /inflate failed/);
  } finally {
    bombArchive.close();
  }

  // A file that shrinks after open must fail, not spin in the read loop.
  const shrinking = patchedFixture(gnrlPath, 'shrinking', () => {});
  const shrinkingArchive = Ba2Archive.open(shrinking);
  try {
    fs.truncateSync(shrinking, 100);
    assert.throws(() => shrinkingArchive.readEntry(0), /unexpected end of archive/);
  } finally {
    shrinkingArchive.close();
  }

  // A version 3 header cut off inside its 12-byte extension must be rejected.
  const shortV3 = patchedFixture(gnrlPath, 'short-v3', (data) => {
    data.writeUInt32LE(3, 4);
  });
  fs.truncateSync(shortV3, 28);
  assert.throws(() => Ba2Archive.open(shortV3), /truncated|too small/i);

  // Unknown versions have no known layout and must not be guessed.
  const future = patchedFixture(gnrlPath, 'future', (data) => data.writeUInt32LE(99, 4));
  assert.throws(() => Ba2Archive.open(future), /unsupported BA2 version 99/);
});

test('fixtures: hostile texture metadata is rejected', () => {
  const zeroDims = Ba2Archive.open(dx10Path);
  try {
    const entry = zeroDims.entries[0];
    entry.width = 0;
    assert.throws(() => zeroDims.readEntry(0), /zero dimensions/);
  } finally {
    zeroDims.close();
  }

  const emptyChunks = Ba2Archive.open(dx10Path);
  try {
    const entry = emptyChunks.entries[0];
    entry.chunks = [];
    assert.throws(() => emptyChunks.readEntry(0), /no mip chunks/);
  } finally {
    emptyChunks.close();
  }
});

test('fixtures: archive versions pick the right record table offset', () => {
  // Fallout 4 Next Gen reports version 7/8 but keeps the 24 byte header.
  const v7 = patchedFixture(gnrlPath, 'v7', (data) => data.writeUInt32LE(7, 4));
  const nextGen = Ba2Archive.open(v7);
  try {
    assert.equal(nextGen.header.version, 7);
    assert.equal(nextGen.header.extraHeaderBytes, 0);
    assert.equal(nextGen.header.recordTableOffset, 24);
    assert.equal(nextGen.entries.length, 4);
    assert.equal(nextGen.entries[0].path, 'interface/panel.swf');
    assert.equal(nextGen.readEntry(0).length, 1536);
  } finally {
    nextGen.close();
  }

  // Starfield v3 appends 12 header bytes, so a real v3 archive has its record
  // table 12 bytes further in and every absolute offset shifted. Rebuild the
  // fixture that way instead of only patching the version field.
  const extendHeader = (source, extraBytes, patchExtension) => {
    const original = fs.readFileSync(source);
    const out = Buffer.alloc(original.length + extraBytes);
    original.copy(out, 0, 0, 24);
    original.copy(out, 24 + extraBytes, 24);
    out.writeUInt32LE(3, 4);
    patchExtension?.(out);
    const nameOffset = Number(original.readBigUInt64LE(16));
    if (nameOffset !== 0) out.writeBigUInt64LE(BigInt(nameOffset + extraBytes), 16);
    const count = original.readUInt32LE(12);
    for (let i = 0; i < count; i++) {
      const base = 24 + extraBytes + i * 36;
      const offset = Number(out.readBigUInt64LE(base + 16));
      if (offset !== 0) out.writeBigUInt64LE(BigInt(offset + extraBytes), base + 16);
    }
    const target = path.join(tempDir('patched'), `v3-${extraBytes}.ba2`);
    fs.writeFileSync(target, out);
    return target;
  };

  // v3 with the zlib method: the record table is found 12 bytes in and the
  // payload still inflates.
  const zlibV3 = Ba2Archive.open(extendHeader(gnrlPath, 12, (out) => out.writeUInt32LE(0, 0x20)));
  try {
    assert.equal(zlibV3.header.extraHeaderBytes, 12);
    assert.equal(zlibV3.header.recordTableOffset, 36);
    assert.equal(zlibV3.header.compressionMethod, 0);
    assert.equal(zlibV3.entries[0].path, 'interface/panel.swf');
    assert.equal(zlibV3.readEntry(0).length, 1536);
  } finally {
    zlibV3.close();
  }

  // v3 with the LZ4 method: opening succeeds, but the zlib payload is not a
  // valid LZ4 block, so decoding must fail loudly.
  const lz4V3 = Ba2Archive.open(extendHeader(gnrlPath, 12, (out) => out.writeUInt32LE(3, 0x20)));
  try {
    assert.equal(lz4V3.header.compressionMethod, 3);
    assert.throws(() => lz4V3.readEntry(0), /LZ4/);
  } finally {
    lz4V3.close();
  }
});

test('fixtures: archives written by Bethesda Archive2', async () => {
  const archive2 = (name) => path.join(FIXTURE_DIR, 'archive2', name);
  const expectedHashes = {
    'interface/panel.swf': [0x648f2412, 0xd2fdf873],
    'materials/steel.bgsm': [0x48bd168e, 0x7d1e021b],
    'scripts/config.txt': [0x65488edf, 0x40724840],
    'textures/detail_n.dds': [0x29045b20, 0xc0a5667f],
    'textures/wall_d.dds': [0xf5b4fda1, 0xc0a5667f],
  };

  // General archive, version 8, zlib, no zero-length entry (Archive2 skips those).
  const general = Ba2Archive.open(archive2('general-v8.ba2'));
  try {
    assert.equal(general.header.version, 8);
    assert.equal(general.header.extraHeaderBytes, 0);
    assert.equal(general.header.recordTableOffset, 24);
    assert.equal(general.entries.length, manifest.gnrl.entries.filter((e) => e.size > 0).length);
    for (const entry of general.entries) {
      assert.equal(entry.chunkCount, 1);
      assert.equal(entry.chunkHeaderSize, 0x10);
      const expected = manifest.gnrl.entries.find((e) => e.path === entry.path);
      assert.ok(expected, entry.path);
      assert.deepEqual(
        [entry.nameHash, entry.dirHash],
        expectedHashes[entry.path.toLowerCase()],
        `${entry.path} hashes`,
      );
      assert.equal(sha256(general.readEntry(entry)), expected.sha256, entry.path);
    }
    // Archive2's default compression can grow a payload; it still inflates correctly.
    assert.ok(general.entries.some((entry) => entry.packedSize > entry.unpackedSize));
  } finally {
    general.close();
  }

  // DDS archive: official DX10 records built from this reader's DDS files.
  const textures = Ba2Archive.open(archive2('dds-v8.ba2'));
  try {
    assert.equal(textures.header.version, 8);
    assert.equal(textures.header.kind, 'DX10');
    assert.deepEqual(
      textures.entries.map((entry) => entry.path).sort(),
      ['textures/detail_n.dds', 'textures/wall_d.dds'],
    );
    for (const entry of textures.entries) {
      const expected = manifest.dx10.entries.find((e) => e.path === entry.path);
      assert.ok(expected, entry.path);
      assert.deepEqual(
        [entry.nameHash, entry.dirHash],
        expectedHashes[entry.path.toLowerCase()],
        `${entry.path} hashes`,
      );
      assert.equal(entry.dxgiFormat, expected.format);
      assert.equal(entry.width, expected.width);
      assert.equal(entry.height, expected.height);
      assert.equal(entry.mipCount, expected.mips);
      const dds = textures.readEntry(entry);
      assert.equal(dds.length, DDS_HEADER_SIZE + expected.payloadSize);
      assert.equal(sha256(dds.subarray(DDS_HEADER_SIZE)), expected.payloadSha256);
    }
  } finally {
    textures.close();
  }

  // No name table: entries still resolve to synthetic names and extract correctly.
  const noNames = Ba2Archive.open(archive2('nostrings-v8.ba2'));
  try {
    assert.equal(noNames.header.nameTableOffset, 0);
    assert.deepEqual(
      noNames.entries.map((entry) => entry.path),
      ['unnamed/0.dds', 'unnamed/1.dds', 'unnamed/2.dds'],
    );
    const source = Ba2Archive.open(dx10Path);
    const expected = new Set(source.entries.map((entry) => sha256(source.readEntry(entry))));
    source.close();
    for (const entry of noNames.entries) {
      assert.ok(expected.has(sha256(noNames.readEntry(entry))), entry.path);
    }

    const out = tempDir('archive2-names');
    const result = await extractArchive(archive2('nostrings-v8.ba2'), {
      outDir: out,
      threads: 1,
    });
    assert.equal(result.errors.length, 0);
    assert.deepEqual([...walk(out).keys()].sort(), [
      'unnamed/0.dds',
      'unnamed/1.dds',
      'unnamed/2.dds',
    ]);
  } finally {
    noNames.close();
  }
});

test('fixtures: CLI list and extract', () => {
  const cli = path.join(process.cwd(), 'dist', 'cli.js');

  const listed = execFileSync(process.execPath, [cli, 'list', dx10Path, '--json'], {
    encoding: 'utf8',
  });
  const rows = JSON.parse(listed);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => row.format).sort(), ['BC1_UNORM', 'BC3_UNORM', 'BC5_UNORM']);
  assert.equal(rows.filter((row) => row.cubemap).length, 1);
  assert.equal(rows[0].kind, 'DX10');

  const info = JSON.parse(
    execFileSync(process.execPath, [cli, 'info', gnrlPath, '--json'], { encoding: 'utf8' }),
  );
  assert.equal(info[0].fileCount, 4);

  const out = tempDir('cli');
  const output = execFileSync(
    process.execPath,
    [cli, 'extract', gnrlPath, '--out', out, '--threads', '1'],
    { encoding: 'utf8' },
  );
  assert.match(output, /4 extracted/);
  assert.equal(walk(out).size, 4);
});

test('fixtures: CLI rejects invalid numeric flags', () => {
  const cli = path.join(process.cwd(), 'dist', 'cli.js');
  const cases = [
    ['extract', gnrlPath, '--out', tempDir('bad-threads'), '--threads', 'abc'],
    ['extract', gnrlPath, '--out', tempDir('zero-threads'), '--threads', '0'],
    ['list', gnrlPath, '--limit', '1.5'],
    ['list', gnrlPath, '--limit', '-2'],
  ];
  for (const args of cases) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /^error: /);
    assert.doesNotMatch(result.stderr, /\n\s+at /, 'a usage error must not dump a stack trace');
  }
});

test('fixtures: Starfield v3 LZ4 archive reads end to end', () => {
  const archive = Ba2Archive.open(lz4Path);
  try {
    // v3 is the only version with the 12 byte header extension, and method 3
    // means every payload is a raw LZ4 block.
    assert.equal(archive.header.version, 3);
    assert.equal(archive.header.extraHeaderBytes, 12);
    assert.equal(archive.header.recordTableOffset, 36);
    assert.equal(archive.header.compressionMethod, 3);
    assert.equal(archive.compression, 'lz4');

    const summary = archive.summary();
    assert.equal(summary.compression, 'lz4');
    assert.equal(summary.compressedFiles, manifest.lz4.entries.length);

    assert.deepEqual(
      archive.entries.map((entry) => entry.path).sort(),
      manifest.lz4.entries.map((entry) => entry.path).sort(),
    );
    for (const entry of archive.entries) {
      const expected = manifest.lz4.entries.find((item) => item.path === entry.path);
      assert.ok(expected, entry.path);
      assert.equal(entryCompression(entry, archive.compression), 'lz4', entry.path);
      assert.ok(entry.packedSize > 0, `${entry.path} should be LZ4 compressed`);
      assert.ok(entry.packedSize < entry.unpackedSize, `${entry.path} should shrink`);
      assert.equal(sha256(archive.readEntry(entry)), expected.sha256, entry.path);
    }
  } finally {
    archive.close();
  }
});

test('fixtures: v3 LZ4 archive extracts and filters like any other', async () => {
  const out = tempDir('lz4-extract');
  const result = await extractArchive(lz4Path, { outDir: out, threads: 2 });
  assert.deepEqual(result.errors, []);
  assert.equal(result.extracted, manifest.lz4.entries.length);
  const files = walk(out);
  assert.deepEqual([...files.keys()].sort(), manifest.lz4.entries.map((entry) => entry.path).sort());
  for (const [relative, file] of files) {
    const expected = manifest.lz4.entries.find((entry) => entry.path === relative);
    assert.equal(sha256(fs.readFileSync(file)), expected.sha256, relative);
  }

  // Filters work on LZ4 archives too (the filter runs before decompression).
  const filtered = tempDir('lz4-filter');
  await extractArchive(lz4Path, { outDir: filtered, threads: 1, filter: '*.txt' });
  assert.deepEqual([...walk(filtered).keys()], ['scripts/config.txt']);
});

test('fixtures: raw deflate payloads fall back when zlib framing is missing', () => {
  const archive = Ba2Archive.open(rawDeflatePath);
  try {
    assert.equal(archive.header.version, 1);
    assert.equal(archive.compression, 'zlib');
    assert.equal(archive.entries.length, 1);
    const [entry] = archive.entries;
    assert.equal(entry.path, 'data.bin');
    assert.ok(entry.packedSize > 0);

    // The stored bytes really are bare deflate: zlib framing rejects them.
    const stored = archive.readStored(entry.offset, entry.packedSize);
    assert.throws(
      () => zlib.inflateSync(stored),
      /incorrect header check|unknown compression method/,
    );
    assert.equal(zlib.inflateRawSync(stored).length, entry.unpackedSize);

    const expected = manifest.rawDeflate.entries[0];
    assert.equal(sha256(archive.readEntry(entry)), expected.sha256);
  } finally {
    archive.close();
  }
});

test('fixtures: CLI reports LZ4 and zlib compression', () => {
  const cli = path.join(process.cwd(), 'dist', 'cli.js');
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

  // Archive level: the info command names the codec of the whole archive.
  assert.match(run('info', lz4Path), /compression : lz4/);
  assert.match(run('info', gnrlPath), /compression : zlib/);
  assert.match(run('info', rawDeflatePath), /compression : zlib/);

  // Entry level: list shows the codec (or "raw ") per entry and in JSON.
  assert.match(run('list', lz4Path), /\blz4\b\s+scripts\/config\.txt/);
  const rows = JSON.parse(run('list', lz4Path, '--json'));
  assert.deepEqual(rows.map((row) => row.compression), ['lz4', 'lz4']);
  assert.ok(rows.every((row) => row.compressed === true));

  const zlibRows = JSON.parse(run('list', gnrlPath, '--json'));
  assert.deepEqual(
    zlibRows.map((row) => row.compression),
    ['zlib', 'none', 'zlib', 'none'],
  );
  assert.match(run('list', gnrlPath), /\braw\b\s+materials\/steel\.bgsm/);
});
