import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { crc32 as zcrc } from 'node:zlib';
import { planZip, writeZip, archiveNames, crc32Start, crc32Update, crc32Finish, readChunks } from '../src/zip.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');

async function build(entries, opts) {
  const plan = planZip(entries, opts);
  const parts = [];
  const n = await writeZip(plan, async (c) => { parts.push(Buffer.from(c)); });
  const bytes = Buffer.concat(parts);
  assert.equal(n, plan.total);
  assert.equal(bytes.length, plan.total, 'advertised length must match');
  return { plan, bytes };
}

const sample = () => [
  { name: 'hello.txt', file: new File([ 'hello world\n' ], 'hello.txt') },
  { name: 'big.bin', file: new File([ randomBytes(3 * 1024 * 1024 + 123) ], 'big.bin') },
  { name: 'hello.txt', file: new File([ 'second hello' ], 'hello.txt') },
  { name: 'ünï/cödé ✓.txt', file: new File([ 'unicode name' ], 'x') },
  { name: 'empty.dat', file: new File([], 'empty.dat') },
];

for (const forceZip64 of [false, true]) {
  test(`zip is valid for unzip, python and bsdtar (zip64=${forceZip64})`, async () => {
    const entries = sample();
    const { plan, bytes } = await build(entries, { forceZip64 });
    assert.equal(plan.zip64, forceZip64);
    const dir = mkdtempSync(join(tmpdir(), 'zip-'));
    const zipPath = join(dir, 'a.zip');
    writeFileSync(zipPath, bytes);

    execFileSync('unzip', ['-tq', zipPath]);
    const py = execFileSync('python3', ['-I', '-c', `
import zipfile, hashlib, json, sys
z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None
print(json.dumps({i.filename: hashlib.sha256(z.read(i)).hexdigest() for i in z.infolist()}))`, zipPath]).toString();
    const got = JSON.parse(py);
    const names = archiveNames(entries.map((e) => e.name));
    for (let i = 0; i < entries.length; i++) {
      const data = Buffer.from(await entries[i].file.arrayBuffer());
      assert.equal(got[names[i]], sha(data), names[i]);
    }
    execFileSync('bsdtar', ['-tf', zipPath]);
    const out = join(dir, 'out');
    execFileSync('unzip', ['-q', zipPath, '-d', out]);
    assert.ok(readdirSync(out).length >= 3);
  });
}

test('archive names are safe and unique', () => {
  assert.deepEqual(archiveNames(['a.txt', 'A.txt', 'a.txt', '../x', '..', 'dir/f', '']), ['a.txt', 'A (1).txt', 'a (2).txt', '.._x', '__', 'dir_f', 'file']);
});

test('crc32 matches zlib', () => {
  const data = randomBytes(100000);
  let s = crc32Start();
  s = crc32Update(s, data.subarray(0, 333));
  s = crc32Update(s, data.subarray(333));
  assert.equal(crc32Finish(s), zcrc(data));
});

test('readChunks splits and covers ranges', async () => {
  const data = randomBytes(2500);
  const blob = new Blob([data]);
  const got = [];
  for await (const c of readChunks(blob, 100, 2400, 1000)) got.push(Buffer.from(c));
  assert.deepEqual(got.map((g) => g.length), [1000, 1000, 300]);
  assert.ok(Buffer.concat(got).equals(data.subarray(100, 2400)));
});

test('zip64 is chosen automatically past 4 GiB', () => {
  const fake = { size: 5 * 1024 ** 3, lastModified: 0, slice() { throw new Error('unused'); } };
  assert.equal(planZip([{ name: 'big', file: fake }]).zip64, true);
  assert.equal(planZip([{ name: 'small', file: new Blob(['x']) }]).zip64, false);
});
