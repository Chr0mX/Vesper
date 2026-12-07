import { useEffect, useState, type FormEvent } from 'react';
import { del, errorMessage, get, post, put } from '../lib/api';
import { date, dateTime, relative } from '../lib/format';
import { useAction, useApi, useDocumentTitle } from '../lib/hooks';
import { Link, navigate, useParams } from '../lib/router';
import type { AnisetteUserStatus, AppleAccount, AppleAppId, AppleCertificate, AppleDevice, AppleLoginResult, AppleTeam } from '../lib/types';
import { Icon } from '../components/Icon';
import {
  Async,
  Badge,
  Button,
  Check,
  Empty,
  ErrorNote,
  Field,
  KV,
  Note,
  PageHeader,
  Section,
  useConfirm,
  useToast,
  type Tone,
} from '../components/ui';

const UDID_PATTERN = '[0-9A-Fa-f]{40}|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{16}';

interface UdidStart {
  token: string;
  profileUrl: string;
  expiresAt: number;
}
interface UdidState {
  received: boolean;
  udid: string | null;
  product: string | null;
  version: string | null;
  expired: boolean;
}

/** Asks the iPhone for its UDID through a one-time configuration profile and hands the answer back. */
function UdidCapture({ onReceived }: { onReceived: (udid: string, product: string | null) => void }) {
  const [req, setReq] = useState<UdidStart | null>(null);
  const [status, setStatus] = useState<'waiting' | 'expired' | 'failed'>('waiting');
  const act = useAction();
  const toast = useToast();

  useEffect(() => {
    if (!req) return;
    let stopped = false;
    const tick = async () => {
      try {
        const s = await get<UdidState>(`/api/udid/${req.token}`);
        if (stopped) return;
        if (s.received && s.udid) {
          stopped = true;
          onReceived(s.udid, s.product);
          setReq(null);
        } else if (s.expired || Date.now() > req.expiresAt) {
          stopped = true;
          setStatus('expired');
        }
      } catch {
        if (!stopped) setStatus('failed');
      }
    };
    const timer = window.setInterval(() => void tick(), 2000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [req, onReceived]);

  const begin = () =>
    act.run(async () => {
      setStatus('waiting');
      setReq(await post<UdidStart>('/api/udid'));
    });

  if (!req) {
    return (
      <div className="form-actions">
        <Button type="button" onClick={begin} pending={act.pending}>
          <Icon name="phone" size={16} /> Get UDID from an iPhone
        </Button>
        <ErrorNote error={act.error} />
        {status === 'expired' ? <Note tone="warn">That request expired. Start a new one.</Note> : null}
      </div>
    );
  }
  return (
    <Note title="Install the profile on the iPhone">
      <ol>
        <li>
          Open this link in <strong>Safari</strong> on the iPhone: <code>{req.profileUrl}</code>
        </li>
        <li>Allow the download, then open Settings and choose Profile Downloaded, then Install.</li>
        <li>This page fills in the UDID by itself. The profile only reports the UDID, model and iOS version and leaves nothing behind that you need to keep.</li>
      </ol>
      <div className="form-actions">
        <Button
          type="button"
          onClick={() => {
            void navigator.clipboard.writeText(req.profileUrl).then(() => toast('Link copied'), () => toast('Copy failed', 'danger'));
          }}
        >
          <Icon name="copy" size={16} /> Copy link
        </Button>
        <Button type="button" variant="ghost" onClick={() => setReq(null)}>
          Cancel
        </Button>
      </div>
      {status === 'expired' ? <p>This request expired. Cancel and start a new one.</p> : status === 'failed' ? <p>Lost contact with the server; still trying.</p> : <p>Waiting for the iPhone…</p>}
    </Note>
  );
}

function accountTone(status: string): Tone {
  return status === 'active' ? 'ok' : status === 'expired' ? 'warn' : status === 'error' ? 'danger' : 'neutral';
}

function SignInForm({ onDone }: { onDone: (a: AppleAccount) => void }) {
  const [appleId, setAppleId] = useState('');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);
  const [pending, setPendingLogin] = useState<Extract<AppleLoginResult, { state: 'needs-code' }> | null>(null);
  const [code, setCode] = useState('');
  const [phoneId, setPhoneId] = useState<number | null>(null);
  const act = useAction();
  const toast = useToast();

  const finish = (r: AppleLoginResult) => {
    if (r.state === 'authenticated') {
      setPendingLogin(null);
      setPassword('');
      setCode('');
      toast(`Signed in as ${r.account.appleId}`);
      onDone(r.account);
    } else {
      setPendingLogin(r);
      setPhoneId(r.phoneId);
    }
  };

  if (pending) {
    return (
      <form
        className="form"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void act.run(async () => finish(await post<AppleLoginResult>(`/api/apple/login/${pending.loginId}/code`, { code: code.trim() })));
        }}
      >
        <Note tone="info" title="Two-factor authentication">
          {pending.method === 'trusted-device' ? 'Apple sent a code to your trusted devices. Allow the sign-in there and enter the code.' : 'Apple sent a code by text message.'}
        </Note>
        {pending.method === 'sms' && pending.phones.length > 1 ? (
          <Field label="Phone number">
            {(p) => (
              <select className="input" {...p} value={phoneId ?? ''} onChange={(e) => setPhoneId(Number(e.target.value))}>
                {pending.phones.map((ph) => (
                  <option key={ph.id} value={ph.id}>
                    {ph.number}
                  </option>
                ))}
              </select>
            )}
          </Field>
        ) : null}
        <Field label="Verification code">
          {(p) => <input className="input" {...p} inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />}
        </Field>
        <span className="faint">The sign-in expires {relative(pending.expiresAt)}.</span>
        <ErrorNote error={act.error} />
        <div className="form-actions">
          <Button onClick={() => setPendingLogin(null)}>Cancel</Button>
          <Button
            pending={act.pending}
            onClick={() =>
              act.run(async () => {
                await post(`/api/apple/login/${pending.loginId}/resend`, { phoneId: pending.method === 'sms' ? phoneId : null });
                toast('A new code was requested');
              })
            }
          >
            Send a new code
          </Button>
          <Button type="submit" variant="primary" pending={act.pending} disabled={code.length !== 6}>
            Verify
          </Button>
        </div>
      </form>
    );
  }

  return (
    <form
      className="form"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        void act.run(async () => finish(await post<AppleLoginResult>('/api/apple/login', { appleId: appleId.trim(), password, remember })));
      }}
    >
      <div className="fields-2">
        <Field label="Apple ID">
          {(p) => <input className="input" {...p} type="email" autoComplete="username" autoCapitalize="off" spellCheck={false} required value={appleId} onChange={(e) => setAppleId(e.target.value)} />}
        </Field>
        <Field label="Password">{(p) => <input className="input" {...p} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />}</Field>
      </div>
      <Check
        checked={remember}
        onChange={setRemember}
        label="Remember the password on the server"
        help="Lets Vesper renew the session without asking you. The password is stored encrypted; leave this off to enter it again when the session ends."
      />
      <Note tone="info">The password goes to this Vesper server, which signs in to Apple for you. Use an Apple ID you are comfortable using for signing.</Note>
      <ErrorNote error={act.error} />
      <div className="form-actions">
        <Button type="submit" variant="primary" pending={act.pending} disabled={!appleId || !password}>
          Sign in
        </Button>
      </div>
    </form>
  );
}

function AnisettePanel() {
  const st = useApi<AnisetteUserStatus>('/api/apple/anisette');
  const confirm = useConfirm();
  const toast = useToast();
  return (
    <Section title="Anisette" hint="Apple requires device identification data (Anisette) with every sign-in. Each Vesper user has their own identity.">
      <Async value={st}>
        {(s) => (
          <div className="panel panel-body">
            <div className="row-wrap">
              <Badge tone={s.healthyServers > 0 ? 'ok' : 'danger'}>{s.healthyServers > 0 ? `${s.healthyServers} healthy server${s.healthyServers === 1 ? '' : 's'}` : 'No healthy server'}</Badge>
              <Badge tone={s.identity.provisioned ? 'ok' : 'neutral'}>{s.identity.provisioned ? 'Identity provisioned' : 'Identity not provisioned yet'}</Badge>
            </div>
            {s.healthyServers === 0 ? <Note tone="warn">Apple sign-in needs a working Anisette server. An administrator can add or enable one.</Note> : null}
            <KV
              items={[
                ['Mode', s.mode],
                ['Server in use', s.selectedServer ? `${s.selectedServer.name} (${s.selectedServer.health})` : 'none'],
                ['Provisioned with', s.identity.provisionedWith],
                ['Identity created', dateTime(s.identity.createdAt)],
                ['Last used', relative(s.identity.lastUsedAt)],
                ['Last error', s.lastError],
              ]}
            />
            {!s.local.supported ? <p className="faint">{s.local.detail}</p> : null}
            {s.identity.exists ? (
              <div className="actions">
                <Button
                  variant="ghost-danger"
                  onClick={async () => {
                    if (!(await confirm({ title: 'Reset your Anisette identity?', body: 'A new identity is created at the next Apple sign-in. Apple may treat it as a new device and ask for two-factor verification again.', confirm: 'Reset', danger: true }))) return;
                    try {
                      await del('/api/apple/anisette/identity');
                      toast('Identity reset');
                      st.reload();
                    } catch (e) {
                      toast(errorMessage(e), 'danger');
                    }
                  }}
                >
                  Reset identity
                </Button>
              </div>
            ) : null}
          </div>
        )}
      </Async>
    </Section>
  );
}

export function ApplePage() {
  useDocumentTitle('Apple ID');
  const accounts = useApi<AppleAccount[]>('/api/apple/accounts');
  const [adding, setAdding] = useState(false);
  return (
    <>
      <PageHeader title="Apple ID" subtitle="Sign in with an Apple ID to create certificates and profiles automatically, including with a free account." />
      <Section title="Accounts" actions={!adding ? <Button size="sm" icon="plus" onClick={() => setAdding(true)}>Add Apple ID</Button> : null}>
        {adding ? (
          <div className="panel panel-body">
            <SignInForm
              onDone={(a) => {
                setAdding(false);
                accounts.reload();
                navigate(`/apple/${a.id}`);
              }}
            />
          </div>
        ) : null}
        <Async value={accounts} empty={(l) => (l.length || adding ? null : <Empty title="No Apple ID" action={<Button variant="primary" onClick={() => setAdding(true)}>Sign in with an Apple ID</Button>} />)}>
          {(list) => (
            <ul className="list">
              {list.map((a) => (
                <li key={a.id}>
                  <Link to={`/apple/${a.id}`} className="row">
                    <div className="row-main">
                      <span className="row-title">{a.appleId}</span>
                      <span className="row-sub">{a.teamName ? `${a.teamName} (${a.teamType})` : 'No team chosen'}{a.lastError ? ` · ${a.lastError}` : ''}</span>
                    </div>
                    <div className="row-side">
                      <Badge tone={accountTone(a.status)}>{a.status}</Badge>
                      <span className="chev">
                        <Icon name="chevron" size={16} />
                      </span>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Async>
      </Section>
      <AnisettePanel />
    </>
  );
}

export function AppleAccountPage() {
  const { id } = useParams();
  const accounts = useApi<AppleAccount[]>('/api/apple/accounts');
  const account = accounts.data?.find((a) => String(a.id) === id);
  const active = account?.status === 'active';
  const teams = useApi<AppleTeam[]>(active ? `/api/apple/accounts/${id}/teams` : null);
  const devices = useApi<AppleDevice[]>(active && account?.teamId ? `/api/apple/accounts/${id}/devices` : null);
  const appIds = useApi<AppleAppId[]>(active && account?.teamId ? `/api/apple/accounts/${id}/app-ids` : null);
  const appleCerts = useApi<AppleCertificate[]>(active && account?.teamId ? `/api/apple/accounts/${id}/certificates` : null);
  const [deviceName, setDeviceName] = useState('');
  const [udid, setUdid] = useState('');
  const [forgetDevice, setForgetDevice] = useState(false);
  const act = useAction();
  const confirm = useConfirm();
  const toast = useToast();
  const [reauth, setReauth] = useState(false);
  useDocumentTitle(account?.appleId ?? 'Apple ID');

  return (
    <>
      <PageHeader back={{ to: '/apple', label: 'Apple ID' }} title={account?.appleId ?? 'Apple ID'} subtitle={account?.teamName ? `${account.teamName} · ${account.teamType}` : undefined} />
      <Async value={accounts}>
        {() =>
          !account ? (
            <Empty title="This Apple ID is not signed in here" />
          ) : (
            <>
              <div className="panel panel-body">
                <div className="row-wrap">
                  <Badge tone={accountTone(account.status)}>{account.status}</Badge>
                  {account.passwordStored ? <Badge tone="info">Password remembered</Badge> : null}
                </div>
                {account.status !== 'active' ? (
                  <Note tone="warn" title="Session ended">
                    Sign in again to continue using this Apple ID.
                    <span>
                      <Button size="sm" variant="primary" onClick={() => setReauth(true)}>
                        Sign in again
                      </Button>
                    </span>
                  </Note>
                ) : null}
                {reauth ? (
                  <SignInForm
                    onDone={() => {
                      setReauth(false);
                      accounts.reload();
                    }}
                  />
                ) : null}
                {account.lastError ? <Note tone="danger">{account.lastError}</Note> : null}
                {account.limits ? (
                  <Note tone="info" title="Free Apple ID">
                    Signed apps last about {account.limits.certificateDays} days. Reported limits: {account.limits.newAppIdsPer7Days} new App IDs per 7 days and {account.limits.activeApps} active apps. {account.limits.confirmed ? '' : account.limits.note}
                  </Note>
                ) : null}
                <KV
                  items={[
                    ['Team', account.teamName ? `${account.teamName} (${account.teamId})` : 'not chosen'],
                    ['Session valid until', dateTime(account.tokenExpiresAt)],
                    ['Added', dateTime(account.createdAt)],
                  ]}
                />
                <Check
                  checked={forgetDevice}
                  onChange={setForgetDevice}
                  label="Also forget this server's device identity"
                  help="Apple remembers this server as a trusted device, so signing in again may skip the verification code. Turning this on makes Apple ask for a code next time. It applies to all your Apple IDs on this server."
                />
                <div className="actions">
                  <Button
                    onClick={async () => {
                      try {
                        await post(`/api/apple/accounts/${account.id}/sign-out`, { forgetDevice });
                        toast('Signed out');
                        accounts.reload();
                      } catch (e) {
                        toast(errorMessage(e), 'danger');
                      }
                    }}
                  >
                    Sign out
                  </Button>
                  <Button
                    variant="ghost-danger"
                    icon="trash"
                    onClick={async () => {
                      if (!(await confirm({ title: `Remove ${account.appleId}?`, body: 'The session and any remembered password are deleted from the server. Certificates and profiles it created stay.', confirm: 'Remove', danger: true }))) return;
                      try {
                        await del(`/api/apple/accounts/${account.id}${forgetDevice ? '?forgetDevice=1' : ''}`);
                        navigate('/apple', { replace: true });
                      } catch (e) {
                        toast(errorMessage(e), 'danger');
                      }
                    }}
                  >
                    Remove
                  </Button>
                </div>
              </div>

              {active ? (
                <Section title="Team">
                  <Async value={teams} empty={(l) => (l.length ? null : <Empty title="This Apple ID belongs to no developer team" />)}>
                    {(list) => (
                      <ul className="list">
                        {list.map((t) => (
                          <li key={t.id} className="row">
                            <div className="row-main">
                              <span className="row-title">{t.name}</span>
                              <span className="row-sub">
                                {t.id} · {t.type}
                              </span>
                            </div>
                            <div className="row-side">
                              {account.teamId === t.id ? (
                                <Badge tone="accent">In use</Badge>
                              ) : (
                                <Button
                                  size="sm"
                                  pending={act.pending}
                                  onClick={() =>
                                    act.run(async () => {
                                      await put(`/api/apple/accounts/${account.id}/team`, { teamId: t.id });
                                      accounts.reload();
                                    })
                                  }
                                >
                                  Use this team
                                </Button>
                              )}
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </Async>
                </Section>
              ) : null}

              {active && account.teamId ? (
                <>
                  <Section title="Devices" hint="Devices registered with the team. A development profile only installs on these.">
                    <div className="panel panel-body form">
                      <UdidCapture
                        onReceived={(u, product) => {
                          setUdid(u);
                          if (!deviceName.trim() && product) setDeviceName(product);
                          toast('UDID received from the iPhone');
                        }}
                      />
                    </div>
                    <form
                      className="panel panel-body form"
                      onSubmit={(e: FormEvent) => {
                        e.preventDefault();
                        void act.run(async () => {
                          await post(`/api/apple/accounts/${account.id}/devices`, { name: deviceName.trim() || undefined, udid: udid.trim() });
                          setUdid('');
                          setDeviceName('');
                          toast('Device registered');
                          devices.reload();
                        });
                      }}
                    >
                      <div className="fields-2">
                        <Field label="Device name">{(p) => <input className="input" {...p} maxLength={50} placeholder="iPhone" value={deviceName} onChange={(e) => setDeviceName(e.target.value)} />}</Field>
                        <Field label="UDID" help="Finder or Apple Configurator shows it for a connected device.">
                          {(p) => <input className="input" {...p} required pattern={UDID_PATTERN} autoCapitalize="characters" spellCheck={false} value={udid} onChange={(e) => setUdid(e.target.value)} />}
                        </Field>
                      </div>
                      <div className="form-actions">
                        <Button type="submit" pending={act.pending} disabled={!udid}>
                          Register device
                        </Button>
                      </div>
                    </form>
                    <Async value={devices} empty={(l) => (l.length ? null : <Empty title="No devices registered" />)}>
                      {(list) => (
                        <ul className="list">
                          {list.map((d) => (
                            <li key={d.id} className="row">
                              <div className="row-main">
                                <span className="row-title">{d.name}</span>
                                <span className="row-sub">
                                  <code>{d.udid}</code> · {d.deviceClass}
                                </span>
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </Async>
                  </Section>
                  <Section title="App IDs">
                    <Async value={appIds} empty={(l) => (l.length ? null : <Empty title="No App IDs" />)}>
                      {(list) => (
                        <ul className="list">
                          {list.map((a) => (
                            <li key={a.id} className="row">
                              <div className="row-main">
                                <span className="row-title">{a.name}</span>
                                <span className="row-sub">
                                  {a.bundleId}
                                  {a.expirationDate ? ` · expires ${date(a.expirationDate)}` : ''}
                                </span>
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </Async>
                  </Section>
                  <Section title="Development certificates at Apple" hint="Certificates the team has. The ones Vesper made are named after this server.">
                    <Async value={appleCerts} empty={(l) => (l.length ? null : <Empty title="No certificates" />)}>
                      {(list) => (
                        <ul className="list">
                          {list.map((c) => (
                            <li key={c.id ?? c.serialNumber} className="row">
                              <div className="row-main">
                                <span className="row-title">{c.name ?? 'Certificate'}</span>
                                <span className="row-sub">
                                  {c.machineName ?? 'unknown machine'} · serial {c.serialNumber ?? '?'}
                                </span>
                              </div>
                              <div className="row-side">
                                {c.id ? (
                                  <Button
                                    size="sm"
                                    variant="ghost-danger"
                                    onClick={async () => {
                                      if (!(await confirm({ title: 'Revoke this certificate at Apple?', body: 'Apps signed with it stop launching on every device.', confirm: 'Revoke', danger: true }))) return;
                                      try {
                                        await del(`/api/apple/accounts/${account.id}/certificates/${c.id}`);
                                        toast('Certificate revoked');
                                        appleCerts.reload();
                                      } catch (e) {
                                        toast(errorMessage(e), 'danger');
                                      }
                                    }}
                                  >
                                    Revoke
                                  </Button>
                                ) : null}
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </Async>
                  </Section>
                </>
              ) : null}
              <ErrorNote error={act.error} />
            </>
          )
        }
      </Async>
    </>
  );
}
