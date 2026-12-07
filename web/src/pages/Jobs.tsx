import { useEffect, useState } from 'react';
import { del, errorMessage, post, qs } from '../lib/api';
import { bytes, dateTime, duration, relative, shortHash, time } from '../lib/format';
import { useAction, useApi, useDocumentTitle } from '../lib/hooks';
import { navigate, useParams, useSearchParams, Link } from '../lib/router';
import { useSession } from '../lib/session';
import { FINAL_STATUSES, PIPELINE, type Profile, type Job, type JobDetail, type JobStatus } from '../lib/types';
import { Icon } from '../components/Icon';
import {
  Async,
  Badge,
  Button,
  Check,
  CopyButton,
  Details,
  DownloadButton,
  Empty,
  ErrorNote,
  JobStatusBadge,
  KV,
  LinkButton,
  Messages,
  Note,
  PageHeader,
  Section,
  Segmented,
  statusLabel,
  useConfirm,
  useToast,
} from '../components/ui';
import { JobRow } from './Dashboard';

type Filter = 'all' | 'active' | 'queued' | 'completed' | 'failed' | 'cancelled';
const FILTERS: { value: Filter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'completed', label: 'Completed' },
  { value: 'failed', label: 'Failed' },
  { value: 'cancelled', label: 'Cancelled' },
];

export function JobsPage({ admin }: { admin?: boolean }) {
  useDocumentTitle(admin ? 'All signing jobs' : 'Signing history');
  const search = useSearchParams();
  const initial = (search.get('status') as Filter | null) ?? 'all';
  const [filter, setFilter] = useState<Filter>(FILTERS.some((f) => f.value === initial) || initial === 'queued' ? initial : 'all');
  const batch = search.get('batch');
  const jobs = useApi<Job[]>(`/api/jobs${qs({ status: filter === 'all' ? '' : filter, all: admin, batchId: batch, limit: 300 })}`, { refreshOnJob: true });

  return (
    <>
      <PageHeader
        title={admin ? 'All signing jobs' : 'Signing history'}
        subtitle={admin ? 'Every user’s jobs. Open one to cancel, retry or inspect it.' : batch ? 'Jobs from one batch.' : 'Jobs keep running on the server when the app is closed.'}
      />
      <div className="toolbar">
        <Segmented label="Filter jobs by status" value={filter} onChange={setFilter} options={FILTERS} />
        {batch ? <LinkButton to={admin ? '/admin/jobs' : '/jobs'} size="sm" variant="ghost">Show all batches</LinkButton> : null}
      </div>
      <Async value={jobs} empty={(list) => (list.length ? null : <Empty title={filter === 'all' ? 'No signing jobs yet' : `No ${filter} jobs`} />)}>
        {(list) => (
          <ul className="list">
            {list.map((j) => (
              <JobRow key={j.id} job={j} admin={admin} />
            ))}
          </ul>
        )}
      </Async>
    </>
  );
}

export function DownloadsPage() {
  useDocumentTitle('Downloads');
  const jobs = useApi<Job[]>('/api/jobs?status=completed&limit=300', { refreshOnJob: true });
  return (
    <>
      <PageHeader title="Downloads" subtitle="Signed apps that are still stored on the server." />
      <Async value={jobs} empty={(list) => (list.some((j) => j.hasOutput) ? null : <Empty title="No signed apps to download">Finished signing jobs appear here until retention removes their files.</Empty>)}>
        {(list) => (
          <ul className="list">
            {list
              .filter((j) => j.hasOutput)
              .map((j) => (
                <li key={j.id}>
                  <div className="row">
                    <div className="row-main">
                      <Link to={`/jobs/${j.id}`} className="row-title">
                        {j.outputName ?? `Job ${j.id}`}
                      </Link>
                      <span className="row-sub">
                        {bytes(j.outputSize)} · signed {relative(j.finishedAt)}
                        {j.deviceTested ? ' · tested on a device' : ''}
                      </span>
                    </div>
                    <div className="row-side">
                      <DownloadButton href={`/api/jobs/${j.id}/download`} size="sm">
                        IPA
                      </DownloadButton>
                      <LinkButton to={`/jobs/${j.id}#install`} size="sm" variant="primary">
                        Install
                      </LinkButton>
                    </div>
                  </div>
                </li>
              ))}
          </ul>
        )}
      </Async>
    </>
  );
}

function Steps({ job }: { job: Job }) {
  const idx = PIPELINE.indexOf(job.status);
  const final = FINAL_STATUSES.includes(job.status);
  return (
    <ol className="steps" aria-label="Signing stages">
      {PIPELINE.filter((s) => s !== 'queued').map((s, i) => {
        const pos = i + 1;
        const done = job.status === 'completed' || (!final && pos < idx);
        const current = !final && pos === idx;
        return (
          <li key={s} className={done ? 'done' : current ? 'current' : ''} aria-current={current ? 'step' : undefined}>
            {statusLabel(s as JobStatus)}
          </li>
        );
      })}
    </ol>
  );
}

/** A dotted name that is not an IP address and not a typical local-network name. */
function looksLikePublicName(host: string): boolean {
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':')) return false;
  return !/\.(local|lan|home|internal|localdomain)$/i.test(host);
}

function InstallPanel({ job }: { job: JobDetail }) {
  const act = useAction();
  const [link, setLink] = useState<{ itmsUrl: string; manifestUrl: string; expiresAt: number } | null>(null);
  const profile = useApi<Profile>(`/api/profiles/${job.profileId}`);
  const status = useApi<{ createdAt: number; expiresAt: number; manifestFetchedAt: number | null; ipaFetchedAt: number | null } | null>(link ? `/api/jobs/${job.id}/install-status` : null);
  useEffect(() => {
    if (!link) return;
    const t = window.setInterval(() => status.reload(), 3000);
    return () => window.clearInterval(t);
  }, [link]);
  // A finished job gets its install link right away; the link is private to the job's owner and expires.
  const [autoTried, setAutoTried] = useState(false);
  useEffect(() => {
    if (autoTried || link || job.status !== 'completed') return;
    setAutoTried(true);
    void act.run(async () => setLink(await post(`/api/jobs/${job.id}/install`)));
  }, [job.status, job.id, link, autoTried]);
  return (
    <Section id="install" title="Install on a device" hint="Open this page on the iPhone or iPad, in Safari or the home-screen app.">
      <div className="panel panel-body">
        <p className="muted">
          {looksLikePublicName(window.location.hostname)
            ? 'This page is open on a domain name. If that domain has a publicly trusted certificate, as it normally does behind a proxy, the iPhone needs nothing installed.'
            : 'The address you opened this page on is not a public domain name, so the iPhone must trust this server’s own certificate first (Settings, Device trust page). Opening Vesper through your domain avoids that.'}{' '}
          The app’s profile must include the device (or be an enterprise profile). An install link works for a limited time.
        </p>
        {profile.data ? (
          profile.data.provisionsAllDevices ? (
            <p className="muted">This profile works on any device.</p>
          ) : (
            <Details summary={`Devices in this profile (${profile.data.devices.length})`}>
              <p className="faint">The iPhone's UDID must be one of these. If it is missing, register it under Apple ID → Devices, then sign again: a profile made earlier does not gain devices added later.</p>
              {profile.data.devices.length ? (
                <ul>
                  {profile.data.devices.map((d) => (
                    <li key={d}>
                      <code>{d}</code>
                    </li>
                  ))}
                </ul>
              ) : (
                <Note tone="danger">No device is registered in this profile, so it cannot be installed on any iPhone.</Note>
              )}
            </Details>
          )
        ) : null}
        {link ? (
          <>
            <a className="btn primary" href={link.itmsUrl}>
              <Icon name="download" size={18} />
              Install {job.report?.app?.name ?? 'the app'}
            </a>
            <Note tone={status.data?.ipaFetchedAt ? 'ok' : status.data?.manifestFetchedAt ? 'warn' : 'info'} title="What the iPhone has fetched">
              <ul>
                <li>Install file (manifest): {status.data?.manifestFetchedAt ? `fetched at ${time(status.data.manifestFetchedAt)}` : 'not fetched yet'}</li>
                <li>The app itself: {status.data?.ipaFetchedAt ? `download started at ${time(status.data.ipaFetchedAt)}` : 'not requested yet'}</li>
              </ul>
              {!status.data?.manifestFetchedAt
                ? 'Tap Install. If this stays "not fetched" after you tap, the phone could not reach this server at that address (check the domain, proxy and certificate).'
                : !status.data?.ipaFetchedAt
                  ? 'The phone got the manifest but never asked for the app. The address inside the manifest may be unreachable from the phone, or blocked by the proxy.'
                  : 'The phone downloaded the app. If it still says it cannot install, the problem is the signature or profile, not the connection.'}
            </Note>
            <span className="faint">Link valid until {dateTime(link.expiresAt)}. After the prompt, the app appears on the home screen and downloads there.</span>
            <Details summary="Link for another device">
              <code>{link.itmsUrl}</code>
              <div>
                <CopyButton text={link.itmsUrl} label="Copy link" />
              </div>
            </Details>
          </>
        ) : (
          <div>
            <Button variant="primary" icon="link" pending={act.pending} onClick={() => act.run(async () => setLink(await post(`/api/jobs/${job.id}/install`)))}>
              Create install link
            </Button>
          </div>
        )}
        <ErrorNote error={act.error} />
      </div>
    </Section>
  );
}

function Report({ job }: { job: JobDetail }) {
  const r = job.report ?? {};
  return (
    <Section title="Report">
      <div className="panel panel-body">
        <div className="row-wrap">
          <Badge tone={r.outcome?.packaged ? 'ok' : 'neutral'}>{r.outcome?.packaged ? 'Packaged' : 'Not packaged'}</Badge>
          <Badge tone={r.outcome?.signed ? 'ok' : 'neutral'}>{r.outcome?.signed ? 'Signed' : 'Not signed'}</Badge>
          <Badge tone={r.outcome?.verified ? 'ok' : r.verification ? 'danger' : 'neutral'}>{r.outcome?.verified ? 'Signature verified' : r.verification ? 'Verification failed' : 'Not verified'}</Badge>
          <Badge tone={job.deviceTested ? 'ok' : 'neutral'}>{job.deviceTested ? 'Tested on a device' : 'Not tested on a device'}</Badge>
        </div>
        <p className="faint">“Verified” means Vesper’s own checks of the signature structure passed. Only installing and launching the app on a device shows it works there.</p>
        {r.app ? (
          <KV
            items={[
              ['App', r.app.name],
              ['Bundle ID', r.app.bundleId !== r.app.originalBundleId ? `${r.app.bundleId} (was ${r.app.originalBundleId})` : r.app.bundleId],
              ['Version', `${r.app.version} (${r.app.build})`],
              ['Minimum iOS', r.app.minOs],
              ['Architectures', r.app.archs.join(', ')],
              ['Output', r.output ? `${bytes(r.output.size)} · SHA-256 ${shortHash(r.output.sha256, 16)}` : null],
              ['Hash mode', r.signing?.hashMode],
            ]}
          />
        ) : null}
        {r.customize?.changes.length ? (
          <Details summary={`Customization (${r.customize.changes.length})`}>
            <ul>
              {r.customize.changes.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          </Details>
        ) : null}
        {r.injection ? (
          <Details summary={`Injection (${r.injection.injected.length} libraries)`}>
            <KV
              items={[
                ['Load commands added', r.injection.injected.join(', ') || 'none'],
                ['Files installed', r.injection.installed.length],
                ['Path rewrites', r.injection.rewrites.length],
              ]}
            />
          </Details>
        ) : null}
        {r.signing ? (
          <Details summary={`Signing (${r.signing.signedBinaries.length} binaries, ${r.signing.bundles.length} bundles)`}>
            <ul className="list">
              {r.signing.bundles.map((b) => (
                <li key={b.path} className="row">
                  <div className="row-main">
                    <span className="row-title">{b.bundleId}</span>
                    <span className="row-sub">
                      {b.path || 'Main app'} · profile {b.profile ?? 'none'}
                    </span>
                    {b.entitlementChanges.length ? <span className="row-sub">{b.entitlementChanges.join('; ')}</span> : null}
                  </div>
                </li>
              ))}
            </ul>
          </Details>
        ) : null}
        {r.verification ? (
          <Details summary={`Verification (${r.verification.checkedBinaries} binaries, ${r.verification.checkedBundles} bundles)`} open={!r.verification.ok}>
            <Messages problems={r.verification.errors} warnings={r.verification.warnings} />
            {r.verification.signerSha1 ? <span className="faint">Signer certificate SHA-1 {r.verification.signerSha1}</span> : null}
          </Details>
        ) : null}
        {r.timings && Object.keys(r.timings).length ? (
          <Details summary="Timings">
            <KV items={Object.entries(r.timings).map(([k, v]) => [k, duration(v)])} />
          </Details>
        ) : null}
      </div>
    </Section>
  );
}

export function JobDetailPage() {
  const { id } = useParams();
  const { me, can } = useSession();
  const job = useApi<JobDetail>(`/api/jobs/${id}`, { refreshOnJob: (j) => String(j.id) === id });
  const act = useAction();
  const confirm = useConfirm();
  const toast = useToast();
  useDocumentTitle(job.data ? `Job ${job.data.id}` : 'Job');

  const run = (fn: () => Promise<unknown>, done?: string) =>
    act.run(async () => {
      await fn();
      if (done) toast(done);
      job.reload();
    });

  return (
    <>
      <PageHeader
        back={{ to: job.data && me && job.data.userId !== me.user.id ? '/admin/jobs' : '/jobs', label: 'Signing history' }}
        title={job.data ? job.data.report?.app?.name || job.data.ipaLabel || `Job ${job.data.id}` : 'Job'}
        subtitle={job.data ? `Job ${job.data.id}${job.data.username && job.data.userId !== me?.user.id ? ` · ${job.data.username}` : ''} · created ${dateTime(job.data.createdAt)}` : undefined}
      />
      <Async value={job}>
        {(j) => {
          const final = FINAL_STATUSES.includes(j.status);
          const own = j.userId === me?.user.id;
          return (
            <>
              <div className="panel panel-body">
                <div className="row-wrap" style={{ justifyContent: 'space-between' }}>
                  <JobStatusBadge status={j.status} />
                  <span className="faint">
                    {j.startedAt ? `Started ${time(j.startedAt)}` : 'Waiting for a free worker'}
                    {j.finishedAt && j.startedAt ? ` · took ${duration(j.finishedAt - j.startedAt)}` : ''}
                    {j.attempts > 1 ? ` · attempt ${j.attempts}` : ''}
                  </span>
                </div>
                {!final ? (
                  <>
                    <progress value={j.progress} max={100} aria-label="Progress" />
                    <span className="faint">{j.stage ?? statusLabel(j.status)}</span>
                  </>
                ) : null}
                <Steps job={j} />
                {j.status === 'failed' && j.error ? <Note tone="danger" title="Signing failed">{j.error}</Note> : null}
                {j.cancelRequested && !final ? <Note tone="info">Cancelling at the next safe point…</Note> : null}
                <Messages warnings={[...new Set([...(j.warnings ?? []), ...(j.report?.warnings ?? [])])]} />
                <div className="actions">
                  {j.hasOutput ? <DownloadButton href={`/api/jobs/${j.id}/download`} variant="primary">Download IPA</DownloadButton> : null}
                  {!final ? (
                    <Button variant="secondary" pending={act.pending} disabled={j.cancelRequested} onClick={() => run(() => post(`/api/jobs/${j.id}/cancel`), 'Cancellation requested')}>
                      Cancel job
                    </Button>
                  ) : null}
                  {(j.status === 'failed' || j.status === 'cancelled') && (own || can('admin.jobs')) ? (
                    <Button variant="secondary" icon="refresh" pending={act.pending} onClick={() => run(() => post(`/api/jobs/${j.id}/retry`), 'Job queued again')}>
                      Retry
                    </Button>
                  ) : null}
                  {j.batchId ? <LinkButton to={`${own ? '/jobs' : '/admin/jobs'}?batch=${j.batchId}`} variant="ghost">Whole batch</LinkButton> : null}
                  {final ? (
                    <Button
                      variant="ghost-danger"
                      icon="trash"
                      onClick={async () => {
                        if (!(await confirm({ title: 'Delete this job?', body: 'The signed file and the job record are removed.', confirm: 'Delete', danger: true }))) return;
                        try {
                          await del(`/api/jobs/${j.id}`);
                          toast('Job deleted');
                          navigate(own ? '/jobs' : '/admin/jobs', { replace: true });
                        } catch (e) {
                          toast(errorMessage(e), 'danger');
                        }
                      }}
                    >
                      Delete
                    </Button>
                  ) : null}
                </div>
                <ErrorNote error={act.error} />
              </div>

              {j.hasOutput && own ? <InstallPanel job={j} /> : null}

              {j.status === 'completed' && own ? (
                <Section title="Device test" hint="Record whether the signed app installed and launched on a real device.">
                  <div className="panel panel-body">
                    <Check checked={j.deviceTested} onChange={(v) => void run(() => post(`/api/jobs/${j.id}/device-tested`, { tested: v }))} label="Installed and launched successfully on a device" />
                  </div>
                </Section>
              ) : null}

              {j.report && Object.keys(j.report).length ? <Report job={j} /> : null}

              <Section title="Settings used">
                <div className="panel panel-body">
                  <KV
                    items={[
                      ['IPA', <Link key="ipa" to={`/ipas/${j.ipaId}`}>{j.ipaLabel ?? `IPA ${j.ipaId}`}</Link>],
                      ['Certificate', <Link key="c" to={`/certificates/${j.certificateId}`}>Certificate {j.certificateId}</Link>],
                      ['Profiles', (j.options.profileIds ?? [j.profileId]).map((p) => (
                        <Link key={p} to={`/profiles/${p}`} style={{ marginRight: 'var(--s-2)' }}>
                          Profile {p}
                        </Link>
                      ))],
                      ['Tweaks', j.options.tweakIds?.length ? `${j.options.tweakIds.length} selected` : 'None'],
                      ['Customization', j.options.customize ? Object.keys(j.options.customize).join(', ') : 'None'],
                      ['Hash mode', j.options.hashMode ?? 'auto'],
                      ['Output name', j.outputName ?? j.options.outputName ?? '—'],
                      ['Output SHA-256', j.outputSha256 ? <code key="h">{j.outputSha256}</code> : '—'],
                    ]}
                  />
                </div>
              </Section>

              <Section title="Log">
                {j.events.length ? (
                  <ol className="log" aria-label="Job log">
                    {j.events.map((e, i) => (
                      <li key={i}>
                        <time dateTime={new Date(e.ts).toISOString()}>{time(e.ts)}</time>
                        <span className={e.level === 'info' ? '' : e.level}>{e.message}</span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="faint">No log entries yet.</p>
                )}
              </Section>
            </>
          );
        }}
      </Async>
    </>
  );
}
