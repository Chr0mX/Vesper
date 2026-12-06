import { useEffect, useState, type ReactNode } from 'react';
import { onEvent, isOnline } from '../lib/events';
import { isActive, Link, useLocation } from '../lib/router';
import { useSession } from '../lib/session';
import type { Permission } from '../lib/types';
import { Icon, type IconName } from './Icon';

export interface NavItem {
  to: string;
  label: string;
  icon: IconName;
  /** Shown when the user has any of these permissions; none means everyone. */
  perms?: Permission[];
}

export const USER_NAV: NavItem[] = [
  { to: '/', label: 'Dashboard', icon: 'home' },
  { to: '/sign', label: 'Sign', icon: 'sign', perms: ['sign.personal', 'sign.assigned'] },
  { to: '/ipas', label: 'IPA library', icon: 'apps', perms: ['ipa.upload', 'sign.personal', 'sign.assigned'] },
  { to: '/tweaks', label: 'Tweaks', icon: 'tweak', perms: ['tweak.use', 'tweak.upload'] },
  { to: '/certificates', label: 'Certificates', icon: 'cert', perms: ['credentials.personal', 'sign.personal', 'sign.assigned'] },
  { to: '/profiles', label: 'Profiles', icon: 'profile', perms: ['credentials.personal', 'sign.personal', 'sign.assigned'] },
  { to: '/apple', label: 'Apple ID', icon: 'apple', perms: ['appleid.use'] },
  { to: '/jobs', label: 'Signing history', icon: 'history' },
  { to: '/downloads', label: 'Downloads', icon: 'download' },
  { to: '/notifications', label: 'Notifications', icon: 'bell' },
  { to: '/settings', label: 'Settings', icon: 'settings' },
];

export const ADMIN_NAV: NavItem[] = [
  { to: '/admin/users', label: 'Users and roles', icon: 'users', perms: ['admin.users', 'admin.roles'] },
  { to: '/admin/credentials', label: 'Shared credentials', icon: 'key', perms: ['admin.credentials'] },
  { to: '/admin/assignments', label: 'Assignments', icon: 'link', perms: ['admin.assignments'] },
  { to: '/admin/jobs', label: 'All signing jobs', icon: 'jobs', perms: ['admin.jobs'] },
  { to: '/admin/anisette', label: 'Anisette servers', icon: 'server', perms: ['admin.anisette'] },
  { to: '/admin/audit', label: 'Audit log', icon: 'audit', perms: ['admin.audit'] },
  { to: '/admin/storage', label: 'Storage', icon: 'storage', perms: ['admin.storage'] },
  { to: '/admin/settings', label: 'System settings', icon: 'settings', perms: ['admin.settings', 'admin.tweaks'] },
  { to: '/admin/backups', label: 'Backup and recovery', icon: 'backup', perms: ['admin.backup'] },
  { to: '/admin/diagnostics', label: 'Diagnostics', icon: 'pulse', perms: ['admin.diagnostics'] },
];

const TABS: NavItem[] = [
  { to: '/', label: 'Home', icon: 'home' },
  { to: '/sign', label: 'Sign', icon: 'sign', perms: ['sign.personal', 'sign.assigned'] },
  { to: '/ipas', label: 'Library', icon: 'apps', perms: ['ipa.upload', 'sign.personal', 'sign.assigned'] },
  { to: '/jobs', label: 'History', icon: 'history' },
  { to: '/more', label: 'More', icon: 'more' },
];

export function useNav() {
  const { can } = useSession();
  const visible = (n: NavItem) => !n.perms || can(...n.perms);
  return { user: USER_NAV.filter(visible), admin: ADMIN_NAV.filter(visible), tabs: TABS.filter(visible) };
}

function ConnectionBanner() {
  const [online, setOnline] = useState(isOnline());
  useEffect(() => onEvent('connection', (c) => setOnline(c.online)), []);
  if (online) return null;
  return (
    <div className="banner" role="status">
      <span className="spinner" aria-hidden />
      Reconnecting to the server. Signing continues on the server meanwhile.
    </div>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const { me, unread, signOut } = useSession();
  const { path } = useLocation();
  const nav = useNav();
  const tabActive = (to: string) => (to === '/more' ? ['/more', '/settings', '/notifications', '/downloads', '/tweaks', '/certificates', '/profiles', '/apple'].some((p) => isActive(path, p)) || path.startsWith('/admin') : isActive(path, to));

  return (
    <>
      <ConnectionBanner />
      <div className="shell">
        <nav className="sidebar" aria-label="Main">
          <Link to="/" className="brand">
            <img src="/icons/icon-192.png" alt="" width={32} height={32} />
            Vesper
          </Link>
          <div className="nav-group">
            {nav.user.map((n) => (
              <Link key={n.to} to={n.to} className="nav-link" aria-current={isActive(path, n.to) ? 'page' : undefined}>
                <Icon name={n.icon} size={18} />
                {n.label}
                {n.to === '/notifications' && unread > 0 ? (
                  <span className="badge accent count" aria-label={`${unread} unread`}>
                    {unread}
                  </span>
                ) : null}
              </Link>
            ))}
          </div>
          {nav.admin.length ? (
            <div className="nav-group">
              <h2>Administration</h2>
              {nav.admin.map((n) => (
                <Link key={n.to} to={n.to} className="nav-link" aria-current={isActive(path, n.to) ? 'page' : undefined}>
                  <Icon name={n.icon} size={18} />
                  {n.label}
                </Link>
              ))}
            </div>
          ) : null}
          <div className="sidebar-foot">
            <span>
              Signed in as <strong style={{ color: 'var(--text)' }}>{me?.user.username}</strong> ({me?.user.role})
            </span>
            <button type="button" className="btn ghost sm" style={{ alignSelf: 'flex-start', paddingLeft: 0 }} onClick={() => void signOut()}>
              <Icon name="logout" size={16} />
              Sign out
            </button>
          </div>
        </nav>
        <main className="main" id="main">
          <div className="main-inner">{children}</div>
        </main>
      </div>
      <nav className="tabbar" aria-label="Main">
        {nav.tabs.map((t) => (
          <Link key={t.to} to={t.to} aria-current={tabActive(t.to) ? 'page' : undefined}>
            <Icon name={t.icon} size={22} />
            {t.label}
            {t.to === '/more' && unread > 0 ? <span className="dot" aria-label={`${unread} unread notifications`} /> : null}
          </Link>
        ))}
      </nav>
    </>
  );
}
