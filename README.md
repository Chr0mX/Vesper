# Vesper

<img src="docs/brand/vesper-tile.svg" alt="Vesper icon" width="96">

Vesper is a self-hosted, multi-user platform for signing iOS apps (IPA files). It runs on a Windows 11 PC, and you use it from an iPhone or iPad through an installable web app (PWA).

## Status

Version 0.1.0, on the branch `feature/platform-v1`. The server and the web app are complete and run, but parts of it have only been tested off the device. The full per-area status is in [docs/PROGRESS.md](docs/PROGRESS.md).

| Area | Status |
|---|---|
| Server, accounts, roles, credentials, IPA library, uploads, jobs, tweak injection (.deb and .dylib), backups | Automated tests pass (43, plus one optional comparison against zsign). |
| Signing engine | Output is checked against zsign's when a zsign binary is available. Not yet installed and launched on a device. |
| Web app | Every page was run in Chromium at phone and desktop sizes, in light and dark mode. Not yet run in Safari on an iPhone. |
| Apple ID sign-in and provisioning, remote Anisette | Implemented from AltSign, icloud-auth and omnisette. Signs in and provisions against real Apple servers, but over-the-air installation of the result has failed in testing on a free Apple ID; the certificate-based signing flow (your own imported certificate and profile) is the primary path on the Sign page for this reason, with Apple ID provisioning moved to that Apple ID's own page. |
| Local Anisette on Windows | Not available. It is reported as unsupported. Use a remote Anisette v3 server, or run anisette-v3-server yourself. |
| Windows scripts | Written for Windows PowerShell 5.1, not yet run on Windows. |
| One port for HTTPS and HTTP, live port change | Tested here with real connections, including a move while running. |
| Push notifications, over-the-air installation | Implemented, not yet tested on a device. |

## Requirements

- Windows 11 with an administrator account.
- [Node.js](https://nodejs.org) 22.13 or later, from the LTS installer. Use the default options, which also install npm.
- [Git](https://git-scm.com), to get the code and pull updates.
- An iPhone or iPad on the same network, running iOS 16.4 or later for notifications.

## Install on Windows

Clone the repository anywhere you like, for example `C:\Vesper`:

```powershell
git clone https://github.com/Chr0mX/Vesper.git C:\Vesper
```

```powershell
cd C:\Vesper
```

```powershell
git checkout feature/platform-v1
```

Then double-click **`start.bat`** in that folder. The first time, Windows asks for administrator rights once, and the installation runs in its own window:

1. It installs the dependencies and builds the server and the web app.
2. It creates the data folder **`data`** inside the repository folder, and limits access to SYSTEM, Administrators and you. `.gitignore` excludes it, so git never sees keys, uploads or the database.
3. It writes the configuration file `data\vesper.config.json`.
4. It opens the port on private networks in Windows Defender Firewall.

After that, `start.bat` starts Vesper and opens it in the browser. It runs in the `start.bat` window; close that window or press Ctrl+C to stop it.

Options:

| Command | Meaning |
|---|---|
| `start.bat -Port 2000` | Use another port and save it. The default is **1738**. |
| `start.bat -Install` | Force a rebuild. After `git pull`, `start.bat` rebuilds by itself. |
| `start.bat -NoBrowser` | Start without opening the browser. |

Do not run `git clean -x` in the repository folder: it deletes ignored files, which includes the `data` folder.

### The port

One port serves everything: the app over HTTPS, and the device trust page and CA download over plain HTTP. Vesper tells the two apart by the first byte of each connection. The default is **1738**:

- App: `https://<pc-address>:1738/`
- Device trust page: `http://<pc-address>:1738/trust`

Change it at any time:

- **While Vesper runs:** **System settings → Port**. Vesper moves to the new port at once, saves it, and updates the firewall rule when it has administrator rights (the background task has them). Otherwise run `start.bat` once; it updates the rule.
- **Before starting:** `start.bat -Port <number>`.

A home-screen app on an iPhone belongs to its address. After a port change, open the new address in Safari, add it to the home screen again, and turn notifications on again.

### Moving from an older version

Versions before this one kept their data in `C:\ProgramData\Vesper` or in `server\data` inside the repository, set a machine variable `VESPER_DATA_DIR`, and used ports 8080 and 8443. `start.bat` warns when it finds them. Double-click **`cleanup-old.bat`** to deal with them. It asks before changing anything:

- **Old data folder:** move it into `<repository>\data` (users, credentials, IPAs and the master key are kept), delete it, or keep it.
- **Machine variable:** removed.
- **Old background task:** removed, then registered again for this folder.
- **Old firewall rules:** replaced by one rule for the current port.

## First start

1. On the PC, open `https://localhost:1738/`. The browser warns about the certificate until the PC trusts the Vesper CA; see "Trust on computers" below.
2. Create the administrator account.
3. Vesper shows a **recovery key** once. Store it in a password manager or print it. You need it to restore backups on another machine, or if the Windows key store is lost.

## Set up an iPhone or iPad

Vesper creates its own certificate authority (CA). Each device has to trust it once. Without that, Safari will not install the app, run it offline, show notifications, or install signed apps.

1. Find the PC's address. Vesper prints it at start, and it is also in `data\logs\server.log`.
2. In Safari on the device, open `http://<pc-address>:1738/trust`.
3. Tap **Download the configuration profile**.
4. Open **Settings → General → VPN & Device Management**, select **Vesper HTTPS trust**, and install it.
5. Open **Settings → General → About → Certificate Trust Settings**, and turn on full trust for **Vesper Local CA**.
6. Before trusting it, compare the fingerprint on the trust page with the one under **Settings → This device and the server** in Vesper on the PC.
7. Open `https://<pc-address>:1738/` in Safari and sign in.
8. Tap **Share → Add to Home Screen**. Open Vesper from the home screen from now on.
9. In Vesper, go to **More → Settings → Notifications on this device** and turn notifications on. iOS only allows this in the home-screen app.

**Trust on computers.** Download `http://<pc-address>:1738/ca/vesper-ca.cer` and add it to the trusted root store:

- On Windows: double-click the file, choose **Install Certificate → Local Machine**, and place it in **Trusted Root Certification Authorities**.
- On a Mac: add it in Keychain Access and set it to **Always Trust**.

## Signing, in short

1. Upload a `.p12` under **Certificates**, and `.mobileprovision` files under **Profiles**. You can also sign in with an Apple ID under **Apple ID**.
2. Upload IPAs under **IPA library**.
3. Under **Sign**, choose the app, the identity, any tweaks and changes, and start.
4. Jobs run on the server. You can close the app while they run.
5. When a job is done, its page offers **Download IPA** and **Create install link**. The install link works for a device included in the profile, or for any device with an enterprise profile.

Administrators can upload shared credentials and assign them to users. Users can sign with a shared credential but cannot download its private key.

## Network and HTTPS options

These settings live in `data\vesper.config.json`. Restart Vesper after editing it; the port can also be changed while it runs (see "The port").

- **LAN with the local CA.** This is the default. To give the server certificate more names, add them to `tls.extraNames`, for example `["vesper.lan"]`.
- **Domain with a public certificate.** Set the following, and point the certificate tool's renewal hook at a restart of Vesper:
  - `"tls": { "mode": "files", "certFile": "...", "keyFile": "..." }`, with PEM files from your ACME client. A DNS challenge needs no open port.
  - `server.publicBaseUrl`, for example `"https://vesper.example.com"`.
- **Behind a reverse proxy.** See "Behind a reverse proxy" below.

Only the `files` certificate mode needs a restart after renewal; files mode reads the certificate only at start. A local-CA certificate reissued from **System settings** is used immediately.

The firewall rule allows the port on **Private** networks only. Set your network to Private in **Settings → Network & internet**. Do not forward the port from the internet unless you deliberately put Vesper behind a domain and a hardened proxy.

## Behind a reverse proxy

Example: `https://sign.example.com` → Cloudflare → Nginx Proxy Manager (NPM) on another host → Vesper at `https://<pc-ip>:8443`. The direct address `https://<pc-ip>:8443` keeps working at the same time.

**In the app:** sign in as an administrator and open **System settings → Reverse proxy**. Enter the address of the machine that connects to Vesper for the proxy (**Trusted proxies**) and the **Public address**, then save. The change applies at once and is saved in `data\vesper.config.json`, which git ignores. The page also shows how your current connection arrived, so you can see whether the proxy is recognised.

**Or on the PC** (stop Vesper first; run the commands from the `server` folder, or use `start.bat -Port 8443` for the port):

```bash
npm run cli -- set-port 8443
npm run cli -- set-trusted-proxies 192.168.1.10
npm run cli -- set-public-url https://sign.example.com
```

- `set-trusted-proxies` takes the address of the machine that connects to Vesper (NPM), or a CIDR range. Vesper only believes `X-Forwarded-Proto`, `X-Forwarded-Host` and `X-Forwarded-For` from those addresses, so a device on the LAN cannot fake them. The configuration key is `server.trustedProxies`.
- Install links, the trust page and redirects use the address the request arrived on: the public name through the proxy, the LAN address or name directly. `server.publicBaseUrl` is only the fallback when a request carries no usable host. The same values can be set with the environment variables `VESPER_TRUSTED_PROXIES` (comma-separated) and `VESPER_PUBLIC_URL`.
- Vesper does not redirect a request again when the proxy has already said `X-Forwarded-Proto: https`, and the session cookie is `Secure` in that case, so there is no redirect loop.
- The server listens on all addresses (`server.host` is `0.0.0.0`). The firewall rule allows **Private** networks only, so the network adapter that faces the proxy has to be set to Private, or the proxy cannot connect.
- Cloudflare: use SSL/TLS mode **Full** (or Full strict with a Cloudflare Origin certificate on NPM). Flexible sends plain HTTP to NPM and is not supported for installing apps.
- The client address in the audit log and for sign-in lockouts is the first address in `X-Forwarded-For`. Through Cloudflare, NPM sees Cloudflare's address, so unless NPM is set up to use the real client address, all remote users appear with the same address.

**In NPM** (Proxy Host): Scheme `https`, Forward Hostname `<pc-ip>`, Forward Port `8443`, Websockets Support on. In the **Advanced** tab:

```nginx
proxy_ssl_server_name on;
proxy_ssl_name $host;
proxy_ssl_verify off;          # Vesper's certificate is signed by its own local CA

client_max_body_size 64m;      # uploads are sent in 8 MB pieces; nginx's default of 1 MB rejects them
proxy_request_buffering off;
proxy_buffering off;           # job progress is streamed
proxy_read_timeout 3600s;
proxy_send_timeout 3600s;
```

Cloudflare limits a request to 100 MB on its free plan; Vesper's upload pieces are far below that.

## Running in the background

To run Vesper at boot, without a window, register the background task once from an elevated PowerShell in the repository folder:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows\register-task.ps1
```

The task is named **Vesper**. It runs `node.exe` as SYSTEM at boot, restarts it every minute after a crash, and writes `data\logs\server.log`, rotated at 10 MB. From then on, `start.bat` starts the task instead of running Vesper in its window.

Start, stop and check the task:

```powershell
Start-ScheduledTask -TaskName Vesper
```

```powershell
Stop-ScheduledTask -TaskName Vesper
```

```powershell
Get-ScheduledTask -TaskName Vesper | Get-ScheduledTaskInfo
```

Remove the task (the data stays):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows\unregister-task.ps1
```

## Quick sign

The Sign page starts with **Quick sign** for people with an Apple ID: choose the app (or upload one), the Apple ID and the iPhone, then press **Sign and get install link**. Vesper creates the certificate, App ID and profile, signs the app and opens the job page, where the install link is made automatically. The options for your own certificate, tweaks and customisation are below it under Advanced.

## Finding a device's UDID

In **Apple account → Devices**, press **Get UDID from an iPhone**. Vesper creates a one-time link (valid 15 minutes, works once). Open it in Safari on the iPhone and install the profile in Settings. The iPhone sends its UDID, model and iOS version to Vesper, the field fills in by itself, and the profile can be removed afterwards. The link must be reachable over HTTPS from the phone (the public address, or a trusted local CA). The signature on the device's answer is not verified; the one-time token is what authorises it.

## Updating

Double-click **`update.bat`**. It stops Vesper if it is running, runs `git pull`, rebuilds, keeps the data and configuration, and starts Vesper again. It stops without changing anything when the folder has local changes.

If you update by hand with `git pull`, run `start.bat` afterwards: it notices that the code is newer than the last build and rebuilds first. A running Vesper has to be closed before that, because a program that is already running keeps its old code in memory.

A normal `git pull` can fail with "Not possible to fast-forward" only when the branch history was rewritten on GitHub, which happened once during development. Then run `git fetch origin` and `git reset --hard origin/feature/platform-v1`; this discards local commits in the folder but never the `data` folder.

## Backups and recovery

**Backup and recovery** in the administration menu creates, verifies, downloads and schedules backups.

- Backups are encrypted.
- They contain the database, credentials, tweaks and settings, and optionally the IPA library.
- Verifying a backup decrypts it and checks the database snapshot. It restores nothing.

Command-line tools, for use while Vesper is stopped. Run them from the `server` folder of the repository; they use `<repository>\data`.

| Command | Purpose |
|---|---|
| `npm run cli -- restore <file.vbk>` | Restore a backup. The current data is moved aside first. |
| `npm run cli -- recover-key` | Restore the master key from the recovery key, for example after moving to a new PC. |
| `npm run cli -- reset-password <username>` | Set a temporary password, for example when the only administrator forgot theirs. |
| `npm run cli -- tls-regenerate` | Issue a new HTTPS server certificate from the local CA. |
| `npm run cli -- tls-fingerprint` | Print the CA fingerprint. |
| `npm run cli -- set-port <port>` | Set the port for the next start. |
| `npm run cli -- set-public-url <https-url>` | Fallback public address for install links behind a reverse proxy (`none` clears it). |
| `npm run cli -- set-trusted-proxies <ips>` | Reverse proxies whose `X-Forwarded-*` headers are believed (comma-separated, `none` clears). |

On Windows, the master key is protected with DPAPI (machine scope). On other systems it is a key file in `data/secrets`.

## Development

These commands work on Windows, macOS and Linux with Node 22.13 or later.

```bash
npm ci
```

```bash
npm test
```

```bash
npm run typecheck
```

```bash
npm run build
```

```bash
npm run dev:server
```

```bash
npm run dev:web
```

`npm run dev:server` serves the API on 1738. `npm run dev:web` starts Vite on 5173, which proxies `/api` to the server.

Data goes to `<repository>/data`. Set `VESPER_DATA_DIR` to keep development data elsewhere, and `VESPER_PORT` to override the port.

Layout:

- `server/`: Fastify API, job runner, signing engine, Apple ID and Anisette clients, CLI.
- `web/`: React PWA, service worker and icons.
- `start.bat`, `cleanup-old.bat`: the Windows entry points.
- `scripts/windows/`: install, start, background task, firewall and clean-up scripts.
- `docs/brand/`: the feather brand marks (SVG masters; `supplied/` holds the pack as delivered).
- `docs/`: specification, progress, decisions and third-party notes.

## Documents

| Document | Contents |
|---|---|
| [docs/SPECIFICATION.md](docs/SPECIFICATION.md) | Master specification |
| [docs/PROGRESS.md](docs/PROGRESS.md) | Status of each requirement area |
| [docs/OPEN-QUESTIONS.md](docs/OPEN-QUESTIONS.md) | Decisions and their record |
| [docs/adr/0001-architecture.md](docs/adr/0001-architecture.md) | Architecture decisions |
| [docs/THIRD_PARTY.md](docs/THIRD_PARTY.md) | Code taken from other projects, and licenses |

## License

Vesper's own code is MIT-licensed (see [LICENSE](LICENSE)). Two files ported from MPL-2.0 sources stay MPL-2.0, and parts ported from AltSign have a license that is not yet clearly established — see [docs/THIRD_PARTY.md](docs/THIRD_PARTY.md) for the exact files and obligations before reusing or redistributing them.

## Repository rules

- Never commit certificates, provisioning profiles, private keys, Apple credentials or tokens. `.gitignore` blocks the common file types, but it is not a substitute for checking.
- Read [docs/THIRD_PARTY.md](docs/THIRD_PARTY.md) before reusing or redistributing any of the ported code it lists.
