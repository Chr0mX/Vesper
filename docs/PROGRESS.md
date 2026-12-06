# Vesper — Progress Tracker

Statuses: Not started, Researching, Designed, In development, Implemented, Tested, Verified, Blocked, Deferred.

A feature is not "Implemented" because its UI exists, and not "Verified" without an actual test. Section numbers refer to [SPECIFICATION.md](SPECIFICATION.md).

Last updated: 2026-12-06.

| § | Area | Status | Notes |
|---|---|---|---|
| 2 | Windows hosting architecture | Implemented | One Node.js process. The scripts in `scripts/windows` cover install, background task, firewall and update. They were written for PowerShell 5.1 but have not been run on Windows yet. |
| 2.2 | Configurable storage | Implemented | Data folder via `-DataDir` or `VESPER_DATA_DIR`; each sub-folder can be set in `vesper.config.json`. |
| 2.3 | Network access and HTTPS | Tested | The local CA, server certificate, `/trust` page and `.mobileconfig` are exercised in tests and in a Chromium run. The `files` mode for a public certificate is untested. Not yet trusted on a real iPhone. |
| 2.4 | Proxmox / Linux portability | Deferred | The server and tests already run on Linux. Only DPAPI and the PowerShell scripts are Windows-specific. |
| 3 | iOS PWA client | Tested | Every page was driven in Chromium at 390×844 and 1280×860, in light and dark mode, with no console errors. The service worker registers and controls the page. Not yet run in Safari or as a home-screen app on iOS. |
| 4 | User accounts, roles, authentication | Tested | Covered: setup, forced password change, wrong-password handling, CSRF and roles, in API tests and the browser run. The lockout timer and session revocation are implemented but not tested. |
| 5 | `.p12` certificate management | Tested | Upload, chain completion, info and revocation status. The OCSP checks are tested against a local OpenSSL responder, not against Apple. |
| 6 | Provisioning profile management | Tested | Upload, parsing and matching against certificates and bundle IDs. |
| 7 | Credential ownership and assignment | Implemented | Server-held keys (§7.2.1). Owner isolation is API-tested. The assignment page renders, but assigning through it is not covered by an automated test. |
| 8 | IPA upload, inspection and library | Tested | Resumable chunked upload, inspection, duplicates and history. API tests and the browser run. |
| 9 | Signing engine and verification | Tested | Nested code is signed and the seal is verified. An optional comparison against zsign exists. OTA manifests are served. No signed app has been installed on a device yet. |
| 10 | Apple ID authentication and provisioning | Implemented | SRP and the token envelope are unit-tested against an independent implementation. Never run against Apple's servers. |
| 11.1 | Local Anisette on Windows | Blocked | No verifiable Windows-native implementation exists; it is reported as unsupported. Workaround: run anisette-v3-server locally and add it as a server. |
| 11.2 | Remote Anisette v3 | Implemented | Server administration and per-user isolation are API-tested. Failover and the protocol itself have not been run against a live v3 server. |
| 12 | `.deb` tweak injection | Tested | The API test builds a `.deb`, which is unpacked, injected, signed and verified; the load command is present in every slice. Not launched on a device. |
| 13 | `.dylib` injection | Tested | The same API test as `.deb`. It found and fixed a bug: unsigned load-command constants for weak dylibs and rpath. |
| 14 | Tweak injection manager | Implemented | Tweak library, hooking runtime and saved injection configurations. The UI renders; no automated test of saved configurations. |
| 15 | IPA customization | Tested | The display name and version change is API-tested. Other options are implemented but not covered by tests. |
| 16 | Signing job management | Tested | Covered: jobs in worker threads, live updates and downloads (API tests and the browser run). Cancel, retry and restart recovery are implemented but not covered by tests. |
| 17 | Dashboard and interface modules | Tested | Chromium run of every page, as above. |
| 18 | Storage management | Implemented | Usage, quotas and cleanup. The API is tested; the page renders. |
| 19 | Security requirements | Implemented | scrypt passwords, AES-256-GCM vault, DPAPI or key-file master key, recovery key, CSRF, audit, and data-folder permissions on Windows. |
| 20 | Database and audit logging | Tested | SQLite (`node:sqlite`). Audit entries are asserted in the API tests. The filters and paging of the audit page were rendered but not exercised. |
| 21 | ZeeSigner feature research | Not started | |
| 22 | Reliability and performance | Implemented | Job memory limits, restart recovery, log rotation and a restart-on-failure task. No load testing. |
| 23 | Backup and recovery | Tested | Encrypted backup and verification are tested (API and browser). CLI restore and recovery-key restore on a second machine are implemented but not exercised. |
| 29 | Repository and project identity | Implemented | Private repo Chr0mX/Vesper. Icons, launch images and the web app's marks come from the owner's vector feather brand pack (`docs/brand`). |
