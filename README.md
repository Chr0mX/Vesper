# Vesper

<img src="docs/brand/vesper-icon-reference.jpg" alt="Vesper icon reference" width="96">

Vesper is a self-hosted, multi-user platform for signing iOS applications (IPA files), with an installable iPhone and iPad web app (PWA) as its main interface.

## Status

**Planning only. There is no application code in this repository yet.**

Requirements are still being gathered. Implementation has not been authorized, and nothing described below exists yet. The specification is the single source of truth for what is planned.

## What it is meant to do

- Run on a Windows 11 machine at first, with Linux on Proxmox as a later target.
- Be used from an iPhone or iPad through an installable web app.
- Support several users with roles, where administrators can share signing credentials without exposing private keys.
- Manage `.p12` certificates and `.mobileprovision` profiles.
- Support Apple ID provisioning, with a local Anisette provider and remote Anisette v3 servers.
- Sign IPAs for real, with nested code signed in the correct order, and verify the result.
- Inject `.deb` and `.dylib` tweaks into IPAs, and customize IPA contents.
- Run signing jobs in the background on the server, so they continue when the web app is closed.

## Documents

| Document | Contents |
|---|---|
| [docs/SPECIFICATION.md](docs/SPECIFICATION.md) | Master specification and development roadmap |
| [docs/PROGRESS.md](docs/PROGRESS.md) | Status of each requirement area |
| [docs/OPEN-QUESTIONS.md](docs/OPEN-QUESTIONS.md) | Proposed additions to the specification and the record of past decisions |

## Repository rules

- No certificates, provisioning profiles, private keys, Apple credentials or tokens are ever committed. `.gitignore` blocks the common file types, but it is not a substitute for checking.
- This repository is private. It is not to be made public without the owner's explicit approval.
