/** Every permission the server checks. Roles are editable sets of these (spec 4.1). */
export const PERMISSIONS = {
  'ipa.upload': 'Upload and manage own IPA files',
  'sign.personal': 'Sign with own certificates and profiles',
  'sign.assigned': 'Sign with certificates and profiles assigned by an administrator',
  'credentials.personal': 'Upload and manage own certificates and profiles',
  'tweak.use': 'Inject tweaks into IPAs',
  'tweak.upload': 'Upload own .deb and .dylib files',
  'customize.use': 'Customize IPAs (name, bundle ID, plist options)',
  'appleid.use': 'Sign in with an Apple ID and use Apple provisioning',
  'admin.users': 'Create, disable, delete users and reset passwords',
  'admin.roles': 'Edit roles and their permissions',
  'admin.credentials': 'Manage all certificates and profiles, including shared ones',
  'admin.assignments': 'Assign and revoke shared credentials',
  'admin.jobs': 'View and control every signing job',
  'admin.audit': 'View the audit log',
  'admin.storage': 'View storage usage and run cleanup',
  'admin.settings': 'Change system settings',
  'admin.anisette': 'Manage Anisette providers and servers',
  'admin.backup': 'Create, verify and download backups',
  'admin.tweaks': 'Manage shared tweaks and the hooking runtime',
  'admin.diagnostics': 'View system diagnostics',
} as const;

export type Permission = keyof typeof PERMISSIONS;
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];

export const BUILTIN_ROLES: { name: string; permissions: Permission[] }[] = [
  { name: 'Administrator', permissions: ALL_PERMISSIONS },
  {
    name: 'Standard',
    permissions: ['ipa.upload', 'sign.personal', 'sign.assigned', 'credentials.personal', 'tweak.use', 'tweak.upload', 'customize.use', 'appleid.use'],
  },
  { name: 'Restricted', permissions: ['ipa.upload', 'sign.assigned'] },
];

export function isPermission(p: unknown): p is Permission {
  return typeof p === 'string' && p in PERMISSIONS;
}
