// Runs the JavaScript of the phone-facing pages in jsdom against the real server over TCP.
import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM, VirtualConsole, CookieJar } from 'jsdom';
import { ShareServer } from '../src/server.js';
import { listen, mockDir } from './harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out: ' + fn); await sleep(15); }
}

const TOKEN = 'pagetok';
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1';
let t, dir, srv;

// A phone browser: loads the page with its scripts, keeps cookies (including HttpOnly ones) in a jar.
async function openPage(jar, path = '/') {
  const vc = new VirtualConsole();
  const box = { reloads: 0 };
  vc.on('jsdomError', (e) => { if (/navigation|reload/i.test(e.message)) box.reloads++; else console.error(e.message); });
  const url = `${t.base}/${TOKEN}${path}`;
  const dom = await JSDOM.fromURL(url, { runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: vc, userAgent: UA, cookieJar: jar });
  // jsdom has XMLHttpRequest but no fetch: give pages one that behaves like a browser's (cookie jar included).
  dom.window.fetch = async (u, o = {}) => {
    const full = new URL(u, url).href;
    const r = await fetch(full, { ...o, headers: { ...(o.headers ?? {}), cookie: jar.getCookieStringSync(full), 'user-agent': UA } });
    for (const sc of r.headers.getSetCookie()) jar.setCookieSync(sc, full);
    return r;
  };
  dom.box = box;
  return dom;
}

describe('phone pages', () => {
  const jar = new CookieJar();
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'pages-'));
    const files = new Map([[1, { id: 1, file: new File(['aaa'], 'a.txt'), once: false }], [2, { id: 2, file: new File(['bbb'], 'b.txt'), once: false }]]);
    srv = new ShareServer({ token: TOKEN, files, mode: 'approve', getUploadDir: () => mockDir(dir), pin: '123456' });
    t = await listen(srv);
  });
  after(() => t.close());

  test('the waiting page polls with its cookie and moves on once the device is allowed', async () => {
    const dom = await openPage(jar);
    assert.match(dom.window.document.body.textContent, /Waiting for approval/);
    assert.equal(srv.devices.size, 1);
    const [dev] = srv.devices.values();
    assert.equal(dev.status, 'pending');
    await sleep(1700); // at least one poll while still pending: must not create more devices
    assert.equal(srv.devices.size, 1, 'polling reuses the same device (cookie works)');
    assert.equal(dom.box.reloads, 0, 'no reload while still waiting');
    srv.approve(dev.id);
    await until(() => dom.box.reloads > 0);
    dom.window.close();
  });

  test('files page: list, zip link, and uploading two files from the picker with progress', async () => {
    const dom = await openPage(jar);
    const d = dom.window.document;
    assert.match(d.body.textContent, /a\.txt/);
    assert.ok(d.querySelector('a[href$="/zip"]'));
    assert.ok(d.querySelector('a[href*="a.txt?dl=1"][download]'));
    const input = d.getElementById('picker');
    Object.defineProperty(input, 'files', {
      value: [new dom.window.File(['hello from the phone'], 'IMG 0001.jpg', { type: 'image/jpeg' }), new dom.window.File(['second'], 'two.txt')],
      configurable: true,
    });
    input.dispatchEvent(new dom.window.Event('change'));
    await until(() => d.querySelectorAll('#ups li.ok').length === 2);
    assert.equal(readFileSync(join(dir, 'IMG 0001.jpg'), 'utf8'), 'hello from the phone');
    assert.equal(readFileSync(join(dir, 'two.txt'), 'utf8'), 'second');
    assert.match(d.querySelector('#ups li.ok small').textContent, /Sent/);
    assert.equal(srv.devices.size, 1, 'uploads carry the cookie too');
    dom.window.close();
  });

  test('a failed upload shows the computer’s message', async () => {
    const dom = await openPage(jar);
    const d = dom.window.document;
    srv.getUploadDir = () => null; // turned off on the computer while the page is open
    const input = d.getElementById('picker');
    Object.defineProperty(input, 'files', { value: [new dom.window.File(['x'], 'nope.txt')], configurable: true });
    input.dispatchEvent(new dom.window.Event('change'));
    await until(() => d.querySelector('#ups li.err'));
    assert.match(d.querySelector('#ups li.err small').textContent, /Uploads are turned off/);
    srv.getUploadDir = () => mockDir(dir);
    dom.window.close();
  });

  test('the files page reloads when the list changes, and stays put when nothing did', async () => {
    const dom = await openPage(jar);
    await sleep(3300); // one quiet poll: nothing changed, nothing should reload
    assert.equal(dom.box.reloads, 0);
    srv.files.set(3, { id: 3, file: new File(['c'], 'c.txt'), once: false });
    srv.bump();
    await until(() => dom.box.reloads > 0);
    dom.window.close();
    srv.files.delete(3);
    srv.bump();
  });

  test('PIN page: a wrong PIN shows an error; the right one (with a space) lets this device in', async () => {
    srv.setMode('pin');
    const jar2 = new CookieJar();
    const dom = await openPage(jar2);
    const d = dom.window.document;
    assert.match(d.body.textContent, /Enter the PIN/);
    assert.equal(srv.devices.size, 2);
    d.getElementById('pin').value = '000000';
    d.getElementById('f').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await until(() => /Wrong PIN/.test(d.getElementById('msg').textContent));
    assert.equal(d.getElementById('pin').value, '');
    d.getElementById('pin').value = '123 456';
    d.getElementById('f').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await until(() => dom.box.reloads > 0);
    assert.equal(srv.devices.size, 2, 'the PIN was applied to this same device');
    assert.equal([...srv.devices.values()].filter((x) => x.via === 'pin').length, 1);
    dom.window.close();
  });

  test('the denied page shows its message', async () => {
    srv.setMode('approve');
    const jar3 = new CookieJar();
    const dom = await openPage(jar3);
    const [dev] = [...srv.devices.values()].filter((x) => x.status === 'pending');
    srv.deny(dev.id);
    const again = await openPage(jar3);
    assert.match(again.window.document.body.textContent, /Access declined/);
    dom.window.close();
    again.window.close();
  });
});
