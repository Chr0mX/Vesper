import { useEffect, useMemo, useState } from 'react';
import { certificateKind, groupByKind, KIND_LABEL, profileKind } from '../lib/accountKind';
import { errorMessage, get, post, qs } from '../lib/api';
import { useAction, useApi } from '../lib/hooks';
import { navigate } from '../lib/router';
import type { Certificate, Ipa, PairCheck, Profile } from '../lib/types';
import { Async, Button, Check, Details, Empty, ErrorNote, Field, LinkButton, Messages, Note, Section, useToast } from '../components/ui';
import { certStatus, profileStatus } from './Credentials';
import { IpaUploader } from './Ipas';

const BUNDLE_ID_PATTERN = '[A-Za-z0-9\\-]+(\\.[A-Za-z0-9\\-]+)+';

function usableCert(c: Certificate) {
  return c.hasPrivateKey && !c.expired && c.revocation.status !== 'revoked';
}

/**
 * The short path to a signed app: choose the app and a certificate, press one button. Matches the
 * best profile for you and signs directly. For signing with an Apple ID instead, use that Apple ID's
 * own page, which creates a certificate and profile automatically, including with a free account.
 */
export function QuickSign() {
  const certs = useApi<Certificate[]>('/api/certificates');
  const profiles = useApi<Profile[]>('/api/profiles');
  const ipas = useApi<Ipa[]>('/api/ipas');
  const [ipaId, setIpaId] = useState<number | null>(null);
  const [dual, setDual] = useState(true);
  const run = useAction();
  const toast = useToast();

  const [certId, setCertId] = useState<number | null>(null);
  const [profileId, setProfileId] = useState<number | null>(null);
  const [extraProfiles, setExtraProfiles] = useState<number[]>([]);
  const [pair, setPair] = useState<PairCheck | null>(null);
  const [customBundleId, setCustomBundleId] = useState('');

  useEffect(() => {
    if (ipaId === null && ipas.data?.length) setIpaId(ipas.data[0].id);
  }, [ipas.data, ipaId]);

  const ipa = ipas.data?.find((i) => i.id === ipaId);
  const targetBundle = customBundleId.trim() || ipa?.bundleId || '';
  useEffect(() => {
    setCustomBundleId('');
  }, [ipaId]);

  // Default certificate: the first usable one, then the best-matching profile.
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
    if (!certId || !profileId) {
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
  }, [certId, profileId, extraProfiles, targetBundle]);

  const go = () =>
    run.run(async () => {
      if (!ipa || !certId || !profileId) return;
      const changedId = customBundleId.trim() && customBundleId.trim() !== ipa.bundleId;
      const out = await post<{ jobIds: number[] }>('/api/jobs', {
        ipaIds: [ipa.id],
        certificateId: certId,
        profileIds: [profileId, ...extraProfiles],
        options: {
          dropUncoveredExtensions: true,
          hashMode: dual ? 'dual' : 'auto',
          ...(changedId ? { customize: { bundleId: customBundleId.trim(), updateNestedIds: true } } : {}),
        },
      });
      toast('Signing started');
      navigate(`/jobs/${out.jobIds[0]}`);
    });

  const blocked = !ipa || !certId || !profileId || (pair?.problems.length ?? 0) > 0;

  return (
    <Section title="Quick sign" hint="Choose the app and a certificate, then press the button. Everything else is matched for you.">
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
          <strong>2. Certificate and profile</strong>
          <Async value={certs} empty={(l) => (l.length ? null : <Empty title="No certificate available" action={<LinkButton to="/certificates">Certificates</LinkButton>}>Upload one, sign in with an Apple ID to create one there, or import one from GitHub or a .zip bundle.</Empty>)}>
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
        </div>
        <label className="check-row">
          <input type="checkbox" checked={dual} onChange={(e) => setDual(e.target.checked)} />
          <span>Wide-compatibility signature (SHA-1 and SHA-256). Turn this off to sign with SHA-256 only.</span>
        </label>
        <ErrorNote error={run.error} />
        <div className="form-actions">
          <Button variant="primary" pending={run.pending} disabled={blocked} onClick={go}>
            Sign and get install link
          </Button>
        </div>
      </div>
    </Section>
  );
}
