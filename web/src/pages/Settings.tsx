import { useEffect, useState } from 'react';
import { del, errorMessage, get, post } from '../lib/api';
import { dateTime, relative } from '../lib/format';
import { useApi, useDocumentTitle } from '../lib/hooks';
import { disablePush, enablePush, isStandalone, pushState, type PushState } from '../lib/push';
import { Link, navigate } from '../lib/router';
import { useSession } from '../lib/session';
import type { NotificationItem, Session, TlsStatus } from '../lib/types';
import { Icon } from '../components/Icon';
import { useNav } from '../components/Shell';
import { Async, Badge, Button, Check, CopyButton, Empty, ErrorNote, KV, Note, PageHeader, Section, useToast } from '../components/ui';
import { PasswordChangeForm } from './Auth';

/** Whether to show the GitHub certificate importer on the Certificates page. Off by default: it fetches from a repository you name, not one Vesper vets, and most people import a .p12 directly or use an Apple ID instead. */
export const SHOW_GITHUB_IMPORT_KEY = 'vesper.settings.showGithubImport';
export function showGithubImport(): boolean {
  return localStorage.getItem(SHOW_GITHUB_IMPORT_KEY) === '1';
}

function AdvancedSection() {
  const [show, setShow] = useState(showGithubImport);
  return (
    <Section title="Advanced">
      <div className="panel panel-body form">
        <Check
          checked={show}
          onChange={(v) => {
            setShow(v);
            localStorage.setItem(SHOW_GITHUB_IMPORT_KEY, v ? '1' : '0');
          }}
          label="Show GitHub certificate import"
          help="Adds a section to Certificates for fetching a certificate and its profiles from a public GitHub repository you name. Off by default: Vesper does not vet the repository you point it at."
        />
      </div>
    </Section>
  );
}

const PUSH_TEXT: Record<PushState, string> = {
  unsupported: 'This browser does not support web notifications.',
  'needs-install': 'On iPhone and iPad, notifications work in the home-screen app: Share → Add to Home Screen, then open Vesper from there (iOS 16.4 or later).',
  'needs-https': 'Notifications need HTTPS with a certificate this device trusts.',
  denied: 'Notifications are blocked for Vesper. Allow them in the system settings for this app or site.',
  off: 'Get a notification when a signing job finishes or fails.',
  on: 'Notifications are on for this device.',
  'server-off': 'Notifications are not set up on the server.',
};

function PushSection() {
  const [state, setState] = useState<PushState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  useEffect(() => {
    pushState()
      .then(setState)
      .catch((e) => setError(errorMessage(e)));
  }, []);
  const run = async (fn: () => Promise<PushState>) => {
    setBusy(true);
    setError(null);
    try {
      setState(await fn());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Notifications on this device">
      <div className="panel panel-body">
        {state ? (
          <>
            <div className="row-wrap">
              <Badge tone={state === 'on' ? 'ok' : state === 'off' ? 'neutral' : 'warn'}>{state === 'on' ? 'On' : state === 'off' ? 'Off' : 'Unavailable'}</Badge>
            </div>
            <p className="muted">{PUSH_TEXT[state]}</p>
            <div className="actions">
              {state === 'off' ? (
                <Button variant="primary" icon="bell" pending={busy} onClick={() => void run(enablePush)}>
                  Turn on notifications
                </Button>
              ) : null}
              {state === 'on' ? (
                <>
                  <Button
                    pending={busy}
                    onClick={async () => {
                      try {
                        await post('/api/push/test');
                        toast('Test notification sent');
                      } catch (e) {
                        setError(errorMessage(e));
                      }
                    }}
                  >
                    Send a test
                  </Button>
                  <Button variant="ghost-danger" pending={busy} onClick={() => void run(disablePush)}>
                    Turn off
                  </Button>
                </>
              ) : null}
            </div>
          </>
        ) : error ? null : (
          <span className="faint">Checking…</span>
        )}
        <ErrorNote error={error} />
      </div>
    </Section>
  );
}

function TrustSection() {
  const tls = useApi<TlsStatus>('/api/tls');
  return (
    <Section title="This device and the server" hint="Install the server's certificate authority once per device so HTTPS, the home-screen app and app installation work.">
      <Async value={tls}>
        {(t) => (
          <div className="panel panel-body">
            <KV
              items={[
                ['HTTPS', t.enabled ? `on (${t.mode})` : 'off'],
                ['Server names', t.names.join(', ') || '—'],
                ['Certificate valid until', t.serverNotAfter ? dateTime(t.serverNotAfter) : '—'],
                ['CA fingerprint (SHA-256)', t.caFingerprint ? <code key="f">{t.caFingerprint}</code> : '—'],
              ]}
            />
            {t.mode === 'local-ca' ? (
              <div className="actions">
                <a className="btn secondary" href="/ca/vesper.mobileconfig">
                  <Icon name="shield" size={18} />
                  iPhone/iPad profile
                </a>
                <a className="btn secondary" href="/ca/vesper-ca.cer">
                  <Icon name="download" size={18} />
                  Certificate for computers
                </a>
                {t.caFingerprint ? <CopyButton text={t.caFingerprint} label="Copy fingerprint" /> : null}
              </div>
            ) : null}
            {t.note ? <p className="faint">{t.note}</p> : null}
            {!isStandalone() ? (
              <Note tone="info" title="Install Vesper as an app">
                In Safari on iPhone or iPad: Share → Add to Home Screen. The home-screen app opens full screen and can show notifications.
              </Note>
            ) : null}
          </div>
        )}
      </Async>
    </Section>
  );
}

function SessionsSection() {
  const sessions = useApi<Session[]>('/api/auth/sessions');
  const toast = useToast();
  return (
    <Section title="Signed-in devices">
      <Async value={sessions}>
        {(list) => (
          <ul className="list">
            {list.map((s) => (
              <li key={s.id} className="row">
                <div className="row-main">
                  <span className="row-title">{s.userAgent ? s.userAgent.replace(/\s*\(KHTML.*$/, '').slice(0, 80) : 'Unknown browser'}</span>
                  <span className="row-sub">
                    {s.ip ?? 'unknown address'} · last active {relative(s.lastSeenAt)} · expires {dateTime(s.expiresAt)}
                  </span>
                </div>
                <div className="row-side">
                  {s.current ? (
                    <Badge tone="accent">This device</Badge>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost-danger"
                      onClick={async () => {
                        try {
                          await del(`/api/auth/sessions/${s.id}`);
                          sessions.reload();
                        } catch (e) {
                          toast(errorMessage(e), 'danger');
                        }
                      }}
                    >
                      Sign out
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Async>
    </Section>
  );
}

export function SettingsPage() {
  useDocumentTitle('Settings');
  const { me, signOut } = useSession();
  const toast = useToast();
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    get<{ version: string }>('/api/health')
      .then((h) => setVersion(h.version))
      .catch(() => setVersion(null));
  }, []);
  if (!me) return null;
  return (
    <>
      <PageHeader title="Settings" actions={<Button icon="logout" onClick={() => void signOut()}>Sign out</Button>} />
      <Section title="Account">
        <div className="panel panel-body">
          <KV
            items={[
              ['Username', me.user.username],
              ['Role', me.user.role],
              ['Storage quota', me.user.storageQuotaMb ? `${me.user.storageQuotaMb} MB` : 'server default'],
              ['Concurrent jobs', me.user.maxConcurrentJobs ?? 'server default'],
              ['Vesper version', version ?? '—'],
            ]}
          />
          <details className="details">
            <summary>Permissions ({me.user.permissions.length})</summary>
            <div className="details-body chips">
              {me.user.permissions.map((p) => (
                <Badge key={p}>{p}</Badge>
              ))}
            </div>
          </details>
        </div>
      </Section>
      <Section title="Password" hint="Changing it signs out your other devices.">
        <div className="panel panel-body">
          <PasswordChangeForm username={me.user.username} onDone={() => toast('Password changed')} />
        </div>
      </Section>
      <PushSection />
      <TrustSection />
      <AdvancedSection />
      <SessionsSection />
    </>
  );
}

export function NotificationsPage() {
  useDocumentTitle('Notifications');
  const { setUnread } = useSession();
  const list = useApi<{ items: NotificationItem[]; unread: number }>('/api/notifications');
  const toast = useToast();
  const markAll = async () => {
    try {
      const r = await post<{ unread: number }>('/api/notifications/read', { ids: 'all' });
      setUnread(r.unread);
      list.reload();
    } catch (e) {
      toast(errorMessage(e), 'danger');
    }
  };
  const open = async (n: NotificationItem) => {
    if (!n.read) {
      const r = await post<{ unread: number }>('/api/notifications/read', { ids: [n.id] }).catch(() => null);
      if (r) setUnread(r.unread);
    }
    if (n.link) navigate(n.link);
    else list.reload();
  };
  return (
    <>
      <PageHeader title="Notifications" actions={list.data?.unread ? <Button onClick={() => void markAll()}>Mark all as read</Button> : null} />
      <Async value={list} empty={(d) => (d.items.length ? null : <Empty title="No notifications">Finished and failed jobs and expiring credentials show up here.</Empty>)}>
        {(d) => (
          <ul className="list">
            {d.items.map((n) => (
              <li key={n.id}>
                <button type="button" className="row" onClick={() => void open(n)}>
                  {!n.read ? <span className="dot" style={{ background: 'var(--accent)' }} aria-label="Unread" /> : null}
                  <div className="row-main">
                    <span className="row-title" style={{ fontWeight: n.read ? 'var(--w-medium)' : undefined }}>
                      {n.title}
                    </span>
                    <span className="row-sub">{n.body}</span>
                  </div>
                  <span className="row-side faint">{relative(n.ts)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Async>
    </>
  );
}

/** Phone navigation for everything the tab bar does not hold. */
export function MorePage() {
  useDocumentTitle('More');
  const nav = useNav();
  const { me, unread, signOut } = useSession();
  const tabTargets = new Set(nav.tabs.map((t) => t.to));
  const rest = nav.user.filter((n) => !tabTargets.has(n.to));
  return (
    <>
      <PageHeader title="More" subtitle={me ? `Signed in as ${me.user.username} (${me.user.role})` : undefined} />
      <ul className="list">
        {rest.map((n) => (
          <li key={n.to}>
            <Link to={n.to} className="row">
              <Icon name={n.icon} />
              <span className="row-main row-title">{n.label}</span>
              {n.to === '/notifications' && unread ? <Badge tone="accent">{unread}</Badge> : null}
              <span className="chev">
                <Icon name="chevron" size={16} />
              </span>
            </Link>
          </li>
        ))}
      </ul>
      {nav.admin.length ? (
        <Section title="Administration">
          <ul className="list">
            {nav.admin.map((n) => (
              <li key={n.to}>
                <Link to={n.to} className="row">
                  <Icon name={n.icon} />
                  <span className="row-main row-title">{n.label}</span>
                  <span className="chev">
                    <Icon name="chevron" size={16} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      <Button icon="logout" variant="secondary" block onClick={() => void signOut()}>
        Sign out
      </Button>
    </>
  );
}
