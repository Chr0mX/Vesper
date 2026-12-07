# ADR 0001: Architecture of Vesper 0.1

Status: Accepted, 2026-12-06. Covers the first implementation on `feature/platform-v1`.

## Context

The specification asks for a Windows 11 server that several users reach from an iPhone PWA. The server signs IPAs, injects tweaks, provisions through Apple IDs, and keeps working when the app is closed. It must install without asking the administrator to run several unrelated programs (§2.1), keep Linux on Proxmox possible later (§2.4), and hold signing keys so background jobs can use them (§7.2.1).

## Decisions

### One Node.js process, TypeScript throughout

The server is a single Node.js (22.13 or later) process written in TypeScript, using Fastify for HTTP. The web app is React, built by Vite into static files that the same process serves.

- **Why:** one runtime to install on Windows, and the same code runs on Linux unchanged. Node 22 ships SQLite (`node:sqlite`), worker threads, scrypt and AES-GCM, so the server has no native add-ons to compile.
- **Rejected:** separate services (database server, queue, Anisette container) as required parts. They contradict §2.1.

### Built-in signing engine instead of an external signer

Mach-O parsing, code directories, the CMS signature, `CodeResources`, entitlements and nested-bundle ordering are implemented in `server/src/signing`.

- **Why:** zsign, ldid and rcodesign all need building or shipping a native binary on Windows. A built-in signer also lets the job runner verify its own output (§9.4). zsign is the reference: an optional test compares outputs when a zsign binary is available.
- **Consequence:** "verified" means Vesper's structural checks passed. Only a launch on a device proves an app works, and the job report says so.

### Jobs in worker threads, state in SQLite

Each signing job runs in a worker thread, with a memory limit and a cancel flag. Job state and events are rows in SQLite.

- **Why:** a crash in one job's parsing cannot take the server down. Jobs survive the app being closed. A restart marks unfinished jobs, so it never silently drops them.
- **How the PWA follows jobs:** live updates use server-sent events. The app reloads on `resync` when iOS resumes it, because iOS drops connections in the background.

### Keys held by the server, wrapped by a master key

Private keys, Apple ID sessions and Anisette identities are encrypted with AES-256-GCM under per-record data keys. Those data keys are wrapped by a 32-byte master key.

- **Where the master key lives:** on Windows it is protected with DPAPI in machine scope, through the built-in PowerShell, with no native module. Elsewhere it is a key file.
- **Recovery key:** a recovery key, shown once at setup, re-derives access (with scrypt) for restores on another machine (§19.3.1).
- **Why:** background jobs need the keys without a user present (§7.2.1). Users can sign with shared credentials but cannot export them.

### HTTPS from a local certificate authority by default

On first start Vesper creates a local CA and a server certificate for the PC's names and addresses. It serves a `.mobileconfig` and a plain-HTTP `/trust` page, so a new device can trust the CA before it can open HTTPS.

- **Domain setups:** a domain with a public certificate (`tls.mode = files`) and a reverse proxy are supported through configuration.
- **Why:** service workers, home-screen install, push and `itms-services` installs all need trusted HTTPS (§2.3.1). Most home setups have no domain.

### One port for HTTPS and plain HTTP

The server listens on one TCP port, 1738 by default. Each connection is handed to the HTTPS or the HTTP server by its first byte: a TLS connection opens with a handshake record (`0x16`). Plain HTTP serves only the device trust page, the CA download and a redirect to HTTPS.

- **Why:** one address to remember, one firewall rule, and a device can open `http://pc:1738/trust` before it trusts the CA.
- **Detail:** TLS reads from the socket's native handle, so the first bytes are passed to it through a small relay stream, and the client address is copied onto the TLS socket for logs, audit and lockouts.
- **Port changes:** an administrator can move the port while Vesper runs. The new port is bound before the old one closes; the value is saved to the configuration file. The firewall rule is updated when Vesper has administrator rights, otherwise by `start.bat`.

### Data in the repository folder

All data lives in `<repository>/data`, which `.gitignore` excludes. Nothing is written to `C:\ProgramData` and no machine environment variable is set.

- **Why:** one folder holds the program and its data, which makes moving, backing up and removing an installation obvious.
- **Risk:** `git clean -x` would delete the data; the README warns about it. `cleanup-old.bat` moves or removes data that older versions left in `C:\ProgramData\Vesper`.

### PWA without a framework router or service-worker library

The app uses a small history router and a service worker generated at build time.

- **Service worker:** it precaches the shell, never caches `/api`, `/install` or `/ca`, and handles push and notification taps.
- **Why:** the route table is fixed, and a hand-written service worker makes the caching rules explicit, which matters for signed downloads and install links.

### Windows background run through Task Scheduler

`scripts/windows/register-task.ps1` registers a task that runs `node.exe` directly as SYSTEM at boot, with restart on failure. The server writes its own rotating log file, because a task has no console.

- **Why:** a Windows service needs a wrapper program (NSSM, WinSW) that would have to be downloaded and trusted. Task Scheduler is built in. Running node directly, with no wrapper, means stopping the task stops the server, with no orphaned process holding the ports.
- **Trade-off:** `Stop-ScheduledTask` ends the process without a graceful shutdown. SQLite in WAL mode recovers from this, and unfinished jobs are marked on the next start.

### Anisette: remote v3 servers, local provider reported as unsupported

The Anisette v3 client protocol is implemented (from omnisette). Each user gets their own encrypted identity, and the service fails over between healthy servers.

- **Why:** no Windows-native Anisette implementation could be verified (§11.1). The specification forbids presenting an emulation as working.
- **Self-hosted option:** an administrator who does not want to rely on public servers can run anisette-v3-server locally and add it as a server.

## Consequences

- Apple ID and Anisette code is written from the reference implementations but has not run against Apple. It must be tested with a real account before anyone relies on it.
- Linux portability depends on the parts that are not Windows-specific: everything except DPAPI and the PowerShell scripts.
- Third-party obligations (MPL-2.0 files, AltSign's unclear license) are listed in [THIRD_PARTY.md](../THIRD_PARTY.md) and must be resolved before distribution.

### Behind a reverse proxy

Links, redirects, cookies and HSTS are built from the request's own host and protocol, so one install answers on `localhost`, the LAN address and a public domain alike.

- **Trust:** `X-Forwarded-*` is believed only from `server.trustedProxies` (addresses or CIDR ranges). Fastify's `trustProxy` is a function that reads the live setting, so changes in System settings apply without a restart.
- **Fallback:** `server.publicBaseUrl` is used only where a request carries no usable host. Forwarded hosts are validated before use.
- **Why:** a configured public URL breaks as soon as the same server is opened another way, and trusting forwarded headers from anyone lets a client forge the address in links and cookies.

### Device UDID capture

A one-time token (256 bits, stored as a hash, 15 minutes, single use) authorises the answer to a Profile Service profile. The CMS signature in the device's reply is not verified.

- **Why:** the token already proves the request came from a signed-in user's page, and verifying Apple's device-certificate chain would add a dependency without adding protection against anything the token does not cover.
- **Risk:** whoever holds the token can submit any well-formed UDID for that user's request. The worst result is a wrong value in a form the user then reads and submits.
