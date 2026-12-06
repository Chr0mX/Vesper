import { useEffect, useState } from 'react';
import { del, errorMessage, get, patch, post, put, qs } from '../../lib/api';
import { bytes, dateTime, duration, relative } from '../../lib/format';
import { useAction, useApi, useDocumentTitle } from '../../lib/hooks';
import { Link } from '../../lib/router';
import { useSession } from '../../lib/session';
import type { AdminSettings, AnisetteAdminStatus, AnisetteServer, FirewallResult, AuditEntry, Backup, Diagnostics, RuntimeSettings, StorageUsage, TlsStatus } from '../../lib/types';
import { Async, Badge, Button, Check, CopyButton, Details, Dialog, DownloadButton, Empty, ErrorNote, Field, KV, Meter, Note, PageHeader, Section, Segmented, Stat, StatList, useConfirm, useToast } from '../../components/ui';
import { RuntimeAdmin } from '../Tweaks';

type Tone = 'ok' | 'warn' | 'danger' | 'neutral' | 'accent';

/** Server health values: ok, unknown (not checked yet), timeout, unavailable (HTTP 503), error. */
function healthTone(h: string): Tone {
  if (h === 'ok') return 'ok';
  if (h === 'unknown') return 'neutral';
  if (h === 'timeout' || h === 'unavailable') return 'warn';
  return 'danger';
}

// ------------------------------------------------------------------- Anisette

type ServerFilter = 'all' | 'healthy' | 'problems' | 'disabled';

const HEALTH_LABEL: Record<string, string> = { ok: 'Healthy', unknown: 'Not checked', timeout: 'Timed out', unavailable: 'Unavailable', error: 'Error' };

/** Enabled before disabled, healthy before the rest, then fastest first. */
function serverOrder(a: AnisetteServer, b: AnisetteServer) {
  if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
  const ah = a.health === 'ok' ? 0 : a.health === 'unknown' ? 1 : 2;
  const bh = b.health === 'ok' ? 0 : b.health === 'unknown' ? 1 : 2;
  if (ah !== bh) return ah - bh;
  return (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity) || a.name.localeCompare(b.name);
}

function matchesFilter(sv: AnisetteServer, f: ServerFilter) {
  if (f === 'healthy') return sv.enabled && sv.health === 'ok';
  if (f === 'problems') return sv.enabled && sv.health !== 'ok' && sv.health !== 'unknown';
  if (f === 'disabled') return !sv.enabled;
  return true;
}

export function AnisetteAdminPage() {
  useDocumentTitle('Anisette servers');
  const { can } = useSession();
  const st = useApi<AnisetteAdminStatus>('/api/admin/anisette');
  const act = useAction();
  const toast = useToast();
  const confirm = useConfirm();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [filter, setFilter] = useState<ServerFilter>('all');
  const [search, setSearch] = useState('');
  const [listUrl, setListUrl] = useState<string | null>(null);
  const canSettings = can('admin.settings');

  const run = (fn: () => Promise<unknown>, done?: string) =>
    act.run(async () => {
      await fn();
      st.reload();
      if (done) toast(done);
    });
  const sync = () =>
    run(async () => {
      const r = await post<{ added: number; total: number }>('/api/admin/anisette/sync');
      toast(`Server list: ${r.total} servers, ${r.added} new`);
    });

  return (
    <>
      <PageHeader
        title="Anisette servers"
        subtitle="Apple ID sign-in needs Anisette data. Vesper uses a local provider when the platform supports it, otherwise remote servers, with failover."
        actions={
          <Button icon="refresh" pending={act.pending} onClick={() => void run(() => post('/api/admin/anisette/check-all'), 'All servers checked')}>
            Check all
          </Button>
        }
      />
      <ErrorNote error={act.error} />
      <Async value={st}>
        {(s) => {
          const q = search.trim().toLowerCase();
          const shown = s.servers.filter((sv) => matchesFilter(sv, filter) && (!q || sv.name.toLowerCase().includes(q) || sv.url.toLowerCase().includes(q))).sort(serverOrder);
          const groups = [
            { key: 'list', title: 'From the server list', items: shown.filter((sv) => sv.source === 'list') },
            { key: 'manual', title: 'Added by hand', items: shown.filter((sv) => sv.source !== 'list') },
          ].filter((g) => g.items.length);
          const count = (f: ServerFilter) => s.servers.filter((sv) => matchesFilter(sv, f)).length;
          const manual = s.mode === 'manual';
          return (
            <>
              <Section title="Status">
                <div className="panel panel-body">
                  <KV
                    items={[
                      ['Mode', manual ? 'Manual: one chosen server' : s.mode === 'auto' ? 'Automatic' : s.mode === 'local' ? 'Local provider only' : 'Remote servers'],
                      ['Provider in use', s.provider],
                      ['Healthy servers', `${s.healthy} of ${s.servers.length}`],
                      ['Failover', s.failover ? 'On: another healthy server is tried when one fails' : 'Off'],
                      ['Selected server', s.selectedServer ? `${s.selectedServer.name} (${s.selectedServer.url})` : 'none'],
                      ['Local provider', `${s.local.supported ? 'available' : 'not available'} — ${s.local.detail}`],
                      ['Last error', s.lastError ? `${relative(s.lastError.ts)}: ${s.lastError.message}${s.lastError.serverUrl ? ` (${s.lastError.serverUrl})` : ''}` : 'none'],
                    ]}
                  />
                </div>
              </Section>

              <Section title="Server list" hint="A JSON list of servers that Vesper downloads and keeps in sync. Servers dropped from the list are disabled, not deleted.">
                <div className="panel panel-body">
                  <KV
                    items={[
                      ['Address', s.listUrl ? <span className="mono">{s.listUrl}</span> : 'not set'],
                      ['Last sync', s.lastSyncAt ? `${dateTime(s.lastSyncAt)}${s.lastSyncError ? ` — ${s.lastSyncError}` : ''}` : 'never'],
                      ['Servers from the list', String(s.servers.filter((sv) => sv.source === 'list').length)],
                    ]}
                  />
                  {canSettings ? (
                    <form
                      className="inline-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const next = (listUrl ?? s.listUrl).trim();
                        void run(async () => {
                          await put('/api/admin/settings', { runtime: { anisette: { listUrl: next } } });
                          setListUrl(null);
                          if (next) {
                            const r = await post<{ added: number; total: number }>('/api/admin/anisette/sync');
                            toast(`Server list: ${r.total} servers, ${r.added} new`);
                          } else toast('Server list turned off');
                        });
                      }}
                    >
                      <Field label="List address" help="Leave empty to stop syncing.">
                        {(p) => <input className="input" {...p} type="url" placeholder="https://servers.sidestore.io/servers.json" value={listUrl ?? s.listUrl} onChange={(e) => setListUrl(e.target.value)} spellCheck={false} autoCapitalize="off" />}
                      </Field>
                      <div className="form-actions">
                        <Button type="submit" pending={act.pending} disabled={listUrl === null || listUrl.trim() === s.listUrl}>
                          Save and sync
                        </Button>
                        <Button icon="refresh" pending={act.pending} disabled={!s.listUrl} onClick={() => void sync()}>
                          Sync now
                        </Button>
                      </div>
                    </form>
                  ) : s.listUrl ? (
                    <div className="form-actions">
                      <Button icon="refresh" pending={act.pending} onClick={() => void sync()}>
                        Sync now
                      </Button>
                    </div>
                  ) : null}
                </div>
              </Section>

              <Section title="Servers" hint={`${s.servers.length} in total, ${s.healthy} healthy`}>
                <div className="list-toolbar">
                  <Segmented
                    label="Show servers"
                    value={filter}
                    onChange={setFilter}
                    options={[
                      { value: 'all', label: `All ${count('all')}` },
                      { value: 'healthy', label: `Healthy ${count('healthy')}` },
                      { value: 'problems', label: `Problems ${count('problems')}` },
                      { value: 'disabled', label: `Disabled ${count('disabled')}` },
                    ]}
                  />
                  <input className="input search" type="search" aria-label="Search servers" placeholder="Search name or address" value={search} onChange={(e) => setSearch(e.target.value)} autoCapitalize="off" spellCheck={false} />
                </div>
                {groups.length ? (
                  groups.map((g) => (
                    <div key={g.key} className="stack">
                      <h3 className="group-title">
                        {g.title} <span className="faint">{g.items.length}</span>
                      </h3>
                      <ul className="list server-list">
                        {g.items.map((sv) => {
                          const tone = healthTone(sv.health);
                          const chosen = manual && s.selectedServer?.id === sv.id;
                          return (
                            <li key={sv.id} className={`server-row${sv.enabled ? '' : ' off'}`}>
                              <span className={`health-dot ${tone}`} aria-hidden />
                              <div className="row-main">
                                <span className="row-title">
                                  {sv.name}
                                  {s.selectedServer?.id === sv.id ? <Badge tone="accent">{chosen ? 'chosen' : 'in use'}</Badge> : null}
                                  {!sv.enabled ? <Badge>disabled</Badge> : null}
                                </span>
                                <span className="row-sub mono">{sv.url}</span>
                                <span className="server-facts">
                                  <Badge tone={tone}>{HEALTH_LABEL[sv.health] ?? sv.health}</Badge>
                                  <span>{sv.latencyMs !== null ? `${sv.latencyMs} ms` : '— ms'}</span>
                                  <span>{sv.lastCheckAt ? `checked ${relative(sv.lastCheckAt)}` : 'never checked'}</span>
                                </span>
                                {sv.lastError && sv.health !== 'ok' ? <span className="row-error">{sv.lastError}</span> : null}
                              </div>
                              <div className="server-actions">
                                <Button size="sm" pending={act.pending} onClick={() => void run(() => post(`/api/admin/anisette/servers/${sv.id}/check`))}>
                                  Check
                                </Button>
                                {canSettings && sv.enabled && !chosen ? (
                                  <Button
                                    size="sm"
                                    pending={act.pending}
                                    onClick={() => void run(() => put('/api/admin/settings', { runtime: { anisette: { mode: 'manual', manualServerId: sv.id } } }), `${sv.name} is now the only server used`)}
                                  >
                                    Use only this
                                  </Button>
                                ) : null}
                                {canSettings && chosen ? (
                                  <Button size="sm" pending={act.pending} onClick={() => void run(() => put('/api/admin/settings', { runtime: { anisette: { mode: 'auto' } } }), 'Back to automatic selection')}>
                                    Use all again
                                  </Button>
                                ) : null}
                                <Button size="sm" pending={act.pending} onClick={() => void run(() => patch(`/api/admin/anisette/servers/${sv.id}`, { enabled: !sv.enabled }))}>
                                  {sv.enabled ? 'Disable' : 'Enable'}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost-danger"
                                  onClick={async () => {
                                    if (await confirm({ title: `Remove ${sv.name}?`, body: sv.source === 'list' ? 'It comes back at the next sync if the list still has it. Disable it to keep it out.' : undefined, confirm: 'Remove', danger: true })) void run(() => del(`/api/admin/anisette/servers/${sv.id}`));
                                  }}
                                >
                                  Remove
                                </Button>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ))
                ) : s.servers.length ? (
                  <Empty title="No server matches">Change the filter or the search.</Empty>
                ) : (
                  <Empty title="No remote servers">Add one below, or set a server list address above.</Empty>
                )}
                <form
                  className="panel panel-body form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run(async () => {
                      await post('/api/admin/anisette/servers', { name: name.trim() || undefined, url: url.trim() });
                      setName('');
                      setUrl('');
                    }, 'Server added and checked');
                  }}
                >
                  <h3 className="group-title">Add a server by hand</h3>
                  <div className="fields-2">
                    <Field label="Address">
                      {(p) => <input className="input" {...p} type="url" required placeholder="https://anisette.example.org" value={url} onChange={(e) => setUrl(e.target.value)} autoCapitalize="off" spellCheck={false} />}
                    </Field>
                    <Field label="Name (optional)">{(p) => <input className="input" {...p} maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />}</Field>
                  </div>
                  <div className="form-actions">
                    <Button type="submit" icon="plus" pending={act.pending}>
                      Add server
                    </Button>
                  </div>
                </form>
              </Section>
              {s.failovers.length ? (
                <Section title="Recent failovers">
                  <ul className="list">
                    {s.failovers.map((f, i) => (
                      <li key={i} className="row">
                        <div className="row-main">
                          <span className="row-title">{f.message}</span>
                          <span className="row-sub">
                            {dateTime(f.ts)}
                            {f.server_url ? ` · ${f.server_url}` : ''}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                </Section>
              ) : null}
              <Section title="Events">
                {s.events.length ? (
                  <div className="table-wrap">
                    <table className="data">
                      <thead>
                        <tr>
                          <th scope="col">Time</th>
                          <th scope="col">Event</th>
                          <th scope="col">Server</th>
                          <th scope="col">Message</th>
                        </tr>
                      </thead>
                      <tbody>
                        {s.events.map((ev) => (
                          <tr key={ev.id}>
                            <td className="nowrap">{dateTime(ev.ts)}</td>
                            <td>{ev.kind}</td>
                            <td className="mono">{ev.server_url ?? '—'}</td>
                            <td>{ev.message}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <Empty title="No events yet" />
                )}
              </Section>
            </>
          );
        }}
      </Async>
    </>
  );
}

// ---------------------------------------------------------------------- audit

function toDayStart(v: string) {
  return v ? String(new Date(`${v}T00:00:00`).getTime()) : '';
}
function toDayEnd(v: string) {
  return v ? String(new Date(`${v}T23:59:59.999`).getTime()) : '';
}

export function AuditPage() {
  useDocumentTitle('Audit log');
  const [action, setAction] = useState('');
  const [user, setUser] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [applied, setApplied] = useState({ action: '', user: '', from: '', to: '' });
  const [older, setOlder] = useState<AuditEntry[]>([]);
  const [more, setMore] = useState<{ pending: boolean; done: boolean; error: string | null }>({ pending: false, done: false, error: null });
  const PAGE = 100;
  const base = { action: applied.action, user: applied.user, from: toDayStart(applied.from), to: toDayEnd(applied.to), limit: PAGE };
  const first = useApi<AuditEntry[]>(`/api/admin/audit${qs(base)}`);
  useEffect(() => {
    setOlder([]);
    setMore({ pending: false, done: false, error: null });
  }, [applied]);
  const rows = [...(first.data ?? []), ...older];

  const loadMore = async () => {
    const last = rows[rows.length - 1];
    if (!last) return;
    setMore((m) => ({ ...m, pending: true, error: null }));
    try {
      const page = await get<AuditEntry[]>(`/api/admin/audit${qs({ ...base, before: last.id })}`);
      setOlder((o) => [...o, ...page]);
      setMore({ pending: false, done: page.length < PAGE, error: null });
    } catch (e) {
      setMore({ pending: false, done: false, error: errorMessage(e) });
    }
  };

  return (
    <>
      <PageHeader title="Audit log" subtitle="Security-relevant actions. Passwords, keys and tokens are never recorded." />
      <form
        className="panel panel-body form"
        onSubmit={(e) => {
          e.preventDefault();
          setApplied({ action: action.trim(), user: user.trim(), from, to });
        }}
      >
        <div className="fields-2">
          <Field label="Action starts with" help="For example user., job., certificate. or auth.login">
            {(p) => <input className="input" {...p} value={action} onChange={(e) => setAction(e.target.value)} autoCapitalize="off" spellCheck={false} />}
          </Field>
          <Field label="Username">{(p) => <input className="input" {...p} value={user} onChange={(e) => setUser(e.target.value)} autoCapitalize="off" spellCheck={false} />}</Field>
          <Field label="From">{(p) => <input className="input" {...p} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />}</Field>
          <Field label="To">{(p) => <input className="input" {...p} type="date" value={to} onChange={(e) => setTo(e.target.value)} />}</Field>
        </div>
        <div className="form-actions">
          <Button
            onClick={() => {
              setAction('');
              setUser('');
              setFrom('');
              setTo('');
              setApplied({ action: '', user: '', from: '', to: '' });
            }}
          >
            Clear
          </Button>
          <Button type="submit" variant="primary" icon="search">
            Filter
          </Button>
        </div>
      </form>
      <Async value={first} empty={(l) => (l.length ? null : <Empty title="No matching entries" />)}>
        {() => (
          <>
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col">User</th>
                    <th scope="col">Action</th>
                    <th scope="col">Target</th>
                    <th scope="col">Address</th>
                    <th scope="col">Details</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id}>
                      <td style={{ whiteSpace: 'nowrap' }}>{dateTime(r.ts)}</td>
                      <td>{r.username ?? <span className="faint">system</span>}</td>
                      <td className="mono">{r.action}</td>
                      <td>{r.targetType ? `${r.targetType}${r.targetId !== null ? ` #${r.targetId}` : ''}` : '—'}</td>
                      <td className="mono">{r.ip ?? '—'}</td>
                      <td>
                        {r.details ? (
                          <details className="details">
                            <summary>Show</summary>
                            <pre className="json">{JSON.stringify(r.details, null, 2)}</pre>
                          </details>
                        ) : (
                          '—'
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {(first.data?.length ?? 0) >= PAGE && !more.done ? (
              <Button block pending={more.pending} onClick={() => void loadMore()}>
                Load older entries
              </Button>
            ) : null}
            <ErrorNote error={more.error} />
          </>
        )}
      </Async>
    </>
  );
}

// -------------------------------------------------------------------- storage

const DIR_LABELS: Record<string, string> = {
  ipas: 'IPA library',
  signed: 'Signed apps',
  uploads: 'Unfinished uploads',
  temp: 'Temporary files',
  certificates: 'Certificates',
  profiles: 'Profiles',
  tweaks: 'Tweaks',
  backups: 'Backups',
  database: 'Database',
  logs: 'Logs',
};

export function StoragePage() {
  useDocumentTitle('Storage');
  const [fresh, setFresh] = useState(0);
  const usage = useApi<StorageUsage>(`/api/admin/storage${fresh ? qs({ fresh: true, t: fresh }) : ''}`);
  const [cleaning, setCleaning] = useState(false);
  const [scope, setScope] = useState({ temp: true, uploads: true, outputs: true });
  const act = useAction();
  const toast = useToast();
  return (
    <>
      <PageHeader title="Storage" subtitle={usage.data ? `Measured ${relative(usage.data.computedAt)}` : undefined} actions={
        <>
          <Button icon="refresh" onClick={() => setFresh(Date.now())} pending={usage.loading && !!fresh}>
            Measure again
          </Button>
          <Button variant="primary" onClick={() => setCleaning(true)}>
            Clean up
          </Button>
        </>
      } />
      <Async value={usage}>
        {(u) => {
          const total = Object.values(u.dirs).reduce((n, d) => n + d.bytes, 0);
          return (
            <>
              {u.warnings.map((w) => (
                <Note key={w} tone="warn">
                  {w}
                </Note>
              ))}
              {u.disk ? (
                <Section title="Disk">
                  <div className="panel panel-body">
                    <Meter label="Used on the data drive" value={u.disk.total - u.disk.free} max={u.disk.total} detail={`${bytes(u.disk.free)} free of ${bytes(u.disk.total)}`} />
                  </div>
                </Section>
              ) : null}
              <Section title="Vesper data" hint={`${bytes(total)} in total`}>
                <div className="table-wrap">
                  <table className="data">
                    <thead>
                      <tr>
                        <th scope="col">Area</th>
                        <th scope="col">Size</th>
                        <th scope="col">Files</th>
                        <th scope="col">Folder</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.entries(u.dirs).map(([k, d]) => (
                        <tr key={k}>
                          <td>{DIR_LABELS[k] ?? k}</td>
                          <td>{bytes(d.bytes)}</td>
                          <td>{d.files}</td>
                          <td className="mono">{d.path}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Section>
              <Section title="Per user">
                {u.users.length ? (
                  <div className="panel panel-body stack">
                    {u.users.map((x) =>
                      x.quotaMb > 0 ? (
                        <Meter key={x.id} label={x.username} value={x.bytes} max={x.quotaMb * 1024 * 1024} detail={`${bytes(x.bytes)} of ${x.quotaMb} MB`} />
                      ) : (
                        <div key={x.id} className="row-wrap" style={{ justifyContent: 'space-between' }}>
                          <span>{x.username}</span>
                          <span className="muted">{bytes(x.bytes)} · no quota</span>
                        </div>
                      ),
                    )}
                  </div>
                ) : (
                  <Empty title="No users" />
                )}
              </Section>
            </>
          );
        }}
      </Async>
      <Dialog
        open={cleaning}
        title="Clean up storage"
        onClose={() => setCleaning(false)}
        footer={
          <>
            <Button onClick={() => setCleaning(false)}>Cancel</Button>
            <Button
              variant="primary"
              pending={act.pending}
              disabled={!scope.temp && !scope.uploads && !scope.outputs}
              onClick={() =>
                act.run(async () => {
                  const r = await post<{ tempRemoved: number; uploadsRemoved: number; outputsRemoved: number }>('/api/admin/storage/cleanup', scope);
                  setCleaning(false);
                  toast(`Removed ${r.tempRemoved} temporary items, ${r.uploadsRemoved} stale uploads and ${r.outputsRemoved} expired signed apps`);
                  setFresh(Date.now());
                })
              }
            >
              Clean up
            </Button>
          </>
        }
      >
        <p className="muted">Only items past the retention periods in the configuration file are removed. Folders of running jobs and the IPA library are never touched.</p>
        <Check checked={scope.temp} onChange={(v) => setScope((s) => ({ ...s, temp: v }))} label="Temporary work files" />
        <Check checked={scope.uploads} onChange={(v) => setScope((s) => ({ ...s, uploads: v }))} label="Abandoned uploads" />
        <Check checked={scope.outputs} onChange={(v) => setScope((s) => ({ ...s, outputs: v }))} label="Expired signed apps" />
        <ErrorNote error={act.error} />
      </Dialog>
    </>
  );
}

// ------------------------------------------------------------------- settings

function NumberField({ label, help, value, min, max, onChange }: { label: string; help?: string; value: number; min: number; max: number; onChange: (v: number) => void }) {
  return (
    <Field label={label} help={help}>
      {(p) => <input className="input" {...p} type="number" inputMode="numeric" required min={min} max={max} value={Number.isFinite(value) ? value : ''} onChange={(e) => onChange(e.target.value === '' ? NaN : Number(e.target.value))} />}
    </Field>
  );
}

function RuntimeSettingsForm({ initial, onSaved }: { initial: RuntimeSettings; onSaved: (r: RuntimeSettings) => void }) {
  const { can } = useSession();
  const [s, setS] = useState<RuntimeSettings>(initial);
  const act = useAction();
  const toast = useToast();
  const servers = useApi<AnisetteAdminStatus>(can('admin.anisette') ? '/api/admin/anisette' : null);
  const set = <K extends keyof RuntimeSettings>(k: K, v: RuntimeSettings[K]) => setS((x) => ({ ...x, [k]: v }));
  const setBackup = <K extends keyof RuntimeSettings['backup']>(k: K, v: RuntimeSettings['backup'][K]) => setS((x) => ({ ...x, backup: { ...x.backup, [k]: v } }));
  const setAnis = <K extends keyof RuntimeSettings['anisette']>(k: K, v: RuntimeSettings['anisette'][K]) => setS((x) => ({ ...x, anisette: { ...x.anisette, [k]: v } }));

  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        void act.run(async () => {
          const r = await put<{ runtime: RuntimeSettings }>('/api/admin/settings', { runtime: s });
          setS(r.runtime);
          onSaved(r.runtime);
          toast('Settings saved');
        });
      }}
    >
      <Section title="Signing and installation">
        <div className="panel panel-body form">
          <div className="fields-2">
            <NumberField label="Install link lifetime (minutes)" value={s.installLinkMinutes} min={5} max={1440} onChange={(v) => set('installLinkMinutes', v)} />
            <NumberField label="Concurrent jobs per user" help="Default for users without their own limit." value={s.defaultMaxConcurrentJobs} min={1} max={32} onChange={(v) => set('defaultMaxConcurrentJobs', v)} />
            <NumberField label="Revocation check interval (hours)" value={s.revocationCheckHours} min={1} max={168} onChange={(v) => set('revocationCheckHours', v)} />
            <NumberField label="Expiry warning (days)" value={s.expiryWarningDays} min={1} max={90} onChange={(v) => set('expiryWarningDays', v)} />
          </div>
          <Check
            checked={s.blockUnknownRevocation}
            onChange={(v) => set('blockUnknownRevocation', v)}
            label="Block signing when revocation status is unknown"
            help="When off, signing continues with a warning if Apple's OCSP responder cannot be reached."
          />
        </div>
      </Section>
      <Section title="Storage">
        <div className="panel panel-body fields-2">
          <NumberField label="Default storage quota (MB)" help="0 means unlimited." value={s.defaultStorageQuotaMb} min={0} max={10000000} onChange={(v) => set('defaultStorageQuotaMb', v)} />
          <NumberField label="Warn at (% of quota or disk)" value={s.storageWarningPercent} min={50} max={99} onChange={(v) => set('storageWarningPercent', v)} />
        </div>
      </Section>
      <Section title="Scheduled backups" id="backup">
        <div className="panel panel-body form">
          <Check checked={s.backup.enabled} onChange={(v) => setBackup('enabled', v)} label="Create backups on a schedule" />
          <div className="fields-2">
            <NumberField label="Every (hours)" value={s.backup.intervalHours} min={1} max={720} onChange={(v) => setBackup('intervalHours', v)} />
            <NumberField label="Keep the newest" value={s.backup.keep} min={1} max={365} onChange={(v) => setBackup('keep', v)} />
          </div>
          <Check checked={s.backup.includeIpas} onChange={(v) => setBackup('includeIpas', v)} label="Include the IPA library" help="Makes backups much larger." />
          <Field label="Destination folder" help="Absolute path on the server, for example D:\VesperBackups. Empty uses the data folder.">
            {(p) => <input className="input" {...p} value={s.backup.destination} onChange={(e) => setBackup('destination', e.target.value)} spellCheck={false} autoCapitalize="off" />}
          </Field>
        </div>
      </Section>
      <Section title="Anisette" id="anisette">
        <div className="panel panel-body form">
          <Field label="Mode">
            {(p) => (
              <select className="input" {...p} value={s.anisette.mode} onChange={(e) => setAnis('mode', e.target.value as RuntimeSettings['anisette']['mode'])}>
                <option value="auto">Automatic (local when supported, otherwise remote)</option>
                <option value="local">Local only</option>
                <option value="remote">Remote servers only</option>
                <option value="manual">One chosen server</option>
              </select>
            )}
          </Field>
          {s.anisette.mode === 'manual' ? (
            <Field label="Server">
              {(p) =>
                servers.data ? (
                  <select className="input" {...p} required value={s.anisette.manualServerId ?? ''} onChange={(e) => setAnis('manualServerId', e.target.value ? Number(e.target.value) : null)}>
                    <option value="">Choose…</option>
                    {servers.data.servers.map((sv) => (
                      <option key={sv.id} value={sv.id}>
                        {sv.name} ({sv.url})
                      </option>
                    ))}
                  </select>
                ) : (
                  <input className="input" {...p} type="number" min={1} required placeholder="Server ID" value={s.anisette.manualServerId ?? ''} onChange={(e) => setAnis('manualServerId', e.target.value ? Number(e.target.value) : null)} />
                )
              }
            </Field>
          ) : null}
          <Field label="Server list address" help="A JSON list of public Anisette servers, refreshed on a schedule. Empty turns syncing off.">
            {(p) => <input className="input" {...p} type="url" value={s.anisette.listUrl} onChange={(e) => setAnis('listUrl', e.target.value)} spellCheck={false} autoCapitalize="off" />}
          </Field>
          <NumberField label="Refresh the list every (hours)" value={s.anisette.refreshHours} min={1} max={720} onChange={(v) => setAnis('refreshHours', v)} />
          <Check checked={s.anisette.failover} onChange={(v) => setAnis('failover', v)} label="Fail over to another healthy server" />
        </div>
      </Section>
      <div className="form-actions">
        <Button type="submit" variant="primary" pending={act.pending}>
          Save settings
        </Button>
      </div>
      <ErrorNote error={act.error} />
    </form>
  );
}

const FIREWALL_NOTE: Record<FirewallResult, string | null> = {
  updated: 'The Windows firewall rule now allows the new port.',
  none: 'There is no Vesper firewall rule. If other devices cannot connect, run start.bat once on the PC; it adds the rule.',
  failed: 'Vesper could not change the Windows firewall rule because it runs without administrator rights. Run start.bat once on the PC; it updates the rule.',
  'not-windows': null,
  unchanged: null,
};

function PortSection({ port: initialPort }: { port: number | null }) {
  const [port, setPort] = useState(initialPort);
  const [value, setValue] = useState(initialPort ? String(initialPort) : '');
  const act = useAction();
  const confirm = useConfirm();
  const [done, setDone] = useState<{ port: number; firewall: FirewallResult } | null>(null);
  const host = location.hostname;
  const target = (p: number) => `${location.protocol}//${host}${p === 443 && location.protocol === 'https:' ? '' : `:${p}`}/`;
  const next = Number(value);
  const valid = Number.isInteger(next) && next >= 1 && next <= 65535;
  return (
    <Section title="Port" id="port" hint="One port serves the app over HTTPS and the device trust page over plain HTTP.">
      <div className="panel panel-body">
        <KV
          items={[
            ['Port now', port ?? 'unknown'],
            ['App', <span className="mono" key="a">{port ? `https://${host}:${port}/` : '—'}</span>],
            ['Device trust page', <span className="mono" key="t">{port ? `http://${host}:${port}/trust` : '—'}</span>],
          ]}
        />
        {done ? (
          <Note tone="ok" title={`Vesper now listens on port ${done.port}`}>
            <p>{FIREWALL_NOTE[done.firewall] ?? 'The new port is saved for the next start too.'}</p>
            <p>
              <a href={target(done.port)}>Open {target(done.port)}</a>
            </p>
          </Note>
        ) : null}
        <form
          className="inline-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!valid || next === port) return;
            const ok = await confirm({
              title: `Move Vesper to port ${next}?`,
              body: 'Vesper starts listening on the new port right away and stops accepting new connections on this one. A home-screen app on an iPhone belongs to its address: open the new address in Safari and add it to the home screen again, then turn notifications on again. Install links made before the change stop working.',
              confirm: 'Change port',
            });
            if (!ok) return;
            await act.run(async () => {
              const r = await put<{ port: number; previous: number; firewall: FirewallResult }>('/api/admin/server/port', { port: next });
              setDone({ port: r.port, firewall: r.firewall });
              setPort(r.port);
            });
          }}
        >
          <Field label="New port" help="1024 to 65535 is safest; lower ports may need administrator rights. Saved to the configuration file and used at every start.">
            {(p) => <input className="input narrow" {...p} type="number" inputMode="numeric" min={1} max={65535} required value={value} onChange={(e) => setValue(e.target.value)} />}
          </Field>
          <div className="form-actions">
            <Button type="submit" variant="primary" pending={act.pending} disabled={!valid || next === port}>
              Change port
            </Button>
          </div>
          <ErrorNote error={act.error} />
        </form>
      </div>
    </Section>
  );
}

function ProxySection({ proxy: initial }: { proxy: AdminSettings['proxy'] }) {
  const [saved, setSaved] = useState({ publicBaseUrl: initial.publicBaseUrl, trustedProxies: initial.trustedProxies });
  const [url, setUrl] = useState(initial.publicBaseUrl);
  const [proxies, setProxies] = useState(initial.trustedProxies.join(', '));
  const act = useAction();
  const toast = useToast();
  const list = proxies.split(/[\s,;]+/).filter(Boolean);
  const dirty = url.trim() !== saved.publicBaseUrl || list.join(',') !== saved.trustedProxies.join(',');
  const { seen } = initial;
  const viaProxy = seen.forwarded && seen.peer !== null && seen.ip !== seen.peer.replace(/^::ffff:/, '');
  return (
    <Section title="Reverse proxy" id="proxy" hint="For a public address through Cloudflare or Nginx Proxy Manager. Saved in the data folder, which git ignores. Changes apply at once.">
      <div className="panel panel-body">
        <KV
          items={[
            ['This page was reached as', <span className="mono" key="o">{seen.origin ?? 'unknown'}</span>],
            ['Connection from', <span className="mono" key="p">{seen.peer ?? 'unknown'}</span>],
            ['Client address used', <span className="mono" key="i">{seen.ip}</span>],
            ['Proxy recognised', viaProxy ? 'Yes: forwarded headers are used' : seen.forwarded ? 'No: forwarded headers are ignored (add the connecting address below)' : 'No proxy in front of this connection'],
          ]}
        />
        <form
          className="inline-form"
          onSubmit={async (e) => {
            e.preventDefault();
            await act.run(async () => {
              const r = await put<{ publicBaseUrl: string; trustedProxies: string[] }>('/api/admin/server/proxy', { publicBaseUrl: url.trim(), trustedProxies: list });
              setSaved(r);
              setUrl(r.publicBaseUrl);
              setProxies(r.trustedProxies.join(', '));
              toast('Proxy settings saved');
            });
          }}
        >
          <Field label="Trusted proxies" help="Address of the machine that connects to Vesper for the proxy, for example the Nginx Proxy Manager address (several allowed, separated by commas; ranges like 192.168.69.0/24 work). Only these may set the forwarded address and protocol.">
            {(p) => <input className="input" {...p} value={proxies} onChange={(e) => setProxies(e.target.value)} placeholder="192.168.69.101" spellCheck={false} autoCapitalize="off" />}
          </Field>
          <Field label="Public address" help="Used for install links only when a request carries no usable address. Direct LAN access keeps using its own address.">
            {(p) => <input className="input" {...p} type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://sign.example.com" spellCheck={false} autoCapitalize="off" />}
          </Field>
          <div className="form-actions">
            <Button type="submit" variant="primary" pending={act.pending} disabled={!dirty}>
              Save
            </Button>
          </div>
          <ErrorNote error={act.error} />
        </form>
      </div>
    </Section>
  );
}

function TlsSection() {
  const tls = useApi<TlsStatus>('/api/tls');
  const act = useAction();
  const confirm = useConfirm();
  const toast = useToast();
  return (
    <Section title="HTTPS certificate">
      <Async value={tls}>
        {(t) => (
          <div className="panel panel-body">
            <KV
              items={[
                ['Mode', t.mode],
                ['Names', t.names.join(', ') || '—'],
                ['Valid until', t.serverNotAfter ? dateTime(t.serverNotAfter) : '—'],
                ['CA fingerprint', t.caFingerprint ? <code key="f">{t.caFingerprint}</code> : '—'],
              ]}
            />
            {t.note ? <p className="faint">{t.note}</p> : null}
            {t.mode === 'local-ca' ? (
              <div className="actions">
                <Button
                  pending={act.pending}
                  onClick={async () => {
                    if (!(await confirm({ title: 'Issue a new server certificate?', body: 'The local CA stays the same, so devices that trust it keep working. The running server switches to the new certificate right away.', confirm: 'Issue certificate' }))) return;
                    await act.run(async () => {
                      await post('/api/admin/tls/regenerate');
                      tls.reload();
                      toast('New server certificate in use');
                    });
                  }}
                >
                  Issue a new server certificate
                </Button>
              </div>
            ) : null}
            <ErrorNote error={act.error} />
          </div>
        )}
      </Async>
    </Section>
  );
}

export function SystemSettingsPage() {
  useDocumentTitle('System settings');
  const { can } = useSession();
  const settings = useApi<AdminSettings>(can('admin.settings') ? '/api/admin/settings' : null);
  return (
    <>
      <PageHeader title="System settings" subtitle="Changes here apply immediately. Other values from the configuration file need a restart." />
      {can('admin.settings') ? (
        <Async value={settings}>
          {(d) => (
            <>
              <RuntimeSettingsForm initial={d.runtime} onSaved={(runtime) => settings.setData((x) => (x ? { ...x, runtime } : x))} />
              <PortSection port={d.listeningPort} />
              <ProxySection proxy={d.proxy} />
              <TlsSection />
              <Section title="Configuration file" hint={d.config.note}>
                <div className="panel panel-body">
                  <KV items={[['Key protection', d.config.keyProvider]]} />
                  <Details summary="Show configuration">
                    <pre className="json">{JSON.stringify({ ...d.config, note: undefined, keyProvider: undefined }, null, 2)}</pre>
                  </Details>
                </div>
              </Section>
            </>
          )}
        </Async>
      ) : null}
      {can('admin.tweaks') ? <RuntimeAdmin /> : null}
    </>
  );
}

// -------------------------------------------------------------------- backups

export function BackupsPage() {
  useDocumentTitle('Backup and recovery');
  const { can } = useSession();
  const data = useApi<{ backups: Backup[]; destination: string; schedule: RuntimeSettings['backup'] }>('/api/admin/backups');
  const [includeIpas, setIncludeIpas] = useState(false);
  const [verifying, setVerifying] = useState<Backup | null>(null);
  const [recoveryKey, setRecoveryKey] = useState('');
  const [result, setResult] = useState<{ ok: boolean; checks: string[] } | null>(null);
  const act = useAction();
  const verify = useAction();
  const toast = useToast();
  const confirm = useConfirm();

  return (
    <>
      <PageHeader title="Backup and recovery" subtitle="Backups are encrypted. They hold the database, credentials, tweaks and settings, and optionally the IPA library." />
      <Note tone="info" title="Restoring">
        Restore with the command line on the server while Vesper is stopped: <code>npm run cli -- restore &lt;file.vbk&gt;</code>. On a new machine the recovery key from setup is needed.
      </Note>
      <Section title="Create a backup">
        <div className="panel panel-body form">
          <Check checked={includeIpas} onChange={setIncludeIpas} label="Include the IPA library" help="Makes the backup much larger." />
          <div className="actions">
            <Button
              variant="primary"
              icon="backup"
              pending={act.pending}
              onClick={() =>
                act.run(async () => {
                  const r = await post<{ size: number }>('/api/admin/backups', { includeIpas });
                  data.reload();
                  toast(`Backup created (${bytes(r.size)})`);
                })
              }
            >
              Back up now
            </Button>
          </div>
          <ErrorNote error={act.error} />
        </div>
      </Section>
      <Async value={data}>
        {(d) => (
          <>
            <Section title="Schedule">
              <div className="panel panel-body">
                <KV
                  items={[
                    ['Scheduled backups', d.schedule.enabled ? `every ${d.schedule.intervalHours} h, keeping ${d.schedule.keep}` : 'off'],
                    ['IPA library included', d.schedule.includeIpas ? 'yes' : 'no'],
                    ['Destination', <code key="d">{d.destination}</code>],
                  ]}
                />
                {can('admin.settings') ? (
                  <p className="faint">
                    Change the schedule in <Link to="/admin/settings#backup">System settings</Link>.
                  </p>
                ) : null}
              </div>
            </Section>
            <Section title="Backups">
              {d.backups.length ? (
                <ul className="list">
                  {d.backups.map((b) => (
                    <li key={b.id} className="row">
                      <div className="row-main">
                        <span className="row-title">
                          {b.file} {!b.exists ? <Badge tone="danger">file missing</Badge> : null}
                        </span>
                        <span className="row-sub">
                          {dateTime(b.createdAt)} · {bytes(b.size)} · {b.kind} by {b.createdBy}
                        </span>
                        {b.verifiedAt ? (
                          <span className="row-sub">
                            <Badge tone={b.verifyResult?.startsWith('OK') ? 'ok' : 'danger'}>{b.verifyResult?.startsWith('OK') ? 'Verified' : 'Verification failed'}</Badge> {relative(b.verifiedAt)}
                          </span>
                        ) : null}
                      </div>
                      <div className="row-side actions">
                        <Button
                          size="sm"
                          disabled={!b.exists}
                          onClick={() => {
                            setVerifying(b);
                            setRecoveryKey('');
                            setResult(null);
                            verify.setError(null);
                          }}
                        >
                          Verify
                        </Button>
                        {b.exists ? (
                          <DownloadButton size="sm" href={`/api/admin/backups/${b.id}/download`}>
                            Download
                          </DownloadButton>
                        ) : null}
                        <Button
                          size="sm"
                          variant="ghost-danger"
                          onClick={async () => {
                            if (!(await confirm({ title: `Delete ${b.file}?`, body: 'The backup file is removed from the disk.', confirm: 'Delete', danger: true }))) return;
                            try {
                              await del(`/api/admin/backups/${b.id}`);
                              data.reload();
                            } catch (e) {
                              toast(errorMessage(e), 'danger');
                            }
                          }}
                        >
                          Delete
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <Empty title="No backups yet" />
              )}
            </Section>
          </>
        )}
      </Async>
      <Dialog
        open={!!verifying}
        title={`Verify ${verifying?.file ?? ''}`}
        onClose={() => setVerifying(null)}
        footer={
          <>
            <Button onClick={() => setVerifying(null)}>Close</Button>
            <Button
              variant="primary"
              pending={verify.pending}
              onClick={() =>
                verifying &&
                verify.run(async () => {
                  const r = await post<{ ok: boolean; checks: string[] }>(`/api/admin/backups/${verifying.id}/verify`, { recoveryKey: recoveryKey.trim() || undefined });
                  setResult(r);
                  data.reload();
                })
              }
            >
              Verify
            </Button>
          </>
        }
      >
        <p className="muted">Decrypts the backup and checks every record and the database snapshot. Nothing is restored.</p>
        <Field label="Recovery key (optional)" help="Enter it to prove the backup can be restored on another machine. Leave empty to use this server's key.">
          {(p) => <input className="input mono" {...p} value={recoveryKey} onChange={(e) => setRecoveryKey(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} />}
        </Field>
        {result ? (
          <Note tone={result.ok ? 'ok' : 'danger'} title={result.ok ? 'The backup is intact' : 'The backup failed verification'}>
            <ul>
              {result.checks.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          </Note>
        ) : null}
        <ErrorNote error={verify.error} />
      </Dialog>
    </>
  );
}

// ---------------------------------------------------------------- diagnostics

export function DiagnosticsPage() {
  useDocumentTitle('Diagnostics');
  const d = useApi<Diagnostics>('/api/admin/diagnostics');
  return (
    <>
      <PageHeader title="Diagnostics" actions={<Button icon="refresh" onClick={d.reload} pending={d.loading}>Refresh</Button>} />
      <Async value={d}>
        {(x) => (
          <>
            <Section title="Summary">
              <StatList label="Summary">
                <Stat label="Version" value={x.version} />
                <Stat label="Uptime" value={duration(x.uptimeSeconds * 1000)} />
                <Stat label="Running jobs" value={x.jobs.running} to="/admin/jobs" />
                <Stat label="Users" value={x.counts.users ?? 0} to="/admin/users" />
              </StatList>
            </Section>
            {!x.webApp.built ? <Note tone="warn">The web app is not built at {x.webApp.root}.</Note> : null}
            {x.database.integrity !== 'ok' ? <Note tone="danger" title="Database check">{x.database.integrity ?? 'unknown'}</Note> : null}
            <Section title="Server">
              <div className="panel panel-body">
                <KV
                  items={[
                    ['Host', x.hostname],
                    ['Platform', x.platform],
                    ['Node.js', x.node],
                    ['Processors', x.cpus],
                    ['Memory (Vesper)', `${bytes(x.memory.rss)} resident, ${bytes(x.memory.heapUsed)} heap`],
                    ['Memory (system)', `${bytes(x.memory.systemFree)} free of ${bytes(x.memory.systemTotal)}`],
                    ['Key protection', x.keyProvider],
                    ['Database', `${x.database.file} · ${bytes(x.database.size)} · integrity ${x.database.integrity ?? 'unknown'}`],
                    ['Web app', `${x.webApp.root} (${x.webApp.built ? 'built' : 'missing'})`],
                  ]}
                />
              </div>
            </Section>
            <Section title="Services">
              <div className="panel panel-body">
                <KV
                  items={[
                    ['HTTPS', `${x.tls.enabled ? 'on' : 'off'} (${x.tls.mode})${x.tls.serverNotAfter ? `, valid until ${dateTime(x.tls.serverNotAfter)}` : ''}`],
                    ['Notifications', x.push.enabled ? `on, ${x.push.subscriptions} subscribed devices` : 'off'],
                    ['Anisette', `${x.anisette.mode}, ${x.anisette.provider}, ${x.anisette.healthy} healthy of ${x.anisette.servers.length}`],
                    ['Apple accounts', `${x.apple.accounts} (${x.apple.active} signed in, ${x.apple.pendingLogins} sign-ins in progress)`],
                    ['Jobs', Object.entries(x.jobs.counts).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'],
                    ['Library', `${x.counts.ipas ?? 0} IPAs, ${x.counts.certificates ?? 0} certificates, ${x.counts.profiles ?? 0} profiles, ${x.counts.tweaks ?? 0} tweaks`],
                  ]}
                />
              </div>
            </Section>
            <Section title="Report" hint="Contains no passwords, keys or tokens.">
              <div className="actions">
                <CopyButton text={JSON.stringify(x, null, 2)} label="Copy diagnostics as JSON" />
              </div>
            </Section>
          </>
        )}
      </Async>
    </>
  );
}
