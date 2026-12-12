import { certificateKind, groupByKind, KIND_LABEL, profileKind } from '../lib/accountKind';
import { useEffect, useMemo, useState } from 'react';
import { errorMessage, get, post, qs } from '../lib/api';
import { bytes, date, daysUntil } from '../lib/format';
import { useAction, useApi, useDocumentTitle } from '../lib/hooks';
import { Link, navigate, useSearchParams } from '../lib/router';
import { useSession } from '../lib/session';
import type { Certificate, CustomizeOptions, InjectionConfig, Ipa, JobOptions, PairCheck, Profile, Tweak } from '../lib/types';
import { uploadFile } from '../lib/upload';
import {
  AppIcon,
  Async,
  Badge,
  Button,
  Check,
  Details,
  Empty,
  ErrorNote,
  Field,
  KV,
  LinkButton,
  Messages,
  Note,
  PageHeader,
  Section,
  useConfirm,
  useToast,
} from '../components/ui';
import { IpaUploader } from './Ipas';
import { QuickSign } from './QuickSign';
import { certStatus, profileStatus } from './Credentials';

const BUNDLE_ID_PATTERN = '[A-Za-z0-9\\-]+(\\.[A-Za-z0-9\\-]+)+';
const VERSION_PATTERN = '\\d+(\\.\\d+){0,2}';

function usableCert(c: Certificate) {
  return c.hasPrivateKey && !c.expired && c.revocation.status !== 'revoked';
}

/** Parses "Key = value" lines into plist values: true/false, numbers, or text. */
function parsePlistLines(text: string): { set: Record<string, string | number | boolean>; error: string | null } {
  const set: Record<string, string | number | boolean> = {};
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (!line) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) return { set, error: `Line ${i + 1}: write Key = value` };
    const key = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    set[key] = v === 'true' ? true : v === 'false' ? false : /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v.replace(/^"(.*)"$/, '$1');
  }
  return { set, error: null };
}

export function SignPage() {
  useDocumentTitle('Sign an app');
  const { can } = useSession();
  const params = useSearchParams();
  const confirm = useConfirm();
  const toast = useToast();

  const ipas = useApi<Ipa[]>('/api/ipas');
  const certs = useApi<Certificate[]>('/api/certificates');
  const profiles = useApi<Profile[]>('/api/profiles');
  const tweakList = useApi<{ tweaks: Tweak[]; defaultRuntimeId: number | null }>(can('tweak.use') ? '/api/tweaks' : null);
  const configs = useApi<InjectionConfig[]>(can('tweak.use') ? '/api/injection-configs' : null);

  const [ipaIds, setIpaIds] = useState<number[]>(() => (params.get('ipa') ? [Number(params.get('ipa'))] : []));
  const [showAll, setShowAll] = useState(false);
  const [certId, setCertId] = useState<number | null>(null);
  const [profileId, setProfileId] = useState<number | null>(null);
  const [extraProfiles, setExtraProfiles] = useState<number[]>([]);
  const [tweakIds, setTweakIds] = useState<number[]>([]);
  const [injectWeak, setInjectWeak] = useState(false);
  const [custom, setCustom] = useState<CustomizeOptions>({});
  const [plistText, setPlistText] = useState('');
  const [plistDelete, setPlistDelete] = useState('');
  const [icon, setIcon] = useState<File | null>(null);
  const [hashMode, setHashMode] = useState<'auto' | 'sha256' | 'dual'>('auto');
  const [outputName, setOutputName] = useState('');
  const [removeEnts, setRemoveEnts] = useState('');
  const [wildcard, setWildcard] = useState(true);
  const [dropExt, setDropExt] = useState<boolean | null>(null);
  const [pair, setPair] = useState<PairCheck | null>(null);
  const [tweakCheck, setTweakCheck] = useState<{ problems: string[]; warnings: string[]; needsRuntime: boolean } | null>(null);
  const submit = useAction();

  const selectedIpas = useMemo(() => (ipas.data ?? []).filter((i) => ipaIds.includes(i.id)), [ipas.data, ipaIds]);
  const single = selectedIpas.length === 1 ? selectedIpas[0] : null;
  const targetBundle = custom.bundleId?.trim() || single?.bundleId || '';

  // A saved injection configuration from ?config=.
  useEffect(() => {
    const cfgId = Number(params.get('config'));
    const cfg = configs.data?.find((c) => c.id === cfgId);
    if (cfg) {
      setTweakIds(cfg.tweakIds);
      setInjectWeak(!!cfg.options?.injectWeak);
    }
  }, [configs.data]);

  // Default certificate: the first usable one.
  useEffect(() => {
    if (certId === null && certs.data) {
      const c = certs.data.find(usableCert);
      if (c) setCertId(c.id);
    }
  }, [certs.data, certId]);

  // Default profile: one whose certificates include the chosen certificate and that covers the bundle ID.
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

  // Server-side pair check (certificate, profiles, bundle ID).
  useEffect(() => {
    if (!certId || !profileId) {
      setPair(null);
      return;
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      get<PairCheck>(`/api/credentials/check${qs({ certificateId: certId, profileIds: [profileId, ...extraProfiles].join(','), bundleId: selectedIpas.length <= 1 ? targetBundle : '' })}`, { signal: ctrl.signal })
        .then(setPair)
        .catch((e) => {
          if ((e as Error).name !== 'AbortError') setPair({ problems: [errorMessage(e)], warnings: [] });
        });
    }, 300);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [certId, profileId, extraProfiles, targetBundle, selectedIpas.length]);

  // Tweak compatibility check against the selected IPA.
  useEffect(() => {
    if (!tweakIds.length) {
      setTweakCheck(null);
      return;
    }
    const ctrl = new AbortController();
    get<{ problems: string[]; warnings: string[]; needsRuntime: boolean }>(`/api/tweaks-check${qs({ tweakIds: tweakIds.join(','), ipaId: single?.id, bundleId: custom.bundleId })}`, { signal: ctrl.signal })
      .then(setTweakCheck)
      .catch((e) => {
        if ((e as Error).name !== 'AbortError') setTweakCheck({ problems: [errorMessage(e)], warnings: [], needsRuntime: false });
      });
    return () => ctrl.abort();
  }, [tweakIds, single?.id, custom.bundleId]);

  const setC = <K extends keyof CustomizeOptions>(k: K, v: CustomizeOptions[K]) => setCustom((c) => ({ ...c, [k]: v }));
  const plist = parsePlistLines(plistText);
  const removals = !!custom.removeWatchApps;
  const anyEncrypted = selectedIpas.some((i) => i.encrypted);
  const blocked = !selectedIpas.length || !certId || !profileId || (pair?.problems.length ?? 0) > 0 || (tweakCheck?.problems.length ?? 0) > 0 || !!plist.error;

  const start = async () => {
    if (removals && !(await confirm({ title: 'Remove the Watch app?', body: 'The Watch app and its extensions are deleted from the signed copy. The original IPA is not changed.', confirm: 'Remove and sign', danger: true }))) return;
    if (anyEncrypted && !(await confirm({ title: 'Sign an encrypted IPA?', body: 'At least one IPA is FairPlay-encrypted. The signed copy will not launch on devices that do not own the App Store purchase.', confirm: 'Sign anyway' }))) return;
    await submit.run(async () => {
      let iconUploadId: string | undefined;
      if (icon) iconUploadId = await uploadFile(icon, 'icon');
      const customize: CustomizeOptions = {};
      for (const [k, v] of Object.entries(custom)) {
        if (v === undefined || v === '' || v === false) continue;
        (customize as Record<string, unknown>)[k] = typeof v === 'string' ? v.trim() : v;
      }
      if (Object.keys(plist.set).length) customize.plistSet = plist.set;
      const del = plistDelete
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (del.length) customize.plistDelete = del;
      if (customize.bundleId && custom.updateNestedIds === undefined) customize.updateNestedIds = true;
      if (removals) customize.confirmRemovals = true;
      const options: JobOptions = {
        hashMode,
        resolveWildcardAppId: wildcard,
        dropUncoveredExtensions: dropExt ?? !!custom.bundleId,
        outputName: outputName.trim() || undefined,
        tweakIds: tweakIds.length ? tweakIds : undefined,
        injectWeak: tweakIds.length ? injectWeak : undefined,
        removeEntitlements: removeEnts
          .split(/[\n,]/)
          .map((s) => s.trim())
          .filter(Boolean),
        customize: Object.keys(customize).length ? customize : undefined,
      };
      if (!options.removeEntitlements?.length) delete options.removeEntitlements;
      const r = await post<{ jobIds: number[]; batchId: string | null; warnings: string[] }>('/api/jobs', { ipaIds: selectedIpas.map((i) => i.id), certificateId: certId, profileIds: [profileId, ...extraProfiles], options, iconUploadId });
      toast(r.jobIds.length === 1 ? 'Signing started' : `${r.jobIds.length} signing jobs started`);
      navigate(r.jobIds.length === 1 ? `/jobs/${r.jobIds[0]}` : `/jobs?batch=${r.batchId}`);
    });
  };

  const ipaList = ipas.data ?? [];
  const visibleIpas = showAll ? ipaList : ipaList.slice(0, 8);

  type StepKey = 'app' | 'signing' | 'changes' | 'review';
  const hasChanges = can('tweak.use') || can('customize.use');
  const steps: { key: StepKey; label: string; ready: boolean; missing: string }[] = [
    { key: 'app', label: 'App', ready: selectedIpas.length > 0, missing: 'Select an IPA to continue.' },
    { key: 'signing', label: 'Signing', ready: !!certId && !!profileId && !(pair?.problems.length), missing: 'Choose a certificate and a profile that match.' },
    ...(hasChanges ? [{ key: 'changes' as const, label: 'Changes', ready: true, missing: '' }] : []),
    { key: 'review', label: 'Review', ready: !blocked, missing: 'Fix the items above before signing.' },
  ];
  const [stepIndex, setStepIndex] = useState(0);
  const current = steps[Math.min(stepIndex, steps.length - 1)];
  const isLast = stepIndex >= steps.length - 1;
  const changeCount = Object.values(custom).filter((v) => v !== undefined && v !== '' && v !== false).length + Object.keys(plist.set).length + plistDelete.split(/[\n,]/).filter((s) => s.trim()).length;
  const certName = certs.data?.find((c) => c.id === certId)?.name;
  const profileName = profiles.data?.find((p) => p.id === profileId)?.name;

  return (
    <>
      <PageHeader title="Sign an app" subtitle="Four steps: app, signing, changes, review. Signing continues on the server if you close the app." />

      <nav className="step-bar" aria-label="Signing steps">
        {steps.map((s, i) => {
          const reachable = steps.slice(0, i).every((x) => x.ready);
          return (
            <button
              key={s.key}
              type="button"
              className={`step${i === stepIndex ? ' on' : ''}${i < stepIndex ? ' done' : ''}`}
              aria-current={i === stepIndex ? 'step' : undefined}
              disabled={!reachable}
              onClick={() => setStepIndex(i)}
            >
              <span className="step-num">{i < stepIndex ? '✓' : i + 1}</span>
              <span>{s.label}</span>
            </button>
          );
        })}
      </nav>

      <Details summary="Quick sign: one app, one certificate and profile">
        <QuickSign />
      </Details>

      {current.key === 'app' ? (
      <Section title="App" hint="Select several IPAs to sign them as a batch with the same settings.">
        {can('ipa.upload') ? (
          <Details summary="Upload a new IPA" open={ipas.data !== undefined && !ipaList.length}>
            <IpaUploader
              onDone={(ipa) => {
                ipas.reload();
                setIpaIds((cur) => [...new Set([...cur, ipa.id])]);
              }}
            />
          </Details>
        ) : null}
        <Async value={ipas} empty={(l) => (l.length ? null : <Empty title="No IPAs in your library">Upload one above.</Empty>)}>
          {() => (
            <>
              <ul className="list" aria-label="IPAs">
                {visibleIpas.map((i) => (
                  <li key={i.id}>
                    <label className="check-row">
                      <input
                        type="checkbox"
                        checked={ipaIds.includes(i.id)}
                        onChange={(e) => setIpaIds((cur) => (e.target.checked ? [...cur, i.id] : cur.filter((x) => x !== i.id)))}
                      />
                      <AppIcon ipaId={i.id} hasIcon={i.hasIcon} />
                      <span className="row-main">
                        <span className="row-title">{i.label}</span>
                        <span className="row-sub">
                          {i.bundleId} · {i.version} · {bytes(i.size)}
                        </span>
                      </span>
                      {i.encrypted ? <Badge tone="warn">Encrypted</Badge> : null}
                    </label>
                  </li>
                ))}
              </ul>
              {ipaList.length > 8 ? (
                <div>
                  <Button size="sm" variant="ghost" onClick={() => setShowAll((v) => !v)}>
                    {showAll ? 'Show fewer' : `Show all ${ipaList.length}`}
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </Async>
      </Section>
      ) : null}

      {current.key === 'signing' ? (
      <Section title="Certificate and profile" hint={can('appleid.use') ? 'To sign with an Apple ID instead, create a certificate and profile from that Apple ID’s own page, then pick them here.' : undefined}>
        <div className="panel panel-body">
          <Async value={certs} empty={(l) => (l.length ? null : <Empty title="No certificate available" action={<LinkButton to="/certificates">Certificates</LinkButton>} />)}>
            {(list) => (
              <Field label="Certificate">
                {(p) => (
                  <select className="input" {...p} value={certId ?? ''} onChange={(e) => setCertId(Number(e.target.value))}>
                    {groupByKind(list, (c) => certificateKind(c, profiles.data ?? [])).map((g) => (
                      <optgroup key={g.kind} label={KIND_LABEL[g.kind]}>
                        {g.items.map((c) => (
                          <option key={c.id} value={c.id} disabled={!usableCert(c)}>
                            {c.name} — {certStatus(c).label}
                            {c.notAfter ? `, until ${date(c.notAfter)}` : ''}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                )}
              </Field>
            )}
          </Async>
          <Async value={profiles} empty={(l) => (l.length ? null : <Empty title="No profile available" action={<LinkButton to="/profiles">Profiles</LinkButton>} />)}>
            {() => (
              <>
                <Field label="Profile for the app" help="Grouped by paid or free, judged by how long the profile lasts: about 7 days is a free Apple ID. Profiles made for the selected certificate are listed first within each group.">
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
                    <p className="faint">Extensions use the profile whose App ID matches their bundle ID. Without one, the app’s profile is used.</p>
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
        </div>
      </Section>
      ) : null}

      {current.key === 'changes' ? (
      <>
      {can('tweak.use') ? (
        <Section title="Tweaks" hint="Optional. Injected before signing.">
          <div className="panel panel-body">
            <Async value={tweakList} empty={(d) => (d.tweaks.some((t) => t.kind !== 'runtime') ? null : <p className="faint">No tweaks uploaded. <Link to="/tweaks">Add tweaks</Link></p>)}>
              {(d) => (
                <>
                  {configs.data?.length ? (
                    <Field label="Saved configuration">
                      {(p) => (
                        <select
                          className="input"
                          {...p}
                          value=""
                          onChange={(e) => {
                            const c = configs.data?.find((x) => x.id === Number(e.target.value));
                            if (c) {
                              setTweakIds(c.tweakIds);
                              setInjectWeak(!!c.options?.injectWeak);
                            }
                          }}
                        >
                          <option value="">Apply a saved configuration…</option>
                          {configs.data!.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      )}
                    </Field>
                  ) : null}
                  <div className="stack">
                    {d.tweaks
                      .filter((t) => t.kind !== 'runtime')
                      .map((t) => (
                        <Check
                          key={t.id}
                          checked={tweakIds.includes(t.id)}
                          disabled={!t.compatible}
                          onChange={(v) => setTweakIds((cur) => (v ? [...cur, t.id] : cur.filter((x) => x !== t.id)))}
                          label={t.name}
                          help={`${t.kind === 'deb' ? '.deb' : '.dylib'}${t.version ? ` ${t.version}` : ''}${t.compatible ? '' : ' — not injectable'}${t.analysis.needsHookingRuntime ? ' — needs hooking runtime' : ''}`}
                        />
                      ))}
                  </div>
                  {tweakIds.length ? <Check checked={injectWeak} onChange={setInjectWeak} label="Weak load commands" help="The app still launches if an injected library fails to load." /> : null}
                  {tweakCheck ? <Messages problems={tweakCheck.problems} warnings={tweakCheck.warnings} /> : null}
                  {tweakCheck?.needsRuntime ? <Note tone="info">A hooking runtime is injected with these tweaks{d.defaultRuntimeId ? '' : ', but none is installed: ask an administrator'}.</Note> : null}
                </>
              )}
            </Async>
          </div>
        </Section>
      ) : null}

      {can('customize.use') ? (
        <Section title="Customize" hint="Optional. Changes apply to the signed copy only.">
          <div className="panel panel-body">
            {selectedIpas.length > 1 ? <Note tone="info">The same changes apply to every IPA in the batch.</Note> : null}
            <div className="fields-2">
              <Field label="Display name">{(p) => <input className="input" {...p} maxLength={100} placeholder={single?.appName ?? ''} value={custom.displayName ?? ''} onChange={(e) => setC('displayName', e.target.value)} />}</Field>
              <Field label="Bundle ID" help="Changing it can break features that depend on the original ID.">
                {(p) => <input className="input" {...p} maxLength={155} pattern={BUNDLE_ID_PATTERN} autoCapitalize="off" spellCheck={false} placeholder={single?.bundleId ?? ''} value={custom.bundleId ?? ''} onChange={(e) => setC('bundleId', e.target.value)} />}
              </Field>
              <Field label="Version">{(p) => <input className="input" {...p} pattern={VERSION_PATTERN} placeholder={single?.version ?? ''} value={custom.version ?? ''} onChange={(e) => setC('version', e.target.value)} />}</Field>
              <Field label="Build">{(p) => <input className="input" {...p} maxLength={40} placeholder={single?.build ?? ''} value={custom.build ?? ''} onChange={(e) => setC('build', e.target.value)} />}</Field>
            </div>
            {custom.bundleId ? <Check checked={custom.updateNestedIds ?? true} onChange={(v) => setC('updateNestedIds', v)} label="Also change the bundle IDs of extensions" help="Recommended: extension IDs must start with the app's ID." /> : null}
            <Check checked={!!custom.fileSharing} onChange={(v) => setC('fileSharing', v)} label="Show the app's files in the Files app" help="Sets UIFileSharingEnabled and LSSupportsOpeningDocumentsInPlace." />
            <Check checked={!!custom.removeUrlSchemes} onChange={(v) => setC('removeUrlSchemes', v)} label="Remove URL schemes" />
            <Check checked={!!custom.removeSupportedDevices} onChange={(v) => setC('removeSupportedDevices', v)} label="Remove the supported-devices restriction" />
            {selectedIpas.some((i) => i.hasWatchApp) || selectedIpas.length > 1 ? <Check checked={!!custom.removeWatchApps} onChange={(v) => setC('removeWatchApps', v)} label="Remove the Watch app" help="You will be asked to confirm." /> : null}
            <Field label="App icon (optional)" help="A square PNG, at least 1024 × 1024.">
              {(p) => <input {...p} type="file" accept="image/png" onChange={(e) => setIcon(e.target.files?.[0] ?? null)} />}
            </Field>
            <Details summary="Info.plist changes">
              <Field label="Set keys" help="One per line: Key = value. true, false and numbers become those types." error={plist.error}>
                {(p) => <textarea className="input" {...p} rows={4} spellCheck={false} value={plistText} onChange={(e) => setPlistText(e.target.value)} placeholder="ITSAppUsesNonExemptEncryption = false" />}
              </Field>
              <Field label="Delete keys" help="One per line or comma-separated. Keys Vesper needs to sign correctly are refused.">
                {(p) => <textarea className="input" {...p} rows={2} spellCheck={false} value={plistDelete} onChange={(e) => setPlistDelete(e.target.value)} />}
              </Field>
            </Details>
          </div>
        </Section>
      ) : null}
      </>
      ) : null}

      {current.key === 'review' ? (
      <>
      <Section title="Review" hint="Check the choices, then start.">
        <div className="panel panel-body">
          <KV
            items={[
              ['Apps', selectedIpas.map((i) => i.label).join(', ') || '—'],
              ['Certificate', certName ?? '—'],
              ['Profile', profileName ?? '—'],
              ['Tweaks', tweakIds.length ? String(tweakIds.length) : 'None'],
              ['Changes', changeCount ? `${changeCount} set` : 'None'],
            ]}
          />
        </div>
      </Section>

      <Section title="Advanced options" hint="Defaults are right for most apps.">
        <div className="panel panel-body">
          <div className="fields-2">
            <Field label="Code signature hashes" help="Automatic chooses by minimum iOS version.">
              {(p) => (
                <select className="input" {...p} value={hashMode} onChange={(e) => setHashMode(e.target.value as typeof hashMode)}>
                  <option value="auto">Automatic</option>
                  <option value="sha256">SHA-256 only</option>
                  <option value="dual">SHA-1 and SHA-256</option>
                </select>
              )}
            </Field>
            <Field label="Output file name" help="Without the .ipa extension.">
              {(p) => <input className="input" {...p} maxLength={120} value={outputName} onChange={(e) => setOutputName(e.target.value)} />}
            </Field>
          </div>
          <Check
            checked={dropExt ?? !!custom.bundleId}
            onChange={setDropExt}
            label="Remove extensions the profile does not cover"
            help="iOS refuses to install an app that contains an extension its profile does not cover (the message is that the integrity could not be verified). A free Apple ID or a changed bundle ID usually leaves extensions uncovered. The removed extensions are listed in the job's warnings."
          />
          <Check checked={wildcard} onChange={setWildcard} label="Fill in wildcard App IDs" help="With a wildcard profile, the application identifier entitlement gets the app's real bundle ID." />
          <Field label="Remove entitlements" help="Entitlement keys to drop, one per line or comma-separated. Nothing is removed without being listed here.">
            {(p) => <textarea className="input" {...p} rows={2} spellCheck={false} value={removeEnts} onChange={(e) => setRemoveEnts(e.target.value)} />}
          </Field>
        </div>
      </Section>

      <div className="panel panel-body">
        {anyEncrypted ? <Note tone="warn">An encrypted IPA is selected: the signed copy will not launch on devices without the purchase.</Note> : null}
        {daysUntil(certs.data?.find((c) => c.id === certId)?.notAfter) !== null && (daysUntil(certs.data?.find((c) => c.id === certId)?.notAfter) ?? 99) < 7 ? <Note tone="warn">The certificate expires within a week.</Note> : null}
        <ErrorNote error={submit.error} />
      </div>
      </>
      ) : null}

      <div className="step-footer">
        {stepIndex > 0 ? (
          <Button onClick={() => setStepIndex((i) => Math.max(0, i - 1))}>Back</Button>
        ) : (
          <span />
        )}
        {isLast ? (
          <Button variant="primary" icon="sign" pending={submit.pending} disabled={blocked} onClick={() => void start()}>
            {selectedIpas.length > 1 ? `Sign ${selectedIpas.length} apps` : 'Start signing'}
          </Button>
        ) : (
          <Button variant="primary" disabled={!current.ready} onClick={() => setStepIndex((i) => i + 1)}>
            Next
          </Button>
        )}
      </div>
      {!isLast && !current.ready ? <p className="faint step-hint">{current.missing}</p> : null}
      {isLast && blocked ? <p className="faint step-hint">{current.missing}</p> : null}
    </>
  );
}
