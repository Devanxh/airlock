// HTTP server logic, independent of how connections arrive. app.js feeds it sockets from
// Direct Sockets (TCPServerSocket); the tests feed it Node sockets. A "connection" is any object
// with `opened: Promise<{ readable, writable, remoteAddress? }>`.

import { readChunks, planZip, writeZip } from './zip.js';
import { filePage, waitPage, pinPage, deniedPage, fmtSize, CSP } from './pages.js';

const enc = new TextEncoder();
const latin1 = new TextDecoder('latin1');

const MAX_HEAD = 16 * 1024;
const HEAD_TIMEOUT = 10_000;
const IDLE_TIMEOUT = 30_000;
const MAX_CONNS = 64;
const MAX_PENDING = 8;
const MAX_PENDING_PER_IP = 3;
const MAX_DEVICES = 64;
const PENDING_TTL = 2 * 60_000;
const PIN_DEVICE_FAILS = 5;
const PIN_DEVICE_LOCK = 60_000;
const PIN_GLOBAL_FAILS = 20;
const PIN_GLOBAL_LOCK = 5 * 60_000;
const UPLOAD_FLUSH = 1024 * 1024;

const STATUS = {
  200: 'OK', 206: 'Partial Content', 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found',
  405: 'Method Not Allowed', 409: 'Conflict', 411: 'Length Required', 416: 'Range Not Satisfiable',
  429: 'Too Many Requests', 500: 'Internal Server Error', 503: 'Service Unavailable',
};

const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  heic: 'image/heic', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', pdf: 'application/pdf', txt: 'text/plain',
};
export function mimeOf(file) {
  if (file.type) return file.type;
  const ext = file.name.split('.').pop().toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}
// Types a browser would run as a page if opened inline from our origin: always force a download.
const ACTIVE = /^(text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/xml|application\/xml)\b/i;

const randomHex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');

export function describeUA(ua = '') {
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux|X11/.test(ua) ? 'Linux' : '';
  const br = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /(CriOS|Chrome)\//.test(ua) ? 'Chrome'
    : /(FxiOS|Firefox)\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '';
  return [os, br].filter(Boolean).join(' · ') || 'Unknown device';
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Turns an uploaded name into one safe to create in a user's folder on any OS. */
export function sanitizeFilename(raw) {
  let n = String(raw ?? '').normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').trim();
  n = n.replace(/^\.+/, '_').replace(/[. ]+$/, '');
  if (!n) n = 'upload';
  if (WINDOWS_RESERVED.test(n)) n = `_${n}`;
  const dot = n.lastIndexOf('.');
  const ext = dot > 0 && n.length - dot <= 16 ? n.slice(dot) : '';
  let stem = ext ? n.slice(0, dot) : n;
  while (enc.encode(stem + ext).length > 200) stem = stem.slice(0, -1);
  return stem + ext;
}

function rfc5987(name) {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start, end;
  if (m[1] === '') {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start > end || start >= size) return 'invalid';
  return { start, end };
}

function parseCookie(header) {
  const m = /(?:^|;\s*)lsdev=([0-9a-f]{32})(?:;|$)/.exec(header || '');
  return m ? m[1] : '';
}

const concat = (a, b) => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
};

function headerEnd(buf) {
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
  }
  return -1;
}

/** Buffers what was read past the request head so the body can start from it. */
class ByteIO {
  constructor(reader) {
    this.reader = reader;
    this.buf = new Uint8Array(0);
  }

  async readHead() {
    const timer = setTimeout(() => this.reader.cancel().catch(() => {}), HEAD_TIMEOUT);
    try {
      for (;;) {
        const i = headerEnd(this.buf);
        if (i !== -1) {
          const head = latin1.decode(this.buf.subarray(0, i));
          this.buf = this.buf.slice(i + 4);
          return head;
        }
        if (this.buf.length > MAX_HEAD) return null;
        const { value, done } = await this.reader.read();
        if (done) return null;
        this.buf = concat(this.buf, value);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** Yields exactly `length` body bytes; throws if the peer stalls or hangs up early. */
  async *body(length) {
    let left = length;
    if (this.buf.length && left > 0) {
      const take = this.buf.subarray(0, Math.min(left, this.buf.length));
      left -= take.length;
      yield take;
    }
    this.buf = new Uint8Array(0);
    while (left > 0) {
      const timer = setTimeout(() => this.reader.cancel().catch(() => {}), IDLE_TIMEOUT);
      let r;
      try {
        r = await this.reader.read();
      } finally {
        clearTimeout(timer);
      }
      if (r.done) throw new Error('connection closed before the body was complete');
      const v = r.value.length > left ? r.value.subarray(0, left) : r.value;
      left -= v.length;
      yield v;
    }
  }

  async smallBody(length, max) {
    if (length > max) throw new Error('body too large');
    let out = new Uint8Array(0);
    for await (const c of this.body(length)) out = concat(out, c);
    return out;
  }
}

async function sendHead(writer, status, headers) {
  let head = `HTTP/1.1 ${status} ${STATUS[status] ?? 'OK'}\r\nConnection: close\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n`;
  for (const [k, v] of Object.entries(headers)) head += `${k}: ${v}\r\n`;
  await writer.write(enc.encode(head + '\r\n'));
}

async function sendBody(writer, status, type, body, extra = {}, head = false) {
  const bytes = typeof body === 'string' ? enc.encode(body) : body;
  await sendHead(writer, status, { 'Content-Type': type, 'Content-Length': bytes.length, ...extra });
  if (!head) await writer.write(bytes);
}

const sendJson = (writer, status, obj, extra, head) =>
  sendBody(writer, status, 'application/json; charset=utf-8', JSON.stringify(obj), extra, head);
const sendText = (writer, status, text, extra, head) =>
  sendBody(writer, status, 'text/plain; charset=utf-8', text, extra, head);

async function nameExists(dir, name) {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch (err) {
    if (err?.name === 'NotFoundError') return false;
    if (err?.name === 'TypeMismatchError') return true; // a folder with that name
    throw err;
  }
}

export class ShareServer {
  /**
   * @param {object} o
   * @param {string} o.token            secret path segment of the share link
   * @param {Map<number,{id:number,file:File,once:boolean}>} o.files   live list owned by the app
   * @param {'approve'|'pin'|'open'} [o.mode]
   * @param {string} [o.pin]
   * @param {() => FileSystemDirectoryHandle|null} [o.getUploadDir]
   * @param {(msg:string)=>void} [o.log]
   * @param {(what:'devices'|'files')=>void} [o.onChange]
   */
  constructor({ token, files, mode = 'approve', pin = '', getUploadDir = () => null, log = () => {}, onChange = () => {}, now = Date.now, forceZip64 = false }) {
    this.token = token;
    this.files = files;
    this.mode = mode;
    this.pin = pin;
    this.getUploadDir = getUploadDir;
    this.log = log;
    this.onChange = onChange;
    this.now = now;
    this.forceZip64 = forceZip64;
    this.devices = new Map();
    this.version = 1;
    this.#pinFails = 0;
    this.#pinLockedUntil = 0;
  }

  #conns = new Set();
  #reserved = new Set();
  #pinFails;
  #pinLockedUntil;

  // ---- access control (called by the UI) ----

  setMode(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    for (const d of this.devices.values()) {
      if (mode === 'open' && d.status === 'pending') {
        d.status = 'approved';
        d.via = 'open';
      } else if (mode !== 'open' && d.status === 'approved' && d.via === 'open') {
        d.status = 'pending';
        d.via = null;
      }
    }
    this.version++;
    this.onChange('devices');
  }

  setPin(pin) {
    this.pin = pin;
    this.#pinFails = 0;
    this.#pinLockedUntil = 0;
  }

  approve(id) { this.#setStatus(id, 'approved', 'user'); }
  deny(id) { this.#setStatus(id, 'denied', null); }

  #setStatus(id, status, via) {
    const d = this.devices.get(id);
    if (!d || d.status === status) return;
    d.status = status;
    d.via = via;
    this.version++;
    this.onChange('devices');
    this.log(`${status === 'approved' ? 'Allowed' : 'Blocked'} ${this.label(d)}`);
  }

  pendingCount() {
    let n = 0;
    for (const d of this.devices.values()) if (d.status === 'pending') n++;
    return n;
  }

  label(d) {
    return d.ip ? `${d.name} (${d.ip})` : d.name;
  }

  /** Drops devices that asked for access and walked away. Returns true if the list changed. */
  tick() {
    const t = this.now();
    let changed = false;
    for (const [id, d] of this.devices) {
      if (d.status === 'pending' && t - d.lastSeen > PENDING_TTL) {
        this.devices.delete(id);
        changed = true;
      }
    }
    if (changed) this.onChange('devices');
    return changed;
  }

  /** Tells open phone pages to refresh (file list or upload availability changed). */
  bump() { this.version++; }

  shutdown() {
    for (const c of this.#conns) {
      c.reader.cancel().catch(() => {});
      c.writer.abort().catch(() => {});
    }
  }

  #device(cookieId, ip, ua) {
    const t = this.now();
    let d = cookieId && this.devices.get(cookieId);
    let blockedIp = false;
    if (!d && this.mode !== 'open') {
      // One address can't fill every waiting slot: past a few, it just reuses its newest request.
      // And a blocked address stays blocked when it comes back without its cookie.
      const same = ip ? [...this.devices.values()].filter((x) => x.ip === ip) : []; // no address known → no per-address rules
      blockedIp = same.some((x) => x.status === 'denied');
      const waiting = same.filter((x) => x.status === 'pending');
      if (waiting.length >= MAX_PENDING_PER_IP) d = waiting.reduce((a, b) => (b.lastSeen >= a.lastSeen ? b : a));
      else if (!blockedIp && this.pendingCount() >= MAX_PENDING) return null;
    }
    if (!d) {
      if (this.devices.size >= MAX_DEVICES) {
        // Make room: drop someone who never got in; in open mode (everyone is "approved") the longest idle.
        const victim = [...this.devices].find(([, v]) => v.status !== 'approved')
          ?? (this.mode === 'open' ? [...this.devices].sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0] : null);
        if (!victim) return null;
        this.devices.delete(victim[0]);
      }
      const open = this.mode === 'open';
      d = {
        id: randomHex(16), name: describeUA(ua), ip, status: blockedIp ? 'denied' : open ? 'approved' : 'pending',
        via: open ? 'open' : null, firstSeen: t, lastSeen: t, fails: 0, lockedUntil: 0,
      };
      this.devices.set(d.id, d);
      this.onChange('devices');
      if (!blockedIp) this.log(open ? `${this.label(d)} connected` : `${this.label(d)} is asking for access`);
    }
    d.lastSeen = t;
    d.ip = ip || d.ip;
    return d;
  }

  #view(d) {
    if (d.status === 'approved') return 'files';
    if (d.status === 'denied') return 'denied';
    return this.mode === 'pin' ? 'pin' : 'wait';
  }

  #uploadDir() {
    return this.mode === 'open' ? null : this.getUploadDir();
  }

  // ---- connections ----

  async handleConnection(conn) {
    let info;
    try {
      info = await conn.opened;
    } catch {
      return;
    }
    const reader = info.readable.getReader();
    const writer = info.writable.getWriter();
    if (this.#conns.size >= MAX_CONNS) {
      reader.cancel().catch(() => {});
      writer.abort().catch(() => {});
      return;
    }
    const link = { reader, writer };
    this.#conns.add(link);
    try {
      await this.#serve(new ByteIO(reader), writer, (info.remoteAddress || '').replace(/^::ffff:/, ''));
    } catch (err) {
      this.log(`Connection error: ${err?.message ?? err}`);
    } finally {
      try { await writer.close(); } catch { /* peer already gone */ }
      // Let the client close first: cancelling with unread bytes pending can make the OS send a
      // TCP reset, which makes Safari drop data we already sent.
      const grace = setTimeout(() => reader.cancel().catch(() => {}), 3000);
      try { while (!(await reader.read()).done) { /* discard */ } } catch { /* ignore */ }
      clearTimeout(grace);
      try { await reader.cancel(); } catch { /* ignore */ }
      this.#conns.delete(link);
    }
  }

  async #serve(io, writer, remote) {
    const head = await io.readHead();
    if (!head) return;
    const lines = head.split('\r\n');
    const [method, target, version] = lines[0].split(' ');
    if (!/^HTTP\/1\.[01]$/.test(version || '') || !target || target[0] !== '/' || target[1] === '/') {
      return void (await sendText(writer, 400, 'Bad request'));
    }
    const headers = {};
    for (const l of lines.slice(1)) {
      const i = l.indexOf(':');
      if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] ??= l.slice(i + 1).trim();
    }
    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
      return void (await sendText(writer, 405, 'Method not allowed', { Allow: 'GET, HEAD, POST' }));
    }
    const isHead = method === 'HEAD';

    let url, segs;
    try {
      url = new URL(target, 'http://x');
      segs = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    } catch {
      return void (await sendText(writer, 400, 'Bad request'));
    }
    if (segs[0] !== this.token) return void (await sendText(writer, 404, 'Not found', {}, isHead));

    const cookieId = parseCookie(headers.cookie);
    const dev = this.#device(cookieId, remote, headers['user-agent']);
    if (!dev) return void (await sendText(writer, 429, 'Too many devices are waiting for approval. Try again in a moment.'));
    const extra = dev.id === cookieId ? {} : { 'Set-Cookie': `lsdev=${dev.id}; Path=/; HttpOnly; SameSite=Lax` };

    const ctx = { io, writer, headers, url, segs, dev, isHead, extra, method };
    const route = segs[1] ?? '';
    const need = (m) => method === m || (m === 'GET' && isHead);
    if (route === '') {
      if (!need('GET')) return void (await sendText(writer, 405, 'Method not allowed', extra));
      return await this.#page(ctx);
    }
    if (route === 'state') {
      if (!need('GET')) return void (await sendText(writer, 405, 'Method not allowed', extra));
      return void (await sendJson(writer, 200, { view: this.#view(dev), v: this.version, uploads: !!this.#uploadDir() }, extra, isHead));
    }
    if (route === 'pin') {
      if (method !== 'POST') return void (await sendText(writer, 405, 'Method not allowed', extra));
      return await this.#pinAttempt(ctx);
    }
    if (dev.status !== 'approved') return void (await sendJson(writer, 403, { error: 'This device has not been allowed yet.' }, extra, isHead));
    if (route === 'f') {
      if (!need('GET')) return void (await sendText(writer, 405, 'Method not allowed', extra));
      return await this.#download(ctx);
    }
    if (route === 'zip') {
      if (!need('GET')) return void (await sendText(writer, 405, 'Method not allowed', extra));
      return await this.#zip(ctx);
    }
    if (route === 'upload') {
      if (method !== 'POST') return void (await sendText(writer, 405, 'Method not allowed', extra));
      return await this.#upload(ctx);
    }
    return void (await sendText(writer, 404, 'Not found', extra, isHead));
  }

  // ---- routes ----

  async #page({ writer, dev, isHead, extra }) {
    const nonce = randomHex(12);
    const view = this.#view(dev);
    const token = this.token;
    const html =
      view === 'files'
        ? filePage({
            token, nonce, deviceName: dev.name, version: this.version, uploads: !!this.#uploadDir(),
            entries: [...this.files.values()].map((e) => ({ id: e.id, name: e.file.name, size: e.file.size, type: mimeOf(e.file), once: e.once })),
          })
        : view === 'pin' ? pinPage({ token, nonce })
        : view === 'denied' ? deniedPage({ token, nonce })
        : waitPage({ token, nonce, deviceName: dev.name });
    await sendBody(writer, 200, 'text/html; charset=utf-8', html, { ...extra, 'Content-Security-Policy': CSP(nonce) }, isHead);
  }

  async #pinAttempt({ io, writer, headers, dev, extra }) {
    const len = /^\d+$/.test(headers['content-length'] ?? '') ? Number(headers['content-length']) : -1;
    if (len < 0 || len > 64) return void (await sendJson(writer, 400, { ok: false, error: 'Bad request' }, extra));
    const pin = latin1.decode(await io.smallBody(len, 64)).replace(/\s+/g, '');
    if (dev.status === 'approved') return void (await sendJson(writer, 200, { ok: true }, extra));
    if (dev.status === 'denied') return void (await sendJson(writer, 403, { ok: false, error: 'This device was blocked.' }, extra));
    if (this.mode !== 'pin') return void (await sendJson(writer, 400, { ok: false, error: 'No PIN is needed right now. Reload the page.' }, extra));
    const t = this.now();
    if (t < this.#pinLockedUntil || t < dev.lockedUntil) {
      return void (await sendJson(writer, 429, { ok: false, error: 'Too many wrong PINs. Wait a minute and try again.' }, extra));
    }
    if (this.pin && pin === this.pin) {
      dev.status = 'approved';
      dev.via = 'pin';
      dev.fails = 0;
      this.version++;
      this.onChange('devices');
      this.log(`${this.label(dev)} entered the right PIN`);
      return void (await sendJson(writer, 200, { ok: true }, extra));
    }
    dev.fails++;
    this.#pinFails++;
    if (dev.fails >= PIN_DEVICE_FAILS) {
      dev.fails = 0;
      dev.lockedUntil = t + PIN_DEVICE_LOCK;
    }
    if (this.#pinFails >= PIN_GLOBAL_FAILS) {
      this.#pinFails = 0;
      this.#pinLockedUntil = t + PIN_GLOBAL_LOCK;
      this.log('Too many wrong PINs: PIN entry is paused for 5 minutes');
    }
    await sendJson(writer, 401, { ok: false, error: 'Wrong PIN' }, extra);
  }

  async #download({ writer, headers, url, segs, dev, isHead, extra }) {
    const entry = /^\d+$/.test(segs[2] ?? '') ? this.files.get(Number(segs[2])) : null;
    const dl = url.searchParams.has('dl');
    if (!entry || (entry.once && !dl)) return void (await sendText(writer, 404, 'Not found', extra, isHead));
    if (entry.once && entry.activeDev && entry.activeDev !== dev.id) {
      return void (await sendText(writer, 409, 'This one-time file is being downloaded by another device.', extra, isHead));
    }
    const file = entry.file;
    const range = parseRange(headers.range, file.size);
    if (range === 'invalid') {
      return void (await sendHead(writer, 416, { 'Content-Range': `bytes */${file.size}`, 'Content-Length': 0, ...extra }));
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : file.size - 1;
    const type = mimeOf(file);
    const ascii = file.name.replace(/[^\x20-\x7e]|["\\]/g, '_');
    const disposition = `${dl || ACTIVE.test(type) ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${rfc5987(file.name)}`;
    await sendHead(writer, range ? 206 : 200, {
      'Content-Type': type,
      'Content-Length': file.size ? end - start + 1 : 0,
      'Accept-Ranges': 'bytes',
      'Content-Disposition': disposition,
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${file.size}` } : {}),
      ...extra,
    });
    if (isHead) return;

    if (entry.once) entry.activeDev = dev.id;
    let complete = false;
    try {
      for await (const chunk of readChunks(file, start, end + 1)) await writer.write(chunk);
      complete = true;
    } catch (err) {
      this.log(`Download of ${file.name} by ${this.label(dev)} was interrupted: ${err?.message ?? err}`);
      return;
    } finally {
      if (entry.once && entry.activeDev === dev.id) entry.activeDev = null;
    }
    if (complete && end === file.size - 1) {
      this.log(`Sent ${file.name} (${fmtSize(file.size)}) to ${this.label(dev)}`);
      if (entry.once && this.files.get(entry.id) === entry) {
        this.files.delete(entry.id);
        this.version++;
        this.onChange('files');
        this.log(`${file.name} was one-time: removed from the list`);
      }
    }
  }

  async #zip({ writer, dev, isHead, extra }) {
    const entries = [...this.files.values()].filter((e) => !e.once).map((e) => ({ name: e.file.name, file: e.file }));
    if (!entries.length) return void (await sendText(writer, 404, 'No files to zip.', extra, isHead));
    const plan = planZip(entries, { forceZip64: this.forceZip64 });
    await sendHead(writer, 200, {
      'Content-Type': 'application/zip',
      'Content-Length': plan.total,
      'Content-Disposition': 'attachment; filename="airlock-files.zip"',
      ...extra,
    });
    if (isHead) return;
    try {
      await writeZip(plan, (chunk) => writer.write(chunk));
      this.log(`Sent ${entries.length} files as a zip (${fmtSize(plan.total)}) to ${this.label(dev)}`);
    } catch (err) {
      this.log(`Zip download by ${this.label(dev)} was interrupted: ${err?.message ?? err}`);
    }
  }

  async #reserve(dir, name) {
    const dot = name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    for (let i = 0; i < 1000; i++) {
      const candidate = i === 0 ? name : `${stem} (${i})${ext}`;
      const key = candidate.toLowerCase();
      if (this.#reserved.has(key)) continue;
      this.#reserved.add(key); // claim before awaiting so two uploads can't pick the same name
      if (await nameExists(dir, candidate)) {
        this.#reserved.delete(key);
        continue;
      }
      return candidate;
    }
    throw new Error('too many files with the same name');
  }

  async #upload({ io, writer, headers, url, dev, extra }) {
    const dir = this.#uploadDir();
    if (!dir) return void (await sendJson(writer, 403, { error: 'Uploads are turned off on the computer.' }, extra));
    if (headers['transfer-encoding'] || !/^\d+$/.test(headers['content-length'] ?? '')) {
      return void (await sendJson(writer, 411, { error: 'Content-Length is required.' }, extra));
    }
    const size = Number(headers['content-length']);
    const name = sanitizeFilename(url.searchParams.get('name'));
    let finalName;
    try {
      finalName = await this.#reserve(dir, name);
    } catch (err) {
      return void (await sendJson(writer, 500, { error: String(err?.message ?? err) }, extra));
    }
    const key = finalName.toLowerCase();
    let handle, out, failed = null;
    try {
      handle = await dir.getFileHandle(finalName, { create: true });
      out = await handle.createWritable();
      if ((headers.expect ?? '').toLowerCase() === '100-continue') {
        await writer.write(enc.encode('HTTP/1.1 100 Continue\r\n\r\n'));
      }
      this.log(`Receiving ${finalName} (${fmtSize(size)}) from ${this.label(dev)}`);
      // Gather small network chunks into ~1 MiB writes: far fewer calls into the file system.
      const batch = new Uint8Array(UPLOAD_FLUSH);
      let used = 0;
      for await (const chunk of io.body(size)) {
        let off = 0;
        while (off < chunk.length) {
          const n = Math.min(chunk.length - off, batch.length - used);
          batch.set(chunk.subarray(off, off + n), used);
          used += n;
          off += n;
          if (used === batch.length) {
            await out.write(batch); // write() copies the bytes, so the buffer can be reused
            used = 0;
          }
        }
      }
      if (used) await out.write(batch.subarray(0, used));
      await out.close();
      out = null;
    } catch (err) {
      failed = err;
    }
    if (failed) {
      try { await out?.abort(); } catch { /* ignore */ }
      if (handle) { try { await dir.removeEntry(finalName); } catch { /* ignore */ } }
      this.#reserved.delete(key);
      this.log(`Upload of ${name} from ${this.label(dev)} failed: ${failed?.message ?? failed}`);
      return void (await sendJson(writer, 500, { error: 'The computer could not save the file.' }, extra).catch(() => {}));
    }
    this.#reserved.delete(key);
    this.log(`Received ${finalName} (${fmtSize(size)}) from ${this.label(dev)}`);
    await sendJson(writer, 200, { ok: true, name: finalName, size }, extra);
  }
}
