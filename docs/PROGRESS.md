# Vesper — Progress Tracker

Statuses: Not started, Researching, Designed, In development, Implemented, Tested, Verified, Blocked, Deferred.

A feature is not "Implemented" because its UI exists, and not "Verified" without an actual test. Section numbers refer to [SPECIFICATION.md](SPECIFICATION.md).

Last updated: 2026-12-06.

| § | Area | Status | Notes |
|---|---|---|---|
| 2 | Windows hosting architecture | Not started | |
| 2.3 | Network access and secure context (HTTPS) | Not started | HTTPS setups defined in §2.3.1 |
| 2.4 | Proxmox / Linux portability | Deferred | Later target; keep components replaceable |
| 3 | iOS PWA client | Not started | |
| 4 | User accounts, roles, authentication | Not started | |
| 5 | `.p12` certificate management | Not started | |
| 6 | Provisioning profile management | Not started | |
| 7 | Credential ownership and assignment | Not started | Threat model decided: server-held keys (§7.2.1) |
| 8 | IPA upload, inspection and library | Not started | |
| 9 | Signing engine and verification | Not started | Candidates: rcodesign, zsign, ldid — untested |
| 10 | Apple ID authentication and provisioning | Not started | |
| 11.1 | Local Anisette on Windows | Not started | Feasibility unknown; two routes listed in §11.1 |
| 11.2 | Remote Anisette v3 | Not started | |
| 12 | `.deb` tweak injection | Not started | |
| 13 | `.dylib` injection | Not started | |
| 14 | Tweak injection manager | Not started | |
| 15 | IPA customization | Not started | |
| 16 | Signing job management | Not started | |
| 17 | Dashboard and interface modules | Not started | |
| 18 | Storage management | Not started | |
| 19 | Security requirements | Not started | |
| 20 | Database and audit logging | Not started | |
| 21 | ZeeSigner feature research | Not started | |
| 22 | Reliability and performance | Not started | |
| 23 | Backup and recovery | Not started | |
| 29 | Repository and project identity | Implemented | Private repo Chr0mX/Vesper created with planning docs. Clean icon master still needed. |
