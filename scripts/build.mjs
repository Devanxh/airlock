// Builds dist/airlock.swbn: a signed web bundle for the Isolated Web App.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { generateKeyPairSync, createPrivateKey, createPublicKey } from 'node:crypto';
import { deflateSync, crc32 } from 'node:zlib';
import { BundleBuilder } from 'wbn';
import { SignedWebBundle, NodeCryptoSigningStrategy, WebBundleId } from 'wbn-sign';

const KEY = 'key.pem';
if (!existsSync(KEY)) {
  const { privateKey } = generateKeyPairSync('ed25519');
  await writeFile(KEY, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  console.log(`\n!! Generated a NEW signing key: ${KEY}`);
  console.log('!! It defines this app\'s identity. Back it up now (see README: "Back up your key");');
  console.log('!! without it you can never publish an update under the same app ID.\n');
}
const privateKey = createPrivateKey(await readFile(KEY));
const id = new WebBundleId(createPublicKey(privateKey));
const base = id.serializeWithIsolatedWebAppOrigin(); // isolated-app://<id>/

// Tiny PNG encoder: rounded blue tile with a white "share" arrow.
function icon(size) {
  const px = Buffer.alloc(size * (size * 4 + 1));
  const r = size * 0.22, cx = size / 2;
  for (let y = 0; y < size; y++) {
    px[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const dx = Math.max(r - x, 0, x - (size - 1 - r)), dy = Math.max(r - y, 0, y - (size - 1 - r));
      const inside = dx * dx + dy * dy <= r * r;
      const u = (x - cx) / size, v = (y - cx) / size;
      const shaft = Math.abs(u) < 0.045 && v > -0.12 && v < 0.2;
      const head = v <= -0.12 && v > -0.27 && Math.abs(u) < (v + 0.27) * 0.9;
      const tray = v > 0.2 && v < 0.27 && Math.abs(u) < 0.24;
      const white = shaft || head || tray;
      const o = y * (size * 4 + 1) + 1 + x * 4;
      const c = white ? [255, 255, 255] : [37, 99, 235];
      px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2]; px[o + 3] = inside ? 255 : 0;
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(px)), chunk('IEND', Buffer.alloc(0))]);
}

// One place to bump the version: package.json. Chrome needs it to increase for an update to apply.
const { version } = JSON.parse(await readFile('package.json', 'utf8'));
if (!/^\d+(\.\d+){0,2}$/.test(version)) throw new Error(`package.json version "${version}" isn't a valid IWA version (e.g. 1.2.0)`);
const manifest = JSON.parse(await readFile('src/manifest.webmanifest', 'utf8'));
manifest.version = version;

const js = 'text/javascript; charset=utf-8';
const assets = [
  ['index.html', 'text/html; charset=utf-8', await readFile('src/index.html')],
  ['app.js', js, await readFile('src/app.js')],
  ['server.js', js, await readFile('src/server.js')],
  ['pages.js', js, await readFile('src/pages.js')],
  ['zip.js', js, await readFile('src/zip.js')],
  ['style.css', 'text/css; charset=utf-8', await readFile('src/style.css')],
  ['.well-known/manifest.webmanifest', 'application/manifest+json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n')],
  ['fonts/plus-jakarta-sans.woff2', 'font/woff2', await readFile('node_modules/@fontsource-variable/plus-jakarta-sans/files/plus-jakarta-sans-latin-wght-normal.woff2')],
  ['fonts/instrument-serif.woff2', 'font/woff2', await readFile('node_modules/@fontsource/instrument-serif/files/instrument-serif-latin-400-normal.woff2')],
  ['fonts/instrument-serif-italic.woff2', 'font/woff2', await readFile('node_modules/@fontsource/instrument-serif/files/instrument-serif-latin-400-italic.woff2')],
  ['qrcode.js', js, await readFile('node_modules/qrcode-generator/dist/qrcode.js')],
  ['icon-192.png', 'image/png', icon(192)],
  ['icon-512.png', 'image/png', icon(512)],
];

const isolation = {
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  // Chrome requires an explicit, strict CSP on every IWA response.
  'Content-Security-Policy': [
    "base-uri 'none'", "default-src 'self'", "object-src 'none'",
    "frame-src 'self' https: blob: data:", "connect-src 'self' https: wss: blob: data:",
    "script-src 'self' 'wasm-unsafe-eval'", "img-src 'self' https: blob: data:",
    "media-src 'self' https: blob: data:", "font-src 'self' blob: data:",
    "style-src 'self' 'unsafe-inline'", "require-trusted-types-for 'script'", "frame-ancestors 'self'",
  ].join('; '),
};
const builder = new BundleBuilder();
for (const [path, type, body] of assets) {
  // Web bundle header names must be lowercase.
  const headers = Object.fromEntries(Object.entries({ 'Content-Type': type, ...isolation }).map(([k, v]) => [k.toLowerCase(), v]));
  builder.addExchange(base + path, 200, headers, body);
  if (path === 'index.html') builder.addExchange(base, 200, headers, body);
}

const signed = await SignedWebBundle.fromWebBundle(builder.createBundle(), [new NodeCryptoSigningStrategy(privateKey)]);
await mkdir('dist', { recursive: true });
await writeFile('dist/airlock.swbn', signed.getSignedWebBundleBytes());
console.log(`Built dist/airlock.swbn (version ${version})\nBundle ID: ${signed.getWebBundleId()}\nOrigin:    ${base}`);
