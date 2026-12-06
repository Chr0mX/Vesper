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

Future deployment should support a Linux VM or Docker Compose environment on Proxmox.

Do not build the first version around Proxmox requirements.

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
- Upload progress.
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

## 7.3 Assignment management

Provide:

- Assign credentials to users.
- Remove assignments.
- Assign one credential to multiple users.
- Set credential usage permissions.
- View assignment history.
- Revoke access.
- Detect expired credentials.
- Notify users of upcoming expiration.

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
14. User receives a download link.

## 9.2 Signing environment

Windows is the primary backend environment.

Apple's native `codesign` tooling is macOS-specific. Do not assume that Windows automatically provides an equivalent signing environment.

Research and validate a compatible Windows signing implementation.

If a native macOS signing worker is eventually necessary, support adding one without redesigning the web platform.

Keep the signing engine behind a modular interface.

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
- Efficient large-file uploads.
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
- Define the PWA architecture.

### Phase 2 — Core platform

- Backend.
- Database.
- User authentication.
- Administrator interface.
- PWA.
- File uploads.
- Storage management.

### Phase 3 — Credentials and signing

- Certificate management.
- Provisioning profile management.
- Credential assignments.
- IPA inspection.
- Signing engine.
- Signature verification.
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
- Final re-signing.

### Phase 6 — Customization and advanced features

- IPA customization.
- Batch signing.
- Job management.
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

Known naming facts, recorded at approval time:

- "Vesper" is a widely used name on GitHub (about 3,500 repositories), including a discontinued iOS note-taking app of the same name. No active iOS signing product named Vesper was found.

Open icon work, required before Phase 2 PWA assets:

- The reference is a 610×705 JPEG screenshot with a dark border. It is not usable directly as an app icon.
- A clean square master is needed: at least 1024×1024, preferably vector (SVG), opaque background. iOS applies its own corner mask to home-screen icons, so the tile should not have rounded corners baked in.
- PWA icon sizes, the `apple-touch-icon` and the launch presentation are derived from that master.
