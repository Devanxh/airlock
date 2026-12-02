// Runs the real src/app.js in jsdom, with Direct Sockets, the folder picker and IndexedDB replaced by
// stand-ins backed by Node's net module. Catches wiring mistakes the server tests can't see.
import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Readable, Writable } from 'node:stream';
import { readFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import { Phone, mockDir } from './harness.mjs';

const require = createRequire(import.meta.url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting for: ' + fn);
    await sleep(15);
  }
}

// ---- environment ----
const dom = new JSDOM(readFileSync(new URL('../src/index.html', import.meta.url), 'utf8'), { url: 'http://localhost/', pretendToBeVisual: true });
const { window } = dom;
const doc = window.document;
const $ = (s) => doc.querySelector(s);
window.localStorage.setItem('local-share.settings', JSON.stringify({ port: 9090, ip: '10.9.9.9', ipManual: false, access: 'pin', autoStop: 15, uploads: false }));
window.HTMLCanvasElement.prototype.getContext = () => ({ fillRect() {}, fillStyle: '' });
Object.assign(globalThis, { window, document: doc, localStorage: window.localStorage, qrcode: require('qrcode-generator') });
const badge = [];
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { clipboard: { writeText: async () => {} }, setAppBadge: async (n) => badge.push(n), clearAppBadge: async () => badge.push(0) },
});

const kvStore = new Map(); // fake IndexedDB, just enough for kv()
globalThis.indexedDB = {
  open() {
    const req = {};
    queueMicrotask(() => {
      req.result = {
        createObjectStore() {},
        transaction: () => ({
          objectStore: () => ({
            get(k) { const q = {}; queueMicrotask(() => { q.result = kvStore.get(k); q.onsuccess?.(); }); return q; },
            put(v, k) { kvStore.set(k, v); },
          }),
          set oncomplete(fn) { queueMicrotask(fn); },
        }),
      };
      req.onupgradeneeded?.();
      req.onsuccess?.();
    });
    return req;
  },
};

const net_ = { lanIp: '192.168.1.50', blocked: new Set(), remoteIp: null, listeners: [] };
globalThis.UDPSocket = class { constructor() { this.opened = Promise.resolve({ localAddress: net_.lanIp }); } async close() {} };
globalThis.TCPServerSocket = class {
  constructor(addr, opts = {}) {
    this.opened = new Promise((resolve, reject) => {
      const port = opts.localPort || 0;
      if (net_.blocked.has(addr) || net_.blocked.has(`:${port}`)) {
        return reject(Object.assign(new Error('Access to the requested host or port is blocked.'), { name: 'InvalidAccessError' }));
      }
      const server = net.createServer();
      net_.listeners.push({ addr, port, server });
      server.listen(port, '127.0.0.1', () => {
        resolve({
          localPort: server.address().port,
          readable: new ReadableStream({
            start(c) {
              server.on('connection', (sock) => {
                sock.on('error', () => {});
                c.enqueue({ opened: Promise.resolve({ readable: Readable.toWeb(sock), writable: Writable.toWeb(sock), remoteAddress: net_.remoteIp ?? sock.remoteAddress }) });
              });
            },
            cancel() { server.close(); },
          }),
        });
      });
    });
  }
};

const uploadRoot = mkdtempSync(join(tmpdir(), 'app-uploads-'));
let permission = 'granted';
window.showDirectoryPicker = async () => Object.assign(mockDir(uploadRoot), {
  name: 'Phone Uploads',
  queryPermission: async () => permission,
  requestPermission: async () => permission,
});

// ---- helpers ----
const click = (sel) => $(sel).click();
const setSelect = (sel, v) => { $(sel).value = v; $(sel).dispatchEvent(new window.Event('change')); };
const logText = () => [...doc.querySelectorAll('#log li')].map((l) => l.textContent).join('\n');
function addFiles(...fs) {
  const input = $('#picker');
  Object.defineProperty(input, 'files', { value: fs, configurable: true });
  input.dispatchEvent(new window.Event('change'));
}
function phoneFor() {
  const url = new URL($('#url').textContent);
  const token = url.pathname.split('/')[1];
  return new Phone(`http://127.0.0.1:${url.port}`, token);
}
const approvedPhone = async (ip = '10.1.1.1') => {
  net_.remoteIp = ip;
  const p = phoneFor();
  await p.fetch('/');
  const row = await until(() => [...doc.querySelectorAll('#devices li.pending')].find((li) => li.textContent.includes(ip)));
  [...row.querySelectorAll('button')].find((b) => b.textContent === 'Allow').click();
  await until(async () => (await p.state()).view === 'files');
  net_.remoteIp = null;
  return p;
};

describe('Airlock app (jsdom)', () => {
  before(async () => { await import('../src/app.js'); });
  after(async () => { if (!$('#share').hidden) click('#toggle'); });

  test('restores saved settings; auto-detected IP replaces the remembered one', async () => {
    await until(() => $('#ip').value === '192.168.1.50');
    assert.equal($('#port').value, '9090');
    assert.equal($('#access').value, 'pin');
    assert.equal($('#autostop').value, '15');
    assert.equal(JSON.parse(window.localStorage.getItem('local-share.settings')).ip, '192.168.1.50');
    assert.equal($('#uploads-box').hidden, false);
    assert.match($('#folder-name').textContent, /No folder/);
  });

  test('files list, one-time checkbox, remove', async () => {
    addFiles(new File(['hello'], 'a.txt'), new File(['secret'], 'b.txt'), new File(['x'.repeat(10)], 'c.bin'));
    assert.equal(doc.querySelectorAll('#files li').length, 3);
    assert.equal($('#count').textContent, '(3)');
    assert.equal($('#empty').hidden, true);
    const once = doc.querySelectorAll('#files li input[type=checkbox]')[1];
    once.checked = true;
    once.dispatchEvent(new window.Event('change'));
    doc.querySelectorAll('#files li')[2].querySelector('button').click();
    assert.equal(doc.querySelectorAll('#files li').length, 2);
  });

  test('start in approve mode: link, QR, countdown, devices card', async () => {
    setSelect('#access', 'approve');
    setSelect('#autostop', '60');
    click('#toggle');
    await until(() => !$('#share').hidden);
    assert.match($('#url').textContent, /^http:\/\/192\.168\.1\.50:\d+\/[0-9a-f]{24}\/$/);
    assert.equal($('#toggle').textContent, 'Stop sharing');
    assert.equal($('#port').disabled, true);
    assert.match($('#status').textContent, /Sharing on port \d+\. Each new phone waits until you click Allow here\. Stops in (1:00:0\d|59:\d\d)\./);
    assert.equal($('#devices-card').hidden, false);
    assert.equal($('#pin-box').hidden, true);
    assert.match(logText(), /Sharing started on ::/);
  });

  test('a phone asks; the window shows it, badges, and Allow lets it in', async () => {
    net_.remoteIp = '10.1.1.7';
    const p = phoneFor();
    assert.match(await (await p.fetch('/')).text(), /Waiting for approval/);
    await until(() => doc.querySelector('#devices li.pending'));
    assert.match(doc.querySelector('#devices li.pending').textContent, /iPhone · Safari wants to connect/);
    assert.match(doc.title, /^\(1\) Approve a device/);
    assert.equal(badge.at(-1), 1);
    [...doc.querySelectorAll('#devices button')].find((b) => b.textContent === 'Allow').click();
    await until(async () => (await p.state()).view === 'files');
    assert.equal(doc.title, 'Airlock');
    assert.equal(badge.at(-1), 0);
    assert.match(doc.querySelector('#devices li .pill').textContent, /allowed/);
    const page = await (await p.fetch('/')).text();
    assert.match(page, /a\.txt/);
    assert.equal(await (await p.fetch('/f/1/a.txt')).text(), 'hello');
    net_.remoteIp = null;
  });

  test('a one-time file disappears from the app window after it is saved', async () => {
    const p = await approvedPhone('10.1.1.8');
    assert.equal(await (await p.fetch('/f/2/b.txt?dl=1')).text(), 'secret');
    await until(() => doc.querySelectorAll('#files li').length === 1);
    assert.match(logText(), /b\.txt was one-time/);
  });

  test('upload folder: choose, remember, enable, receive a file from an approved phone', async () => {
    click('#folder');
    await until(() => $('#uploads').checked);
    assert.match($('#folder-name').textContent, /Phone Uploads/);
    assert.equal($('#folder').textContent, 'Change folder…');
    assert.equal(kvStore.get('uploadDir').name, 'Phone Uploads', 'handle remembered in IndexedDB');
    assert.match($('#uploads-hint').textContent, /Send to the computer/);
    const p = await approvedPhone('10.1.1.9');
    assert.match(await (await p.fetch('/')).text(), /Send to the computer/);
    const r = await p.fetch('/upload?name=hi.txt', { method: 'POST', body: 'from phone' });
    assert.equal(r.status, 200);
    assert.equal(readFileSync(join(uploadRoot, 'hi.txt'), 'utf8'), 'from phone');
    assert.match(logText(), /Received hi\.txt/);
  });

  test('turning uploads off, or choosing "anyone with the link", switches them off', async () => {
    const p = await approvedPhone('10.1.1.10');
    $('#uploads').checked = false;
    $('#uploads').dispatchEvent(new window.Event('change'));
    assert.equal((await p.fetch('/upload?name=no.txt', { method: 'POST', body: 'x' })).status, 403);
    $('#uploads').checked = true;
    $('#uploads').dispatchEvent(new window.Event('change'));
    await until(async () => (await p.fetch('/upload?name=yes.txt', { method: 'POST', body: 'x' })).status === 200);
    setSelect('#access', 'open');
    assert.match($('#uploads-hint').textContent, /Uploads stay off/);
    assert.equal((await p.fetch('/upload?name=open.txt', { method: 'POST', body: 'x' })).status, 403);
    assert.equal(existsSync(join(uploadRoot, 'open.txt')), false);
    setSelect('#access', 'approve');
  });

  test('PIN mode shows a 6-digit PIN; a phone must type it; New PIN changes it', async () => {
    setSelect('#access', 'pin');
    assert.equal($('#pin-box').hidden, false);
    const pin1 = $('#pin').textContent;
    assert.match(pin1, /^\d{3} \d{3}$/);
    net_.remoteIp = '10.1.2.1';
    const p = phoneFor();
    assert.match(await (await p.fetch('/')).text(), /Enter the PIN/);
    assert.match(doc.querySelector('#devices li:last-child .pill, #devices li .pill.pending')?.textContent ?? 'needs PIN', /needs PIN/);
    assert.equal((await p.fetch('/pin', { method: 'POST', body: '000000' })).status, 401);
    click('#new-pin');
    const pin2 = $('#pin').textContent;
    assert.notEqual(pin1, pin2);
    assert.equal((await p.fetch('/pin', { method: 'POST', body: pin1.replace(' ', '') })).status, 401, 'old PIN is dead');
    assert.equal((await p.fetch('/pin', { method: 'POST', body: pin2.replace(' ', '') })).status, 200);
    assert.equal(await (await p.fetch('/f/1/a.txt')).text(), 'hello');
    net_.remoteIp = null;
    setSelect('#access', 'approve');
    assert.equal($('#pin-box').hidden, true);
  });

  test('network change: the link follows the new Wi-Fi address', async () => {
    const before = $('#url').textContent;
    net_.lanIp = '192.168.7.20';
    window.dispatchEvent(new window.Event('online'));
    await until(() => $('#url').textContent.includes('192.168.7.20'));
    assert.equal($('#ip').value, '192.168.7.20');
    assert.equal($('#url').textContent, before.replace('192.168.1.50', '192.168.7.20'));
    assert.match(logText(), /Network address is now 192\.168\.7\.20/);
  });

  test('typing an IP by hand pins it: auto-detect stops overriding', async () => {
    $('#ip').value = '10.20.30.40';
    $('#ip').dispatchEvent(new window.Event('change'));
    await until(() => $('#url').textContent.includes('10.20.30.40'));
    net_.lanIp = '192.168.9.9';
    window.dispatchEvent(new window.Event('online'));
    await sleep(100);
    assert.equal($('#ip').value, '10.20.30.40');
    click('#auto');
    await until(() => $('#ip').value === '192.168.9.9');
    assert.equal(JSON.parse(window.localStorage.getItem('local-share.settings')).ipManual, false);
  });

  test('+15 min extends the countdown; changing the timer restarts it', async () => {
    assert.match($('#status').textContent, /Stops in (1:00:0\d|59:\d\d)\./);
    click('#extend');
    assert.match($('#status').textContent, /Stops in 1:1[45]:\d\d\./);
    setSelect('#autostop', '15');
    assert.match($('#status').textContent, /Stops in (15:00|14:5\d)\./);
    setSelect('#autostop', '0');
    assert.doesNotMatch($('#status').textContent, /Stops in/);
    assert.equal($('#extend').hidden, true);
    setSelect('#autostop', '15');
  });

  test('stop: closes the server, hides the share and devices cards', async () => {
    const url = $('#url').textContent;
    click('#toggle');
    await until(() => $('#share').hidden);
    assert.equal($('#devices-card').hidden, true);
    assert.equal($('#toggle').textContent, 'Start sharing');
    assert.equal($('#port').disabled, false);
    await sleep(100);
    const port = new URL(url).port;
    await assert.rejects(() => fetch(`http://127.0.0.1:${port}/`), 'listener is closed');
  });

  test('auto-stop fires when the time is up', async () => {
    setSelect('#autostop', '15');
    click('#toggle');
    await until(() => !$('#share').hidden);
    const real = Date.now;
    Date.now = () => real() + 16 * 60_000;
    try {
      await until(() => $('#share').hidden, 3000);
    } finally {
      Date.now = real;
    }
    assert.match(logText(), /Auto-stop/);
    assert.equal($('#toggle').textContent, 'Start sharing');
  });

  test('port fallback: if the chosen port is refused, the OS picks one', async () => {
    $('#port').value = '8080';
    $('#port').dispatchEvent(new window.Event('change'));
    net_.blocked = new Set([':8080']);
    click('#toggle');
    await until(() => !$('#share').hidden);
    assert.notEqual($('#port').value, '8080');
    assert.match(logText(), /Port 8080 wasn’t available, so port \d+ is in use/);
    assert.equal(JSON.parse(window.localStorage.getItem('local-share.settings')).port, 8080, 'the preferred port is what is remembered');
    click('#toggle');
    await until(() => $('#share').hidden);
    net_.blocked = new Set();
  });

  test('address fallback + re-bind: wildcard refused, so it listens on the Wi-Fi address and follows a change', async () => {
    net_.blocked = new Set(['::', '0.0.0.0']);
    net_.lanIp = '192.168.1.50';
    $('#ip').value = '192.168.1.50';
    click('#toggle');
    await until(() => !$('#share').hidden);
    assert.match(logText(), /Sharing started on 192\.168\.1\.50:/);
    net_.lanIp = '192.168.1.77';
    window.dispatchEvent(new window.Event('online'));
    await until(() => /Listening again on 192\.168\.1\.77:/.test(logText()));
    const p = phoneFor();
    assert.equal((await p.fetch('/')).status, 200, 'still reachable after the re-bind');
    click('#toggle');
    await until(() => $('#share').hidden);
    net_.blocked = new Set();
  });

  test('start validates input and reports errors in the status line', async () => {
    $('#ip').value = '';
    click('#toggle');
    assert.match($('#status').textContent, /Enter your computer/);
    $('#ip').value = '192.168.1.50';
    $('#port').value = '80';
    click('#toggle');
    assert.match($('#status').textContent, /port between 1024 and 65535/);
    $('#port').value = '9090';
    net_.blocked = new Set(['::', '0.0.0.0', '192.168.1.50']);
    click('#toggle');
    await until(() => /Couldn’t start: Access to the requested host or port is blocked/.test($('#status').textContent));
    assert.equal($('#toggle').disabled, false);
    net_.blocked = new Set();
  });
});
