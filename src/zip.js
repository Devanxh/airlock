// Streaming ZIP writer (method STORE) used by "Download all".
//
// Sizes are known up front (we only store), so the total archive length is computed before the
// first byte is sent and can be advertised as Content-Length. CRC-32 is not known until a file
// has been read, so each entry uses a data descriptor (flag bit 3) and the real CRC goes into the
// descriptor and the central directory. Zip64 structures are used automatically when the archive
// or a single file would not fit 32-bit fields.

const enc = new TextEncoder();

export const CHUNK = 1024 * 1024;

/** Reads blob[start, end) in large chunks, always fetching the next chunk while the caller writes. */
export async function* readChunks(blob, start = 0, end = blob.size, chunk = CHUNK) {
  if (start >= end) return;
  let pos = start;
  let next = blob.slice(pos, Math.min(pos + chunk, end)).arrayBuffer();
  while (pos < end) {
    const buf = new Uint8Array(await next);
    if (buf.length === 0) throw new Error('File changed or became unreadable while sending');
    pos += buf.length;
    if (pos < end) next = blob.slice(pos, Math.min(pos + chunk, end)).arrayBuffer();
    yield buf;
  }
}

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** Incremental CRC-32. Start from 0xFFFFFFFF, finish with crc32Finish. */
export function crc32Update(state, bytes) {
  let c = state;
  for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return c >>> 0;
}
export const crc32Start = () => 0xffffffff;
export const crc32Finish = (state) => (state ^ 0xffffffff) >>> 0;

function dosDateTime(ms) {
  const d = new Date(Number.isFinite(ms) ? ms : Date.now());
  const year = d.getFullYear();
  if (year < 1980) return { time: 0, date: (1 << 5) | 1 };
  const y = Math.min(year, 2107) - 1980;
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: (y << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** Safe, unique archive names: no path separators or control chars; duplicates become "a (1).txt". */
export function archiveNames(names) {
  const used = new Set();
  return names.map((raw) => {
    let name = String(raw).replace(/[\\/]/g, '_').replace(/[\u0000-\u001f\u007f]/g, '_').trim() || 'file';
    if (/^\.+$/.test(name)) name = name.replace(/\./g, '_');
    const dot = name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    let candidate = name;
    for (let i = 1; used.has(candidate.toLowerCase()); i++) candidate = `${stem} (${i})${ext}`;
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

/**
 * Lays out the archive. entries: [{ name, file (Blob), mtime? }]. Returns the plan that writeZip
 * consumes, including `total`, the exact byte length of the finished archive.
 */
export function planZip(entries, { forceZip64 = false } = {}) {
  const names = archiveNames(entries.map((e) => e.name));
  const items = entries.map((e, i) => ({
    file: e.file,
    size: e.file.size,
    mtime: e.mtime ?? e.file.lastModified,
    nameBytes: enc.encode(names[i]),
  }));

  const build = (zip64) => {
    let offset = 0;
    const planned = items.map((it) => {
      const localLen = 30 + it.nameBytes.length + (zip64 ? 20 : 0);
      const descLen = zip64 ? 24 : 16;
      const rec = { ...it, offset, localLen };
      offset += localLen + it.size + descLen;
      return rec;
    });
    let cdLen = 0;
    for (const r of planned) cdLen += 46 + r.nameBytes.length + (zip64 ? 28 : 0);
    const tail = (zip64 ? 56 + 20 : 0) + 22;
    return { zip64, planned, cdStart: offset, cdLen, total: offset + cdLen + tail };
  };

  const limit = 0xfffffffe;
  let plan = build(forceZip64);
  if (!forceZip64 && (plan.total > limit || items.length > 0xfffe || items.some((i) => i.size > limit))) {
    plan = build(true);
  }
  return plan;
}

function localHeader(r, zip64) {
  const buf = new Uint8Array(r.localLen);
  const v = new DataView(buf.buffer);
  const { time, date } = dosDateTime(r.mtime);
  v.setUint32(0, 0x04034b50, true);
  v.setUint16(4, zip64 ? 45 : 20, true);
  v.setUint16(6, 0x0808, true); // bit 3: descriptor follows, bit 11: UTF-8 names
  v.setUint16(8, 0, true); // STORE
  v.setUint16(10, time, true);
  v.setUint16(12, date, true);
  v.setUint32(14, 0, true); // CRC: in the descriptor
  v.setUint32(18, zip64 ? 0xffffffff : 0, true);
  v.setUint32(22, zip64 ? 0xffffffff : 0, true);
  v.setUint16(26, r.nameBytes.length, true);
  v.setUint16(28, zip64 ? 20 : 0, true);
  buf.set(r.nameBytes, 30);
  if (zip64) {
    const o = 30 + r.nameBytes.length;
    v.setUint16(o, 0x0001, true);
    v.setUint16(o + 2, 16, true);
    v.setBigUint64(o + 4, BigInt(r.size), true);
    v.setBigUint64(o + 12, BigInt(r.size), true);
  }
  return buf;
}

function descriptor(crc, size, zip64) {
  const buf = new Uint8Array(zip64 ? 24 : 16);
  const v = new DataView(buf.buffer);
  v.setUint32(0, 0x08074b50, true);
  v.setUint32(4, crc, true);
  if (zip64) {
    v.setBigUint64(8, BigInt(size), true);
    v.setBigUint64(16, BigInt(size), true);
  } else {
    v.setUint32(8, size, true);
    v.setUint32(12, size, true);
  }
  return buf;
}

function centralHeader(r, crc, zip64) {
  const buf = new Uint8Array(46 + r.nameBytes.length + (zip64 ? 28 : 0));
  const v = new DataView(buf.buffer);
  const { time, date } = dosDateTime(r.mtime);
  v.setUint32(0, 0x02014b50, true);
  v.setUint16(4, (3 << 8) | (zip64 ? 45 : 20), true); // made by: Unix
  v.setUint16(6, zip64 ? 45 : 20, true);
  v.setUint16(8, 0x0808, true);
  v.setUint16(10, 0, true);
  v.setUint16(12, time, true);
  v.setUint16(14, date, true);
  v.setUint32(16, crc, true);
  v.setUint32(20, zip64 ? 0xffffffff : r.size, true);
  v.setUint32(24, zip64 ? 0xffffffff : r.size, true);
  v.setUint16(28, r.nameBytes.length, true);
  v.setUint16(30, zip64 ? 28 : 0, true);
  v.setUint16(32, 0, true); // comment
  v.setUint16(34, 0, true); // disk
  v.setUint16(36, 0, true); // internal attrs
  v.setUint32(38, (0o100644 << 16) >>> 0, true); // regular file, rw-r--r--
  v.setUint32(42, zip64 ? 0xffffffff : r.offset, true);
  buf.set(r.nameBytes, 46);
  if (zip64) {
    const o = 46 + r.nameBytes.length;
    v.setUint16(o, 0x0001, true);
    v.setUint16(o + 2, 24, true);
    v.setBigUint64(o + 4, BigInt(r.size), true);
    v.setBigUint64(o + 12, BigInt(r.size), true);
    v.setBigUint64(o + 20, BigInt(r.offset), true);
  }
  return buf;
}

function endRecords(plan) {
  const n = plan.planned.length;
  const parts = [];
  if (plan.zip64) {
    const z = new Uint8Array(56);
    const v = new DataView(z.buffer);
    v.setUint32(0, 0x06064b50, true);
    v.setBigUint64(4, 44n, true);
    v.setUint16(12, (3 << 8) | 45, true);
    v.setUint16(14, 45, true);
    v.setUint32(16, 0, true);
    v.setUint32(20, 0, true);
    v.setBigUint64(24, BigInt(n), true);
    v.setBigUint64(32, BigInt(n), true);
    v.setBigUint64(40, BigInt(plan.cdLen), true);
    v.setBigUint64(48, BigInt(plan.cdStart), true);
    const loc = new Uint8Array(20);
    const lv = new DataView(loc.buffer);
    lv.setUint32(0, 0x07064b50, true);
    lv.setUint32(4, 0, true);
    lv.setBigUint64(8, BigInt(plan.cdStart + plan.cdLen), true);
    lv.setUint32(16, 1, true);
    parts.push(z, loc);
  }
  const e = new Uint8Array(22);
  const ev = new DataView(e.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, Math.min(n, 0xffff), true);
  ev.setUint16(10, Math.min(n, 0xffff), true);
  ev.setUint32(12, plan.zip64 ? 0xffffffff : plan.cdLen, true);
  ev.setUint32(16, plan.zip64 ? 0xffffffff : plan.cdStart, true);
  ev.setUint16(20, 0, true);
  parts.push(e);
  return parts;
}

/**
 * Streams the archive through `write(Uint8Array)`. Resolves with the number of bytes written,
 * which always equals plan.total. Throws if a file changed size while being read.
 */
export async function writeZip(plan, write) {
  let written = 0;
  const out = async (bytes) => {
    await write(bytes);
    written += bytes.length;
  };
  const crcs = [];
  for (const r of plan.planned) {
    await out(localHeader(r, plan.zip64));
    let state = crc32Start();
    let seen = 0;
    for await (const chunk of readChunks(r.file, 0, r.size)) {
      state = crc32Update(state, chunk);
      seen += chunk.length;
      await out(chunk);
    }
    if (seen !== r.size) throw new Error('File changed while building the zip');
    const crc = crc32Finish(state);
    crcs.push(crc);
    await out(descriptor(crc, r.size, plan.zip64));
  }
  for (let i = 0; i < plan.planned.length; i++) await out(centralHeader(plan.planned[i], crcs[i], plan.zip64));
  for (const part of endRecords(plan)) await out(part);
  if (written !== plan.total) throw new Error(`zip length mismatch: wrote ${written}, planned ${plan.total}`);
  return written;
}
