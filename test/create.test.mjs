import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  Ba2Archive,
  createArchive,
  Ba2Writer,
  compileFilter,
  entryCompression,
  entryUnpackedSize,
  extractArchive,
  mipChainSize,
  mipLevelSize,
  buildDdsHeader,
  ba2PathHashes,
} from '../dist/index.js';

const FIXTURE_DIR = path.join(import.meta.dirname, 'fixtures');
const manifest = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'manifest.json'), 'utf8'));
const gnrlPath = path.join(FIXTURE_DIR, manifest.gnrl.file);
const dx10Path = path.join(FIXTURE_DIR, manifest.dx10.file);
const DDS_HEADER_SIZE = 148;

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ba2-${label}-`));
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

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

function readFixtureEntries(archivePath, kind) {
  const archive = Ba2Archive.open(archivePath);
  try {
    return archive.entries.map(entry => {
      const data = archive.readEntry(entry);
      return { entry, data };
    });
  } finally {
    archive.close();
  }
}

test('create: GNRL archive with zlib compression', async () => {
  const srcDir = tempDir('gnrl-src');
  // Copy fixture files to source dir
  for (const entry of manifest.gnrl.entries) {
    if (entry.size === 0) continue; // Archive2 skips empty files
    const targetPath = path.join(srcDir, entry.path);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const originalArchive = Ba2Archive.open(gnrlPath);
    try {
      const matchingEntry = originalArchive.entries.find(e => e.path === entry.path);
      const data = originalArchive.readEntry(matchingEntry);
      fs.writeFileSync(targetPath, data);
    } finally {
      originalArchive.close();
    }
  }

  const outPath = path.join(tempDir('gnrl-out'), 'created-gnrl.ba2');
  await createArchive(outPath, srcDir, { format: 'GNRL', compression: 'zlib' });

  // Verify the created archive
  const created = Ba2Archive.open(outPath);
  try {
    assert.equal(created.header.kind, 'GNRL');
    assert.equal(created.header.version, 8); // Archive2 writes version 8
    assert.equal(created.entries.length, manifest.gnrl.entries.filter(e => e.size > 0).length);
    
    for (const entry of created.entries) {
      const expected = manifest.gnrl.entries.find(e => e.path === entry.path);
      assert.ok(expected, `entry ${entry.path} not in manifest`);
      const data = created.readEntry(entry);
      assert.equal(data.length, expected.size);
      assert.equal(sha256(data), expected.sha256, entry.path);
      assert.ok(entry.packedSize > 0, 'payload should be compressed');
    }
  } finally {
    created.close();
  }
});

test('create: GNRL archive with no compression', async () => {
  const srcDir = tempDir('gnrl-src-none');
  for (const entry of manifest.gnrl.entries) {
    if (entry.size === 0) continue;
    const targetPath = path.join(srcDir, entry.path);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const originalArchive = Ba2Archive.open(gnrlPath);
    try {
      const matchingEntry = originalArchive.entries.find(e => e.path === entry.path);
      const data = originalArchive.readEntry(matchingEntry);
      fs.writeFileSync(targetPath, data);
    } finally {
      originalArchive.close();
    }
  }

  const outPath = path.join(tempDir('gnrl-out-none'), 'created-gnrl-none.ba2');
  await createArchive(outPath, srcDir, { format: 'GNRL', compression: 'none' });

  const created = Ba2Archive.open(outPath);
  try {
    assert.equal(created.header.kind, 'GNRL');
    for (const entry of created.entries) {
      assert.equal(entry.packedSize, 0, `${entry.path} should be stored uncompressed`);
      const data = created.readEntry(entry);
      const expected = manifest.gnrl.entries.find(e => e.path === entry.path);
      assert.equal(data.length, expected.size);
      assert.equal(sha256(data), expected.sha256, entry.path);
    }
  } finally {
    created.close();
  }
});

test('create: name and directory hashes match Bethesda Archive2', async () => {
  const cases = [
    ['Interface/Panel.swf', 0x648f2412, 0xd2fdf873],
    ['materials/Steel.bgsm', 0x48bd168e, 0x7d1e021b],
    ['textures/wall_d.dds', 0xf5b4fda1, 0xc0a5667f],
    ['scripts/config.txt', 0x65488edf, 0x40724840],
    ['root.txt', 0x37b02647, 0x00000000],
  ];
  for (const [file, nameHash, dirHash] of cases) {
    assert.deepEqual(ba2PathHashes(file), { nameHash, dirHash }, file);
  }
  assert.deepEqual(
    ba2PathHashes('\\Meshes\\a.nif\\'),
    ba2PathHashes('Meshes/a.nif'),
    'leading and trailing separators must not change the lookup key',
  );

  // The writer must embed the same values, not merely compute them.
  const outPath = path.join(tempDir('hash-out'), 'hashes.ba2');
  const writer = await Ba2Writer.open(outPath, { format: 'GNRL', compression: 'none' });
  try {
    for (const [file] of cases) {
      writer.addEntry(file, Buffer.from(file));
    }
    await writer.close();
  } catch (error) {
    await writer.abort();
    throw error;
  }

  const archive = Ba2Archive.open(outPath);
  try {
    for (const [file, nameHash, dirHash] of cases) {
      const entry = archive.entries.find((candidate) => candidate.path === file);
      assert.ok(entry, file);
      assert.equal(entry.nameHash, nameHash, `${file} nameHash`);
      assert.equal(entry.dirHash, dirHash, `${file} dirHash`);
    }
  } finally {
    archive.close();
  }
});

test('create: writer rejects duplicate entry lookup keys', async () => {
  const outPath = path.join(tempDir('duplicate-out'), 'dupes.ba2');
  const writer = await Ba2Writer.open(outPath, { format: 'GNRL', compression: 'none' });
  try {
    writer.addEntry('Meshes/a.nif', Buffer.from('one'));
    assert.throws(
      () => writer.addEntry('meshes\\A.NIF', Buffer.from('two')),
      /duplicate BA2 lookup key/,
    );
    writer.addEntry('dir/file.abcd1', Buffer.from('one'));
    assert.throws(
      () => writer.addEntry('dir/file.abcd2', Buffer.from('two')),
      /duplicate BA2 lookup key/,
    );
  } finally {
    await writer.abort();
  }
});

test('create: legacy DDS files keep their 128-byte header out of the payload', async () => {
  const srcDir = tempDir('legacy-dds-src');
  const payload = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const header = Buffer.alloc(128);
  header.write('DDS ', 0, 'latin1');
  header.writeUInt32LE(124, 4);
  header.writeUInt32LE(0x1 | 0x2 | 0x4 | 0x1000 | 0x80000, 8);
  header.writeUInt32LE(4, 12);
  header.writeUInt32LE(4, 16);
  header.writeUInt32LE(payload.length, 20);
  header.writeUInt32LE(1, 28);
  header.writeUInt32LE(32, 76);
  header.writeUInt32LE(0x4, 80);
  header.write('DXT1', 84, 'latin1');
  header.writeUInt32LE(0x1000, 108);
  fs.writeFileSync(path.join(srcDir, 'legacy.dds'), Buffer.concat([header, payload]));

  const outPath = path.join(tempDir('legacy-dds-out'), 'legacy.ba2');
  await createArchive(outPath, srcDir, { format: 'DX10', compression: 'none' });
  const archive = Ba2Archive.open(outPath);
  try {
    assert.equal(archive.entries.length, 1);
    const entry = archive.entries[0];
    assert.equal(entry.width, 4);
    assert.equal(entry.height, 4);
    assert.equal(entry.mipCount, 1);
    assert.equal(entry.dxgiFormat, 71);
    const rebuilt = archive.readEntry(entry);
    assert.equal(rebuilt.length, DDS_HEADER_SIZE + payload.length);
    assert.deepEqual(rebuilt.subarray(DDS_HEADER_SIZE), payload);
  } finally {
    archive.close();
  }
});

test('create: DDS headers use pitch for uncompressed formats and linear size for BC', () => {
  const uncompressed = buildDdsHeader({
    path: 'rgba.dds',
    width: 8,
    height: 4,
    mipCount: 1,
    dxgiFormat: 28,
    isCubemap: false,
  });
  assert.equal(uncompressed.readUInt32LE(8) & 0x8, 0x8, 'DDSD_PITCH');
  assert.equal(uncompressed.readUInt32LE(8) & 0x80000, 0, 'not DDSD_LINEARSIZE');
  assert.equal(uncompressed.readUInt32LE(8) & 0x20000, 0, 'single mip has no DDSD_MIPMAPCOUNT');
  assert.equal(uncompressed.readUInt32LE(20), 8 * 4, 'row pitch');

  const block = buildDdsHeader({
    path: 'bc1.dds',
    width: 8,
    height: 8,
    mipCount: 2,
    dxgiFormat: 71,
    isCubemap: false,
  });
  assert.equal(block.readUInt32LE(8) & 0x80000, 0x80000, 'DDSD_LINEARSIZE');
  assert.equal(block.readUInt32LE(8) & 0x8, 0, 'not DDSD_PITCH');
  assert.equal(block.readUInt32LE(8) & 0x20000, 0x20000, 'multi-mip DDSD_MIPMAPCOUNT');
  assert.equal(block.readUInt32LE(20), 32, 'top mip linear size for BC1');
});

test('create: output inside the source tree is not archived', async () => {
  const srcDir = tempDir('self-src');
  const outPath = path.join(srcDir, 'out.ba2');
  fs.writeFileSync(path.join(srcDir, 'a.txt'), 'hello');

  await createArchive(outPath, srcDir, { format: 'GNRL', compression: 'none' });
  await createArchive(outPath, srcDir, { format: 'GNRL', compression: 'none' });

  const archive = Ba2Archive.open(outPath);
  try {
    assert.deepEqual(archive.entries.map((entry) => entry.path), ['a.txt']);
  } finally {
    archive.close();
  }
});

test('create: DX10 archive from DDS files', async () => {
  const srcDir = tempDir('dx10-src');
  // Copy DDS fixture files
  for (const entry of manifest.dx10.entries) {
    const targetPath = path.join(srcDir, entry.path);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const originalArchive = Ba2Archive.open(dx10Path);
    try {
      const matchingEntry = originalArchive.entries.find(e => e.path === entry.path);
      const dds = originalArchive.readEntry(matchingEntry);
      fs.writeFileSync(targetPath, dds);
    } finally {
      originalArchive.close();
    }
  }

  const outPath = path.join(tempDir('dx10-out'), 'created-dx10.ba2');
  await createArchive(outPath, srcDir, { format: 'DX10', compression: 'zlib' });

  const created = Ba2Archive.open(outPath);
  try {
    assert.equal(created.header.kind, 'DX10');
    assert.equal(created.header.version, 8);
    assert.equal(created.entries.length, manifest.dx10.entries.length);
    
    for (const entry of created.entries) {
      const expected = manifest.dx10.entries.find(e => e.path === entry.path);
      assert.ok(expected, `entry ${entry.path} not in manifest`);
      assert.equal(entry.width, expected.width);
      assert.equal(entry.height, expected.height);
      assert.equal(entry.mipCount, expected.mips);
      assert.equal(entry.dxgiFormat, expected.format);
      assert.equal(entry.isCubemap, expected.cubemap);
      assert.equal(entry.tileMode, 8);
      
      const dds = created.readEntry(entry);
      assert.equal(dds.length, DDS_HEADER_SIZE + expected.payloadSize);
      assert.equal(sha256(dds.subarray(DDS_HEADER_SIZE)), expected.payloadSha256, entry.path);
    }
  } finally {
    created.close();
  }
});

test('create: round-trip GNRL extract and recreate', async () => {
  const srcDir = tempDir('roundtrip-src');
  const outPath = path.join(tempDir('roundtrip-out'), 'roundtrip.ba2');
  
  // Extract original
  await extractArchive(gnrlPath, { outDir: srcDir, threads: 1 });
  
  // Recreate
  await createArchive(outPath, srcDir, { format: 'GNRL', compression: 'zlib' });
  
  // Verify round-trip
  const original = Ba2Archive.open(gnrlPath);
  const recreated = Ba2Archive.open(outPath);
  try {
    const origEntries = original.entries.filter(e => e.unpackedSize > 0);
    assert.equal(recreated.entries.length, origEntries.length);
    
    for (const entry of recreated.entries) {
      const orig = origEntries.find(e => e.path === entry.path);
      assert.ok(orig, `entry ${entry.path} not in original`);
      const origData = original.readEntry(orig);
      const newData = recreated.readEntry(entry);
      assert.deepEqual(newData, origData, `${entry.path} data mismatch`);
    }
    const zeroLength = original.entries.filter((entry) => entryUnpackedSize(entry) === 0);
    assert.ok(zeroLength.length > 0, 'fixture should contain a zero-length entry');
    assert.ok(
      recreated.entries.every((entry) => entryUnpackedSize(entry) > 0),
      'Archive2 skips zero-length files, and so must the writer',
    );
  } finally {
    original.close();
    recreated.close();
  }
});

test('create: CLI create command', async () => {
  const cli = path.join(process.cwd(), 'dist', 'cli.js');
  const srcDir = tempDir('cli-src');
  const outPath = path.join(tempDir('cli-out'), 'cli-created.ba2');
  
  // Create source files
  fs.writeFileSync(path.join(srcDir, 'test.txt'), 'Hello BA2');
  fs.writeFileSync(path.join(srcDir, 'data.bin'), Buffer.from([0,1,2,3,4,5]));
  fs.mkdirSync(path.join(srcDir, 'subdir'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'subdir', 'nested.txt'), 'Nested');
  
  const output = execFileSync(process.execPath, [
    cli, 'create', outPath, srcDir, '--format', 'GNRL', '--compression', 'zlib'
  ], { encoding: 'utf8' });
  
  const created = Ba2Archive.open(outPath);
  try {
    assert.equal(created.entries.length, 3);
    const paths = created.entries.map(e => e.path).sort();
    assert.deepEqual(paths, ['data.bin', 'subdir/nested.txt', 'test.txt']);
    
    const txtEntry = created.entries.find(e => e.path === 'test.txt');
    const txtData = created.readEntry(txtEntry);
    assert.equal(txtData.toString('utf8'), 'Hello BA2');
  } finally {
    created.close();
  }
});

test('create: auto-detect, mixed content and skipNonDds', async () => {
  const srcDir = tempDir('auto-src');
  const outPath = path.join(tempDir('auto-out'), 'auto.ba2');

  // Copy the DX10 fixture's textures into a loose tree.
  const originalArchive = Ba2Archive.open(dx10Path);
  try {
    for (const entry of originalArchive.entries) {
      const targetPath = path.join(srcDir, entry.path);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, originalArchive.readEntry(entry));
    }
  } finally {
    originalArchive.close();
  }
  fs.writeFileSync(path.join(srcDir, 'readme.txt'), 'Readme');

  // Opting in skips it explicitly; this also gives us an existing archive to
  // prove a later failed create cannot truncate.
  await createArchive(outPath, srcDir, {
    format: 'DX10',
    compression: 'zlib',
    skipNonDds: true,
  });
  const before = fs.readFileSync(outPath);

  // A mixed tree must not silently drop the text file, and must leave the
  // existing archive untouched.
  await assert.rejects(
    createArchive(outPath, srcDir, { format: 'DX10', compression: 'zlib' }),
    /refusing to skip 1 non-DDS file/,
  );
  assert.deepEqual(fs.readFileSync(outPath), before, 'a rejected create must preserve the old archive');

  const created = Ba2Archive.open(outPath);
  try {
    assert.equal(created.header.kind, 'DX10');
    assert.ok(created.entries.length > 0);
    assert.ok(created.entries.every((entry) => entry.path.endsWith('.dds')));
  } finally {
    created.close();
  }
});

test('create: buffered Ba2Writer entries', async () => {
  const outPath = path.join(tempDir('writer-out'), 'writer.ba2');
  
  const writer = Ba2Writer.open(outPath, { format: 'GNRL', compression: 'zlib' });
  try {
    writer.addEntry('file1.txt', Buffer.from('Hello'));
    writer.addEntry('file2.bin', Buffer.from([1,2,3,4]));
    writer.addEntry('subdir/file3.txt', Buffer.from('World'));
  } finally {
    await writer.close();
  }
  
  const archive = Ba2Archive.open(outPath);
  try {
    assert.equal(archive.entries.length, 3);
    const paths = archive.entries.map(e => e.path).sort();
    assert.deepEqual(paths, ['file1.txt', 'file2.bin', 'subdir/file3.txt']);
    
    const file1Entry = archive.entries.find(e => e.path === 'file1.txt');
    const file1 = archive.readEntry(file1Entry);
    assert.equal(file1.toString('utf8'), 'Hello');
  } finally {
    archive.close();
  }
});

test('create: Ba2Writer with DX10 from raw texture data', async () => {
  const outPath = path.join(tempDir('writer-dx10-out'), 'writer-dx10.ba2');
  
  // Create a minimal BC1 texture (4x4, 1 mip = 16 bytes)
  const bc1Data = Buffer.alloc(16);
  bc1Data.fill(0xFF);
  
  const writer = Ba2Writer.open(outPath, { format: 'DX10', compression: 'zlib' });
  try {
    await writer.addTexture({
      path: 'textures/test.dds',
      width: 4,
      height: 4,
      mipCount: 1,
      dxgiFormat: 71, // BC1_UNORM
      isCubemap: false,
      tileMode: 8,
      mipData: [bc1Data],
    });
  } finally {
    await writer.close();
  }
  
  const archive = Ba2Archive.open(outPath);
  try {
    assert.equal(archive.entries.length, 1);
    const entry = archive.entries[0];
    assert.equal(entry.kind, 'DX10');
    assert.equal(entry.width, 4);
    assert.equal(entry.height, 4);
    assert.equal(entry.mipCount, 1);
    assert.equal(entry.dxgiFormat, 71);
    
    const dds = archive.readEntry(entry);
    assert.equal(dds.length, DDS_HEADER_SIZE + 16);
    assert.equal(dds.toString('latin1', 0, 4), 'DDS ');
  } finally {
    archive.close();
  }
});

test('create: LZ4 compression (Starfield v3)', async () => {
  const srcDir = tempDir('lz4-src');
  // Repetitive content so LZ4 matches actually win; a short unique string
  // cannot shrink below its input size.
  const content = 'LZ4 block test payload, highly repetitive. '.repeat(24);
  fs.writeFileSync(path.join(srcDir, 'test.txt'), content);

  const outPath = path.join(tempDir('lz4-out'), 'lz4.ba2');
  await createArchive(outPath, srcDir, { format: 'GNRL', compression: 'lz4', version: 3 });

  const archive = Ba2Archive.open(outPath);
  try {
    assert.equal(archive.header.version, 3);
    assert.equal(archive.header.kind, 'GNRL');
    assert.equal(archive.header.compressionMethod, 3);
    const entry = archive.entries[0];
    assert.ok(entry.packedSize > 0);
    assert.ok(entry.packedSize < entry.unpackedSize);
    // The reader decodes LZ4 (method 3) and returns the original bytes.
    assert.equal(archive.readEntry(entry).toString('utf8'), content);
  } finally {
    archive.close();
  }
});
test('create: DX10 LZ4 archive compresses every chunk', async () => {
  const outPath = path.join(tempDir('lz4-dx10-out'), 'dx10-lz4.ba2');

  // 128x128 BC1 with a full mip chain. With a 64 pixel chunk threshold the top
  // mip gets its own chunk and the remaining mips share the second one, so the
  // archive has two independently compressed LZ4 blocks.
  const mipData = [];
  let width = 128;
  let height = 128;
  for (let level = 0; level < 8; level++) {
    const size = mipLevelSize(71, width, height);
    const mip = Buffer.alloc(size);
    for (let i = 0; i < size; i++) mip[i] = (i * 7) & 0x3f;
    mipData.push(mip);
    width = Math.max(1, width >> 1);
    height = Math.max(1, height >> 1);
  }

  const writer = Ba2Writer.open(outPath, {
    format: 'DX10',
    compression: 'lz4',
    version: 3,
    singleMipChunkSize: 64,
  });
  try {
    await writer.addTexture({
      path: 'textures/tiles.dds',
      width: 128,
      height: 128,
      mipCount: 8,
      dxgiFormat: 71,
      isCubemap: false,
      tileMode: 8,
      mipData,
    });
  } finally {
    await writer.close();
  }

  const archive = Ba2Archive.open(outPath);
  try {
    assert.equal(archive.header.version, 3);
    assert.equal(archive.header.compressionMethod, 3);
    assert.equal(archive.compression, 'lz4');

    const [entry] = archive.entries;
    assert.equal(entry.kind, 'DX10');
    assert.deepEqual(entry.chunks.map((chunk) => [chunk.startMip, chunk.endMip]), [[0, 0], [1, 7]]);
    for (const chunk of entry.chunks) {
      assert.ok(chunk.packedSize > 0, 'every chunk should be LZ4 compressed');
      assert.ok(chunk.packedSize < chunk.unpackedSize, 'LZ4 should shrink this data');
    }

    const dds = archive.readEntry(entry);
    assert.equal(dds.toString('latin1', 0, 4), 'DDS ');
    assert.ok(dds.subarray(DDS_HEADER_SIZE).equals(Buffer.concat(mipData)));
  } finally {
    archive.close();
  }
});

test('create: LZ4 keeps incompressible payloads readable', async () => {
  const srcDir = tempDir('lz4-noise-src');
  const noise = crypto.randomBytes(4096);
  fs.writeFileSync(path.join(srcDir, 'noise.bin'), noise);
  const outPath = path.join(tempDir('lz4-noise-out'), 'noise.ba2');

  await createArchive(outPath, srcDir, { format: 'GNRL', compression: 'lz4', version: 3 });

  const archive = Ba2Archive.open(outPath);
  try {
    const [entry] = archive.entries;
    // LZ4 framing can grow random data; the block is stored anyway (exactly
    // what zlib archives do with their "Default" mode) and still decodes.
    assert.ok(entry.packedSize > 0);
    assert.equal(entryCompression(entry, archive.compression), 'lz4');
    assert.ok(archive.readEntry(entry).equals(noise));
  } finally {
    archive.close();
  }
});

test('create: LZ4 only exists for Starfield version 3', async () => {
  const srcDir = tempDir('lz4-version-src');
  fs.writeFileSync(path.join(srcDir, 'file.txt'), 'compressed payload');
  const outPath = path.join(tempDir('lz4-version-out'), 'wrong.ba2');

  await assert.rejects(
    createArchive(outPath, srcDir, { format: 'GNRL', compression: 'lz4', version: 8 }),
    /LZ4 compression requires archive version 3/,
  );

  // Version 3 with zlib keeps method 0 in the header.
  await createArchive(outPath, srcDir, { format: 'GNRL', compression: 'zlib', version: 3 });
  const archive = Ba2Archive.open(outPath);
  try {
    assert.equal(archive.header.version, 3);
    assert.equal(archive.header.compressionMethod, 0);
    assert.equal(archive.compression, 'zlib');
    assert.equal(archive.readEntry(0).toString('utf8'), 'compressed payload');
  } finally {
    archive.close();
  }
});
