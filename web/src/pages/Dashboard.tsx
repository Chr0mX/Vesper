import { useApi, useDocumentTitle } from '../lib/hooks';
import { bytes, date, daysUntil, relative } from '../lib/format';
import { Link } from '../lib/router';
import { useSession } from '../lib/session';
import type { Dashboard as DashboardData, Job } from '../lib/types';
import { Icon } from '../components/Icon';
import { Async, Badge, Empty, JobStatusBadge, LinkButton, Meter, Note, PageHeader, Section, Stat, StatList } from '../components/ui';

export function JobRow({ job, admin }: { job: Job; admin?: boolean }) {
  const active = !['completed', 'failed', 'cancelled', 'queued'].includes(job.status);
  return (
    <li>
      <Link to={`/jobs/${job.id}`} className="row">
        <div className="row-main">
          <span className="row-title">{job.report?.app?.name || job.ipaLabel || `Job ${job.id}`}</span>
          <span className="row-sub">
            {admin && job.username ? `${job.username} · ` : ''}
            {job.status === 'failed' && job.error ? job.error : job.outputName ?? job.report?.app?.bundleId ?? `#${job.id}`}
          </span>
          {active ? <progress value={job.progress} max={100} aria-label={`Progress of job ${job.id}`} /> : null}
        </div>
        <div className="row-side">
          <span className="faint">{relative(job.finishedAt ?? job.startedAt ?? job.createdAt)}</span>
          <JobStatusBadge status={job.status} />
          <span className="chev">
            <Icon name="chevron" size={16} />
          </span>
        </div>
      </Link>
    </li>
  );
}

export function DashboardPage() {
  useDocumentTitle('Dashboard');
  const { me, can } = useSession();
  const dash = useApi<DashboardData>('/api/dashboard', { refreshOnJob: true });

  return (
    <>
      <PageHeader
        title={`Hello, ${me?.user.username}`}
        subtitle="Signing runs on the server, so you can close the app while jobs finish."
        actions={can('sign.personal', 'sign.assigned') ? <LinkButton to="/sign" variant="primary" icon="sign">Sign an app</LinkButton> : null}
      />
      <Async value={dash}>
        {(d) => (
          <>
            {d.expiringCertificates.length || d.expiringProfiles.length ? (
              <Note tone="warn" title="Expiring soon">
                <ul>
                  {d.expiringCertificates.map((c) => (
                    <li key={`c${c.id}`}>
                      <Link to={`/certificates/${c.id}`}>{c.name}</Link> (certificate) expires {date(c.notAfter)} — {daysUntil(c.notAfter)} days left
                    </li>
                  ))}
                  {d.expiringProfiles.map((p) => (
                    <li key={`p${p.id}`}>
                      <Link to={`/profiles/${p.id}`}>{p.name}</Link> (profile) expires {date(p.expires)} — {daysUntil(p.expires)} days left
                    </li>
                  ))}
                </ul>
              </Note>
            ) : null}
            {d.admin?.storageWarnings.length ? (
              <Note tone="warn" title="Storage">
                <ul>
                  {d.admin.storageWarnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </Note>
            ) : null}
            <div className="grid-2">
              <Section title="Overview">
                <StatList label="Overview">
                  <Stat label="Active jobs" value={d.activeJobs} to="/jobs?status=active" tone={d.activeJobs ? 'accent' : undefined} />
                  <Stat label="Queued" value={d.queuedJobs} to="/jobs?status=queued" />
                  <Stat label="Failed" value={d.failedJobs} to="/jobs?status=failed" tone={d.failedJobs ? 'danger' : undefined} />
                  <Stat label="Signed IPAs" value={d.signed} to="/downloads" />
                  <Stat label="Uploaded IPAs" value={d.ipas} to="/ipas" />
                  <Stat label="Usable certificates" value={`${d.usableCertificates} of ${d.certificates}`} to="/certificates" />
                </StatList>
              </Section>
              <Section title="Status">
                <ul className="list" aria-label="Status">
                  <li>
                    <div className="row">
                      <span className="row-icon" aria-hidden>
                        <Icon name="storage" size={18} />
                      </span>
                      <div className="row-main">
                        <span className="row-title">Storage</span>
                        <Meter
                          label={<span className="visually-hidden">Your files</span>}
                          value={d.storage.bytes}
                          max={d.storage.quotaBytes || d.storage.bytes}
                          detail={d.storage.quotaBytes ? `${bytes(d.storage.bytes)} of ${bytes(d.storage.quotaBytes)}` : `${bytes(d.storage.bytes)}, no quota`}
                        />
                      </div>
                    </div>
                  </li>
                  {d.anisette ? (
                    <li>
                      <Link to={can('appleid.use') ? '/apple' : '/admin/anisette'} className="row">
                        <span className="row-icon" aria-hidden>
                          <Icon name="server" size={18} />
                        </span>
                        <div className="row-main">
                          <span className="row-title">Anisette</span>
                          <span className="row-sub">Mode: {d.anisette.mode}</span>
                        </div>
                        <div className="row-side">
                          <Badge tone={d.anisette.healthy > 0 ? 'ok' : 'danger'}>{d.anisette.healthy > 0 ? `${d.anisette.healthy} healthy` : 'No healthy server'}</Badge>
                          <span className="chev">
                            <Icon name="chevron" size={16} />
                          </span>
                        </div>
                      </Link>
                    </li>
                  ) : null}
                  {d.admin ? (
                    <li>
                      <Link to="/admin/jobs" className="row">
                        <span className="row-icon" aria-hidden>
                          <Icon name="jobs" size={18} />
                        </span>
                        <div className="row-main">
                          <span className="row-title">Server</span>
                          <span className="row-sub">
                            {d.admin.users} user{d.admin.users === 1 ? '' : 's'}
                          </span>
                        </div>
                        <div className="row-side">
                          <Badge tone="accent">{d.admin.running} running</Badge>
                          <Badge tone="info">{d.admin.queued} queued</Badge>
                          <span className="chev">
                            <Icon name="chevron" size={16} />
                          </span>
                        </div>
                      </Link>
                    </li>
                  ) : null}
                </ul>
              </Section>
            </div>
            <Section title="Recent activity" actions={<LinkButton to="/jobs" size="sm" variant="ghost">All history</LinkButton>}>
              {d.recentJobs.length ? (
                <ul className="list">
                  {d.recentJobs.map((j) => (
                    <JobRow key={j.id} job={j} />
                  ))}
                </ul>
              ) : (
                <Empty title="No signing jobs yet" action={can('sign.personal', 'sign.assigned') ? <LinkButton to="/sign" variant="primary">Sign an app</LinkButton> : null}>
                  Upload an IPA and choose a certificate and profile to sign it.
                </Empty>
              )}
            </Section>
          </>
        )}
      </Async>
    </>
  );
}
