# Vesper — Online iOS IPA Signing Platform
## Master Project Specification & Development Plan

**Project name:** Vesper (approved by the project owner, 2026-12-06)  
**Project status:** Requirements gathering and architecture planning  
**Primary development platform:** Windows 11  
**Primary backend:** Windows-hosted server  
**Primary client:** Installable iOS PWA  
**Future deployment:** Proxmox / Linux  
**Implementation status:** NOT AUTHORIZED

---

# 1. Project Vision

Build a self-hosted, multi-user iOS IPA signing platform accessible through a modern web interface that can be installed on iPhones and iPads as a Progressive Web App (PWA).

The platform should allow administrators and users to upload IPA files, manage signing credentials, sign applications, inject compatible jailbreak tweaks, customize IPA contents, and download the resulting applications.

The platform must perform actual IPA processing and signing. It must not simulate operations or present fake success messages.

### Core objectives

- Windows-hosted backend.
- iOS-compatible PWA interface.
- Multi-user authentication and permissions.
- Administrator-managed shared certificates and provisioning profiles.
- User-owned certificates and provisioning profiles.
- Apple ID authentication and provisioning support.
- Local Windows Anisette and Remote Anisette v3.
- IPA signing and verification.
- Direct `.deb` and `.dylib` tweak injection.
- IPA customization.
- Batch signing and job management.
- Secure credential and file storage.
- Future Proxmox deployment compatibility.

The architecture must remain modular so individual components can be improved without rewriting the entire platform.

---

# 2. Hosting Architecture

## 2.1 Primary deployment: Windows

The first version must run directly on Windows 11.

Do not make Linux, Proxmox, Docker, or macOS mandatory for the initial installation.

The Windows machine hosts:

- Web frontend.
- Backend API.
- Authentication system.
- User management.
- Database.
- Certificate management.
- Provisioning profile management.
- IPA upload and storage.
- Signing job queue.
- Signing engine.
- Anisette service.
- Tweak injection engine.
- IPA customization engine.
- Audit logging.
- Background services.

The application should be installable and manageable without requiring the administrator to manually operate multiple unrelated programs.

## 2.2 Configurable storage

Provide a configurable application data directory.

Example:

`D:\IPASigner`

Do not hardcode this path.

The administrator must be able to configure:

- Application data directory.
- Uploaded IPA directory.
- Signed IPA output directory.
- Certificate storage.
- Provisioning profile storage.
- Tweak package storage.
- Temporary processing directory.
- Database location.
- Logs and diagnostic files.
- Backup directory.

All persistent data must survive application restarts and updates.

## 2.3 Network access

The platform must support:

- Localhost access.
- LAN access using the Windows machine's IP address.
- Optional domain access.
- HTTPS when accessed through a domain or secure reverse proxy.
- Configurable ports.
- Firewall configuration guidance.

The iOS PWA must be installable and usable through an appropriate secure context. Do not assume that arbitrary HTTP LAN origins support every PWA capability.

### 2.3.1 HTTPS and trusted certificates

A plain-HTTP address on the LAN is not a secure context. Service workers, PWA installation behaviour and over-the-air app installation (section 9.5) all require HTTPS with a certificate the iOS device trusts.

Support at least these two setups, chosen by the administrator:

- **Domain with a publicly trusted certificate.** DNS-based certificate validation is preferred, so no port has to be opened to the internet to obtain or renew the certificate.
- **Local certificate authority.** The platform can generate a local CA and server certificate, and provide the CA as a configuration profile that users install and trust on each device. The setup guide must explain the iOS trust steps.

Plain HTTP stays available for localhost and initial setup only. The interface must state clearly which features are unavailable without trusted HTTPS.

**Reverse proxy.** When a proxy terminates HTTPS in front of Vesper:

- Absolute links, redirects, cookie flags, HSTS and manifests follow the host and protocol of the request.
- `X-Forwarded-*` headers are believed only when the connection comes from an address in `server.trustedProxies`; `server.publicBaseUrl` is a fallback for requests that carry no usable host.
- A request the proxy already served over HTTPS is not redirected.
- Both settings are editable in the administrator's System settings and apply without a restart.

## 2.4 Future Proxmox deployment

Although Windows is the first target, avoid unnecessary Windows-specific dependencies in the core application logic.

Keep these components independently replaceable:

- File storage provider.
- Database provider.
- Job queue.
- Signing engine.
- Anisette provider.
- Authentication provider.
- Operating-system-specific utilities.
- Encryption key provider (see section 19.3.1).

Future deployment should support a Linux VM or Docker Compose environment on Proxmox.

Do not build the first version around Proxmox requirements.

Encryption keys must not be bound to one Windows machine in a way that prevents moving the installation to Linux or restoring a backup on another machine. Windows DPAPI may protect the key locally, but only behind the replaceable key provider and alongside an exportable recovery key.

---

# 3. Client Application: iOS PWA

## 3.1 General requirements

The primary user interface is a responsive web application installable on iOS and iPadOS through Safari's Add to Home Screen functionality.

Users should not need to install a separate Windows companion application.

The PWA communicates with the Windows backend through the platform API.

## 3.2 PWA requirements

- Installable through Safari.
- Standalone display mode.
- Proper iOS safe-area handling.
- Dynamic Island and notch-aware layouts.
- Responsive iPhone and iPad layouts.
- Touch-friendly controls.
- File upload through the iOS document picker.
- IPA downloads.
- Over-the-air installation of signed apps on the device (section 9.5).
- Upload progress.
- Resumable uploads that continue after the PWA was backgrounded or the connection dropped (section 8.1).
- Optional Web Push notifications for finished and failed jobs, for the home-screen app on iOS versions that support web push (16.4 and later).
- Signing progress.
- Job status updates.
- Session persistence.
- Authentication persistence.
- Proper loading and error states.
- Reconnection after network interruptions.
- PWA manifest and service worker.
- Application icon and launch presentation. The approved icon direction is recorded in section 29.1.

Do not rely on browser background execution for long-running signing jobs. Processing must continue on the Windows backend even when the PWA is closed or suspended.

Users should be able to reopen the PWA and retrieve the current job status.

## 3.3 Interface design

Use a modern, professional interface.

Avoid generic AI-generated dashboard styling, unnecessary gradients, excessive cards, and decorative elements that do not improve usability.

The interface should prioritize:

- Clear information hierarchy.
- Fast navigation.
- Good mobile usability.
- Consistent spacing.
- Readable status indicators.
- Useful diagnostics.
- Minimal unnecessary interactions.

---

# 4. User Accounts and Authentication

Implement a multi-user account system.

## 4.1 User roles

### Administrator

Full platform access.

Can:

- Create accounts.
- Delete accounts.
- Disable accounts.
- Reset passwords.
- Assign roles.
- Manage all certificates.
- Manage all provisioning profiles.
- Assign shared credentials.
- View all signing jobs.
- View audit logs.
- Manage storage.
- Configure system settings.
- Manage Anisette providers.
- Manage signing workers.
- Configure user limits.
- Revoke credential assignments.

### Standard User

Can:

- Upload IPA files.
- Upload personal certificates.
- Upload personal provisioning profiles.
- Sign applications using authorized credentials.
- Manage personal files.
- Inject compatible tweaks.
- Customize IPAs.
- View personal signing history.
- Download signed IPAs.
- Manage personal account settings.

### Restricted User

Can only use administrator-assigned credentials and features.

Permissions must be configurable rather than permanently hardcoded.

## 4.2 Account management

Include:

- Username and password authentication.
- Secure password hashing.
- Session management.
- Logout.
- Session expiration.
- Password changes.
- Account disablement.
- Login failure protection.
- Optional future two-factor authentication.

Every API endpoint must enforce authorization on the server side.

Hiding a button in the frontend is not an access-control mechanism.

---

# 5. Developer Certificate Management

Support `.p12` developer certificates.

## 5.1 Certificate upload

Users and administrators can upload `.p12` files.

Provide:

- Certificate file picker.
- Optional password field.
- Blank password support.
- Password validation.
- Certificate metadata extraction.
- Upload validation.
- Certificate naming.
- Expiration information.
- Certificate status.

A password must not be mandatory because some `.p12` files are unencrypted.

## 5.2 Certificate information

Extract and display where available:

- Certificate name.
- Common Name.
- Team information.
- Team ID.
- Serial number.
- Valid-from date.
- Expiration date.
- Certificate type.
- Associated private key availability.
- Embedded certificate chain.
- Validity status.
- Revocation status.

### 5.2.1 Revocation checks

An expiry date check does not detect revoked certificates, and shared signing certificates are frequently revoked.

- Check revocation status through OCSP when a certificate is uploaded, before each signing job, and periodically in the background.
- Cache results with their check time, and show when the status was last confirmed.
- Distinguish "revoked", "valid as of the last check" and "unknown (check failed)". A failed check is not reported as valid.
- Revoked certificates are blocked from new signing jobs, and their owners and assigned users are notified.

## 5.3 Certificate security

- Encrypt private key material at rest.
- Never log certificate passwords.
- Never expose raw private keys through the API.
- Restrict certificate access by ownership and assignment.
- Avoid unnecessary certificate duplication.
- Support secure deletion.
- Record certificate usage in audit logs.

---

# 6. Provisioning Profile Management

Support `.mobileprovision` files.

## 6.1 Upload and inspection

Extract available metadata:

- Profile name.
- UUID.
- Team identifier.
- Application identifier.
- Bundle identifier pattern.
- Expiration date.
- Creation date.
- Embedded developer certificates.
- Provisioned devices, when applicable.
- Entitlements.
- Distribution type.
- Development or Ad Hoc status.

## 6.2 Validation

Before signing, verify:

- Profile is valid.
- Profile has not expired.
- Signing certificate has not been revoked (section 5.2.1).
- Signing certificate matches an embedded profile certificate.
- Team ID matches.
- Bundle identifier is compatible.
- Required entitlements are supported.
- Device restrictions are satisfied where applicable.

Provide clear diagnostics for mismatches.

---

# 7. Credential Ownership and Assignment

Support two credential ownership models.

## 7.1 Administrator-managed credentials

Administrators can upload certificates and provisioning profiles and assign them to multiple users.

Example:

- Administrator uploads Certificate A.
- Administrator uploads Profile A.
- Administrator assigns both to Users 1, 2 and 3.

Assigned users can use these credentials without receiving access to the raw private key or certificate password.

## 7.2 User-owned credentials

Users can upload and manage their own:

- `.p12` certificates.
- `.mobileprovision` profiles.

Personal credentials are private by default.

Other users and administrators should not be able to retrieve private key material unnecessarily.

### 7.2.1 Threat model and its limit

Decision (2026-12-06): private keys are encrypted at rest with a server-held key, so that signing jobs can run while the user is not connected (section 16.2).

This protects against:

- Other users of the platform.
- Leaks through the API or the web interface.
- Stolen disks, database files or backups without the key.

It does not protect against someone who controls the host machine and its encryption key, including a host administrator acting outside the platform. The platform must state this limit in its documentation and in the certificate upload screen.

Within the platform, administrators have no feature that exports or displays another user's private key or certificate password.

Rejected alternative, recorded for later review: wrapping each user's keys with their own password. This would require the user to be present to unlock their key for every job.

## 7.3 Assignment management

Provide:

- Assign credentials to users.
- Remove assignments.
- Assign one credential to multiple users.
- Set credential usage permissions.
- View assignment history.
- Revoke access.
- Detect expired credentials.
- Detect revoked certificates (section 5.2.1).
- Notify users of upcoming expiration and of revocation.

The server must enforce ownership and assignment permissions for every signing request.

---

# 8. IPA Management

## 8.1 Upload

Allow users to upload one or multiple `.ipa` files.

Support:

- Upload progress.
- File size validation.
- File type validation.
- Duplicate detection.
- Upload cancellation.
- Upload history.
- Batch uploads.
- Chunked, resumable uploads.

iOS suspends a PWA that goes to the background, which stops an ordinary upload. Large uploads must be split into chunks that the server stores as they arrive. After the PWA returns or the connection recovers, the upload resumes from the last confirmed chunk instead of starting again. Incomplete uploads expire under the retention policy in section 18.

## 8.2 IPA inspection

An IPA is a ZIP archive containing an application bundle.

Inspect its contents and extract available metadata:

- Application name.
- Bundle identifier.
- Version.
- Build number.
- Minimum supported iOS version.
- Supported architectures.
- Main executable.
- Embedded frameworks.
- App extensions.
- Watch applications.
- Existing signatures.
- Entitlements.
- Embedded provisioning profile.
- Encryption status of the main executable and of every nested executable.

### 8.2.1 FairPlay-encrypted IPAs

IPAs downloaded from the App Store contain FairPlay-encrypted executables. Re-signing an encrypted executable produces an app that will not launch, and tweaks cannot be injected into it.

- Inspection reads the encryption information load command of every Mach-O executable in the bundle, for every architecture slice.
- If any executable that would be signed is still encrypted, signing and injection are refused with a clear message naming the encrypted binaries.
- The IPA library marks such IPAs as encrypted.

## 8.3 IPA manager

Provide a library for uploaded applications.

Features:

- Search.
- Sorting.
- Filtering.
- Duplicate detection.
- Metadata display.
- Delete.
- Rename display labels.
- Reuse previously uploaded IPA files.
- View signing history.
- Download original IPA.

Do not modify the original uploaded file during signing.

---

# 9. Signing Engine

This is one of the platform's most important components.

The platform must perform genuine application signing.

## 9.1 Signing workflow

1. User selects an IPA.
2. User selects a certificate.
3. User selects a provisioning profile.
4. Backend validates compatibility.
5. IPA is extracted into an isolated temporary directory.
6. Existing signatures are inspected.
7. Required IPA modifications are performed.
8. Provisioning profile is embedded.
9. Nested code is signed in the correct order.
10. Main application is signed.
11. Final signature verification is performed.
12. Signed IPA is packaged.
13. Output is stored.
14. User receives a download link and, where available, an install link (section 9.5).

## 9.2 Signing environment

Windows is the primary backend environment.

Apple's native `codesign` tooling is macOS-specific. Do not assume that Windows automatically provides an equivalent signing environment.

Research and validate a compatible Windows signing implementation.

If a native macOS signing worker is eventually necessary, support adding one without redesigning the web platform.

Keep the signing engine behind a modular interface.

Open-source tools to evaluate in Phase 1 as the Windows signing engine:

- rcodesign.
- zsign.
- ldid.

None has been checked yet on Windows for nested bundles, app extensions, Watch apps or entitlement handling. The choice is made from Phase 1 test results, not from documentation alone. More than one may be kept behind the interface.

## 9.3 Signing requirements

- Correct certificate and profile matching.
- Correct bundle identifier handling.
- Entitlement validation.
- Nested framework signing.
- Extension signing.
- Watch application handling.
- Correct signing order.
- Signature verification.
- Detailed error reporting.

Do not report success merely because an output IPA was generated.

## 9.4 Signing verification

The platform must distinguish:

- Packaging succeeded.
- Signing operation succeeded.
- Signature verification succeeded.
- Device compatibility has been independently tested.

Do not claim device installation compatibility unless it has actually been verified.

Without Apple's `codesign --verify`, "signature verification succeeded" means that structural checks passed for every signed code object:

- Code directory hashes match the signed contents and resources.
- The signature's certificate chain leads to the selected certificate.
- Entitlements embedded in the signature are allowed by the embedded provisioning profile.
- The embedded provisioning profile matches the certificate, team and bundle identifier.
- Nested code was signed before the code that contains it.

Structural verification is reported separately from "tested on a device", which is only set from an actual installation and launch.

## 9.5 Device installation

An iPhone cannot install an `.ipa` file that Safari downloads. Provide an "Install on device" action that uses Apple's over-the-air installation (an `itms-services` link to a generated manifest).

- Requires HTTPS with a certificate the device trusts (section 2.3.1). Without it, only the download is offered, with an explanation.
- Manifests and install links are tied to the requesting user, expire after a configurable time, and do not expose files to other users.
- Installation succeeds only if the device is allowed by the provisioning profile. The platform warns when the device is not listed, where it can tell.
- A started installation is not reported as a successful one. The server can only see that the device downloaded the files.

---

# 10. Apple ID Authentication and Provisioning

Support an optional Apple ID-based workflow in addition to uploaded certificate signing.

This feature is separate from ordinary `.p12` and `.mobileprovision` signing.

## 10.1 Requirements

Investigate and implement a compatible Apple authentication and provisioning workflow.

Support:

- Apple ID authentication.
- Required authentication challenges.
- Two-factor authentication where supported.
- Session management.
- Device registration where required.
- Provisioning profile generation or retrieval.
- Certificate creation or retrieval where supported.
- Clear authentication diagnostics.
- Session expiration and renewal.

Never assume Apple ID authentication will work indefinitely with a particular unofficial implementation.

Design the provider so it can be updated independently.

## 10.2 Free Apple ID limits

Free (non-paid) developer accounts are reported to have short-lived certificates (7 days) and caps on the number of active apps and new app IDs. The exact limits are to be confirmed in Phase 4 and recorded here with the date they were checked.

- Detect whether an account is free or paid.
- Show the applicable limits and how much of each is used.
- Show the date by which each app signed this way must be re-signed.
- Explain a failure caused by a limit as such, rather than as a generic error.

## 10.3 Device UDID capture

Registering a device needs its UDID. The interface offers a one-time link instead of asking the user to look it up.

- The link serves a Profile Service configuration profile that asks the device for UDID, product type and iOS version only.
- The link is a random token bound to the signed-in user. It works once and expires after 15 minutes. Only a hash is stored.
- The device's answer is signed by the device; the signature is not verified and the token is what authorises the answer.
- The received UDID is checked against the two known formats before it is stored, and only the requesting user can read it.
- Opening the link needs HTTPS the device trusts (section 2.3.1), and should be done in Safari.

---

# 11. Anisette Service

Implement Anisette as a dedicated backend service.

The iOS PWA must not be responsible for generating Anisette data.

The Windows backend handles Anisette generation, retrieval, identity management and Apple authentication integration.

Support two provider types.

## 11.1 Local Anisette — Windows

Investigate a compatible Windows-native Anisette implementation.

Requirements:

- Generate Anisette data locally where supported.
- Maintain persistent Anisette identity.
- Preserve identity across application restarts.
- Keep identity isolated between users where required.
- Support provisioning sessions.
- Integrate with Apple authentication.
- Avoid unnecessary external Anisette server dependencies.
- Provide useful diagnostics.
- Handle unsupported Windows implementations honestly.

Do not assume that a Windows implementation can reproduce Apple's native macOS environment without testing.

The implementation must be validated against current Apple authentication requirements.

Known approaches to investigate in Phase 1, neither of them verified on Windows for this project:

- **Apple's own iCloud or iTunes components for Windows**, the approach AltServer takes. It depends on Apple software being installed on the host and does not carry over to Linux.
- **Emulation of Android's CoreADI library**, the approach of Provision and anisette-v3-server. This line of work is Linux-first; whether it runs natively on Windows is unknown.

The Local Anisette provider stays optional: if neither approach works on Windows, the platform still functions with Remote Anisette v3 or without Apple ID features.

## 11.2 Live Remote Anisette v3

Support remote Anisette v3 providers.

Requirements:

- Dynamically retrieve `/v3/client_info`.
- Retrieve current Client-Info values.
- Retrieve the associated User-Agent.
- Support `/v3/get_headers` where required by the selected protocol.
- Synchronize remote server lists.
- Update server configuration without requiring an application update.
- Support multiple configured servers.
- Automatic server selection.
- Manual server selection.
- Server health checks.
- Connection timeout handling.
- Automatic failover.
- Cached last-known-good configuration.
- Useful diagnostics.

Do not permanently hardcode Client-Info or User-Agent values.

Remote server lists and returned configuration must be validated before use.

## 11.3 Anisette provider selection

Provide configurable provider selection:

- Automatic.
- Local Anisette.
- Remote Anisette.
- Manually selected remote server.

The preferred configuration should be:

1. Try compatible local Anisette.
2. Fall back to Remote Anisette v3 when configured and appropriate.
3. Allow manual provider selection for troubleshooting.

Do not automatically switch providers in ways that corrupt or unexpectedly replace persistent identity data.

## 11.4 Anisette diagnostics

Display:

- Selected provider.
- Selected server.
- Server health.
- Last successful synchronization.
- Client-Info retrieval status.
- User-Agent retrieval status.
- Provisioning status.
- Authentication status.
- Last error.
- Failover history.

Handle errors including:

- HTTP 503.
- HTTP timeouts.
- Invalid server responses.
- Authentication failures.
- Provisioning failures.
- Client-Info mismatches.
- User-Agent mismatches.
- Expired sessions.
- Unsupported Anisette implementations.

Do not claim Anisette eliminates every HTTP 503 or `-80045` error. These errors can have causes outside the Anisette configuration.

## 11.5 Anisette security and isolation

- Isolate user authentication sessions.
- Do not share Apple ID sessions between users.
- Protect tokens and session data.
- Encrypt sensitive persistent data.
- Avoid logging authentication secrets.
- Validate remote server responses.
- Treat third-party Anisette servers as external trust dependencies.
- Do not expose one user's Anisette identity to another user.
- Provide session revocation and cleanup.

Anisette must remain independent of certificate-based signing.

Users who only upload `.p12` and `.mobileprovision` credentials must be able to sign without configuring Apple ID or Anisette.

---

# 12. Direct .deb Tweak Injection

Allow users to upload Debian `.deb` packages and inject compatible tweak components into an IPA.

This must be actual package processing, not merely attaching a `.deb` file to an IPA.

## 12.1 Package inspection

Extract and inspect:

- Package name.
- Package version.
- Package architecture.
- Maintainer.
- Dependencies.
- Package description.
- Control metadata.
- Package contents.
- Libraries.
- Resources.
- Configuration files.
- Supported architectures.

## 12.2 Injection workflow

1. Upload `.deb`.
2. Inspect package metadata.
3. Extract package safely.
4. Identify potential injectable components.
5. Identify dependencies.
6. Identify architecture compatibility.
7. Identify rootful or rootless assumptions.
8. Identify supported tweak frameworks.
9. Select target IPA.
10. Configure injection.
11. Perform injection.
12. Validate modified application.
13. Re-sign affected binaries and nested code.
14. Verify final IPA.

## 12.3 Package compatibility

Do not assume every jailbreak `.deb` can be injected into an ordinary IPA.

Many jailbreak packages depend on:

- System-level paths.
- Substrate.
- Substitute.
- libhooker.
- Jailbreak-specific services.
- Other injected libraries.
- Runtime hooks.
- System entitlements.

The platform must identify these requirements where possible and clearly report incompatible packages.

### 12.3.1 Hooking runtime

A tweak that hooks code only works inside an ordinary IPA if a hooking framework travels with it, because the device has no jailbreak framework to provide one.

- When a package depends on Substrate, Substitute or libhooker, bundle a compatible hooking framework (for example ElleKit or a Substrate-compatible shim) into the IPA, once, shared by all injected tweaks.
- Rewrite references to jailbreak paths such as `/Library/MobileSubstrate/...` and rootless `/var/jb/...` so that they resolve inside the app bundle.
- Report packages whose dependencies cannot be satisfied this way as incompatible.

Which hooking frameworks can be bundled, and under what terms, is Phase 5 research.

## 12.4 Security

Never execute untrusted Debian package maintainer scripts.

Treat uploaded archives as untrusted input.

Protect against:

- Path traversal.
- Malicious symlinks.
- Archive bombs.
- Unexpected file types.
- Resource exhaustion.
- Malformed package metadata.

Extraction and processing must be isolated.

---

# 13. Direct .dylib Injection

Allow users to upload standalone `.dylib` files.

## 13.1 Mach-O inspection

Inspect:

- Mach-O file format.
- CPU architecture.
- ARM64 compatibility.
- ARM64e compatibility.
- FAT/universal binaries.
- Dependencies.
- Load commands.
- Install names.
- Required frameworks.
- Existing signature information.

## 13.2 Injection

Support compatible methods of adding dynamic libraries to an application.

The implementation must account for:

- Library placement.
- Load command modifications where applicable.
- Dependency resolution.
- Architecture compatibility.
- Runtime loading requirements.
- Signing requirements.
- Entitlement compatibility.

Simply copying a `.dylib` into an IPA does not make it load.

## 13.3 Injection validation

Before injection, report:

- Architecture compatibility.
- Missing dependencies.
- Unsupported load requirements.
- Potential entitlement conflicts.
- Known jailbreak framework dependencies.
- Whether the selected injection method is supported.
- Whether the target executable is FairPlay-encrypted (section 8.2.1).

Do not promise that every `.dylib` will work on every iOS version or application.

---

# 14. Tweak Injection Manager

Create a dedicated interface for tweak management.

Features:

- Upload `.deb`.
- Upload `.dylib`.
- View installed tweak files.
- Inspect package metadata.
- Select tweaks for injection.
- Remove selected tweaks.
- Manage multiple tweaks.
- Detect duplicate libraries.
- Detect conflicting components where possible.
- Display dependency warnings.
- Display architecture compatibility.
- Save reusable injection configurations.

Allow multiple compatible tweaks to be injected into one IPA.

Injection must happen before final signing.

Every modified executable and nested code object must be handled correctly by the final signing process.

---

# 15. IPA Customization

Provide optional application customization features.

Potential options:

- Display name.
- Bundle identifier.
- Version metadata where technically safe.
- Build number where technically safe.
- URL scheme removal.
- `UIFileSharingEnabled`.
- Watch application handling.
- Widget preservation where compatible.
- Supported plist modifications.
- Supported entitlement configuration.

## 15.1 Important compatibility rules

Changing a bundle identifier can invalidate provisioning and entitlements.

The platform must validate the resulting configuration before signing.

Do not silently modify entitlements.

Do not remove Watch applications or extensions without user confirmation.

Preserve widgets and extensions whenever technically compatible.

Provide warnings when customization may affect application functionality.

---

# 16. Signing Job Management

Implement a persistent background job system.

## 16.1 Job statuses

- Queued.
- Preparing.
- Inspecting.
- Validating.
- Injecting.
- Customizing.
- Signing.
- Verifying.
- Packaging.
- Completed.
- Failed.
- Cancelled.

## 16.2 Features

- Multiple concurrent jobs.
- Configurable concurrency.
- Batch signing.
- Job cancellation.
- Job retry.
- Job history.
- Progress reporting.
- Error details.
- Per-user job limits.
- Administrator job monitoring.
- Optional Web Push notification when a job finishes or fails (section 3.2).

Jobs must continue running when the user closes the PWA.

One failed IPA in a batch must not automatically cancel unrelated jobs.

## 16.3 Job isolation

Each job must have its own temporary working directory.

Do not allow users to access another user's temporary files or output files.

Clean up temporary files after completion or cancellation according to configurable retention policies.

---

# 17. Dashboard and Interface Modules

## 17.1 User interface

Recommended modules:

1. Dashboard.
2. IPA Signing.
3. IPA Manager.
4. Tweak Injection.
5. Certificates.
6. Provisioning Profiles.
7. Apple ID / Anisette.
8. Signing History.
9. Downloads.
10. Account Settings.

## 17.2 Administrator interface

Additional modules:

1. User Management.
2. Shared Credentials.
3. Credential Assignments.
4. Signing Jobs.
5. Anisette Server Management.
6. Audit Logs.
7. Storage Management.
8. System Settings.
9. Backup and Recovery.
10. System Diagnostics.

## 17.3 Dashboard information

Display useful information such as:

- Total uploaded IPAs.
- Total signed IPAs.
- Active signing jobs.
- Queued jobs.
- Failed jobs.
- Available certificates.
- Expiring certificates.
- Expiring provisioning profiles.
- Anisette service status.
- Storage usage.
- Recent activity.

Only display statistics that are backed by actual backend data.

---

# 18. Storage Management

Provide administrator controls for storage.

Features:

- Configurable storage paths.
- Storage usage display.
- Per-user storage usage.
- Upload retention settings.
- Signed IPA retention settings.
- Temporary file cleanup.
- Cache cleanup.
- Manual deletion.
- Automatic cleanup policies.
- Storage warnings.
- Backup configuration.

Never delete active job files.

Never delete user data without applying the configured retention policy or explicit administrator action.

---

# 19. Security Requirements

Security must be implemented throughout the application.

## 19.1 Authentication and authorization

- Secure password hashing.
- Session protection.
- Server-side role enforcement.
- API authorization.
- Ownership validation.
- Login rate limiting.
- Session revocation.
- CSRF protection where applicable.
- Secure cookie configuration.

## 19.2 File security

- Validate uploaded file types.
- Inspect archive contents.
- Prevent path traversal.
- Prevent archive bombs.
- Prevent unsafe symlink extraction.
- Isolate processing directories.
- Restrict file access.
- Prevent cross-user downloads.
- Validate generated output paths.

## 19.3 Credential security

- Encrypt sensitive credentials at rest.
- Protect encryption keys.
- Never log passwords.
- Never expose private keys.
- Protect Apple ID sessions.
- Isolate Anisette identities.
- Support credential revocation.
- Avoid unnecessary secret duplication.

### 19.3.1 Encryption key provider

- Credentials are encrypted with data keys, which are themselves protected by a master key held by a replaceable key provider.
- The Windows provider may protect the master key with DPAPI. Other providers (a key file, an environment secret, an external key store) can replace it for Linux or Proxmox.
- An exportable recovery key, shown once at setup and required for restoring on another machine, allows migration and backup restore.
- The threat model and its limit are described in section 7.2.1.

## 19.4 Processing isolation

Uploaded IPAs, `.deb` packages and `.dylib` files are untrusted input.

Do not execute uploaded code or package scripts.

Use resource limits, timeouts and isolated working directories.

---

# 20. Database and Audit Logging

Use a persistent database.

The schema should support:

- Users.
- Roles.
- Sessions.
- Certificates.
- Provisioning profiles.
- Credential assignments.
- Uploaded IPAs.
- IPA metadata.
- Tweak packages.
- Injection configurations.
- Signing jobs.
- Signing results.
- Anisette identities.
- Anisette providers.
- Apple authentication sessions.
- Audit events.
- System settings.

## Audit logging

Record important events:

- User login.
- Failed login.
- Account changes.
- Certificate upload.
- Certificate deletion.
- Profile upload.
- Credential assignment.
- Credential revocation.
- Signing request.
- Signing completion.
- Signing failure.
- Tweak injection.
- IPA customization.
- Anisette provider changes.
- Administrative actions.

Never record raw passwords, private keys, authentication tokens or other sensitive secrets.

---

# 21. ZeeSigner Research and Feature Review

Use ZeeSigner as a reference for researching existing signing workflows and useful functionality.

Reference:

https://zeejb.com/zeesigner/

Research relevant features and documented improvements, but do not blindly copy implementation assumptions.

Investigate:

- Certificate handling.
- Provisioning profile management.
- Apple ID provisioning.
- Anisette support.
- Signing diagnostics.
- Server compatibility.
- IPA customization.
- Watch application handling.
- URL scheme removal.
- Batch signing.
- Tweak injection.
- Error recovery.
- Storage management.
- Performance improvements.

Also study existing tweak injection tools as prior art, with the same rules: Azule and cyan.

When researching version history:

1. Record the actual version number.
2. Record the publication or update date.
3. Identify what changed.
4. Separate confirmed features from proposed improvements.
5. Identify any conflicting version information.
6. Verify whether a feature is relevant to this project.

Do not claim a feature exists simply because it would be useful.

Do not assume ZeeSigner's architecture is suitable for Windows.

The goal is to learn from its features and improve on them.

---

# 22. Reliability and Performance

The platform should be designed for continuous operation.

Requirements:

- Backend survives browser disconnections.
- Signing jobs survive PWA closure.
- Proper job recovery after backend restart where safe.
- Database consistency.
- Persistent configuration.
- Configurable concurrency.
- Efficient large-file uploads, chunked and resumable (section 8.1).
- Efficient large-file downloads.
- Progress reporting.
- Error recovery.
- Storage cleanup.
- Service health monitoring.
- Useful diagnostics.

Avoid loading entire large IPA files into memory unnecessarily.

Use streaming uploads, downloads and archive processing where appropriate.

---

# 23. Backup and Recovery

Provide backup and restoration functionality.

Back up:

- Database.
- User configuration.
- Certificate metadata.
- Encrypted credential storage.
- Provisioning profiles.
- Anisette identity data where appropriate.
- Signing configuration.
- Important application settings.

Provide:

- Manual backup.
- Scheduled backup.
- Restore functionality.
- Backup verification.
- Configurable backup destination.

Never include secrets in an unencrypted backup.

Restoring on a different machine, including a Linux or Proxmox host, must work with the recovery key from section 19.3.1. Backup verification includes a test that the backup can be decrypted with that key.

---

# 24. Future Expansion

Keep the architecture ready for future additions.

Potential future features:

- Proxmox deployment.
- Linux deployment.
- Remote macOS signing worker.
- Additional signing providers.
- More Anisette providers.
- Additional tweak formats.
- Tweak repositories.
- Automatic compatibility databases.
- Signing templates.
- Scheduled jobs.
- API access.
- External integrations.
- More granular user permissions.

These are future possibilities, not mandatory first-release requirements.

---

# 25. Development and Research Rules

Before implementation, investigate the technical feasibility of the critical components.

Prioritize research into:

1. Windows-compatible IPA signing.
2. Windows-compatible Local Anisette.
3. Remote Anisette v3 integration.
4. Apple ID authentication and provisioning.
5. IPA nested code signing.
6. `.deb` extraction and tweak compatibility.
7. Mach-O `.dylib` injection.
8. iOS PWA upload and download limitations.
9. Multi-user credential isolation.
10. Future Linux/Proxmox compatibility.
11. HTTPS options for iOS devices and over-the-air installation.
12. Hooking frameworks that can be bundled with injected tweaks.

Clearly distinguish:

- Confirmed functionality.
- Tested functionality.
- Untested functionality.
- Theoretical compatibility.
- Known limitations.
- Proposed features.

Never invent offsets, endpoints, protocols, tool capabilities or successful test results.

Do not claim code has been compiled, tested or verified unless it actually has.

---

# 26. Implementation Phases

These phases are a proposed roadmap, not authorization to begin development.

### Phase 1 — Architecture and feasibility

- Finalize Windows hosting architecture.
- Select frontend and backend technologies.
- Validate Windows signing options.
- Investigate Local Anisette.
- Validate Remote Anisette v3.
- Define database and credential isolation.
- Define the encryption key provider and recovery key.
- Define the PWA architecture.
- Choose the supported HTTPS setups.

### Phase 2 — Core platform

- Backend.
- Database.
- User authentication.
- Administrator interface.
- PWA.
- File uploads, chunked and resumable.
- Storage management.

### Phase 3 — Credentials and signing

- Certificate management.
- Provisioning profile management.
- Credential assignments.
- Certificate revocation checks.
- IPA inspection, including FairPlay detection.
- Signing engine.
- Signature verification.
- Device installation.
- Signing history.

### Phase 4 — Apple ID and Anisette

- Apple ID authentication.
- Local Anisette provider.
- Remote Anisette v3 provider.
- Server synchronisation.
- Provider selection.
- Session isolation.
- Diagnostics.

### Phase 5 — Tweak injection

- `.deb` inspection.
- `.dylib` inspection.
- Architecture validation.
- Injection engine.
- Dependency handling.
- Bundled hooking runtime.
- Final re-signing.

### Phase 6 — Customization and advanced features

- IPA customization.
- Batch signing.
- Job management.
- Job notifications.
- Advanced diagnostics.
- Storage policies.

### Phase 7 — Hardening and future deployment

- Security review.
- Reliability testing.
- Backup and recovery.
- Performance improvements.
- Proxmox compatibility.

---

# 27. Progress Tracker

Maintain a checklist for all requirements.

Use these statuses:

- Not started.
- Researching.
- Designed.
- In development.
- Implemented.
- Tested.
- Verified.
- Blocked.
- Deferred.

Do not mark a feature as implemented simply because its UI exists.

Do not mark a feature as verified without actual testing.

For technically uncertain features, retain the relevant caveats in the specification.

The tracker is kept in `docs/PROGRESS.md`.

---

# 28. Instructions for Claude Code

You are responsible for maintaining this as the project's master specification.

## Current instruction: REQUIREMENTS GATHERING ONLY

**Do not begin implementation yet.**

The project owner is still developing the requirements and will provide additional ideas.

Until explicitly instructed otherwise:

- Do not create the application.
- Do not modify project files.
- Do not install dependencies.
- Do not generate implementation code.
- Do not commit changes.
- Do not prematurely finalize the technology stack.
- Do not remove existing requirements.

## When new requirements are provided

1. Understand the new requirement.
2. Add it to the correct section.
3. Preserve all previous requirements.
4. Identify architectural implications.
5. Identify technical limitations.
6. Identify conflicts with existing requirements.
7. Update the development roadmap if necessary.
8. Return the updated specification when requested.

## When asked to produce the full plan

Return the complete consolidated master specification, not just the newly added section.

Do not omit earlier requirements to shorten the document.

## When implementation is eventually authorized

Before writing code:

1. Inspect the existing repository.
2. Understand its current structure.
3. Check existing technologies and dependencies.
4. Identify reusable components.
5. Review the complete master specification.
6. Present the implementation approach and important technical limitations.

Only begin coding after explicit authorization.

**Accuracy is more important than speed. A working, tested implementation is more valuable than a large amount of incomplete code.**

---

# 29. GitHub Repository Creation and Project Identity

## Repository creation

Create a completely new GitHub repository for this project.

This is a new, independent project. Do not reuse, rename or modify any of the owner's existing repositories.

Before creating the repository:

1. Review the project specification.
2. Propose a suitable project name.
3. Check whether the proposed GitHub repository name is available.
4. Check for obvious naming conflicts with existing software.
5. Check whether the name has an appropriate project identity and is suitable for future expansion.
6. Present the recommended name and alternatives to the project owner.

The project owner must approve the final name before repository creation.

## Repository requirements

Once approved:

- Create a new GitHub repository under the owner's GitHub account.
- Use the approved project name.
- Keep the repository independent.
- Initialize a clean repository.
- Use a suitable `.gitignore`.
- Include an appropriate README describing the project vision and current development status.
- Include the master project specification.
- Include an initial project structure document if useful.
- Do not add unfinished application implementation.
- Do not upload certificates, provisioning profiles, private keys, Apple credentials, tokens or other secrets.
- Do not copy unrelated code from other repositories.
- Do not make the repository public without explicit approval.

## Git workflow

- Use Git for version control.
- Make meaningful commits.
- Do not commit secrets or generated user data.
- Keep the main branch stable.
- Use feature branches when implementation begins.
- Document major architectural decisions.

## Important authorization rule

Repository creation is a separate action from application implementation.

The owner may authorize repository creation before authorizing coding.

Creating the repository does NOT authorize implementation.

Until implementation is explicitly authorized, limit repository contents to approved planning and documentation files.

## Project naming

Consider names that communicate:

- iOS application signing.
- IPA management.
- Provisioning.
- Tweak injection.
- Self-hosted infrastructure.
- A platform that can grow beyond basic IPA signing.

Avoid names that are too restrictive, generic, difficult to spell or easily confused with existing products.

Present a shortlist with a recommendation and reasoning before creating the repository.

## 29.1 Approved project identity

Decided by the project owner on 2026-12-06.

- **Name:** Vesper. Chosen by the owner over the shortlist (Bundlesmith, Sealyard, Provyard, Ipawright).
- **Repository:** `Vesper`, private, under the owner's GitHub account.
- **Icon direction:** a purple-to-violet gradient feather on a white rounded-square tile. The owner-supplied reference is `docs/brand/vesper-icon-reference.jpg`.
- **Icon, final (2026-12-06):** the owner replaced the white tile with a dark one: a blue-to-magenta feather with vein detail on a black tile. Source: `docs/brand/vesper-icon-dark-reference.jpg` (owner-supplied, 976×1073 JPEG). Master: `docs/brand/vesper-icon-1024.png`, made by cropping inside the tile, padding to a square with black and painting the grey corners black (an opaque square; iOS applies its own corner mask). The tile in the source is about 816 px wide, so the 1024 master is a 1.26× upscale. All PWA icons and iOS launch images are rendered from the master by `web/scripts/render-icons.mjs`.

Known naming facts, recorded at approval time:

- "Vesper" is a widely used name on GitHub (about 3,500 repositories), including a discontinued iOS note-taking app of the same name. No active iOS signing product named Vesper was found.

- **Brand, vector (2026-12-06):** the owner supplied a vector brand pack (`docs/brand/supplied/`): the feather symbol with a navy `#103B89` → indigo `#422EAB` → violet `#BF3CEE` gradient on ink `#0B090A`, a rounded tile, horizontal logos and Plus Jakarta Sans as the wordmark typeface. The pack's wordmark reads "FEATHER"; the product name stays **Vesper**, so the Vesper logos in `docs/brand/` use the same artwork with the text VESPER. `docs/brand/vesper-icon.svg` (full-bleed square) is the master for every PWA icon and launch image; it replaces the raster master.

Icon work status:

- Done: vector masters; PWA icon sizes, `apple-touch-icon`, maskable icon, SVG and PNG favicons and launch images rendered from them by `web/scripts/render-icons.mjs`; the web app uses the brand colours, gradient and typeface (self-hosted, so it works offline).

---

# 30. Change Log

| Date | Change |
|---|---|
| 2026-12-06 | Name Vesper and icon direction approved (section 29.1). |
| 2026-12-06 | Final icon: dark tile instead of white, master derived from the owner's image (section 29.1). |
| 2026-12-06 | All 11 proposals in `docs/OPEN-QUESTIONS.md` accepted: HTTPS setups (2.3.1); key provider and portability (2.4, 19.3.1, 23); over-the-air installation (3.2, 9.5); resumable uploads and job notifications (3.2, 8.1, 16.2, 22); certificate revocation checks (5.2.1, 6.2, 7.3); threat model with server-held keys (7.2.1); FairPlay detection (8.2.1, 13.3); Windows signing candidates and the meaning of "verified" (9.2, 9.4); free Apple ID limits (10.2); Local Anisette routes (11.1); hooking runtime for tweaks (12.3.1, 21). Research list and roadmap updated (25, 26). |
| 2026-12-06 | Vector brand from the owner's feather pack, product name kept as Vesper (29.1). One port for HTTPS and HTTP, 1738 by default and changeable while running; data folder moved to `<repository>/data` (ADR 0001). |
| 2026-12-06 | Reverse proxy support: links, redirects and cookies follow the address and protocol the request used; `X-Forwarded-*` is believed only from `server.trustedProxies`; no redirect when the proxy already terminated HTTPS (README, "Behind a reverse proxy"). |
| 2026-12-07 | Device UDID capture through a one-time configuration profile (10.3). Apple sign-in confirmed on a real account; expired sessions renew once automatically; an Anisette identity stays on the server it was provisioned with (10, 11.2). Reverse proxy rules written into 2.3.1. |
