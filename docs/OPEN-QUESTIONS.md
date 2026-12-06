# Vesper — Open Questions and Proposed Additions

These items came out of reviewing the specification. On 2026-12-06 the project owner accepted all 11, and they are now part of [SPECIFICATION.md](SPECIFICATION.md). The specification is authoritative; the text below is kept as the record of why each was added.

New proposals are added here as Proposed and move into the specification only after the owner accepts them.

Status values: Proposed, Accepted (moved into the specification), Rejected.

| # | Topic | Affects § | Status |
|---|---|---|---|
| 1 | Installing signed apps on the device | 3, 8, 9 | Accepted 2026-12-06 → §9.5 |
| 2 | HTTPS for the PWA | 2.3, 3 | Accepted 2026-12-06 → §2.3.1 |
| 3 | FairPlay-encrypted IPAs | 8.2, 12, 13 | Accepted 2026-12-06 → §8.2.1 |
| 4 | Key isolation vs. background jobs | 5.3, 7.2, 16.2 | Accepted 2026-12-06 → §7.2.1 |
| 5 | Encryption key portability | 2.4, 19.3, 23 | Accepted 2026-12-06 → §19.3.1 |
| 6 | Windows signing tool and meaning of "verified" | 9.2, 9.4 | Accepted 2026-12-06 → §9.2, 9.4 |
| 7 | Local Anisette routes on Windows | 11.1 | Accepted 2026-12-06 → §11.1 |
| 8 | Free Apple ID limits | 10 | Accepted 2026-12-06 → §10.2 |
| 9 | Certificate revocation checks | 5.2, 6.2 | Accepted 2026-12-06 → §5.2.1 |
| 10 | Hooking runtime for injected tweaks | 12.3, 21 | Accepted 2026-12-06 → §12.3.1 |
| 11 | Large uploads from iOS and job notifications | 3.2, 8.1, 16, 22 | Accepted 2026-12-06 → §8.1 |

## 1. Installing signed apps on the device

An iPhone cannot install an `.ipa` that Safari downloads. The usual path is an over-the-air install link (an `itms-services` manifest). It is served over HTTPS with a certificate the device trusts.

Proposal: add an "Install on device" action alongside "Download". It depends on item 2.

## 2. HTTPS for the PWA

A plain-HTTP address on the LAN is not a secure context, so service workers and over-the-air installs do not work there.

Options:

- A domain with a publicly trusted certificate. DNS-based validation means no port has to be opened to the internet.
- A local certificate authority whose profile is installed on each device.

## 3. FairPlay-encrypted IPAs

If the main binary of an IPA is still FairPlay-encrypted (App Store downloads), re-signing it produces an app that will not launch, and tweaks cannot be injected into it.

Proposal: inspection detects encryption and refuses signing or injection with a clear message.

## 4. Key isolation vs. background jobs

Sections 5.3 and 7.2 say administrators should not be able to retrieve users' private keys. Whoever controls the Windows host and its encryption key can still do so. Server-side encryption protects against other users, leaks through the API and stolen disks or backups. It does not protect against the host administrator.

The alternative is to wrap each user's keys with their password. Then signing needs the user present to unlock their key, which conflicts with section 16.2 (jobs continue while the PWA is closed).

Decision: the suggested default was accepted. Keys are encrypted with a server-held key, and the limit is written into the specification (§7.2.1).

## 5. Encryption key portability

Windows DPAPI ties keys to one machine or account. Moving to Linux or Proxmox, or restoring a backup on another machine, would then fail.

Proposal: a replaceable key provider, plus an exportable recovery key for backup and migration.

## 6. Windows signing tool and meaning of "verified"

There is no `codesign` on Windows. Open-source tools to evaluate in Phase 1: rcodesign, zsign and ldid. How well each handles nested bundles, extensions and entitlements on Windows has not been checked.

Without `codesign --verify`, "signature verification succeeded" in section 9.4 should be defined as structural checks: code directory hashes, certificate chain, entitlements against the profile. This stays separate from "tested on a device".

## 7. Local Anisette routes on Windows

Two known approaches, both unverified on Windows here:

- Apple's own iCloud or iTunes components for Windows, the approach AltServer takes. It does not carry over to Linux.
- Emulating Android's CoreADI library, the approach of Provision and anisette-v3-server. This line is Linux-first.

Both remain Phase 1 research.

## 8. Free Apple ID limits

Free developer accounts reportedly get 7-day certificates and caps on active apps and app IDs. The exact figures are to be confirmed in Phase 4.

Proposal: show these limits and the re-signing due date in the interface.

## 9. Certificate revocation checks

An expiry date check does not catch revoked certificates, and shared certificates are often revoked.

Proposal: add an OCSP revocation status check for certificates and the certificates embedded in profiles.

## 10. Hooking runtime for injected tweaks

A hooking tweak only works inside an ordinary IPA if a hooking framework is bundled with it, for example ElleKit or a Substrate-compatible shim. Its references to `/Library/MobileSubstrate` and `/var/jb` paths also have to be rewritten.

Proposal: add existing injection tools (Azule, cyan) to the section 21 research list as prior art.

## 11. Large uploads from iOS and job notifications

An upload stops when the PWA goes to the background.

Proposal:

- Uploads are chunked and can resume where they stopped.
- Optionally, Web Push from the home-screen app (iOS 16.4 and later) announces finished or failed jobs.
