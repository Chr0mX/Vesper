# Vesper

<img src="docs/brand/vesper-icon-1024.png" alt="Vesper icon" width="96">

Vesper is a self-hosted, multi-user platform for signing iOS apps (IPA files). It runs on a Windows 11 PC, and you use it from an iPhone or iPad through an installable web app (PWA).

## Status

Version 0.1.0, on the branch `feature/platform-v1`. The server and the web app are complete and run, but parts of it have only been tested off the device. The full per-area status is in [docs/PROGRESS.md](docs/PROGRESS.md).

| Area | Status |
|---|---|
| Server, accounts, roles, credentials, IPA library, uploads, jobs, tweak injection (.deb and .dylib), backups | Automated tests pass (32, plus one optional comparison against zsign). |
| Signing engine | Output is checked against zsign's when a zsign binary is available. Not yet installed and launched on a device. |
| Web app | Every page was run in Chromium at phone and desktop sizes, in light and dark mode. Not yet run in Safari on an iPhone. |
| Apple ID sign-in and provisioning, remote Anisette | Implemented from AltSign, icloud-auth and omnisette, but never run against Apple's servers. |
| Local Anisette on Windows | Not available. It is reported as unsupported. Use a remote Anisette v3 server, or run anisette-v3-server yourself. |
| Windows scripts | Written for Windows PowerShell 5.1, not yet run on Windows. |
| Push notifications, over-the-air installation | Implemented, not yet tested on a device. |

## Requirements

- Windows 11 with an administrator account.
- [Node.js](https://nodejs.org) 22.13 or later, from the LTS installer. Use the default options, which also install npm.
- [Git](https://git-scm.com), to get the code and pull updates.
- An iPhone or iPad on the same network, running iOS 16.4 or later for notifications.

## Install on Windows

Open **Windows PowerShell as administrator**, then:

```powershell
git clone https://github.com/Chr0mX/Vesper.git C:\Vesper\app
```

```powershell
cd C:\Vesper\app
```

```powershell
git checkout feature/platform-v1
```

```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows\install.ps1 -StartAtBoot -OpenFirewall
```

Or skip the last command and double-click **`start.bat`** in `C:\Vesper\app` instead; see "Start with start.bat" below.

What `install.ps1` does:

1. Installs the dependencies and builds the server and the web app.
2. Creates the data folder, `C:\ProgramData\Vesper` by default, and limits access to SYSTEM, Administrators and you.
3. Writes the configuration file into the data folder.
4. With `-StartAtBoot`, registers a background task that starts Vesper at boot and restarts it after a crash.
5. With `-OpenFirewall`, opens the two ports on private networks.

Options:

| Option | Default | Meaning |
|---|---|---|
| `-DataDir D:\Vesper` | `C:\ProgramData\Vesper` | Where all data, keys, the database, uploads, logs and backups live. |
| `-HttpsPort 8443` | 8443 | The address of the app. |
| `-HttpPort 8080` | 8080 | Serves only the device trust page and the CA download, and redirects to HTTPS. |
| `-StartAtBoot` | off | Registers the background task (`register-task.ps1`). |
| `-OpenFirewall` | off | Adds the firewall rules (`firewall.ps1`). |

### Start with start.bat

Double-click `start.bat` in the repository folder. It:

1. Installs Vesper the first time, the same as `install.ps1 -OpenFirewall` without the background task. Windows asks for administrator rights once, and the installation runs in its own window.
2. Starts the background task if one is registered. Otherwise it runs Vesper in its own window; close that window or press Ctrl+C to stop it.
3. Opens Vesper in the browser once the server answers.

After `git pull`, run `start.bat -Install` once to rebuild. `start.bat -NoBrowser` starts Vesper without opening the browser.

To run it in a window from PowerShell instead, and stop it with Ctrl+C:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows\run.ps1
```

## First start

1. On the PC, open `https://localhost:8443/`. The browser warns about the certificate until the PC trusts the Vesper CA; see "Trust on computers" below.
2. Create the administrator account.
3. Vesper shows a **recovery key** once. Store it in a password manager or print it. You need it to restore backups on another machine, or if the Windows key store is lost.

## Set up an iPhone or iPad

Vesper creates its own certificate authority (CA). Each device has to trust it once. Without that, Safari will not install the app, run it offline, show notifications, or install signed apps.

1. Find the PC's address. Vesper prints it at start, and it is also in `<data folder>\logs\server.log`.
2. In Safari on the device, open `http://<pc-address>:8080/trust`.
3. Tap **Download the configuration profile**.
4. Open **Settings → General → VPN & Device Management**, select **Vesper HTTPS trust**, and install it.
5. Open **Settings → General → About → Certificate Trust Settings**, and turn on full trust for **Vesper Local CA**.
6. Before trusting it, compare the fingerprint on the trust page with the one under **Settings → This device and the server** in Vesper on the PC.
7. Open `https://<pc-address>:8443/` in Safari and sign in.
8. Tap **Share → Add to Home Screen**. Open Vesper from the home screen from now on.
9. In Vesper, go to **More → Settings → Notifications on this device** and turn notifications on. iOS only allows this in the home-screen app.

**Trust on computers.** Download `http://<pc-address>:8080/ca/vesper-ca.cer` and add it to the trusted root store:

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

These settings live in `<data folder>\vesper.config.json`. Restart Vesper after editing it.

- **LAN with the local CA.** This is the default. To give the server certificate more names, add them to `tls.extraNames`, for example `["vesper.lan"]`.
- **Domain with a public certificate.** Set the following, and point the certificate tool's renewal hook at a restart of the `Vesper` task:
  - `"tls": { "mode": "files", "certFile": "...", "keyFile": "..." }`, with PEM files from your ACME client. A DNS challenge needs no open port.
  - `server.publicBaseUrl`, for example `"https://vesper.example.com"`.
- **Behind a reverse proxy.** Set `server.trustProxy` to `true`, and set `server.publicBaseUrl` to the proxy's address.

Only the `files` certificate mode needs a restart after renewal; files mode reads the certificate only at start. A local-CA certificate reissued from **System settings** is used immediately.

The firewall rules allow the two ports on **Private** networks only. Set your network to Private in **Settings → Network & internet**. Do not forward these ports from the internet unless you deliberately put Vesper behind a domain and a hardened proxy.

## Running in the background

`register-task.ps1` registers a Task Scheduler task named **Vesper**. It runs `node.exe` as SYSTEM at boot, restarts it every minute after a crash, and writes `<data folder>\logs\server.log`, rotated at 10 MB.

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

## Updating

```powershell
cd C:\Vesper\app
```

```powershell
git pull
```

```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows\install.ps1
```

`install.ps1` stops the task if it is running, rebuilds, keeps the data and configuration, and starts the task again.

## Backups and recovery

**Backup and recovery** in the administration menu creates, verifies, downloads and schedules backups.

- Backups are encrypted.
- They contain the database, credentials, tweaks and settings, and optionally the IPA library.
- Verifying a backup decrypts it and checks the database snapshot. It restores nothing.

Command-line tools, for use while Vesper is stopped. Run them from `C:\Vesper\app\server` with `VESPER_DATA_DIR` set; the install script sets it for the machine.

| Command | Purpose |
|---|---|
| `npm run cli -- restore <file.vbk>` | Restore a backup. The current data is moved aside first. |
| `npm run cli -- recover-key` | Restore the master key from the recovery key, for example after moving to a new PC. |
| `npm run cli -- reset-password <username>` | Set a temporary password, for example when the only administrator forgot theirs. |
| `npm run cli -- tls-regenerate` | Issue a new HTTPS server certificate from the local CA. |
| `npm run cli -- tls-fingerprint` | Print the CA fingerprint. |

On Windows, the master key is protected with DPAPI (machine scope). On other systems it is a key file in `<data folder>\secrets`.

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

`npm run dev:server` serves the API on 8080/8443. `npm run dev:web` starts Vite on 5173, which proxies `/api` to the server.

Set `VESPER_DATA_DIR` to keep development data apart from a real installation.

Layout:

- `server/`: Fastify API, job runner, signing engine, Apple ID and Anisette clients, CLI.
- `web/`: React PWA, service worker and icons.
- `scripts/windows/`: install and service scripts.
- `docs/`: specification, progress, decisions and third-party notes.

## Documents

| Document | Contents |
|---|---|
| [docs/SPECIFICATION.md](docs/SPECIFICATION.md) | Master specification |
| [docs/PROGRESS.md](docs/PROGRESS.md) | Status of each requirement area |
| [docs/OPEN-QUESTIONS.md](docs/OPEN-QUESTIONS.md) | Decisions and their record |
| [docs/adr/0001-architecture.md](docs/adr/0001-architecture.md) | Architecture decisions |
| [docs/THIRD_PARTY.md](docs/THIRD_PARTY.md) | Code taken from other projects, and licenses |

## Repository rules

- Never commit certificates, provisioning profiles, private keys, Apple credentials or tokens. `.gitignore` blocks the common file types, but it is not a substitute for checking.
- This repository is private. Do not make it public without the owner's explicit approval.
- Read [docs/THIRD_PARTY.md](docs/THIRD_PARTY.md) before distributing anything.
