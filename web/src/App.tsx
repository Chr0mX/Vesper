import { useEffect, type ReactNode } from 'react';
import { matchRoute, ParamsProvider, useLocation, type Route } from './lib/router';
import { useSession } from './lib/session';
import type { Permission } from './lib/types';
import { Shell } from './components/Shell';
import { Empty, Feedback, LinkButton, Loading } from './components/ui';
import { ForcedPasswordChange, LoginPage, SetupPage, Unreachable } from './pages/Auth';
import { DashboardPage } from './pages/Dashboard';
import { DownloadsPage, JobDetailPage, JobsPage } from './pages/Jobs';
import { IpaDetailPage, IpasPage } from './pages/Ipas';
import { SignPage } from './pages/Sign';
import { TweakDetailPage, TweaksPage } from './pages/Tweaks';
import { CertificateDetailPage, CertificatesPage, ProfileDetailPage, ProfilesPage, SharedCredentialsPage } from './pages/Credentials';
import { AppleAccountPage, ApplePage } from './pages/Apple';
import { MorePage, NotificationsPage, SettingsPage } from './pages/Settings';
import { UsersPage } from './pages/admin/Users';
import { AssignmentsPage } from './pages/admin/Assignments';
import { AnisetteAdminPage, AuditPage, BackupsPage, DiagnosticsPage, StoragePage, SystemSettingsPage } from './pages/admin/System';
import { useDocumentTitle } from './lib/hooks';

interface AppRoute extends Route {
  /** The page needs any one of these permissions. */
  perms?: Permission[];
}

const ROUTES: AppRoute[] = [
  { path: '/', render: () => <DashboardPage /> },
  { path: '/sign', render: () => <SignPage />, perms: ['sign.personal', 'sign.assigned'] },
  { path: '/ipas', render: () => <IpasPage /> },
  { path: '/ipas/:id', render: () => <IpaDetailPage /> },
  { path: '/tweaks', render: () => <TweaksPage />, perms: ['tweak.use', 'tweak.upload'] },
  { path: '/tweaks/:id', render: () => <TweakDetailPage />, perms: ['tweak.use', 'tweak.upload', 'admin.tweaks'] },
  { path: '/certificates', render: () => <CertificatesPage /> },
  { path: '/certificates/:id', render: () => <CertificateDetailPage /> },
  { path: '/profiles', render: () => <ProfilesPage /> },
  { path: '/profiles/:id', render: () => <ProfileDetailPage /> },
  { path: '/apple', render: () => <ApplePage />, perms: ['appleid.use'] },
  { path: '/apple/:id', render: () => <AppleAccountPage />, perms: ['appleid.use'] },
  { path: '/jobs', render: () => <JobsPage /> },
  { path: '/jobs/:id', render: () => <JobDetailPage /> },
  { path: '/downloads', render: () => <DownloadsPage /> },
  { path: '/notifications', render: () => <NotificationsPage /> },
  { path: '/settings', render: () => <SettingsPage /> },
  { path: '/more', render: () => <MorePage /> },
  { path: '/admin/users', render: () => <UsersPage />, perms: ['admin.users', 'admin.roles'] },
  { path: '/admin/credentials', render: () => <SharedCredentialsPage />, perms: ['admin.credentials'] },
  { path: '/admin/assignments', render: () => <AssignmentsPage />, perms: ['admin.assignments'] },
  { path: '/admin/jobs', render: () => <JobsPage admin />, perms: ['admin.jobs'] },
  { path: '/admin/anisette', render: () => <AnisetteAdminPage />, perms: ['admin.anisette'] },
  { path: '/admin/audit', render: () => <AuditPage />, perms: ['admin.audit'] },
  { path: '/admin/storage', render: () => <StoragePage />, perms: ['admin.storage'] },
  { path: '/admin/settings', render: () => <SystemSettingsPage />, perms: ['admin.settings', 'admin.tweaks'] },
  { path: '/admin/backups', render: () => <BackupsPage />, perms: ['admin.backup'] },
  { path: '/admin/diagnostics', render: () => <DiagnosticsPage />, perms: ['admin.diagnostics'] },
];

function NotFound({ title, body }: { title: string; body: string }) {
  useDocumentTitle(title);
  return (
    <div style={{ paddingTop: 'var(--s-8)' }}>
      <h1 className="visually-hidden">{title}</h1>
      <Empty title={title} action={<LinkButton to="/" variant="primary">Go to the dashboard</LinkButton>}>
        {body}
      </Empty>
    </div>
  );
}

function Pages() {
  const { path } = useLocation();
  const { can } = useSession();
  const hit = matchRoute(ROUTES, path);
  // Moves the focus to the new page's heading for screen readers, as a full page load would.
  useEffect(() => {
    const h = document.querySelector<HTMLElement>('main h1');
    if (h) {
      h.tabIndex = -1;
      h.focus({ preventScroll: true });
    }
    // Links such as /admin/settings#backup point at a section; it renders once its data loads.
    if (location.hash) {
      const id = decodeURIComponent(location.hash.slice(1));
      let tries = 0;
      const t = window.setInterval(() => {
        const el = document.getElementById(id);
        if (el || ++tries > 20) {
          window.clearInterval(t);
          el?.scrollIntoView({ block: 'start' });
        }
      }, 100);
      return () => window.clearInterval(t);
    }
  }, [path]);
  let page: ReactNode;
  if (!hit) page = <NotFound title="Page not found" body="This address does not exist in Vesper." />;
  else if ((hit.route as AppRoute).perms && !can(...(hit.route as AppRoute).perms!)) page = <NotFound title="Not available" body="Your role does not include this page. Ask an administrator if you need it." />;
  else page = <ParamsProvider value={hit.params}>{hit.route.render(hit.params)}</ParamsProvider>;
  return <Shell>{page}</Shell>;
}

export function App() {
  const { state, me, refresh } = useSession();
  let body: ReactNode;
  switch (state.status) {
    case 'loading':
      body = (
        <div className="auth">
          <Loading label="Starting Vesper" />
        </div>
      );
      break;
    case 'unreachable':
      body = <Unreachable message={state.message} onRetry={() => void refresh()} />;
      break;
    case 'setup':
      body = <SetupPage caAvailable={state.setup.tls.mode === 'local-ca'} />;
      break;
    case 'signed-out':
      body = <LoginPage reason={state.reason} />;
      break;
    case 'signed-in':
      body = me?.user.mustChangePassword ? <ForcedPasswordChange /> : <Pages />;
      break;
  }
  return <Feedback>{body}</Feedback>;
}
