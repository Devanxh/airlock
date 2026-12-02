# Airlock

**Files cross the room. Nothing leaves it.**

Send files between your computer and any device on your Wi-Fi, from a Chrome window. No cloud, no account, no upload.

Airlock is an [Isolated Web App](https://github.com/WICG/isolated-web-apps) that runs a small web server *inside the browser* using Chrome's Direct Sockets API. Your phone scans a QR code, opens a plain link, and downloads straight from your computer. Photos can come back the same way.

![Airlock app window while sharing](docs/app-desktop.png)

## Features

- **Computer → phone.** Add files, start sharing, scan the QR code. Images show thumbnails, videos seek, and **Download all** gives a `.zip`.
- **Phone → computer.** Choose a folder once; approved phones get a "Send to the computer" button. Files stream straight to disk, however large.
- **Safe to leave running.** Each new phone must be approved (or enter a PIN), sharing stops by itself after a time you choose, and any file can be one-time.
- **Smooth setup.** Remembers your port, IP and choices; follows you when you switch Wi-Fi; picks a free port if yours is refused.
- **Nothing leaves your network.** Files go from this computer to your devices over your local Wi-Fi.

<p align="center"><img src="docs/phone-pages.png" alt="What the phone sees: the file list with an upload button, and the waiting-for-approval page" width="560"></p>

## Quick start

You need Chrome (built against Chrome 158) and Node 22.2 or newer.

```sh
npm install
npm run build        # writes dist/airlock.swbn (a signed web bundle)
```

1. Open `chrome://iwa-dev/`. If that page is missing, quit Chrome and start it with `--enable-features=IsolatedWebApps,IsolatedWebAppDevMode`.
2. Under **Signed bundle**, click **Install** and choose `dist/airlock.swbn`.
3. Open **Airlock** from the app launcher.

**Updating:** raise `version` in `package.json` (the build copies it into the manifest), run `npm run build`, and install the new `.swbn`. If Chrome won't update in place, uninstall the app first.

## Using it

1. Add files (drop them in, or **Choose files**). Tick **one-time** to remove a file from the list after it has been downloaded once.
2. Pick **Who can connect** and how long to **stop sharing after**, then click **Start sharing**.
3. On the phone (same Wi-Fi), scan the QR code or open the link.
4. In the default mode, a **Devices** card shows "iPhone · Safari wants to connect". Click **Allow**.

| Setting | Options |
| --- | --- |
| Who can connect | **Ask me to approve each device** (default), **Require a PIN** (6 digits, new each time you start), **Anyone with the link** |
| Stop sharing after | 15 minutes, 1 hour (default), 4 hours, 24 hours, never. **+15 min** extends the running timer |
| Let phones send files | Off until you choose a folder. Never active in "Anyone with the link" mode |

---

## Architecture

### The idea

A normal web page can only make *outgoing* connections. Airlock is an app whose page **listens** for incoming connections and answers HTTP requests, so a phone can talk to it directly. Chrome only allows that (`TCPServerSocket`, part of Direct Sockets) inside an Isolated Web App, which is why the app is packaged and installed as one.

### Components

```mermaid
flowchart LR
  subgraph PC["Your computer: Chrome, Airlock (IWA)"]
    LAN["LAN lookup<br/>UDPSocket"] --> UI
    UI["Interface<br/>app.js"] -->|start, stop, allow| SRV
    FILES["Chosen files<br/>File objects, read in place"] --> SRV
    SRV["HTTP server<br/>server.js on TCPServerSocket"]
    ZIP["Streaming zip<br/>zip.js"] --> SRV
    SRV --> DIR[("Upload folder<br/>File System Access")]
  end
  subgraph PH["Phone browser, nothing installed"]
    QR["Scan QR or open link"] --> LIST["File list page<br/>pages.js"]
  end
  UI -->|link and QR code| QR
  LIST <-->|"HTTP over Wi-Fi"| SRV
```

| Piece | Technology | What it does here |
| --- | --- | --- |
| Interface | HTML, CSS, `src/app.js` | File list, start/stop, share link and QR, devices, settings, activity log |
| HTTP server | `TCPServerSocket` (Direct Sockets), `src/server.js` | Accepts phone connections, parses requests, enforces access, serves pages, files, zips and uploads |
| Phone pages | `src/pages.js` | The HTML a phone receives: file list, upload button, PIN and waiting pages (nonce-based CSP) |
| Streaming zip | `src/zip.js` | "Download all": CRC-32 and store-only zip written on the fly, Zip64 when needed, exact `Content-Length` |
| File selection | `<input type=file>`, drag and drop | Keeps `File` objects by reference; nothing is copied or uploaded |
| Uploads | File System Access API | Streams a phone's file into a folder you picked, in ~1 MiB writes |
| LAN address | `UDPSocket` (connected, nothing sent) | Reads `localAddress` to learn which Wi-Fi IP to put in the link |
| Settings | `localStorage`, IndexedDB | Remembers port, IP, choices, and the upload-folder handle |
| Manifest | `.well-known/manifest.webmanifest` | App identity, version, and permissions policy for `direct-sockets`, `direct-sockets-private`, `cross-origin-isolated` |
| Signed bundle | `wbn` + `wbn-sign`, Ed25519 key | Packs every file into `airlock.swbn`; the app's ID is derived from the public key |
| Response headers | Strict CSP, COEP, COOP, CORP | Added to every file in the bundle |
| Build | `scripts/build.mjs` | Icons, fonts, headers, bundle, signature |

`server.js` knows nothing about Direct Sockets: it takes any object with an `opened` promise of readable and writable streams. That is what lets the tests drive the real server over ordinary TCP.

### Request flow

```mermaid
sequenceDiagram
  actor You
  participant App as Airlock (Chrome)
  participant Phone as Phone browser
  You->>App: Add files, click Start sharing
  App->>App: Find IP, open port, make secret token
  App-->>You: Link and QR code
  You-->>Phone: Scan the QR code
  Phone->>App: GET /token/
  App-->>Phone: Waiting page, device cookie set
  App-->>You: iPhone wants to connect, click Allow
  Phone->>App: Poll /token/state, now approved
  Phone->>App: GET file, GET zip, or POST upload
  App-->>Phone: Bytes streamed from disk
```

Every request is checked in the same order: the secret token in the path (wrong token is a bare 404), then the device (by a random cookie), then whether that device has been allowed. Only then does a file, zip or upload route run.

### Access control

```mermaid
stateDiagram-v2
  [*] --> Waiting: new device asks
  Waiting --> Allowed: you click Allow, or right PIN
  Waiting --> Blocked: you click Deny
  Allowed --> Blocked: you click Block
  Blocked --> Allowed: you click Allow
  Waiting --> [*]: no poll for 2 minutes
```

In "Anyone with the link" mode new devices start as Allowed. Switching modes re-evaluates devices that were let in only because the link was open.

### Build and trust

`npm run build` turns `src/` into one signed file:

1. Copies the version from `package.json` into the manifest and generates the app icons.
2. Adds the isolation headers and strict CSP to every response in the bundle.
3. Packs everything into a web bundle and signs it with `key.pem` (created on first build).
4. Writes `dist/airlock.swbn`. Its app ID, `isolated-app://<id>/`, is derived from the key's public half.

## Why an Isolated Web App

A normal page cannot accept incoming connections, so the app has to live where Chrome allows it. An IWA is the only place Chrome exposes Direct Sockets. It gives this app three things:

- **Raw TCP and UDP sockets.** `TCPServerSocket` lets the page act as the server, which is the whole product.
- **Frozen, signed code.** The app ships as one signed bundle with an ID derived from its key. A server can't swap the JavaScript later, which matters for software that opens a port on your network.
- **Strict isolation.** A mandatory strict CSP, Trusted Types and cross-origin isolation make script injection much harder.

### What a regular web app could do instead

Every web-only design needs something extra in the middle: a server, a pairing step, or a second app.

| Approach | How it would work | Where it falls short |
| --- | --- | --- |
| Web page plus relay server | Upload files to a server, phone downloads from it | Files leave your network, upload speed is the bottleneck, you pay for storage and bandwidth, and someone else holds your files |
| WebRTC data channel | Browsers connect peer to peer after exchanging offers | Needs a signaling server and a pairing step, the phone must keep a page open, and it gets no plain URL to tap, save or stream from |
| Local helper app | A small native or Node program serves the files | Users install and trust a separate binary per operating system |
| Page that listens itself | A normal page opens a server socket | Not possible; browsers don't expose server sockets to ordinary sites |
| **Isolated Web App (chosen)** | The page itself runs the HTTP server | Chrome only, and installation is still manual (dev mode or enterprise policy) |

### Challenges the IWA solved

| Challenge | Why a normal page can't solve it | What the IWA does |
| --- | --- | --- |
| Phone must reach the computer | A page can open outgoing connections only | `TCPServerSocket` accepts the phone's connection |
| Phone needs an ordinary link | Without a server there is no URL to give it | Own HTTP server returns a normal `http://ip:port/token/` link and a file list page |
| Large files and video | Relay uploads are slow; WebRTC has no URL to stream | Server answers `Range` requests, so downloads stream and videos seek |
| Finding the Wi-Fi address | Browsers hide local IPs from pages | A connected `UDPSocket` reports its `localAddress`, with a manual field as backup |
| Files should never leave the machine | A relay design uploads them first | Files are read in place and streamed into the socket; nothing is uploaded |
| Trusting code that opens a port | Hosted code can change on any visit | Signed bundle: the code is fixed and tied to the key's ID |

The IWA asks for work in return: Chrome's installer rejected early bundles for a primary URL that must not be present, a manifest that has to sit under `/.well-known/`, and a missing `version`. The build handles all of that.

## Security model

| Layer | What it does |
| --- | --- |
| Random token in the link | 96 bits of randomness in the path; a new one every time you start sharing. Without it the server only says 404 |
| Device approval or PIN | A device that hasn't been allowed can't list, download or upload. Waiting requests expire after 2 minutes, one address can't hold more than 3 waiting slots, and a blocked address stays blocked |
| PIN limits | 5 wrong tries lock a device for a minute; 20 across all devices pause PIN entry for 5 minutes |
| Uploads | Off by default; only into the folder you chose; names are sanitised (no paths, no reserved names) and never overwrite; a failed upload leaves no partial file |
| Served files | HTML, SVG and XML are always sent as downloads so they can't run as a page from the share link |
| Signed app | One signed bundle with a strict CSP; the code can't change after install |

**Limits.** Traffic is plain HTTP on your local network, so anyone who can watch your Wi-Fi traffic can read what's transferred. Don't use it on networks you don't trust. A phone you Allow (or that knows the PIN) can download every listed file and, if uploads are on, write into the chosen folder until you Block it or stop sharing.

## Back up your key

`key.pem` is the private key that signs the app. Its public half **is** the app's identity (the long ID in `isolated-app://…`). If you lose it you can still build and install, but only as a brand-new app: no in-place updates, and the settings and remembered folder don't carry over.

- The first `npm run build` creates it and prints a warning. It is git-ignored on purpose.
- Copy it somewhere private right away: a password manager's secure notes, or an encrypted disk: `cp -p key.pem /path/to/safe/place/airlock-key.pem`
- Anyone with this file can publish apps that Chrome treats as yours. Don't email it or commit it.

## Development

```sh
npm install
npm run build     # dist/airlock.swbn
npm test          # 58 checks, about 10 seconds
```

```
src/index.html, style.css   app window
src/app.js                  UI, settings, Direct Sockets listener, timers
src/server.js               HTTP server: routing, access control, downloads, uploads
src/pages.js                HTML the phone receives (file list, PIN, waiting)
src/zip.js                  streaming ZIP writer (Zip64 when needed)
src/manifest.webmanifest    app manifest (version comes from package.json)
scripts/build.mjs           icons, fonts, headers, bundle, signature
test/                       server, zip, app window and phone-page tests
docs/                       screenshots used in this README
```

The tests run the real `server.js`, `zip.js` and `app.js` (in jsdom, with stand-ins for Direct Sockets, the folder picker and IndexedDB) over real TCP sockets, and verify the ZIPs with `unzip`, Python and `bsdtar`. They **cannot** exercise Chrome itself: the real Direct Sockets API, the real File System Access prompts, and Safari or Android browsers. After changes, check those by hand: share to a phone, allow it, download a file and the zip, upload one back.

## Troubleshooting

- **"Failed to validate metadata" / "App is not installable" when installing.** Chrome is strict about the bundle. Its own errors pointed at three things, and `npm run build` handles all of them: no primary URL in the bundle, the manifest at `/.well-known/manifest.webmanifest`, and a `version` in it. The build also sends lowercase header names and a CSP on every response, as precautions.
- **"Access to the requested host or port is blocked".** Chrome refused the port or address. The app retries on every interface and then lets the OS choose a port; if everything is refused, check that the manifest still lists `direct-sockets` and `direct-sockets-private`.
- **Phone can't connect.** Same Wi-Fi? Guest and "AP isolation" networks block device-to-device traffic. macOS may have asked whether Chrome can accept incoming connections; allow it.
- **The IP is wrong or blank.** Type it in (System Settings → Wi-Fi → Details). A typed IP is kept until you press **Auto**.

## Roadmap

Live progress for transfers in the app window, system notifications for approval requests, sharing whole folders, resumable uploads, and encrypted transfers. The last is the one to prioritise if you use it on networks you don't fully trust.

## License

No license yet, so all rights are reserved. Add a `LICENSE` file before publishing if you want others to reuse the code.
