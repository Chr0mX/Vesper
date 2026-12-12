import { useEffect, useState, type FormEvent } from 'react';
import { del, errorMessage, post, put } from '../lib/api';
import { date, dateTime, relative } from '../lib/format';
import { useAction, useApi, useDocumentTitle, type Loaded } from '../lib/hooks';
import { Link, navigate, useParams } from '../lib/router';
import type { AnisetteUserStatus, AppleAccount, AppleAppId, AppleCertificate, AppleDevice, AppleLoginResult, AppleTeam, Ipa, ProvisionResult } from '../lib/types';
import { Icon } from '../components/Icon';
import { UdidCapture, UDID_PATTERN } from '../components/UdidCapture';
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

/**
 * Signing with this Apple ID: creates a certificate, App ID and profile automatically (including with
 * a free account), then starts the job directly. For your own imported certificate and profile, use
 * the Sign page instead.
 */
function SignWithAppleId({ account, devicesApi }: { account: AppleAccount; devicesApi: Loaded<AppleDevice[]> }) {
  const devices = devicesApi.data ?? [];
  const ipas = useApi<Ipa[]>('/api/ipas');
  const [ipaId, setIpaId] = useState<number | null>(null);
  const [udid, setUdid] = useState('');
  const [dual, setDual] = useState(true);
  const [dist, setDist] = useState<'adhoc' | 'development'>('adhoc');
  const [step, setStep] = useState('');
  const run = useAction();
  const enroll = useAction();
  const toast = useToast();

  useEffect(() => {
    if (ipaId === null && ipas.data?.length) setIpaId(ipas.data[0].id);
  }, [ipas.data, ipaId]);
  useEffect(() => {
    if (!udid && devices.length === 1) setUdid(devices[0].udid);
  }, [devices, udid]);

  const registerFound = (foundUdid: string, product: string | null, modelName: string | null) =>
    enroll.run(async () => {
      const d = await post<AppleDevice>(`/api/apple/accounts/${account.id}/devices`, { name: modelName ?? product ?? undefined, udid: foundUdid });
      devicesApi.reload();
      setUdid(d.udid);
      toast('iPhone registered');
    });

  const ipa = ipas.data?.find((i) => i.id === ipaId);
  const paid = account.teamType !== null && account.teamType !== 'free';

  const go = () =>
    run.run(async () => {
      if (!ipa) return;
      setStep('Creating the certificate and profile at Apple…');
      const r = await post<ProvisionResult>(`/api/apple/accounts/${account.id}/provision`, {
        bundleId: ipa.bundleId,
        appName: ipa.appName || ipa.label,
        udid: udid || undefined,
        ipaId: ipa.id,
        distribution: paid ? dist : 'development',
      });
      setStep('Starting the signing job…');
      const changed = r.bundleId !== ipa.bundleId;
      const out = await post<{ jobIds: number[] }>('/api/jobs', {
        ipaIds: [ipa.id],
        certificateId: r.certificateId,
        profileIds: [r.profileId, ...r.extensionProfileIds],
        options: {
          dropUncoveredExtensions: true,
          hashMode: dual ? 'dual' : 'auto',
          ...(udid ? { deviceUdid: udid } : {}),
          ...(changed ? { customize: { bundleId: r.bundleId, updateNestedIds: true } } : {}),
        },
      });
      toast('Signing started');
      navigate(`/jobs/${out.jobIds[0]}`);
    }).finally(() => setStep(''));

  return (
    <Section title="Sign an app with this Apple ID" hint="Creates the certificate, App ID and profile automatically, then signs. For your own certificate and profile instead, use the Sign page.">
      <div className="panel panel-body form">
        {ipas.data?.length ? (
          <Field label="App">
            {(p) => (
              <select className="input" {...p} value={ipaId ?? ''} onChange={(e) => setIpaId(Number(e.target.value))}>
                {ipas.data!.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.label} {i.version}
                  </option>
                ))}
              </select>
            )}
          </Field>
        ) : (
          <Empty title="No app uploaded yet" action={<Link to="/ipas">IPA library</Link>} />
        )}
        {account.limits ? (
          <Note tone="info" title="Free Apple ID">
            Apps signed this way stop launching after about {account.limits.certificateDays} days and need re-signing. Reported limits: {account.limits.newAppIdsPer7Days} new App IDs per 7 days, {account.limits.activeApps} active apps. {account.limits.confirmed ? '' : 'These limits are community-reported and not confirmed.'}
          </Note>
        ) : null}
        {devices.length ? (
          <Field label="iPhone" help="The profile only installs on a device registered with the team before it is made.">
            {(p) => (
              <select className="input" {...p} value={udid} onChange={(e) => setUdid(e.target.value)}>
                <option value="">None selected</option>
                {devices.map((d) => (
                  <option key={d.id} value={d.udid}>
                    {d.name} — {d.udid.slice(0, 8)}…{d.udid.slice(-4)}
                  </option>
                ))}
              </select>
            )}
          </Field>
        ) : (
          <div className="panel panel-body form">
            <p className="muted">No iPhone is registered with this Apple ID yet — get it first, the rest of this form needs it.</p>
            <UdidCapture onReceived={registerFound} />
            <ErrorNote error={enroll.error} />
          </div>
        )}
        {paid ? (
          <Field label="Install type" help="Ad Hoc is Apple's own over-the-air method and lasts up to a year. It is new and untried against Apple. If it fails, switch to Development.">
            {(p) => (
              <select className="input" {...p} value={dist} onChange={(e) => setDist(e.target.value as typeof dist)}>
                <option value="adhoc">Ad Hoc (paid account, experimental)</option>
                <option value="development">Development</option>
              </select>
            )}
          </Field>
        ) : null}
        <label className="check-row">
          <input type="checkbox" checked={dual} onChange={(e) => setDual(e.target.checked)} />
          <span>Wide-compatibility signature (SHA-1 and SHA-256). Turn this off to sign with SHA-256 only.</span>
        </label>
        <ErrorNote error={run.error} />
        {step ? <Note>{step}</Note> : null}
        <div className="form-actions">
          <Button variant="primary" pending={run.pending} disabled={!ipa} onClick={go}>
            Sign and get install link
          </Button>
        </div>
      </div>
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
                  <Async
                    value={teams}
                    empty={(l) =>
                      l.length ? null : (
                        <Empty
                          title="This Apple ID has no developer team yet"
                          action={
                            <Button onClick={() => teams.reload()}>
                              Refresh
                            </Button>
                          }
                        >
                          A new free Apple ID gets its team after its owner signs in once at developer.apple.com/account and accepts the agreement. Do that, press Refresh, then choose the team with Use this team.
                        </Empty>
                      )
                    }
                  >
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
                  <SignWithAppleId account={account} devicesApi={devices} />
                  <Section title="Devices" hint="Devices registered with the team. A development profile only installs on these. The Sign section above already captures a device's UDID for you when none is registered yet.">
                    <div className="panel panel-body form">
                      <UdidCapture
                        onReceived={(u, product, modelName) =>
                          void act.run(async () => {
                            await post(`/api/apple/accounts/${account.id}/devices`, { name: modelName ?? product ?? undefined, udid: u });
                            setUdid('');
                            setDeviceName('');
                            toast('Device registered');
                            devices.reload();
                          })
                        }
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
                              <div className="row-side">
                                <Button
                                  variant="ghost-danger"
                                  icon="trash"
                                  aria-label={`Remove ${d.name}`}
                                  onClick={async () => {
                                    if (!(await confirm({ title: `Remove ${d.name}?`, body: 'The device is deleted from this Apple ID at Apple. Profiles made earlier keep listing it until you make new ones. Apple may refuse to delete a device on some accounts; the reason is shown if so.', confirm: 'Remove', danger: true }))) return;
                                    try {
                                      await del(`/api/apple/accounts/${account.id}/devices/${d.id}`);
                                      toast('Device removed');
                                      devices.reload();
                                    } catch (e) {
                                      toast(errorMessage(e), 'danger');
                                    }
                                  }}
                                />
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
