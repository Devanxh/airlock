// Airlock: the app window. Owns the UI, the settings, and the Direct Sockets listener;
// everything that speaks HTTP lives in server.js. Runs only inside an Isolated Web App.

import { ShareServer } from './server.js';
import { fmtSize } from './pages.js';

const $ = (s) => document.querySelector(s);

// ---------- settings (remembered between launches) ----------

// Storage names keep the app's original name on purpose: renaming them would make an installed copy
// forget its saved settings and upload folder.
const DEFAULTS = { port: 8080, ip: '', ipManual: false, access: 'approve', autoStop: 60, uploads: false };
const ACCESS = ['approve', 'pin', 'open'];
const STOP_CHOICES = [0, 15, 60, 240, 1440];

function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('local-share.settings') || '{}'); } catch { /* first run, or storage blocked */ }
  const s = { ...DEFAULTS, ...saved };
  if (!Number.isInteger(s.port) || s.port < 1024 || s.port > 65535) s.port = DEFAULTS.port;
  if (!ACCESS.includes(s.access)) s.access = DEFAULTS.access;
  if (!STOP_CHOICES.includes(s.autoStop)) s.autoStop = DEFAULTS.autoStop;
  s.ip = typeof s.ip === 'string' ? s.ip : '';
  s.ipManual = !!s.ipManual;
  s.uploads = !!s.uploads;
  return s;
}
const settings = loadSettings();
function saveSettings() {
  try { localStorage.setItem('local-share.settings', JSON.stringify(settings)); } catch { /* storage blocked */ }
}

// The upload folder handle can't go in localStorage; IndexedDB stores handles natively.
function kv() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('local-share', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}
async function kvGet(key) {
  const db = await kv();
  return new Promise((resolve, reject) => {
    const q = db.transaction('kv').objectStore('kv').get(key);
    q.onsuccess = () => resolve(q.result);
    q.onerror = () => reject(q.error);
  });
}
async function kvSet(key, value) {
  const db = await kv();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ---------- state ----------

const files = new Map(); // id -> { id, file, once }
let nextId = 1;
let uploadDir = null; // FileSystemDirectoryHandle chosen by the user
let session = null; // { srv, token, ip, port, addr, reader, pin, uploads, stopAt, timer }
let note = ''; // one-off status message (errors, hints)

// ---------- helpers ----------

function randomToken() {
  return [...crypto.getRandomValues(new Uint8Array(12))].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function randomPin() {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
  return String(n).padStart(6, '0');
}
function log(msg) {
  const li = document.createElement('li');
  li.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  const ul = $('#log');
  ul.prepend(li);
  while (ul.children.length > 100) ul.lastChild.remove();
}
function clock(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}
const bump = () => session?.srv.bump();

// ---------- files ----------

function renderFiles() {
  const ul = $('#files');
  ul.replaceChildren();
  for (const [id, entry] of files) {
    const li = document.createElement('li');
    const ext = document.createElement('span');
    ext.className = 'ext';
    ext.dataset.ext = (/\.([A-Za-z0-9]{1,4})$/.exec(entry.file.name)?.[1] ?? 'file').toUpperCase();
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = entry.file.name;
    name.title = entry.file.name;
    const size = document.createElement('span');
    size.className = 'size';
    size.textContent = fmtSize(entry.file.size);

    const once = document.createElement('label');
    once.className = 'once';
    once.title = 'Remove this file from the list after it has been downloaded once';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = entry.once;
    box.addEventListener('change', () => { entry.once = box.checked; bump(); });
    once.append(box, document.createTextNode('one-time'));

    const rm = document.createElement('button');
    rm.className = 'btn small';
    rm.type = 'button';
    rm.textContent = 'Remove';
    rm.addEventListener('click', () => { files.delete(id); renderFiles(); bump(); });
    li.append(ext, name, size, once, rm);
    ul.append(li);
  }
  $('#count').textContent = files.size ? `(${files.size})` : '';
  $('#empty').hidden = files.size > 0;
}

function addFiles(list) {
  for (const file of list) {
    const id = nextId++;
    files.set(id, { id, file, once: false });
  }
  renderFiles();
  bump();
}

const drop = $('#drop');
$('#pick').addEventListener('click', () => $('#picker').click());
$('#picker').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  addFiles(e.dataTransfer.files);
});

// ---------- LAN address ----------

// A connected UDP socket sends nothing until we write, but its localAddress reveals which
// interface the OS would route through.
async function detectLanIp() {
  for (const target of ['192.168.0.1', '10.0.0.1', '172.16.0.1']) {
    let sock;
    try {
      sock = new UDPSocket({ remoteAddress: target, remotePort: 9 });
      const { localAddress } = await sock.opened;
      if (localAddress && localAddress !== '0.0.0.0' && !localAddress.startsWith('127.')) return localAddress;
    } catch { /* try the next one */ } finally {
      try { await sock?.close(); } catch { /* ignore */ }
    }
  }
  return '';
}

let detecting = false;
async function refreshIp() {
  if (detecting || settings.ipManual || typeof UDPSocket === 'undefined') return;
  detecting = true;
  try {
    const ip = await detectLanIp();
    if (ip && ip !== $('#ip').value.trim()) {
      $('#ip').value = ip;
      settings.ip = ip;
      saveSettings();
      await onIpChange(ip);
    }
  } finally {
    detecting = false;
  }
}

// The Wi-Fi address changed (or was corrected by hand): update the link, and re-bind if the
// listener was tied to the old address rather than to every interface.
async function onIpChange(ip) {
  const s = session;
  if (!s || s.ip === ip) return;
  s.ip = ip;
  log(`Network address is now ${ip}`);
  renderShare();
  if (s.addr === '::' || s.addr === '0.0.0.0') return;
  try {
    await s.reader.cancel().catch(() => {});
    const l = await openListener(s.port, ip);
    if (session !== s) return void l.reader.cancel().catch(() => {});
    Object.assign(s, { reader: l.reader, addr: l.addr, port: l.port });
    acceptLoop(s, l.reader);
    renderShare();
    log(`Listening again on ${l.addr}:${l.port}`);
  } catch (err) {
    note = `Couldn’t listen on the new address: ${err?.message ?? err}`;
    renderStatus();
  }
}

// ---------- listener ----------

// Prefer the chosen port, then let the OS pick one (omit localPort). Prefer every interface,
// then fall back to just the Wi-Fi address in case Chrome refuses the wildcard.
async function openListener(port, ip) {
  let lastErr;
  for (const wanted of [port, 0]) {
    for (const addr of ['::', '0.0.0.0', ip]) {
      try {
        const sock = new TCPServerSocket(addr, wanted ? { localPort: wanted } : {});
        const opened = await sock.opened;
        return { reader: opened.readable.getReader(), addr, port: opened.localPort || wanted };
      } catch (err) {
        lastErr = err;
      }
    }
  }
  throw lastErr;
}

async function acceptLoop(s, reader) {
  try {
    for (;;) {
      const { value: conn, done } = await reader.read();
      if (done) break;
      s.srv.handleConnection(conn).catch(() => {}); // each phone is handled concurrently
    }
  } catch (err) {
    if (session === s && s.reader === reader) {
      log(`Listener stopped: ${err?.message ?? err}`);
      stop();
    }
  }
}

// ---------- upload folder ----------

async function ensureDirPermission(handle) {
  const opts = { mode: 'readwrite' };
  try {
    if ((await handle.queryPermission(opts)) === 'granted') return true;
    return (await handle.requestPermission(opts)) === 'granted';
  } catch {
    return false;
  }
}

async function chooseFolder() {
  try {
    uploadDir = await window.showDirectoryPicker({ id: 'airlock-uploads', mode: 'readwrite' });
    try { await kvSet('uploadDir', uploadDir); } catch { /* can't remember it; fine */ }
    settings.uploads = true;
    saveSettings();
    if (session) session.uploads = true;
    bump();
  } catch (err) {
    if (err?.name !== 'AbortError') log(`Couldn’t use that folder: ${err?.message ?? err}`);
  }
  renderUploads();
}

function renderUploads() {
  const supported = typeof window.showDirectoryPicker === 'function';
  $('#uploads-box').hidden = !supported;
  $('#uploads').checked = settings.uploads && !!uploadDir;
  $('#folder-name').textContent = uploadDir ? `Saving into “${uploadDir.name}”` : 'No folder chosen';
  $('#folder').textContent = uploadDir ? 'Change folder…' : 'Choose folder…';
  const on = $('#uploads').checked;
  $('#uploads-hint').textContent = !on ? ''
    : settings.access === 'open' ? 'Uploads stay off while anyone with the link can connect. Choose “Ask me to approve” or “Require a PIN”.'
    : 'Approved phones get a “Send to the computer” button. Files are saved with their own names; duplicates get (1), (2)…';
}

$('#folder').addEventListener('click', chooseFolder);
$('#uploads').addEventListener('change', async (e) => {
  if (e.target.checked) {
    if (!uploadDir) await chooseFolder();
    settings.uploads = !!uploadDir;
    if (session && uploadDir) {
      session.uploads = await ensureDirPermission(uploadDir);
      if (!session.uploads) { settings.uploads = false; note = 'Chrome didn’t give access to that folder.'; }
    }
  } else {
    settings.uploads = false;
    if (session) session.uploads = false;
  }
  saveSettings();
  renderUploads();
  renderStatus();
  bump();
});

// ---------- devices ----------

const STATUS_ORDER = { pending: 0, approved: 1, denied: 2 };
const STATUS_LABEL = { pending: 'waiting', approved: 'allowed', denied: 'blocked' };

function renderDevices() {
  const card = $('#devices-card');
  card.hidden = !session;
  const ul = $('#devices');
  ul.replaceChildren();
  if (!session) return updateAttention();
  const list = [...session.srv.devices.values()].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.lastSeen - a.lastSeen);
  $('#devices-empty').hidden = list.length > 0;
  const needsApproval = settings.access === 'approve';
  const needsPin = settings.access === 'pin';
  for (const d of list) {
    const li = document.createElement('li');
    const asking = d.status === 'pending' && needsApproval;
    if (asking) li.className = 'pending';
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.dataset.letter = (d.name[0] ?? '?').toUpperCase();
    const who = document.createElement('div');
    who.className = 'who';
    const name = document.createElement('div');
    name.textContent = asking ? `${d.name} wants to connect` : d.name;
    const ip = document.createElement('div');
    ip.className = 'ip';
    ip.textContent = d.ip || 'address unknown';
    who.append(name, ip);

    const pill = document.createElement('span');
    pill.className = `pill ${d.status}`;
    pill.textContent = d.status === 'pending' && needsPin ? 'needs PIN' : STATUS_LABEL[d.status];

    li.append(avatar, who, pill);
    const button = (label, fn, primary) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `btn small${primary ? ' primary' : ''}`;
      b.textContent = label;
      b.addEventListener('click', fn);
      li.append(b);
    };
    if (d.status === 'pending' && needsApproval) {
      button('Allow', () => session?.srv.approve(d.id), true);
      button('Deny', () => session?.srv.deny(d.id));
    } else if (d.status === 'approved') {
      button('Block', () => session?.srv.deny(d.id));
    } else if (d.status === 'denied') {
      button('Allow', () => session?.srv.approve(d.id));
    }
    ul.append(li);
  }
  updateAttention();
}

// Pull the user's eye when a phone is waiting: window title and, where supported, the app badge.
function updateAttention() {
  const n = session && settings.access === 'approve' ? session.srv.pendingCount() : 0;
  document.title = n ? `(${n}) Approve a device · Airlock` : 'Airlock';
  try {
    const p = n ? navigator.setAppBadge?.(n) : navigator.clearAppBadge?.();
    p?.catch?.(() => {});
  } catch { /* badging not supported */ }
}

function onServerChange(what) {
  if (what === 'devices') renderDevices();
  else if (what === 'files') renderFiles();
}

// ---------- share link, status, timers ----------

function drawQr(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const canvas = $('#qr');
  const ctx = canvas.getContext('2d');
  const n = qr.getModuleCount();
  const cell = Math.floor(canvas.width / n);
  const off = Math.floor((canvas.width - cell * n) / 2);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (qr.isDark(r, c)) ctx.fillRect(off + c * cell, off + r * cell, cell, cell);
  }
}

function renderShare() {
  const s = session;
  $('#share').hidden = !s;
  if (!s) return;
  const url = `http://${s.ip}:${s.port}/${s.token}/`;
  $('#url').textContent = url;
  $('#url').href = url;
  drawQr(url);
  $('#pin-box').hidden = settings.access !== 'pin';
  $('#pin').textContent = s.pin.replace(/(\d{3})(\d{3})/, '$1 $2');
  $('#extend').hidden = !s.stopAt;
}

const ACCESS_HELP = {
  approve: 'Each new phone waits until you click Allow here.',
  pin: 'Each new phone must type the PIN shown below.',
  open: 'Anyone on this network with the link can download.',
};

function renderLive() {
  const s = session;
  $('#live').dataset.state = s ? 'on' : 'off';
  $('#live-text').textContent = s ? (s.stopAt ? `Live · ${clock(s.stopAt - Date.now())}` : 'Live') : 'Offline';
  $('#panel').classList.toggle('on', !!s);
}

function renderStatus() {
  const s = session;
  const el = $('#status');
  renderLive();
  if (!s) { el.textContent = note || 'Stopped.'; return; }
  let text = `Sharing on port ${s.port}. ${ACCESS_HELP[settings.access]}`;
  if (s.uploads && settings.access !== 'open') text += ' Uploads are on.';
  if (s.stopAt) text += ` Stops in ${clock(s.stopAt - Date.now())}.`;
  if (note) text += ` ${note}`;
  el.textContent = text;
}

function tick() {
  const s = session;
  if (!s) return;
  if (s.srv.tick()) renderDevices();
  if (s.stopAt && Date.now() >= s.stopAt) {
    log('Auto-stop: the time you set is up');
    stop();
    return;
  }
  renderStatus();
}

// ---------- start / stop ----------

function setControls(sharing) {
  $('#toggle').textContent = sharing ? 'Stop sharing' : 'Start sharing';
  $('#toggle').classList.toggle('primary', !sharing);
  $('#port').disabled = sharing;
}

async function start() {
  const ip = $('#ip').value.trim();
  const port = Number($('#port').value);
  note = '';
  if (!ip) { note = 'Enter your computer’s Wi-Fi IP address first.'; return renderStatus(); }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) { note = 'Pick a port between 1024 and 65535.'; return renderStatus(); }
  $('#toggle').disabled = true;
  try {
    // First, while the click's user activation is still fresh: Chrome only asks about a folder then.
    let uploads = false;
    if (settings.uploads && uploadDir && settings.access !== 'open') {
      uploads = await ensureDirPermission(uploadDir);
      if (!uploads) note = 'Uploads are off: Chrome didn’t give access to the folder.';
    }
    const listener = await openListener(port, ip);
    if (listener.port !== port) log(`Port ${port} wasn’t available, so port ${listener.port} is in use`);
    $('#port').value = listener.port;

    const s = {
      token: randomToken(), pin: randomPin(), ip, port: listener.port, addr: listener.addr, reader: listener.reader,
      uploads, stopAt: settings.autoStop ? Date.now() + settings.autoStop * 60_000 : 0, srv: null, timer: 0,
    };
    s.srv = new ShareServer({
      token: s.token, files, mode: settings.access, pin: s.pin,
      getUploadDir: () => (session === s && s.uploads ? uploadDir : null),
      log, onChange: onServerChange,
    });
    s.timer = setInterval(tick, 1000);
    session = s;
    acceptLoop(s, s.reader);

    settings.port = port;
    settings.ip = ip;
    saveSettings();
    setControls(true);
    renderShare();
    renderDevices();
    renderStatus();
    log(`Sharing started on ${listener.addr}:${listener.port}`);
  } catch (err) {
    session = null;
    note = `Couldn’t start: ${err?.message ?? err}`;
    renderStatus();
  } finally {
    $('#toggle').disabled = false;
  }
}

async function stop() {
  const s = session;
  if (!s) return;
  session = null;
  clearInterval(s.timer);
  s.srv.shutdown();
  try { await s.reader.cancel(); } catch { /* ignore */ }
  note = '';
  setControls(false);
  renderShare();
  renderDevices();
  renderStatus();
  log('Sharing stopped');
}

$('#toggle').addEventListener('click', () => (session ? stop() : start()));
$('#copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#url').textContent); log('Link copied'); } catch { log('Copy failed'); }
});
$('#extend').addEventListener('click', () => {
  if (!session?.stopAt) return;
  session.stopAt += 15 * 60_000;
  renderStatus();
});
$('#new-pin').addEventListener('click', () => {
  if (!session) return;
  session.pin = randomPin();
  session.srv.setPin(session.pin);
  renderShare();
  log('New PIN generated (devices already let in stay in)');
});

// ---------- settings controls ----------

$('#access').addEventListener('change', (e) => {
  settings.access = e.target.value;
  saveSettings();
  session?.srv.setMode(settings.access);
  renderShare();
  renderStatus();
  renderUploads();
  renderDevices();
  bump();
});
$('#autostop').addEventListener('change', (e) => {
  settings.autoStop = Number(e.target.value);
  saveSettings();
  if (session) {
    session.stopAt = settings.autoStop ? Date.now() + settings.autoStop * 60_000 : 0;
    renderShare();
    renderStatus();
  }
});
$('#port').addEventListener('change', () => {
  const p = Number($('#port').value);
  if (Number.isInteger(p) && p >= 1024 && p <= 65535) { settings.port = p; saveSettings(); }
});
$('#ip').addEventListener('change', () => {
  settings.ip = $('#ip').value.trim();
  settings.ipManual = true;
  saveSettings();
  if (settings.ip) onIpChange(settings.ip);
});
$('#auto').addEventListener('click', () => {
  settings.ipManual = false;
  saveSettings();
  refreshIp();
});

// ---------- init ----------

async function init() {
  $('#ip').value = settings.ip;
  $('#port').value = settings.port;
  $('#access').value = settings.access;
  $('#autostop').value = String(settings.autoStop);
  try { uploadDir = (await kvGet('uploadDir')) || null; } catch { uploadDir = null; }
  renderFiles();
  renderUploads();
  renderStatus();

  if (typeof TCPServerSocket === 'undefined') {
    note = 'Direct Sockets unavailable: this must run as an installed Isolated Web App.';
    $('#toggle').disabled = true;
    return renderStatus();
  }
  await refreshIp();
  if (!$('#ip').value) {
    note = 'Couldn’t detect your IP; enter it manually (System Settings → Wi-Fi).';
    renderStatus();
  }
  setInterval(refreshIp, 5000); // pick up network changes while the window stays open
  window.addEventListener('online', refreshIp);
}

init();
