# Vesper: apps sign but will not install — problem context

Written 2026-12-07 as a hand-off brief. It separates what was observed, what was changed, what is still unknown, and what to collect next. Nothing here has been confirmed on a device by the developer of Vesper; the owner's reports are the only device evidence.

## 1. Setup

- Vesper runs on the owner's Windows 11 PC, one port (1738), behind Nginx Proxy Manager and Cloudflare at a public domain with a public certificate. The phone opens Vesper through that domain.
- Two free Apple IDs are signed in. One has a developer team; the other had no team at first.
- Signing is done by Vesper's own signer (`server/src/signing`). Its output is compared with zsign in an optional test, and "verified" means Vesper's structural checks passed. **No app signed by Vesper has yet been confirmed to install and launch.**
- Install path: over-the-air `itms-services://` link → manifest → IPA, served by `server/src/routes/install.ts`.

## 2. What the owner has seen, in order

| # | Test app | Symptom | Job log said |
|---|---|---|---|
| 1 | YouTube 20.42.3 | "Unable to Install — integrity could not be verified" | Completed. Warnings: bundle ID changed, one Safari extension not covered by any profile (signed with the main app's entitlements, no profile of its own). |
| 2 | YouTube | After the extension fix: plain "Unable to install" | Extension removed by the new option; profile listed 1 device. |
| 3 | Twitter 12.39 | Sign worked, install not confirmed | Five extensions removed as uncovered; profile listed 1 device. |
| 4 | Tendies Wallpaper | "Unable to install app, try again later" | Completed. Bundle ID changed to `<id>.<team id>`. Profile lists 2 devices. Warning: app-groups entitlement not granted. |

Related Apple-side events:

- Apple result 9401 (bundle ID registered by another team) on the first Apple ID.
- Apple result 8220 (team has no devices) on the second Apple ID, whose team had no registered iPhone.
- Apple result 1100 (session expired) earlier, after switching Anisette servers.

## 3. What has been changed so far (all on branch `feature/platform-v1`)

1. On 9401, register the App ID as `<bundle id>.<team id lower-case>` and rename the app to match.
2. Option to delete app extensions that no selected profile covers (on by default for Apple-ID signing).
3. Per-extension App ID and profile creation during provisioning (what SideStore does).
4. App Group creation and assignment before the profile is downloaded (names are the app's own plus the team suffix).
5. The job page lists the UDIDs inside the profile, and the job warns if the profile has no devices.
6. Install panel shows whether the phone has fetched the manifest and the IPA (`install_tokens.manifest_fetched_at`, `ipa_fetched_at`).
7. Quick sign flow, UDID capture through a Profile Service profile, device delete (`ios/deleteDevice.action`).

None of 2–7 has been shown to fix an install failure.

## 4. The three different messages, and what each usually means

These readings are from general knowledge, not confirmed for this setup.

- **"Integrity could not be verified"** — the signature, profile, entitlements or an embedded bundle does not validate. Seen in run 1, plausibly caused by the uncovered extension.
- **"Unable to install" (no detail)** — often a profile problem such as the phone's UDID missing from the profile, or an entitlement the profile does not grant.
- **"Unable to install app, try again later"** — often a connection problem: the phone could not fetch the manifest or the IPA, or the download was cut. Cloudflare and proxy limits on a ~100 MB file are a guess, not an observation.

## 5. What is known to be true

- Vesper's signer writes `embedded.mobileprovision` into the app root and each profiled extension.
- Entitlements are taken from the profile, so they are always a subset of what Apple granted.
- The profile for run 4 listed two devices; whether the installing phone's UDID was one of them was not checked at that time.
- The IPAs were large (YouTube about 119 MB). Cloudflare's free tier can limit large transfers.

## 6. What is not known

- Whether the phone fetched the manifest in any failing run. (The new status box answers this.)
- Whether the phone downloaded the IPA. (Same box.)
- The exact reason iOS gave in its own log. Not collected.
- Whether the signer's output is accepted by iOS at all. No installation of a Vesper-signed app has been confirmed. A first test with a small, simple, extension-free app is the cleanest check.
- Whether free accounts are allowed to create App Groups and delete devices. Apple's answers are untested.

## 7. Next steps, in the order that narrows the cause fastest

1. Sign one **small app with no extensions** using Quick sign. Open the job, check **Devices in this profile** contains the phone's UDID.
2. Tap Install and read **What the iPhone has fetched**:
   - manifest not fetched → reachability of the domain, proxy or certificate from the phone;
   - manifest fetched, app not requested → the manifest's address or the proxy blocks the file;
   - both fetched → signature or profile.
3. If both are fetched, collect the phone's own error: Settings → Privacy & Security → Analytics & Improvements → Analytics Data, newest `installd` or `mobile_installation` entry.
4. Also check on the phone: iOS version against the app's minimum, and Developer Mode (iOS 16 and later) for launching.
5. If it still fails, compare against an app that SideStore signs for the same phone and Apple ID. Differences in the profile or entitlements are the likeliest cause.

## 8. Reference points

- Install routes: `server/src/routes/install.ts`; link and status: `server/src/routes/jobs.ts`.
- Provisioning: `server/src/apple/accounts.ts` (`provision`) and `server/src/apple/devservices.ts`.
- Signer: `server/src/signing/signer.ts`, verification in `server/src/signing/verify.ts`.
- SideStore was inspected only as a compiled IPA (names and strings, no source). Its binary contains the developer-services actions for devices, App IDs, App Groups and profiles, and a loopback-VPN based install path.
