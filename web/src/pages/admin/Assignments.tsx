import { useMemo, useState } from 'react';
import { del, errorMessage, post, qs } from '../../lib/api';
import { date, dateTime } from '../../lib/format';
import { useAction, useApi, useDocumentTitle } from '../../lib/hooks';
import { Link } from '../../lib/router';
import type { Assignment, Certificate, Profile } from '../../lib/types';
import { Async, Badge, Button, Check, Empty, ErrorNote, Field, PageHeader, Section, Segmented, useConfirm, useToast } from '../../components/ui';
import { certStatus, profileStatus } from '../Credentials';

interface UserOption {
  id: number;
  username: string;
  role: string;
  disabled: boolean;
}

type Kind = 'certificate' | 'profile';

function AssignForm({ users, certs, profiles, onDone }: { users: UserOption[]; certs: Certificate[]; profiles: Profile[]; onDone: () => void }) {
  const [kind, setKind] = useState<Kind>('certificate');
  const [resourceId, setResourceId] = useState<number | ''>('');
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [filter, setFilter] = useState('');
  const act = useAction();
  const toast = useToast();
  const resources = kind === 'certificate' ? certs : profiles;
  const shown = users.filter((u) => !u.disabled && u.username.toLowerCase().includes(filter.trim().toLowerCase()));

  return (
    <div className="panel panel-body">
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          if (resourceId === '' || !selected.size) return;
          void act.run(async () => {
            const added = await post<number[]>('/api/admin/assignments', { type: kind, resourceId, userIds: [...selected] });
            toast(added.length ? `Assigned to ${added.length} ${added.length === 1 ? 'user' : 'users'}` : 'Those users already had it');
            setSelected(new Set());
            onDone();
          });
        }}
      >
        <Segmented
          label="Credential type"
          value={kind}
          onChange={(k) => {
            setKind(k);
            setResourceId('');
          }}
          options={[
            { value: 'certificate', label: 'Certificate' },
            { value: 'profile', label: 'Profile' },
          ]}
        />
        <Field label={kind === 'certificate' ? 'Shared certificate' : 'Shared profile'}>
          {(p) => (
            <select className="input" {...p} required value={resourceId} onChange={(e) => setResourceId(e.target.value ? Number(e.target.value) : '')}>
              <option value="">Choose…</option>
              {resources.map((r) => {
                const st = kind === 'certificate' ? certStatus(r as Certificate) : profileStatus(r as Profile);
                const until = kind === 'certificate' ? (r as Certificate).notAfter : (r as Profile).expires;
                return (
                  <option key={r.id} value={r.id}>
                    {r.name} · {st.label}
                    {until ? ` · until ${date(until)}` : ''}
                  </option>
                );
              })}
            </select>
          )}
        </Field>
        {!resources.length ? (
          <p className="faint">
            No shared {kind === 'certificate' ? 'certificates' : 'profiles'} yet. Upload them on <Link to="/admin/credentials">Shared credentials</Link>.
          </p>
        ) : null}
        <Field label="Users" help={`${selected.size} selected`}>
          {(p) => <input className="input" {...p} type="search" placeholder="Filter users" value={filter} onChange={(e) => setFilter(e.target.value)} />}
        </Field>
        <div className="stack" style={{ maxHeight: 260, overflowY: 'auto' }}>
          {shown.map((u) => (
            <Check
              key={u.id}
              checked={selected.has(u.id)}
              onChange={(v) =>
                setSelected((s) => {
                  const n = new Set(s);
                  if (v) n.add(u.id);
                  else n.delete(u.id);
                  return n;
                })
              }
              label={u.username}
              help={u.role}
            />
          ))}
          {!shown.length ? <span className="faint">No matching active users.</span> : null}
        </div>
        <div className="form-actions">
          <Button type="submit" variant="primary" pending={act.pending} disabled={resourceId === '' || !selected.size}>
            Assign
          </Button>
        </div>
        <ErrorNote error={act.error} />
      </form>
    </div>
  );
}

export function AssignmentsPage() {
  useDocumentTitle('Assignments');
  const [showRevoked, setShowRevoked] = useState(false);
  const list = useApi<Assignment[]>(`/api/admin/assignments${qs({ includeRevoked: showRevoked })}`);
  const users = useApi<UserOption[]>('/api/admin/users');
  const certs = useApi<Certificate[]>(`/api/certificates${qs({ all: true })}`);
  const profiles = useApi<Profile[]>(`/api/profiles${qs({ all: true })}`);
  const sharedCerts = useMemo(() => (certs.data ?? []).filter((c) => c.scope === 'shared'), [certs.data]);
  const sharedProfiles = useMemo(() => (profiles.data ?? []).filter((c) => c.scope === 'shared'), [profiles.data]);
  const confirm = useConfirm();
  const toast = useToast();
  const loadError = users.error ?? certs.error ?? profiles.error;

  return (
    <>
      <PageHeader title="Assignments" subtitle="Give users access to shared certificates and profiles. Users can sign with what is assigned to them but can never download the private key." />
      <Section title="Assign">
        {users.data && certs.data && profiles.data ? (
          <AssignForm users={users.data} certs={sharedCerts} profiles={sharedProfiles} onDone={list.reload} />
        ) : loadError ? (
          <ErrorNote error={loadError} />
        ) : (
          <span className="faint">Loading…</span>
        )}
      </Section>
      <Section title="Current assignments" actions={<Check checked={showRevoked} onChange={setShowRevoked} label="Show revoked" />}>
        <Async value={list} empty={(l) => (l.length ? null : <Empty title="Nothing assigned yet" />)}>
          {(l) => (
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th scope="col">User</th>
                    <th scope="col">Credential</th>
                    <th scope="col">Assigned</th>
                    <th scope="col">Status</th>
                    <th scope="col">
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {l.map((a) => (
                    <tr key={a.id}>
                      <td>{a.username}</td>
                      <td>
                        <Link to={`/${a.resourceType === 'certificate' ? 'certificates' : 'profiles'}/${a.resourceId}`}>{a.resourceName ?? `#${a.resourceId}`}</Link>
                        <span className="faint"> · {a.resourceType}</span>
                      </td>
                      <td>
                        {dateTime(a.createdAt)}
                        {a.assignedBy ? <span className="faint"> by {a.assignedBy}</span> : null}
                      </td>
                      <td>{a.revokedAt ? <Badge tone="neutral">Revoked {date(a.revokedAt)}{a.revokedBy ? ` by ${a.revokedBy}` : ''}</Badge> : <Badge tone="ok">Active</Badge>}</td>
                      <td style={{ textAlign: 'right' }}>
                        {!a.revokedAt ? (
                          <Button
                            size="sm"
                            variant="ghost-danger"
                            onClick={async () => {
                              if (!(await confirm({ title: `Revoke ${a.resourceName ?? 'this credential'} from ${a.username}?`, confirm: 'Revoke', danger: true }))) return;
                              try {
                                await del(`/api/admin/assignments/${a.id}`);
                                list.reload();
                              } catch (e) {
                                toast(errorMessage(e), 'danger');
                              }
                            }}
                          >
                            Revoke
                          </Button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Async>
      </Section>
    </>
  );
}
