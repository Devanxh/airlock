import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';
import { ShareServer, sanitizeFilename, describeUA } from '../src/server.js';
import { listen, mockDir, Phone } from './harness.mjs';

const sh = promisify(execFile);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TOKEN = 'abc123tok';

function makeFiles(spec) {
  const files = new Map();
  let id = 1;
  for (const s of spec) files.set(id, { id: id++, file: new File([s.data], s.name, { type: s.type ?? '' }), once: !!s.once });
  return files;
}

async function setup(spec, opts = {}) {
  const files = makeFiles(spec);
  const events = [], logs = [];
  const srv = new ShareServer({ token: TOKEN, files, log: (m) => logs.push(m), onChange: (w) => events.push(w), ...opts });
  const net_ = await listen(srv);
  return { files, srv, events, logs, ...net_, phone: () => new Phone(net_.base, TOKEN) };
}

describe('open mode: pages and downloads', () => {
  let t; const big = randomBytes(2 * 1024 * 1024 + 17);
  before(async () => {
    t = await setup([
      { name: 'hello.txt', data: '0123456789abcdef', type: 'text/plain' },
      { name: 'big.bin', data: big },
      { name: 'pic.png', data: 'png', type: 'image/png' },
      { name: 'drawing.svg', data: '<svg onload=alert(1)/>', type: 'image/svg+xml' },
      { name: 'secret one.txt', data: 'only once please', once: true },
      { name: 'empty.dat', data: '' },
    ], { mode: 'open' });
  });
  after(() => t.close());

  test('wrong or missing token is a 404 and creates no device', async () => {
    const p = t.phone();
    assert.equal((await p.fetch(`${t.base}/nope/`)).status, 404);
    assert.equal((await p.fetch(`${t.base}/`)).status, 404);
    assert.equal(t.srv.devices.size, 0);
  });

  test('index lists files, thumbnails images, hides one-time name link, offers zip', async () => {
    const r = await t.phone().fetch('/');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-security-policy'), /script-src 'nonce-/);
    const html = await r.text();
    assert.match(html, /hello\.txt/);
    assert.match(html, /<img loading="lazy" src="\/abc123tok\/f\/3\/pic\.png"/);
    assert.doesNotMatch(html, /<img[^>]*drawing\.svg/);
    assert.match(html, /one-time/);
    assert.doesNotMatch(html, /<a href="[^"]*secret/);
    assert.match(html, /Download all \(\.zip\)/);
    assert.match(html, /name="referrer"/);
  });

  test('full download, headers, and a 2 MB binary round trip', async () => {
    const p = t.phone();
    const r = await p.fetch('/f/1/hello.txt');
    assert.equal(r.status, 200);
    assert.equal(await r.text(), '0123456789abcdef');
    assert.equal(r.headers.get('accept-ranges'), 'bytes');
    assert.match(r.headers.get('content-disposition'), /^inline;/);
    const a = await p.fetch('/f/1/hello.txt?dl=1');
    assert.match(a.headers.get('content-disposition'), /^attachment;/);
    const b = Buffer.from(await (await p.fetch('/f/2/big.bin')).arrayBuffer());
    assert.equal(sha(b), sha(big));
  });

  test('range requests: closed, open-ended, suffix, invalid; HEAD has no body', async () => {
    const p = t.phone();
    let r = await p.fetch('/f/1/hello.txt', { headers: { range: 'bytes=5-9' } });
    assert.equal(r.status, 206);
    assert.equal(await r.text(), '56789');
    assert.equal(r.headers.get('content-range'), 'bytes 5-9/16');
    r = await p.fetch('/f/1/hello.txt', { headers: { range: 'bytes=10-' } });
    assert.equal(await r.text(), 'abcdef');
    r = await p.fetch('/f/1/hello.txt', { headers: { range: 'bytes=-4' } });
    assert.equal(await r.text(), 'cdef');
    r = await p.fetch('/f/1/hello.txt', { headers: { range: 'bytes=99-' } });
    assert.equal(r.status, 416);
    r = await p.fetch('/f/1/hello.txt', { method: 'HEAD' });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-length'), '16');
    assert.equal(await r.text(), '');
    const mid = await p.fetch('/f/2/big.bin', { headers: { range: 'bytes=1048570-1048600' } });
    assert.ok(Buffer.from(await mid.arrayBuffer()).equals(big.subarray(1048570, 1048601)));
  });

  test('empty files download fine', async () => {
    const r = await t.phone().fetch('/f/6/empty.dat');
    assert.equal(r.status, 200);
    assert.equal((await r.arrayBuffer()).byteLength, 0);
  });

  test('active content types are always forced to download', async () => {
    const r = await t.phone().fetch('/f/4/drawing.svg');
    assert.match(r.headers.get('content-disposition'), /^attachment;/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  });

  test('unknown ids and odd paths are 404 or 400, never a crash', async () => {
    const p = t.phone();
    assert.equal((await p.fetch('/f/999/x')).status, 404);
    assert.equal((await p.fetch('/f/abc/x')).status, 404);
    assert.equal((await p.fetch('/nothing')).status, 404);
    assert.equal((await p.fetch('/f/1/%E0%A4%A')).status, 400);
  });

  test('zip contains the regular files, not the one-time file, and matches Content-Length', async () => {
    const r = await t.phone().fetch('/zip');
    assert.equal(r.status, 200);
    const bytes = Buffer.from(await r.arrayBuffer());
    assert.equal(Number(r.headers.get('content-length')), bytes.length);
    const dir = mkdtempSync(join(tmpdir(), 'zipdl-'));
    writeFileSync(join(dir, 'a.zip'), bytes);
    await sh('unzip', ['-tq', join(dir, 'a.zip')]);
    await sh('unzip', ['-q', join(dir, 'a.zip'), '-d', join(dir, 'x')]);
    const names = readdirSync(join(dir, 'x')).sort();
    assert.deepEqual(names, ['big.bin', 'drawing.svg', 'empty.dat', 'hello.txt', 'pic.png']);
    assert.equal(sha(readFileSync(join(dir, 'x', 'big.bin'))), sha(big));
  });

  test('one-time file: inline/HEAD/partial do not consume it; a full save does, once', async () => {
    const p = t.phone();
    assert.equal((await p.fetch('/f/5/secret.txt')).status, 404, 'inline view is refused');
    assert.equal((await p.fetch('/f/5/secret.txt?dl=1', { method: 'HEAD' })).status, 200);
    const part = await p.fetch('/f/5/secret.txt?dl=1', { headers: { range: 'bytes=0-3' } });
    assert.equal(await part.text(), 'only');
    assert.ok(t.files.has(5), 'still available after partial/HEAD');
    const before = t.events.filter((e) => e === 'files').length;
    const full = await p.fetch('/f/5/secret.txt?dl=1');
    assert.equal(await full.text(), 'only once please');
    await sleep(50);
    assert.ok(!t.files.has(5), 'removed after the full download');
    assert.equal(t.events.filter((e) => e === 'files').length, before + 1);
    assert.equal((await p.fetch('/f/5/secret.txt?dl=1')).status, 404);
  });
});

describe('device approval', () => {
  let t, now = 1_000_000;
  before(async () => { t = await setup([{ name: 'a.txt', data: 'AAA' }], { mode: 'approve', now: () => now }); });
  after(() => t.close());

  test('new device waits, gets a cookie, and cannot fetch files', async () => {
    const p = t.phone();
    const r = await p.fetch('/');
    assert.match(r.headers.get('set-cookie'), /^lsdev=[0-9a-f]{32}; Path=\/; HttpOnly; SameSite=Lax/);
    assert.match(await r.text(), /Waiting for approval/);
    assert.equal(t.srv.pendingCount(), 1);
    assert.deepEqual((await p.state()).view, 'wait');
    assert.equal((await p.fetch('/f/1/a.txt')).status, 403);
    assert.equal((await p.fetch('/zip')).status, 403);
    assert.equal((await p.fetch('/upload', { method: 'POST', body: 'x' })).status, 403);
    assert.equal(t.srv.devices.size, 1, 'same cookie, same device');
    const [d] = t.srv.devices.values();
    assert.equal(d.name, 'iPhone · Safari');
  });

  test('allowing a device flips its page; denying blocks it', async () => {
    const p = t.phone();
    await p.fetch('/');
    const id = p.cookie.split('=')[1];
    t.srv.approve(id);
    assert.equal((await p.state()).view, 'files');
    assert.match(await (await p.fetch('/')).text(), /a\.txt/);
    assert.equal(await (await p.fetch('/f/1/a.txt')).text(), 'AAA');
    t.srv.deny(id);
    assert.equal((await p.state()).view, 'denied');
    assert.equal((await p.fetch('/f/1/a.txt')).status, 403);
    assert.match(await (await p.fetch('/')).text(), /Access declined/);
    t.srv.approve(id);
    assert.equal(await (await p.fetch('/f/1/a.txt')).text(), 'AAA');
  });

  test('a forged cookie does not grant access', async () => {
    const p = t.phone();
    p.cookie = 'lsdev=' + '0'.repeat(32);
    assert.equal((await p.fetch('/f/1/a.txt')).status, 403);
  });

  test('pending list is capped overall; one address reuses its newest request; blocked stays blocked', async () => {
    t.srv.devices.clear();
    const same = [];
    for (let i = 0; i < 6; i++) { t.setIp('10.0.0.1'); same.push(await (async () => { const p = t.phone(); await p.fetch('/'); return p.cookie; })()); }
    assert.equal(t.srv.pendingCount(), 3, 'one IP never holds more than 3 waiting slots');
    assert.equal(new Set(same.slice(2)).size, 1, 'later requests reuse the same record');
    const rs = [];
    for (let i = 2; i < 14; i++) { t.setIp(`10.0.0.${i}`); rs.push((await t.phone().fetch('/')).status); }
    assert.ok(rs.includes(429), 'too many waiting devices → 429');
    assert.equal(t.srv.pendingCount(), 8);
    now += 3 * 60_000;
    assert.equal(t.srv.tick(), true);
    assert.equal(t.srv.pendingCount(), 0, 'abandoned requests expire');

    t.setIp('10.0.1.1');
    const p = t.phone();
    await p.fetch('/');
    t.srv.deny(p.cookie.split('=')[1]);
    const again = t.phone(); // same address, no cookie
    assert.match(await (await again.fetch('/')).text(), /Access declined/);
    assert.equal(t.srv.pendingCount(), 0, 'no new prompt for a blocked address');
    t.setIp(null);
  });

  test('if the client address is unknown, devices are tracked separately (no per-address rules)', async () => {
    t.srv.devices.clear();
    t.setIp('');
    for (let i = 0; i < 5; i++) await t.phone().fetch('/');
    assert.equal(t.srv.pendingCount(), 5);
    t.setIp(null);
    t.srv.devices.clear();
  });

  test('switching to open approves waiting devices; back to approve resets those', async () => {
    const p = t.phone();
    await p.fetch('/');
    assert.equal((await p.state()).view, 'wait');
    t.srv.setMode('open');
    assert.equal((await p.state()).view, 'files');
    const q = t.phone();
    await q.fetch('/');
    assert.equal((await q.state()).view, 'files');
    t.srv.setMode('approve');
    assert.equal((await p.state()).view, 'wait');
    assert.equal((await q.state()).view, 'wait');
  });
});

describe('PIN mode', () => {
  let t;
  before(async () => { t = await setup([{ name: 'a.txt', data: 'AAA' }], { mode: 'pin', pin: '482913' }); });
  after(() => t.close());

  test('PIN page, wrong PIN, right PIN (spaces ignored)', async () => {
    const p = t.phone();
    assert.match(await (await p.fetch('/')).text(), /Enter the PIN/);
    assert.equal((await p.fetch('/f/1/a.txt')).status, 403);
    let r = await p.fetch('/pin', { method: 'POST', body: '000000' });
    assert.equal(r.status, 401);
    assert.equal((await r.json()).ok, false);
    r = await p.fetch('/pin', { method: 'POST', body: '482 913' });
    assert.equal(r.status, 200);
    assert.equal(await (await p.fetch('/f/1/a.txt')).text(), 'AAA');
    assert.equal((await p.state()).view, 'files');
  });

  test('a device is locked out after 5 wrong tries, even with the right PIN', async () => {
    const p = t.phone();
    await p.fetch('/');
    for (let i = 0; i < 5; i++) assert.equal((await p.fetch('/pin', { method: 'POST', body: '111111' })).status, 401);
    assert.equal((await p.fetch('/pin', { method: 'POST', body: '482913' })).status, 429);
    const other = t.phone();
    await other.fetch('/');
    assert.equal((await other.fetch('/pin', { method: 'POST', body: '482913' })).status, 200);
  });

  test('guessing across many devices trips the global lock; changing the PIN clears it', async () => {
    t.srv.devices.clear();
    t.srv.setPin('482913'); // resets the counters earlier tests ran up
    for (let d = 0; d < 5; d++) {
      t.setIp(`10.0.2.${d}`);
      const p = t.phone();
      await p.fetch('/');
      for (let i = 0; i < 4; i++) assert.equal((await p.fetch('/pin', { method: 'POST', body: '999999' })).status, 401);
    }
    t.setIp('10.0.2.99');
    const p = t.phone();
    await p.fetch('/');
    const r = await p.fetch('/pin', { method: 'POST', body: '482913' });
    assert.equal(r.status, 429);
    assert.match((await r.json()).error, /Too many wrong PINs/);
    assert.ok(t.logs.some((l) => /PIN entry is paused/.test(l)));
    t.srv.setPin('135790');
    assert.equal((await p.fetch('/pin', { method: 'POST', body: '135790' })).status, 200);
    t.setIp(null);
  });

  test('cookie-less guessing from one address shares one failure counter', async () => {
    t.srv.devices.clear();
    t.srv.setPin('246810');
    t.setIp('10.0.3.1');
    const codes = [];
    for (let i = 0; i < 8; i++) codes.push((await t.phone().fetch('/pin', { method: 'POST', body: '000000' })).status);
    assert.ok(codes.includes(429), 'dropping the cookie does not reset the limit: ' + codes);
    t.setIp(null);
  });

  test('oversized PIN bodies are rejected', async () => {
    t.srv.devices.clear();
    t.srv.setPin('246810');
    const p = t.phone();
    await p.fetch('/');
    assert.equal((await p.fetch('/pin', { method: 'POST', body: 'x'.repeat(100) })).status, 400);
  });
});

describe('uploads', () => {
  let t, dir, on = true;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'uploads-'));
    t = await setup([{ name: 'a.txt', data: 'AAA' }], { mode: 'approve', getUploadDir: () => (on ? mockDir(dir) : null) });
  });
  after(() => t.close());
  const approved = async () => { const p = t.phone(); await p.fetch('/'); t.srv.approve(p.cookie.split('=')[1]); return p; };

  test('streams a 12 MB file to disk intact, and the phone page offers the upload card', async () => {
    const p = await approved();
    assert.match(await (await p.fetch('/')).text(), /Send to the computer/);
    const data = randomBytes(12 * 1024 * 1024 + 7);
    const r = await p.fetch('/upload?name=' + encodeURIComponent('photo 1.jpg'), { method: 'POST', body: data, headers: { 'content-type': 'image/jpeg' } });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true, name: 'photo 1.jpg', size: data.length });
    assert.equal(sha(readFileSync(join(dir, 'photo 1.jpg'))), sha(data));
    assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.crswap')), []);
  });

  test('name collisions get (1), (2); concurrent same-name uploads never clash', async () => {
    const p = await approved();
    const up = (body) => p.fetch('/upload?name=dup.txt', { method: 'POST', body });
    const rs = await Promise.all([up('one'), up('two'), up('three')]);
    const names = (await Promise.all(rs.map((r) => r.json()))).map((j) => j.name).sort();
    assert.deepEqual(names, ['dup (1).txt', 'dup (2).txt', 'dup.txt']);
    const contents = names.map((n) => readFileSync(join(dir, n), 'utf8')).sort();
    assert.deepEqual(contents, ['one', 'three', 'two']);
  });

  test('hostile names cannot escape the folder; empty file works', async () => {
    const p = await approved();
    for (const evil of ['../../evil.txt', '..\\..\\evil2.txt', '/etc/passwd', 'CON.txt', '', '...']) {
      const r = await p.fetch('/upload?name=' + encodeURIComponent(evil), { method: 'POST', body: '' });
      assert.equal(r.status, 200, evil);
      const { name } = await r.json();
      assert.ok(!/[\\/]/.test(name), name);
      assert.ok(existsSync(join(dir, name)), name);
    }
    assert.ok(!existsSync(join(dir, '..', 'evil.txt')));
    assert.equal(sanitizeFilename('a'.repeat(400) + '.mp4').length <= 204, true);
    assert.equal(sanitizeFilename('日本語'.repeat(80) + '.txt').endsWith('.txt'), true);
  });

  test('refused when: not approved, uploads off, open mode, chunked', async () => {
    const stranger = t.phone();
    await stranger.fetch('/');
    assert.equal((await stranger.fetch('/upload?name=x', { method: 'POST', body: 'x' })).status, 403);
    const p = await approved();
    on = false;
    assert.equal((await p.fetch('/upload?name=x', { method: 'POST', body: 'x' })).status, 403);
    assert.doesNotMatch(await (await p.fetch('/')).text(), /Send to the computer/);
    on = true;
    t.srv.setMode('open');
    assert.equal((await p.fetch('/upload?name=x', { method: 'POST', body: 'x' })).status, 403, 'open mode never accepts uploads');
    t.srv.setMode('approve');
    const q = await approved();
    const status = await new Promise((resolve) => {
      const s = net.connect(t.port, '127.0.0.1', () => {
        s.write(`POST /${TOKEN}/upload?name=c.txt HTTP/1.1\r\nHost: x\r\nCookie: ${q.cookie}\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nx\r\n0\r\n\r\n`);
      });
      let buf = '';
      s.on('data', (d) => (buf += d));
      s.on('close', () => resolve(Number(/HTTP\/1.1 (\d+)/.exec(buf)?.[1])));
      s.on('error', () => resolve(0));
    });
    assert.equal(status, 411);
  });

  test('an interrupted upload leaves nothing behind', async () => {
    const p = await approved();
    const before = readdirSync(dir).sort();
    await new Promise((resolve) => {
      const s = net.connect(t.port, '127.0.0.1', () => {
        s.write(`POST /${TOKEN}/upload?name=partial.bin HTTP/1.1\r\nHost: x\r\nCookie: ${p.cookie}\r\nContent-Length: 5000000\r\n\r\n`);
        s.write(randomBytes(300000));
        setTimeout(() => { s.destroy(); resolve(); }, 100);
      });
      s.on('error', () => {});
    });
    await sleep(300);
    assert.deepEqual(readdirSync(dir).sort(), before);
    assert.ok(t.logs.some((l) => /Upload of partial\.bin .* failed/.test(l)));
    const r = await p.fetch('/upload?name=partial.bin', { method: 'POST', body: 'ok' });
    assert.equal((await r.json()).name, 'partial.bin', 'the reserved name was released');
  });

  test('works with curl, including Expect: 100-continue', async () => {
    const p = await approved();
    const src = join(dir, '..', 'curl-src.bin');
    const data = randomBytes(3 * 1024 * 1024);
    writeFileSync(src, data);
    const { stdout } = await sh('curl', ['-sS', '-X', 'POST', '--data-binary', `@${src}`, '-H', 'Expect: 100-continue', '-H', 'Content-Type: application/octet-stream', '-H', `Cookie: ${p.cookie}`, `${t.base}/${TOKEN}/upload?name=curl.bin`]);
    assert.equal(JSON.parse(stdout).name, 'curl.bin');
    assert.equal(sha(readFileSync(join(dir, 'curl.bin'))), sha(data));
  });
});

describe('robustness', () => {
  test('shutdown aborts transfers in flight', async () => {
    const t = await setup([{ name: 'big.bin', data: randomBytes(40 * 1024 * 1024) }], { mode: 'open' });
    const p = t.phone();
    const r = await p.fetch('/f/1/big.bin');
    const reader = r.body.getReader();
    await reader.read();
    t.srv.shutdown();
    await assert.rejects(async () => { for (;;) { const x = await reader.read(); if (x.done) throw new Error('ended cleanly'); } });
    await t.close();
  });

  test('garbage, huge heads and silent clients do not wedge or crash the server', async () => {
    const t = await setup([{ name: 'a.txt', data: 'AAA' }], { mode: 'open' });
    const send = (payload) => new Promise((resolve) => {
      const s = net.connect(t.port, '127.0.0.1', () => { s.write(payload); });
      let buf = '';
      s.on('data', (d) => (buf += d));
      s.on('close', () => resolve(buf));
      s.on('error', () => resolve(buf));
      setTimeout(() => s.destroy(), 500);
    });
    assert.match(await send('GARBAGE\r\n\r\n'), /400/);
    assert.match(await send('DELETE /x HTTP/1.1\r\n\r\n'), /405/);
    assert.match(await send(`GET //evil/${TOKEN}/ HTTP/1.1\r\n\r\n`), /400/);
    await send('A'.repeat(40000));
    assert.equal((await t.phone().fetch('/')).status, 200, 'still serving');
    await t.close();
  });

  test('open mode never turns phones away just because many cookie-less requests came first', async () => {
    const t = await setup([{ name: 'a.txt', data: 'AAA' }], { mode: 'open' });
    const codes = new Set();
    for (let i = 0; i < 70; i++) codes.add((await fetch(`${t.base}/${TOKEN}/state`)).status); // no cookie jar: a new device each time
    assert.deepEqual([...codes], [200]);
    assert.ok(t.srv.devices.size <= 64);
    assert.equal((await t.phone().fetch('/')).status, 200);
    await t.close();
  });

  test('user agents are summarised', () => {
    assert.equal(describeUA('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36'), 'Android · Chrome');
    assert.equal(describeUA('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15'), 'Mac · Safari');
    assert.equal(describeUA(''), 'Unknown device');
  });
});
