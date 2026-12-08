# Third-party code and references

Vesper's own code is MIT-licensed (see [LICENSE](../LICENSE)), except `server/src/apple/gsa.ts` and `server/src/apple/anisette.ts`, which are MPL-2.0 ports and stay MPL-2.0. This file records what the project takes from other projects, so the obligations are known.

## Code and data taken from other projects

| Vesper file | Source | What was taken | License of the source |
|---|---|---|---|
| `server/src/signing/apple-ca.ts` | [zsign](https://github.com/zhlynn/zsign) `src/openssl.cpp` (commit 9299685) | Apple's public developer CA certificates, copied verbatim | MIT (full text below) |
| `server/src/signing/*` | zsign | Layout rules followed (signature sizing, `__LINKEDIT` growth, `CodeResources` ordering); also the reference implementation in an optional test that compares outputs when `VESPER_ZSIGN` points to a zsign binary. No code copied | MIT |
| `server/src/apple/gsa.ts` | [SideStore/apple-private-apis](https://github.com/SideStore/apple-private-apis) `icloud-auth` (commit 03beb1a), and [AltSign](https://github.com/rileytestut/AltSign) `ALTAppleAPI+Authentication.m` (commit 1c44cfd) | GrandSlam SRP login and two-factor flow, ported to TypeScript | apple-private-apis: MPL-2.0. AltSign: see the note below |
| `server/src/apple/anisette.ts` | apple-private-apis `omnisette` (`remote_anisette_v3.rs`) | Anisette v3 client protocol, ported to TypeScript | MPL-2.0 |
| `server/src/apple/devservices.ts`, `server/src/apple/accounts.ts` | AltSign `ALTAppleAPI.m`, `ALTCertificateRequest` | Developer-services endpoints, parameters, result codes and the CSR format, ported | See the note below |

[anisette-v3-server](https://github.com/Dadoum/anisette-v3-server) is only talked to over its network protocol; none of its code is included. [Feather](https://github.com/khcrysalis/Feather) (GPL-3.0) was read for feature research only; none of its code is included.

### Obligations (the repository is now public, so this is active, not hypothetical)

- **MPL-2.0 (apple-private-apis).** MPL-2.0 is a file-level copyleft. `gsa.ts` and `anisette.ts` are ports of MPL-2.0 files, so they are licensed under MPL-2.0, not the project's MIT license (see [LICENSE](../LICENSE)), and their source stays available here under that license.
- **AltSign.** Its podspec declares `MIT`, but the checked-out repository has no LICENSE file and its source headers say "Copyright © 2019 Riley Testut. All rights reserved." The license of the parts ported from it (in `devservices.ts`, `accounts.ts`) is therefore not clearly established. Not yet confirmed with the author or re-derived from the MPL-2.0 sources alone — this is the one unresolved item.
- **zsign (MIT).** Keep the notice below with any copy of `apple-ca.ts`.

## Runtime dependencies

Direct dependencies, with the license each package declares (from the installed packages):

| Package | Version | License |
|---|---|---|
| @fastify/cookie | 11.1.5 | MIT |
| @fastify/static | 11.0.0 | MIT |
| bplist-parser | 0.3.2 | MIT |
| fastify | 5.12.8 | MIT |
| fzstd | 0.1.1 | MIT |
| node-forge | 1.4.4 | (BSD-3-Clause OR GPL-2.0) |
| plist | 3.1.1 | MIT |
| react | 19.3.1 | MIT |
| @fontsource-variable/plus-jakarta-sans | 5.3.1 | OFL-1.1 (the Plus Jakarta Sans font files, bundled into the web app) |
| react-dom | 19.3.1 | MIT |
| web-push | 3.6.7 | MPL-2.0 |
| ws | 8.23.1 | MIT |
| xz-decompress | 0.2.3 | MIT |
| yauzl | 3.4.0 | MIT |
| yazl | 3.3.1 | MIT |

`node-forge` is dual-licensed; Vesper uses it under BSD-3-Clause. `web-push` is MPL-2.0 and is used unmodified. Transitive dependencies are listed with their licenses in `package-lock.json`.

## zsign license

```
MIT License

Copyright (c) 2026 zhlynn

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

