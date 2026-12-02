// Runs ShareServer over real TCP sockets in Node, with a folder handle backed by the file system.
import net from 'node:net';
import { Readable, Writable } from 'node:stream';
import { stat, writeFile, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

export async function listen(srv) {
  const sockets = new Set();
  let fakeIp = null;
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    srv.handleConnection({
      opened: Promise.resolve({
        readable: Readable.toWeb(sock),
        writable: Writable.toWeb(sock),
        remoteAddress: fakeIp ?? sock.remoteAddress,
        remotePort: sock.remotePort,
      }),
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    port,
    setIp(ip) { fakeIp = ip; },
    base: `http://127.0.0.1:${port}`,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}

/** A FileSystemDirectoryHandle look-alike: writes go to a swap file and commit on close(). */
export function mockDir(path) {
  return {
    name: 'mock-folder',
    async getFileHandle(name, { create = false } = {}) {
      const p = join(path, name);
      let exists = true;
      try { await stat(p); } catch { exists = false; }
      if (!exists && !create) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
      if (!exists) await writeFile(p, '');
      return {
        name,
        async createWritable() {
          const tmp = `${p}.crswap`;
          const fh = await open(tmp, 'w');
          return {
            write: (b) => fh.write(b),
            close: async () => { await fh.close(); await rename(tmp, p); },
            abort: async () => { await fh.close(); await rm(tmp, { force: true }); },
          };
        },
      };
    },
    async removeEntry(name) { await rm(join(path, name)); },
  };
}

/** A phone: keeps its cookie between requests, like a browser would. */
export class Phone {
  constructor(base, token, ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1') {
    this.base = base; this.token = token; this.ua = ua; this.cookie = '';
  }
  async fetch(path, { method = 'GET', headers = {}, body } = {}) {
    const url = path.startsWith('http') ? path : `${this.base}/${this.token}${path}`;
    const r = await fetch(url, { method, body, redirect: 'manual', headers: { 'user-agent': this.ua, ...(this.cookie ? { cookie: this.cookie } : {}), ...headers } });
    const sc = r.headers.get('set-cookie');
    if (sc) this.cookie = sc.split(';')[0];
    return r;
  }
  async state() { return (await this.fetch('/state')).json(); }
}
