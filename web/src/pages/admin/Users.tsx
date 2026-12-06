import { useState, type ReactNode } from 'react';
import { del, patch, post } from '../../lib/api';
import { bytes, dateTime, relative } from '../../lib/format';
import { useAction, useApi, useDocumentTitle } from '../../lib/hooks';
import { useSession } from '../../lib/session';
import type { AdminUser, Permission, Role } from '../../lib/types';
import { Async, Badge, Button, Check, CopyButton, Dialog, Empty, ErrorNote, Field, Note, PageHeader, Section, useConfirm, useToast } from '../../components/ui';
import { passwordHint } from '../Auth';

const USERNAME_PATTERN = '[A-Za-z0-9._\\-]{3,40}';

function TemporaryPasswordDialog({ value, username, onClose }: { value: { username: string; password: string } | null; username?: string; onClose: () => void }) {
  return (
    <Dialog open={!!value} title="Temporary password" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
      <p className="muted">
        Give this password to <strong>{value?.username ?? username}</strong> over a private channel. It is shown only now. They must choose a new password when they sign in.
      </p>
      <div className="recovery-key mono">{value?.password}</div>
      {value ? <CopyButton text={value.password} label="Copy password" /> : null}
    </Dialog>
  );
}

function quotaValue(v: string): number | null {
  return v.trim() === '' ? null : Number(v);
}

function UserDialog({ open, user, roles, onClose, onSaved, children }: { open: boolean; user: AdminUser | null; roles: Role[]; onClose: () => void; onSaved: (r: { user: AdminUser; temporaryPassword?: string | null }) => void; children?: ReactNode }) {
  const creating = !user;
  const [username, setUsername] = useState('');
  const [roleId, setRoleId] = useState<number>(user?.roleId ?? roles.find((r) => r.name === 'Standard')?.id ?? roles.find((r) => !r.permissions.some((x) => x.startsWith('admin.')))?.id ?? 0);
  const [password, setPassword] = useState('');
  const [quota, setQuota] = useState(user?.storageQuotaMb?.toString() ?? '');
  const [jobs, setJobs] = useState(user?.maxConcurrentJobs?.toString() ?? '');
  const act = useAction();
  const hint = creating && password ? passwordHint(password, username) : null;

  const submit = () =>
    act.run(async () => {
      if (creating) {
        const r = await post<{ user: AdminUser; temporaryPassword: string | null }>('/api/admin/users', {
          username: username.trim(),
          roleId,
          password: password || undefined,
          storageQuotaMb: quotaValue(quota),
          maxConcurrentJobs: quotaValue(jobs),
        });
        onSaved(r);
      } else {
        const u = await patch<AdminUser>(`/api/admin/users/${user.id}`, { roleId, storageQuotaMb: quotaValue(quota), maxConcurrentJobs: quotaValue(jobs) });
        onSaved({ user: u });
      }
    });

  return (
    <Dialog
      open={open}
      title={creating ? 'Add a user' : `Manage ${user.username}`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="user-form" pending={act.pending}>
            {creating ? 'Add user' : 'Save'}
          </Button>
        </>
      }
    >
      <form
        id="user-form"
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {creating ? (
          <Field label="Username" help="3 to 40 letters, digits, dots, dashes or underscores.">
            {(p) => <input className="input" {...p} required pattern={USERNAME_PATTERN} value={username} onChange={(e) => setUsername(e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} autoComplete="off" />}
          </Field>
        ) : null}
        <Field label="Role">
          {(p) => (
            <select className="input" {...p} required value={roleId || ''} onChange={(e) => setRoleId(Number(e.target.value))}>
              {!roleId ? (
                <option value="" disabled>
                  Choose a role
                </option>
              ) : null}
              {roles.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          )}
        </Field>
        {creating ? (
          <Field label="Password" help="Leave empty to generate a temporary password. Either way the user chooses a new one at first sign-in." error={hint}>
            {(p) => <input className="input" {...p} type="password" minLength={10} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />}
          </Field>
        ) : null}
        <div className="fields-2">
          <Field label="Storage quota (MB)" help="Empty uses the server default; 0 means unlimited.">
            {(p) => <input className="input" {...p} type="number" min={0} max={10000000} inputMode="numeric" value={quota} onChange={(e) => setQuota(e.target.value)} />}
          </Field>
          <Field label="Concurrent jobs" help="Empty uses the server default.">
            {(p) => <input className="input" {...p} type="number" min={1} max={32} inputMode="numeric" value={jobs} onChange={(e) => setJobs(e.target.value)} />}
          </Field>
        </div>
        <ErrorNote error={act.error} />
      </form>
      {children}
    </Dialog>
  );
}

/** Unlock, password reset, disable and delete for one account, shown in its dialog. */
function AccountActions({ u, self, done }: { u: AdminUser; self: boolean; done: (message: string | null, temporaryPassword?: string) => void }) {
  const confirm = useConfirm();
  const act = useAction();
  return (
    <div className="stack" style={{ marginTop: 'var(--s-5)' }}>
      <h3 className="faint" style={{ margin: 0, fontSize: 'var(--t-small)' }}>Account</h3>
      <div className="actions">
        {u.lockedUntil ? (
          <Button
            size="sm"
            pending={act.pending}
            onClick={() =>
              act.run(async () => {
                await post(`/api/admin/users/${u.id}/unlock`);
                done(`${u.username} unlocked`);
              })
            }
          >
            Unlock
          </Button>
        ) : null}
        <Button
          size="sm"
          pending={act.pending}
          onClick={async () => {
            if (!(await confirm({ title: `Reset the password of ${u.username}?`, body: 'A temporary password is created and all of their sessions are signed out.', confirm: 'Reset password' }))) return;
            const r = await act.run(() => post<{ temporaryPassword: string }>(`/api/admin/users/${u.id}/reset-password`));
            if (r) done(null, r.temporaryPassword);
          }}
        >
          Reset password
        </Button>
        {!self ? (
          <>
            <Button
              size="sm"
              pending={act.pending}
              onClick={async () => {
                if (!u.disabled && !(await confirm({ title: `Disable ${u.username}?`, body: 'They are signed out everywhere and cannot sign in. Their data is kept.', confirm: 'Disable', danger: true }))) return;
                await act.run(async () => {
                  await patch(`/api/admin/users/${u.id}`, { disabled: !u.disabled });
                  done(u.disabled ? `${u.username} enabled` : `${u.username} disabled`);
                });
              }}
            >
              {u.disabled ? 'Enable' : 'Disable'}
            </Button>
            <Button
              size="sm"
              variant="ghost-danger"
              pending={act.pending}
              onClick={async () => {
                const ok = await confirm({
                  title: `Delete ${u.username}?`,
                  body: 'Their IPAs, signed apps, personal certificates, profiles and tweaks are deleted from the server. Audit entries are kept. This cannot be undone.',
                  confirm: 'Delete user',
                  danger: true,
                  typeToConfirm: u.username,
                });
                if (!ok) return;
                await act.run(async () => {
                  await del(`/api/admin/users/${u.id}`);
                  done(`${u.username} deleted`);
                });
              }}
            >
              Delete
            </Button>
          </>
        ) : null}
      </div>
      <ErrorNote error={act.error} />
    </div>
  );
}

function RoleDialog({ open, role, permissions, onClose, onSaved }: { open: boolean; role: Role | null; permissions: { key: Permission; label: string }[]; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(role?.name ?? '');
  const [perms, setPerms] = useState<Set<Permission>>(new Set(role?.permissions ?? []));
  const act = useAction();
  const locked = !!role?.builtin && role.name === 'Administrator';
  const toggle = (k: Permission, on: boolean) =>
    setPerms((s) => {
      const n = new Set(s);
      if (on) n.add(k);
      else n.delete(k);
      return n;
    });
  const groups = new Map<string, { key: Permission; label: string }[]>();
  for (const p of permissions) {
    const g = p.key.split('.')[0]!;
    groups.set(g, [...(groups.get(g) ?? []), p]);
  }
  const GROUP_NAMES: Record<string, string> = { ipa: 'IPA library', sign: 'Signing', credentials: 'Credentials', tweak: 'Tweaks', appleid: 'Apple ID', admin: 'Administration' };
  return (
    <Dialog
      open={open}
      title={role ? `Role: ${role.name}` : 'New role'}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            pending={act.pending}
            disabled={locked || !name.trim()}
            onClick={() =>
              act.run(async () => {
                const body: Record<string, unknown> = { permissions: [...perms] };
                if (!role?.builtin) body.name = name.trim();
                if (role) await patch(`/api/admin/roles/${role.id}`, body);
                else await post('/api/admin/roles', body);
                onSaved();
              })
            }
          >
            Save
          </Button>
        </>
      }
    >
      <div className="form">
        <Field label="Name" help={role?.builtin ? 'Built-in roles keep their name.' : undefined}>
          {(p) => <input className="input" {...p} maxLength={60} value={name} disabled={!!role?.builtin} onChange={(e) => setName(e.target.value)} />}
        </Field>
        {locked ? <Note tone="info">The Administrator role always has every permission.</Note> : null}
        {[...groups].map(([g, list]) => (
          <fieldset key={g} className="stack" disabled={locked} style={{ border: 0, padding: 0, margin: 0 }}>
            <legend className="faint">{GROUP_NAMES[g] ?? g}</legend>
            {list.map((p) => (
              <Check key={p.key} checked={perms.has(p.key)} disabled={locked} onChange={(v) => toggle(p.key, v)} label={p.label} help={<code>{p.key}</code>} />
            ))}
          </fieldset>
        ))}
        <ErrorNote error={act.error} />
      </div>
    </Dialog>
  );
}

function RolesSection({ canEdit }: { canEdit: boolean }) {
  const roles = useApi<Role[]>('/api/admin/roles');
  const permissions = useApi<{ key: Permission; label: string }[]>('/api/admin/permissions');
  const [editing, setEditing] = useState<Role | 'new' | null>(null);
  const confirm = useConfirm();
  const toast = useToast();
  return (
    <Section
      title="Roles"
      hint="A role is a set of permissions. Every user has one role."
      actions={canEdit ? <Button size="sm" icon="plus" onClick={() => setEditing('new')}>New role</Button> : null}
    >
      <Async value={roles}>
        {(list) => (
          <ul className="list">
            {list.map((r) => (
              <li key={r.id} className="row">
                <div className="row-main">
                  <span className="row-title">
                    {r.name} {r.builtin ? <Badge>built-in</Badge> : null}
                  </span>
                  <span className="row-sub">
                    {r.permissions.length} permissions · {r.users} {r.users === 1 ? 'user' : 'users'}
                  </span>
                </div>
                {canEdit ? (
                  <div className="row-side actions">
                    <Button size="sm" onClick={() => setEditing(r)}>
                      {r.builtin && r.name === 'Administrator' ? 'View' : 'Edit'}
                    </Button>
                    {!r.builtin ? (
                      <Button
                        size="sm"
                        variant="ghost-danger"
                        disabled={r.users > 0}
                        title={r.users > 0 ? 'Users still have this role' : undefined}
                        onClick={async () => {
                          if (!(await confirm({ title: `Delete the role ${r.name}?`, confirm: 'Delete', danger: true }))) return;
                          try {
                            await del(`/api/admin/roles/${r.id}`);
                            roles.reload();
                          } catch (e) {
                            toast((e as Error).message, 'danger');
                          }
                        }}
                      >
                        Delete
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Async>
      {editing && permissions.data ? (
        <RoleDialog
          key={editing === 'new' ? 'new' : editing.id}
          open
          role={editing === 'new' ? null : editing}
          permissions={permissions.data}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            roles.reload();
            toast('Role saved');
          }}
        />
      ) : null}
      <ErrorNote error={permissions.error} />
    </Section>
  );
}

function UsersSection() {
  const { me } = useSession();
  const users = useApi<AdminUser[]>('/api/admin/users');
  const roles = useApi<Role[]>('/api/admin/roles');
  const [editing, setEditing] = useState<AdminUser | 'new' | null>(null);
  const [temp, setTemp] = useState<{ username: string; password: string } | null>(null);
  const toast = useToast();

  return (
    <Section title="Users" actions={<Button size="sm" variant="primary" icon="plus" onClick={() => setEditing('new')} disabled={!roles.data}>Add user</Button>}>
      <Async value={users} empty={(l) => (l.length ? null : <Empty title="No users" />)}>
        {(list) => (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th scope="col">User</th>
                  <th scope="col">Role</th>
                  <th scope="col">Status</th>
                  <th scope="col">Storage</th>
                  <th scope="col">Last sign-in</th>
                </tr>
              </thead>
              <tbody>
                {list.map((u) => (
                  <tr key={u.id}>
                    <td>
                      <div className="row-wrap" style={{ justifyContent: 'space-between', flexWrap: 'nowrap', gap: 'var(--s-3)' }}>
                        <span>
                          <strong>{u.username}</strong>
                          {u.id === me?.user.id ? <span className="faint"> (you)</span> : null}
                        </span>
                        <Button size="sm" onClick={() => setEditing(u)} disabled={!roles.data}>
                          Manage
                        </Button>
                      </div>
                    </td>
                    <td>{u.role}</td>
                    <td>
                      <div className="chips">
                        {u.disabled ? <Badge tone="danger">Disabled</Badge> : <Badge tone="ok">Active</Badge>}
                        {u.lockedUntil ? <Badge tone="warn">Locked until {dateTime(u.lockedUntil)}</Badge> : null}
                        {u.mustChangePassword ? <Badge tone="warn">Must change password</Badge> : null}
                      </div>
                    </td>
                    <td>
                      {bytes(u.storageBytes)}
                      <span className="faint"> / {u.storageQuotaMb === null ? 'default' : u.storageQuotaMb === 0 ? 'unlimited' : `${u.storageQuotaMb} MB`}</span>
                    </td>
                    <td>{u.lastLoginAt ? relative(u.lastLoginAt) : 'never'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Async>
      <ErrorNote error={roles.error} />
      {editing && roles.data ? (
        <UserDialog
          key={editing === 'new' ? 'new' : editing.id}
          open
          user={editing === 'new' ? null : editing}
          roles={roles.data}
          onClose={() => setEditing(null)}
          onSaved={(r) => {
            setEditing(null);
            users.reload();
            roles.reload();
            if (r.temporaryPassword) setTemp({ username: r.user.username, password: r.temporaryPassword });
            else toast(`${r.user.username} saved`);
          }}
        >
          {editing !== 'new' ? <AccountActions u={editing} self={editing.id === me?.user.id} done={(msg, tempPassword) => {
            setEditing(null);
            users.reload();
            if (tempPassword) setTemp({ username: editing.username, password: tempPassword });
            else if (msg) toast(msg);
          }} /> : null}
        </UserDialog>
      ) : null}
      <TemporaryPasswordDialog value={temp} onClose={() => setTemp(null)} />
    </Section>
  );
}

export function UsersPage() {
  useDocumentTitle('Users and roles');
  const { can } = useSession();
  return (
    <>
      <PageHeader title="Users and roles" subtitle="Accounts on this server, what they may do, and their limits." />
      {can('admin.users') ? <UsersSection /> : null}
      <RolesSection canEdit={can('admin.roles')} />
    </>
  );
}
