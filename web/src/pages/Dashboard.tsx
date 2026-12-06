import { useApi, useDocumentTitle } from '../lib/hooks';
import { bytes, date, daysUntil, relative } from '../lib/format';
import { Link } from '../lib/router';
import { useSession } from '../lib/session';
import type { Dashboard as DashboardData, Job } from '../lib/types';
import { Icon } from '../components/Icon';
import { Async, Badge, Empty, JobStatusBadge, LinkButton, Meter, Note, PageHeader, Section, Stat } from '../components/ui';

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
            <div className="stats">
              <Stat label="Active jobs" value={d.activeJobs} to="/jobs?status=active" />
              <Stat label="Queued" value={d.queuedJobs} to="/jobs?status=queued" />
              <Stat label="Failed" value={d.failedJobs} to="/jobs?status=failed" />
              <Stat label="Signed IPAs" value={d.signed} to="/downloads" />
              <Stat label="Uploaded IPAs" value={d.ipas} to="/ipas" />
              <Stat label="Usable certificates" value={`${d.usableCertificates} / ${d.certificates}`} to="/certificates" />
            </div>
            <div className="grid-2">
              <Section title="Storage">
                <div className="panel panel-body">
                  <Meter
                    label="Your files"
                    value={d.storage.bytes}
                    max={d.storage.quotaBytes || d.storage.bytes}
                    detail={d.storage.quotaBytes ? `${bytes(d.storage.bytes)} of ${bytes(d.storage.quotaBytes)}` : `${bytes(d.storage.bytes)}, no quota`}
                  />
                </div>
              </Section>
              {d.anisette ? (
                <Section title="Anisette">
                  <div className="panel panel-body">
                    <div className="row-wrap">
                      <Badge tone={d.anisette.healthy > 0 ? 'ok' : 'danger'}>{d.anisette.healthy > 0 ? `${d.anisette.healthy} healthy server${d.anisette.healthy === 1 ? '' : 's'}` : 'No healthy server'}</Badge>
                      <span className="faint">Mode: {d.anisette.mode}</span>
                    </div>
                    {can('appleid.use') ? <Link to="/apple">Apple ID and Anisette</Link> : <Link to="/admin/anisette">Manage servers</Link>}
                  </div>
                </Section>
              ) : null}
              {d.admin ? (
                <Section title="Server">
                  <div className="panel panel-body">
                    <div className="row-wrap">
                      <Badge tone="accent">{d.admin.running} running</Badge>
                      <Badge tone="info">{d.admin.queued} queued</Badge>
                      <Badge>{d.admin.users} users</Badge>
                    </div>
                    <Link to="/admin/jobs">All signing jobs</Link>
                  </div>
                </Section>
              ) : null}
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
