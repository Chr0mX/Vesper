import { useEffect, useMemo, useState } from 'react';
import { certificateKind, groupByKind, KIND_LABEL, profileKind } from '../lib/accountKind';
import { errorMessage, get, post, qs } from '../lib/api';
import { useAction, useApi } from '../lib/hooks';
import { navigate } from '../lib/router';
import { useSession } from '../lib/session';
import type { AppleAccount, AppleDevice, Certificate, Ipa, PairCheck, Profile, ProvisionResult } from '../lib/types';
import { UdidCapture } from '../components/UdidCapture';
import { Async, Button, Check, Details, Empty, ErrorNote, Field, LinkButton, Messages, Note, Section, Segmented, useToast } from '../components/ui';
import { certStatus, profileStatus } from './Credentials';
import { IpaUploader } from './Ipas';

const LAST_KEY = 'vesper.quicksign.lastDevice';
const BUNDLE_ID_PATTERN = '[A-Za-z0-9\\-]+(\\.[A-Za-z0-9\\-]+)+';

function usableCert(c: Certificate) {
  return c.hasPrivateKey && !c.expired && c.revocation.status !== 'revoked';
}

/**
 * The short path to a signed app: choose the app and an identity, press one button. With a signed-in Apple ID
 * it creates the certificate, App ID and profile; with your own certificate and profile (uploaded, or imported
 * from GitHub or a .zip bundle) it matches the best profile for you and signs directly.
 */
export function QuickSign() {
  const { can } = useSession();
  const accounts = useApi<AppleAccount[]>('/api/apple/accounts');
  const certs = useApi<Certificate[]>('/api/certificates');
  const profiles = useApi<Profile[]>('/api/profiles');
  const ipas = useApi<Ipa[]>('/api/ipas');
  const [ipaId, setIpaId] = useState<number | null>(null);
  const usable = accounts.data?.filter((a) => a.status === 'active' && a.teamId) ?? [];
  const [identity, setIdentityState] = useState<'apple' | 'files'>('apple');
  const [identityChosen, setIdentityChosen] = useState(false);
  const setIdentity = (v: 'apple' | 'files') => {
    setIdentityChosen(true);
    setIdentityState(v);
  };
  // With a usable Apple ID the automatic path comes first; once certificates load with none usable, own files come first.
  useEffect(() => {
    if (identityChosen || !accounts.data || !certs.data) return;
    if (!usable.length && certs.data.some(usableCert)) setIdentityState('files');
  }, [accounts.data, certs.data, usable.length, identityChosen]);

  const [accountId, setAccountId] = useState<number | null>(null);
  const account = usable.find((a) => a.id === accountId);
  const devices = useApi<AppleDevice[]>(account ? `/api/apple/accounts/${account.id}/devices` : null);
  const [udid, setUdid] = useState('');
  const [step, setStep] = useState('');
  const [dual, setDual] = useState(true);
  const [dist, setDist] = useState<'adhoc' | 'development'>('adhoc');
  const run = useAction();
  const toast = useToast();

  const [certId, setCertId] = useState<number | null>(null);
  const [profileId, setProfileId] = useState<number | null>(null);
  const [extraProfiles, setExtraProfiles] = useState<number[]>([]);
  const [pair, setPair] = useState<PairCheck | null>(null);
  const [customBundleId, setCustomBundleId] = useState('');

  useEffect(() => {
    if (accountId === null && usable.length) setAccountId(usable[0].id);
  }, [usable.length, accountId]);
  // The choice is remembered in this browser only, so a different phone starts with no choice instead of someone else's iPhone.
  const storeKey = account ? `vesper.quicksign.device.${account.id}` : null;
  useEffect(() => {
    if (udid || !devices.data?.length || !storeKey) return;
    const saved = window.localStorage.getItem(storeKey);
    const lastRaw = window.localStorage.getItem(LAST_KEY);
    const last = lastRaw || null;
    if (saved && devices.data.some((d) => d.udid === saved)) setUdid(saved);
    else if (devices.data.length === 1) setUdid(devices.data[0].udid);
    else if (!devices.data.length && last) setUdid(last);
  }, [devices.data, udid, storeKey]);
  // A new Apple ID has no iPhones yet: offer the one this browser used last, which is registered when you press the button.
  useEffect(() => {
    if (udid || !account || !devices.data || devices.data.length) return;
    const last = window.localStorage.getItem(LAST_KEY);
    if (last) setUdid(last);
  }, [account, devices.data, udid]);
  const choose = (u: string) => {
    setUdid(u);
    if (u) window.localStorage.setItem(LAST_KEY, u);
    if (storeKey && u) window.localStorage.setItem(storeKey, u);
  };
  useEffect(() => {
    if (ipaId === null && ipas.data?.length) setIpaId(ipas.data[0].id);
  }, [ipas.data, ipaId]);

  const ipa = ipas.data?.find((i) => i.id === ipaId);
  const targetBundle = identity === 'files' ? customBundleId.trim() || ipa?.bundleId || '' : ipa?.bundleId ?? '';
  useEffect(() => {
    setCustomBundleId('');
  }, [ipaId]);

  // Own-certificate mode: default certificate, then the best-matching profile, mirroring the full Sign page.
  useEffect(() => {
    if (certId === null && certs.data) {
      const c = certs.data.find(usableCert);
      if (c) setCertId(c.id);
    }
  }, [certs.data, certId]);
  const matchingProfiles = useMemo(() => {
    const cert = certs.data?.find((c) => c.id === certId);
    const list = profiles.data ?? [];
    if (!cert) return list;
    return [...list].sort((a, b) => Number(b.certificateSha1s.includes(cert.sha1)) - Number(a.certificateSha1s.includes(cert.sha1)));
  }, [certs.data, profiles.data, certId]);
  useEffect(() => {
    if (!profiles.data || !certs.data) return;
    const cert = certs.data.find((c) => c.id === certId);
    if (!cert) return;
    const current = profiles.data.find((p) => p.id === profileId);
    if (current && current.certificateSha1s.includes(cert.sha1)) return;
    const covers = (p: Profile) => {
      const pat = p.bundlePattern ?? '';
      if (!targetBundle || !pat) return true;
      return pat === '*' || (pat.endsWith('*') ? targetBundle.startsWith(pat.slice(0, -1)) : pat === targetBundle);
    };
    const best = profiles.data.find((p) => !p.expired && p.certificateSha1s.includes(cert.sha1) && covers(p)) ?? profiles.data.find((p) => !p.expired && p.certificateSha1s.includes(cert.sha1));
    if (best) setProfileId(best.id);
  }, [certId, profiles.data, certs.data, targetBundle]);
  useEffect(() => {
    if (identity !== 'files' || !certId || !profileId) {
      setPair(null);
      return;
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      get<PairCheck>(`/api/credentials/check${qs({ certificateId: certId, profileIds: [profileId, ...extraProfiles].join(','), bundleId: targetBundle })}`, { signal: ctrl.signal })
        .then(setPair)
        .catch((e) => {
          if ((e as Error).name !== 'AbortError') setPair({ problems: [errorMessage(e)], warnings: [] });
        });
    }, 300);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [identity, certId, profileId, extraProfiles, targetBundle]);

  const noTeam = accounts.data?.filter((a) => a.status === 'active' && !a.teamId) ?? [];
  const paid = !!account && account.teamType !== null && account.teamType !== 'free';
  const showToggle = can('appleid.use') && can('credentials.personal');

  const go = () =>
    run.run(async () => {
      if (!ipa) return;
      const options = { dropUncoveredExtensions: true, hashMode: dual ? 'dual' : 'auto' } as const;
      if (identity === 'files') {
        if (!certId || !profileId) return;
        const changedId = customBundleId.trim() && customBundleId.trim() !== ipa.bundleId;
        setStep('Starting the signing job…');
        const out = await post<{ jobIds: number[] }>('/api/jobs', {
          ipaIds: [ipa.id],
          certificateId: certId,
          profileIds: [profileId, ...extraProfiles],
          options: {
            ...options,
            ...(changedId ? { customize: { bundleId: customBundleId.trim(), updateNestedIds: true } } : {}),
          },
        });
        toast('Signing started');
        navigate(`/jobs/${out.jobIds[0]}`);
        return;
      }
      if (!account) return;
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
          ...options,
          ...(udid ? { deviceUdid: udid } : {}),
          ...(changed ? { customize: { bundleId: r.bundleId, updateNestedIds: true } } : {}),
        },
      });
      toast('Signing started');
      navigate(`/jobs/${out.jobIds[0]}`);
    }).finally(() => setStep(''));

  const blocked = identity === 'files' ? !ipa || !certId || !profileId || (pair?.problems.length ?? 0) > 0 : !ipa || !account || !udid;

  return (
    <Section title="Quick sign" hint="Choose the app and an identity, then press the button. Everything else is set for you.">
      <div className="panel panel-body form">
        <div className="stack">
          <strong>1. The app</strong>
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
          ) : null}
          <IpaUploader
            onDone={(i) => {
              ipas.reload();
              setIpaId(i.id);
            }}
          />
        </div>
        <div className="stack">
          <strong>2. Signing identity</strong>
          {showToggle ? (
            <Segmented
              label="Signing identity source"
              value={identity}
              onChange={setIdentity}
              options={[
                { value: 'apple', label: 'Apple ID (automatic)' },
                { value: 'files', label: 'My own certificate' },
              ]}
            />
          ) : null}
          {identity === 'apple' ? (
            accounts.data && !usable.length ? (
              <Empty title="Sign in with an Apple ID first" action={<LinkButton to="/apple" variant="primary">Sign in with an Apple ID</LinkButton>}>
                Quick sign creates the certificate and profile for you, or switch to "My own certificate" above.
              </Empty>
            ) : (
              <>
                {noTeam.length ? (
                  <Note tone="warn" title="Some Apple IDs are not listed">
                    {noTeam.map((a) => a.appleId).join(', ')} {noTeam.length === 1 ? 'has' : 'have'} no developer team yet. Open Apple ID, sign in once at developer.apple.com/account with it, accept the agreement, then press Refresh in its Team section.
                  </Note>
                ) : null}
                <Field label="Apple ID">
                  {(p) => (
                    <select
                      className="input"
                      {...p}
                      value={accountId ?? ''}
                      onChange={(e) => {
                        setAccountId(Number(e.target.value));
                        setUdid('');
                      }}
                    >
                      {usable.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.appleId} {a.teamType === 'free' ? '(free)' : '(paid)'}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
                <strong>Your iPhone</strong>
                {devices.data?.length ? (
                  <Field label="iPhone" help="The iPhones registered with this Apple ID. The app can only be installed on the one you choose. Using another phone? Press the button below to add it, then it is selected.">
                    {(p) => (
                      <select className="input" {...p} value={udid} onChange={(e) => choose(e.target.value)}>
                        <option value="" disabled>
                          Choose your iPhone
                        </option>
                        {devices.data!.map((d) => (
                          <option key={d.id} value={d.udid}>
                            {d.name} — {d.udid.slice(0, 8)}…{d.udid.slice(-4)}
                          </option>
                        ))}
                      </select>
                    )}
                  </Field>
                ) : (
                  <Note tone="warn">No iPhone is registered with this Apple ID yet. {udid ? 'The one below is registered when you press the button.' : 'Add yours below.'}</Note>
                )}
                {udid ? (
                  <p className="faint">
                    Selected UDID: <code>{udid}</code>
                    {devices.data && !devices.data.some((d) => d.udid.toLowerCase() === udid.toLowerCase()) ? ' (not registered with this Apple ID yet; it is registered when you press the button)' : ''}
                  </p>
                ) : null}
                <UdidCapture
                  onReceived={(u) => {
                    choose(u);
                    toast('iPhone found. It is registered when you press the button.');
                  }}
                />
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
              </>
            )
          ) : (
            <Async value={certs} empty={(l) => (l.length ? null : <Empty title="No certificate available" action={<LinkButton to="/certificates">Certificates</LinkButton>}>Upload one, sign in with an Apple ID to create one, or import one from GitHub or a .zip bundle.</Empty>)}>
              {(list) => (
                <>
                  <Field label="Bundle ID" help="Must exactly match the profile's App ID unless the profile is a wildcard (ending in *). Leave it to use the app's own bundle ID.">
                    {(p) => <input className="input" {...p} maxLength={155} pattern={BUNDLE_ID_PATTERN} autoCapitalize="off" spellCheck={false} placeholder={ipa?.bundleId ?? ''} value={customBundleId} onChange={(e) => setCustomBundleId(e.target.value)} />}
                  </Field>
                  <Field label="Certificate">
                    {(p) => (
                      <select className="input" {...p} value={certId ?? ''} onChange={(e) => setCertId(Number(e.target.value))}>
                        {groupByKind(list, (c) => certificateKind(c, profiles.data ?? [])).map((g) => (
                          <optgroup key={g.kind} label={KIND_LABEL[g.kind]}>
                            {g.items.map((c) => (
                              <option key={c.id} value={c.id} disabled={!usableCert(c)}>
                                {c.name} — {certStatus(c).label}
                              </option>
                            ))}
                          </optgroup>
                        ))}
                      </select>
                    )}
                  </Field>
                  <Async value={profiles} empty={(l) => (l.length ? null : <Empty title="No profile available" action={<LinkButton to="/profiles">Profiles</LinkButton>} />)}>
                    {() => (
                      <>
                        <Field label="Profile for the app" help="Profiles made for the selected certificate are listed first. Grouped by paid or free, judged by how long the profile lasts.">
                          {(p) => (
                            <select className="input" {...p} value={profileId ?? ''} onChange={(e) => setProfileId(Number(e.target.value))}>
                              <option value="" disabled>
                                Choose a profile
                              </option>
                              {groupByKind(matchingProfiles, profileKind).map((g) => (
                                <optgroup key={g.kind} label={KIND_LABEL[g.kind]}>
                                  {g.items.map((pr) => (
                                    <option key={pr.id} value={pr.id} disabled={pr.expired}>
                                      {pr.name} — {pr.bundlePattern ?? '?'} ({profileStatus(pr).label})
                                    </option>
                                  ))}
                                </optgroup>
                              ))}
                            </select>
                          )}
                        </Field>
                        {matchingProfiles.length > 1 ? (
                          <Details summary={`Profiles for extensions (${extraProfiles.length} selected)`}>
                            <p className="faint">Extensions use the profile whose App ID matches their bundle ID. Without one, the app's profile is used.</p>
                            {matchingProfiles
                              .filter((pr) => pr.id !== profileId && !pr.expired)
                              .map((pr) => (
                                <Check key={pr.id} checked={extraProfiles.includes(pr.id)} onChange={(v) => setExtraProfiles((cur) => (v ? [...cur, pr.id] : cur.filter((x) => x !== pr.id)))} label={pr.name} help={pr.bundlePattern ?? undefined} />
                              ))}
                          </Details>
                        ) : null}
                      </>
                    )}
                  </Async>
                  {pair ? <Messages problems={pair.problems} warnings={pair.warnings} /> : null}
                  {pair && !pair.problems.length && !pair.warnings.length ? <Note tone="ok">The certificate and profile match{targetBundle ? ` and cover ${targetBundle}` : ''}.</Note> : null}
                </>
              )}
            </Async>
          )}
        </div>
        <label className="check-row">
          <input type="checkbox" checked={dual} onChange={(e) => setDual(e.target.checked)} />
          <span>Wide-compatibility signature (SHA-1 and SHA-256). Turn this off to sign with SHA-256 only.</span>
        </label>
        <ErrorNote error={run.error} />
        {step ? <Note>{step}</Note> : null}
        <div className="form-actions">
          <Button variant="primary" pending={run.pending} disabled={blocked} onClick={go}>
            Sign and get install link
          </Button>
        </div>
      </div>
    </Section>
  );
}
