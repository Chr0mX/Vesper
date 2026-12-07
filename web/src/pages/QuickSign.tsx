import { useEffect, useMemo, useState } from 'react';
import { post } from '../lib/api';
import { useAction, useApi } from '../lib/hooks';
import { navigate } from '../lib/router';
import type { AppleAccount, AppleDevice, Ipa, ProvisionResult } from '../lib/types';
import { useHiddenDevices } from '../lib/hiddenDevices';
import { UdidCapture } from '../components/UdidCapture';
import { Button, Check, Details, Empty, ErrorNote, Field, LinkButton, Note, Section, useToast } from '../components/ui';
import { IpaUploader } from './Ipas';

const LAST_KEY = 'vesper.quicksign.lastDevice';

/**
 * The short path for a signed-in Apple ID: choose the app, the Apple ID and the iPhone, press one button.
 * It creates the certificate, App ID and profile, signs, and opens the job page, which offers the install link.
 */
export function QuickSign() {
  const accounts = useApi<AppleAccount[]>('/api/apple/accounts');
  const ipas = useApi<Ipa[]>('/api/ipas');
  const [ipaId, setIpaId] = useState<number | null>(null);
  const [accountId, setAccountId] = useState<number | null>(null);
  const usable = accounts.data?.filter((a) => a.status === 'active' && a.teamId) ?? [];
  const account = usable.find((a) => a.id === accountId);
  const allDevices = useApi<AppleDevice[]>(account ? `/api/apple/accounts/${account.id}/devices` : null);
  const hiddenStore = useHiddenDevices();
  const visible = useMemo(() => allDevices.data?.filter((d) => !hiddenStore.isHidden(d.udid)), [allDevices.data, hiddenStore.isHidden]);
  const devices = { ...allDevices, data: visible };
  const [udid, setUdid] = useState('');
  const [step, setStep] = useState('');
  const run = useAction();
  const toast = useToast();

  useEffect(() => {
    if (accountId === null && usable.length) setAccountId(usable[0].id);
  }, [usable.length, accountId]);
  // The choice is remembered in this browser only, so a different phone starts with no choice instead of someone else's iPhone.
  const storeKey = account ? `vesper.quicksign.device.${account.id}` : null;
  useEffect(() => {
    if (udid || !devices.data?.length || !storeKey) return;
    const saved = window.localStorage.getItem(storeKey);
    const lastRaw = window.localStorage.getItem(LAST_KEY);
    const last = lastRaw && !hiddenStore.isHidden(lastRaw) ? lastRaw : null;
    if (saved && devices.data.some((d) => d.udid === saved)) setUdid(saved);
    else if (devices.data.length === 1) setUdid(devices.data[0].udid);
    else if (!devices.data.length && last) setUdid(last);
  }, [devices.data, udid, storeKey]);
  // A new Apple ID has no iPhones yet: offer the one this browser used last, which is registered when you press the button.
  useEffect(() => {
    if (udid || !account || !devices.data || devices.data.length) return;
    const last = window.localStorage.getItem(LAST_KEY);
    if (last && !hiddenStore.isHidden(last)) setUdid(last);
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

  if (accounts.data && !usable.length) {
    return (
      <Section title="Quick sign" hint="Three choices and one button.">
        <Empty title="Sign in with an Apple ID first" action={<LinkButton to="/apple" variant="primary">Sign in with an Apple ID</LinkButton>}>
          Quick sign creates the certificate and profile for you. If you have your own certificate and profile, use the Advanced section below.
        </Empty>
      </Section>
    );
  }

  const go = () =>
    run.run(async () => {
      if (!ipa || !account) return;
      setStep('Creating the certificate and profile at Apple…');
      const r = await post<ProvisionResult>(`/api/apple/accounts/${account.id}/provision`, {
        bundleId: ipa.bundleId,
        appName: ipa.appName || ipa.label,
        udid: udid || undefined,
        ipaId: ipa.id,
      });
      setStep('Starting the signing job…');
      const changed = r.bundleId !== ipa.bundleId;
      const out = await post<{ jobIds: number[] }>('/api/jobs', {
        ipaIds: [ipa.id],
        certificateId: r.certificateId,
        profileIds: [r.profileId, ...r.extensionProfileIds],
        options: {
          dropUncoveredExtensions: true,
          ...(udid ? { deviceUdid: udid } : {}),
          ...(changed ? { customize: { bundleId: r.bundleId, updateNestedIds: true } } : {}),
        },
      });
      toast('Signing started');
      navigate(`/jobs/${out.jobIds[0]}`);
    }).finally(() => setStep(''));

  return (
    <Section title="Quick sign" hint="Choose the app, your Apple ID and your iPhone, then press the button. Everything else is set for you.">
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
          <strong>2. Your Apple ID</strong>
          <Field label="Apple ID">
            {(p) => (
              <select className="input" {...p} value={accountId ?? ''} onChange={(e) => {
                setAccountId(Number(e.target.value));
                setUdid('');
              }}>
                {usable.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.appleId} {a.teamType === 'free' ? '(free)' : '(paid)'}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
        <div className="stack">
          <strong>3. Your iPhone</strong>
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
          {allDevices.data?.length ? (
            <Details summary="Hide iPhones I no longer use">
              <p className="faint">Hidden iPhones are left out of the list above. This only changes what Vesper shows on this device: the iPhone stays registered with your Apple ID, because Apple does not offer a way to remove it from here.</p>
              {allDevices.data.map((d) => (
                <Check key={d.id} checked={hiddenStore.isHidden(d.udid)} onChange={() => {
                  hiddenStore.toggle(d.udid);
                  if (udid.toLowerCase() === d.udid.toLowerCase()) setUdid('');
                }} label={`Hide ${d.name} (${d.udid.slice(0, 8)}…${d.udid.slice(-4)})`} />
              ))}
            </Details>
          ) : null}
          <UdidCapture
            onReceived={(u) => {
              choose(u);
              toast('iPhone found. It is registered when you press the button.');
            }}
          />
        </div>
        <ErrorNote error={run.error} />
        {step ? <Note>{step}</Note> : null}
        <div className="form-actions">
          <Button variant="primary" pending={run.pending} disabled={!ipa || !account || !udid} onClick={go}>
            Sign and get install link
          </Button>
        </div>
      </div>
    </Section>
  );
}

