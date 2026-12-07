# Vesper — Progress Tracker

Statuses: Not started, Researching, Designed, In development, Implemented, Tested, Verified, Blocked, Deferred.

A feature is not "Implemented" because its UI exists, and not "Verified" without an actual test. Section numbers refer to [SPECIFICATION.md](SPECIFICATION.md).

Last updated: 2026-12-07.

| § | Area | Status | Notes |
|---|---|---|---|
| 2 | Windows hosting architecture | Tested | One Node.js process. `install.bat`, `start.bat` and `update.bat` have run on the owner's Windows 11 PC with PowerShell 5.1 (two strict-mode bugs found there and fixed). `start.bat` rebuilds when the build is older than the checked-out commit. The scheduled task and firewall steps are still unconfirmed. |
| 2.2 | Configurable storage | Implemented | Data folder via `-DataDir` or `VESPER_DATA_DIR`; each sub-folder can be set in `vesper.config.json`. |
| 2.3 | Network access and HTTPS | Tested | The local CA, server certificate, `/trust` page and `.mobileconfig` are exercised in tests and in a Chromium run. The `files` mode for a public certificate is untested. Not yet trusted on a real iPhone. Behind a reverse proxy, links, redirects and cookies follow the request's host and protocol, and `X-Forwarded-*` is believed only from `server.trustedProxies` (set in System settings, `vesper.config.json` or the CLI). That is covered by `proxy.test.ts`; the owner's Nginx Proxy Manager and Cloudflare path is not confirmed end to end. |
| 2.4 | Proxmox / Linux portability | Deferred | The server and tests already run on Linux. Only DPAPI and the PowerShell scripts are Windows-specific. |
| 3 | iOS PWA client | Tested | Every page was driven in Chromium at 390×844 and 1280×860, in light and dark mode, with no console errors. The service worker registers and controls the page. Not yet run in Safari or as a home-screen app on iOS. |
| 4 | User accounts, roles, authentication | Tested | Covered: setup, forced password change, wrong-password handling, CSRF and roles, in API tests and the browser run. The lockout timer and session revocation are implemented but not tested. |
| 5 | `.p12` certificate management | Tested | Upload, chain completion, info and revocation status. The OCSP checks are tested against a local OpenSSL responder, not against Apple. |
| 6 | Provisioning profile management | Tested | Upload, parsing and matching against certificates and bundle IDs. |
| 7 | Credential ownership and assignment | Implemented | Server-held keys (§7.2.1). Owner isolation is API-tested. The assignment page renders, but assigning through it is not covered by an automated test. |
| 8 | IPA upload, inspection and library | Tested | Resumable chunked upload, inspection, duplicates and history. API tests and the browser run. |
| 9 | Signing engine and verification | Tested | Nested code is signed and the seal is verified. An optional comparison against zsign exists. OTA manifests are served. No signed app has been installed on a device yet. |
| 10 | Apple ID authentication and provisioning | In development | Sign-in with two-factor verification works against Apple on the owner's account. SRP and the token envelope are unit-tested against an independent implementation. Fixed after live runs: Apple's compressed replies, and an expired session (result 1100), which now triggers one forced re-login. Whether that fix holds is unconfirmed. Certificate, App ID and profile creation have never run against Apple, and no app signed this way has been installed. |
| 10.3 | Device UDID capture | Implemented | A one-time link serves a Profile Service configuration profile; the iPhone posts its UDID, model and iOS version back and the Devices form fills in. Token, expiry, owner check and parsing are API-tested with a made-up device body. Not tried on a real iPhone: the body iOS actually sends, and its handling of the redirect, are unconfirmed. |
| 11.1 | Local Anisette on Windows | Blocked | No verifiable Windows-native implementation exists; it is reported as unsupported. Workaround: run anisette-v3-server locally and add it as a server. |
| 11.2 | Remote Anisette v3 | Implemented | Server administration and per-user isolation are API-tested. The server list is read from `servers.sidestore.io` and shown as a list. An Apple identity stays on the server it was provisioned with. Failover has not been exercised against live servers. |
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

## Open issue: over-the-air install with a free Apple ID

Status as of 2026-12-07. Unresolved. Nothing signed by Vesper has installed on the owner's iPhone (iPhone19,2, iOS 27.0.1, build 24A446).

**What the server logs prove (jobs 17 to 19, three free Apple IDs, three apps):** signing and verification pass with no errors, the profile lists the selected device and the signing certificate, every extension is covered by its own profile, and the phone's installer (`appstored`) fetches `manifest.plist`, the icon and then the whole IPA with status 200 through Cloudflare and Nginx Proxy Manager. SHA-256-only and SHA-1 + SHA-256 signatures fail the same way. The VPN was off and the phone was restarted. The UDID was checked against an independent UDID checker.

**What is unconfirmed:** why the phone says "Unable to install". The likely cause is that iOS refuses development-profile apps from the over-the-air path, or that Apple restricted free Personal Team installs. No source found confirms either. Installs of the same account type through iloader (USB pairing) work on this phone.

**Next test, in order:**
1. With a PC: `pymobiledevice3 syslog live` (or `idevicesyslog`), filtered for `installd`, `MobileInstallation`, `MIS` and `profile`, while tapping an install link. Look for the exact refusal reason and for error `0xe8008024`.
2. With a paid Apple Developer account: try the new Ad Hoc option in Quick sign ("Install type", shown for paid teams only). It creates an Apple Distribution certificate (`POST certificates`, type `IOS_DISTRIBUTION`) and an Ad Hoc profile (`POST profiles`, type `IOS_APP_ADHOC`) for all enabled devices of the team, through the same developerservices2 `services/v1` channel the certificate list uses. The request shapes follow Apple's documented App Store Connect API; the pure body builders and the response parser are unit-tested (`server/test/adhoc.test.ts`), but **nothing has run against Apple**: whether the channel accepts these calls with an Apple ID session, and where the JSON document sits in the body, is unconfirmed. Known gap: `revokeExisting` cannot find earlier Vesper distribution certificates (their machine name is not reported), so a team at its certificate limit must revoke one manually. If Ad Hoc fails, the error carries Apple's own message; switch the option back to Development.
3. Optional: an "Open in SideStore" button using SideStore's `install` deep link (host `install`, query `url`). The scheme name is unconfirmed. SideStore re-signs with its own Apple ID and needs a pairing file made once on a PC, so it bypasses Vesper's signing.
