import { useState, type FormEvent } from 'react';
import { del, errorMessage, patch, post, qs } from '../lib/api';
import { date, dateTime, daysUntil, relative } from '../lib/format';
import { useAction, useApi, useDocumentTitle } from '../lib/hooks';
import { Link, navigate, useParams } from '../lib/router';
import { useSession } from '../lib/session';
import type { Certificate, Profile } from '../lib/types';
import { uploadFile } from '../lib/upload';
import { Icon } from '../components/Icon';
import { GithubImport } from '../components/GithubImport';
import { showGithubImport } from './Settings';
import { FilePicker, UploadList, useUploadQueue } from '../components/Uploader';
import {
  Async,
  Badge,
  Button,
  Details,
  Dialog,
  DownloadButton,
  Empty,
  ErrorNote,
  Field,
  KV,
  Note,
  PageHeader,
  Section,
  useConfirm,
  useToast,
  type Tone,
} from '../components/ui';

type Scope = 'personal' | 'shared';

// ----------------------------------------------------------------- status helpers

export function certStatus(c: Certificate): { tone: Tone; label: string } {
  if (c.revocation.status === 'revoked') return { tone: 'danger', label: 'Revoked' };
  if (c.expired) return { tone: 'danger', label: 'Expired' };
  if (!c.hasPrivateKey) return { tone: 'danger', label: 'No private key' };
  const d = daysUntil(c.notAfter);
  if (d !== null && d < 14) return { tone: 'warn', label: `${d} days left` };
  if (c.revocation.status === 'good') return { tone: 'ok', label: 'Valid' };
  return { tone: 'info', label: 'Revocation unknown' };
}

export function profileStatus(p: Profile): { tone: Tone; label: string } {
  if (p.expired) return { tone: 'danger', label: 'Expired' };
  const d = daysUntil(p.expires);
  if (d !== null && d < 14) return { tone: 'warn', label: `${d} days left` };
  return { tone: 'ok', label: 'Valid' };
}

function scopeBadge(item: { scope: Scope; assigned?: boolean }, mineId?: number, ownerId?: number | null) {
  if (item.scope === 'shared') return <Badge tone="accent">{item.assigned ? 'Assigned' : 'Shared'}</Badge>;
  if (mineId !== undefined && ownerId !== mineId) return <Badge>Personal (other user)</Badge>;
  return null;
}

// ----------------------------------------------------------------- certificate upload

function CertificateUpload({ scope, onDone }: { scope: Scope; onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [progress, setProgress] = useState<number | null>(null);
  const [result, setResult] = useState<{ certificate: Certificate; warnings: string[] } | null>(null);
  const act = useAction();

  const close = () => {
    setFile(null);
    setPassword('');
    setName('');
    setProgress(null);
    act.setError(null);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!file) return;
    void act.run(async () => {
      const uploadId = await uploadFile(file, 'p12', (p) => setProgress(p.total ? p.sent / p.total : 0));
      const r = await post<{ certificate: Certificate; warnings: string[] }>('/api/certificates', { uploadId, password, name: name.trim() || undefined, scope });
      setResult(r);
      close();
      onDone();
    });
  };

  return (
    <div className="stack">
      <FilePicker label={scope === 'shared' ? 'Upload a shared certificate (.p12)' : 'Upload a certificate (.p12)'} hint="A .p12 or .pfx file with the certificate and its private key." extensions={['.p12', '.pfx']} onFiles={(f) => setFile(f[0])} />
      {result ? (
        <Note tone="ok" title={`Added ${result.certificate.name}`}>
          {result.warnings.length ? (
            <ul>
              {result.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          ) : (
            <Link to={`/certificates/${result.certificate.id}`}>Open certificate</Link>
          )}
        </Note>
      ) : null}
      <Dialog open={!!file} title="Add certificate" onClose={close}>
        <form className="form" onSubmit={submit}>
          <p className="muted">{file?.name}</p>
          <Field label="Password of the .p12 file" help="Used once to open the file. The private key is stored encrypted on the server.">
            {(p) => <input className="input" {...p} type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />}
          </Field>
          <Field label="Name (optional)" help="Defaults to the certificate's common name.">
            {(p) => <input className="input" {...p} maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
          {progress !== null ? <progress value={progress} max={1} aria-label="Upload progress" /> : null}
          <ErrorNote error={act.error} />
          <div className="form-actions">
            <Button onClick={close}>Cancel</Button>
            <Button type="submit" variant="primary" pending={act.pending}>
              Add certificate
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}

function BundleUpload({ scope, onDone }: { scope: Scope; onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState('');
  const [progress, setProgress] = useState<number | null>(null);
  const [result, setResult] = useState<{ certificate: unknown; certificateNote: string | null; profiles: { path: string; profile: unknown; note: string | null }[] } | null>(null);
  const act = useAction();

  const close = () => {
    setFile(null);
    setPassword('');
    setProgress(null);
    act.setError(null);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!file) return;
    void act.run(async () => {
      const uploadId = await uploadFile(file, 'credbundle', (p) => setProgress(p.total ? p.sent / p.total : 0));
      const r = await post<typeof result>('/api/credentials/bundle/import', { uploadId, password: password || undefined, scope });
      setResult(r);
      close();
      onDone();
    });
  };

  return (
    <div className="stack">
      <FilePicker
        label="Upload a .zip bundle"
        hint="A .zip holding a .p12/.pfx certificate, one or more .mobileprovision profiles, and optionally a password.txt. Common for certificates shared on Telegram or Discord."
        extensions={['.zip']}
        onFiles={(f) => setFile(f[0])}
      />
      {result ? (
        <Note tone="ok" title="Imported from the archive">
          {result.certificate ? <div>{result.certificateNote ?? 'The certificate was added.'}</div> : null}
          {result.profiles.map((p) => (
            <div key={p.path}>
              {p.path}: {p.profile ? 'added' : p.note ?? 'skipped'}
            </div>
          ))}
        </Note>
      ) : null}
      <Dialog open={!!file} title="Import bundle" onClose={close}>
        <form className="form" onSubmit={submit}>
          <p className="muted">{file?.name}</p>
          <Field label="Certificate password (if the archive has a .p12/.pfx)" help="Used once to open the file. Leave blank if the archive includes its own password.txt.">
            {(p) => <input className="input" {...p} type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />}
          </Field>
          {progress !== null ? <progress value={progress} max={1} aria-label="Upload progress" /> : null}
          <ErrorNote error={act.error} />
          <div className="form-actions">
            <Button onClick={close}>Cancel</Button>
            <Button type="submit" variant="primary" pending={act.pending}>
              Import
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}

function ProfileUpload({ scope, onDone }: { scope: Scope; onDone: () => void }) {
  const queue = useUploadQueue('profile', async (uploadId) => {
    const r = await post<{ profile: Profile; warnings: string[] }>('/api/profiles', { uploadId, scope });
    onDone();
    return (
      <span>
        Added <Link to={`/profiles/${r.profile.id}`}>{r.profile.name}</Link>
        {r.warnings.length ? ` — ${r.warnings.join('; ')}` : ''}
      </span>
    );
  });
  return (
    <div className="stack">
      <FilePicker label={scope === 'shared' ? 'Upload shared profiles' : 'Upload provisioning profiles'} hint="One or more .mobileprovision files." extensions={['.mobileprovision']} multiple onFiles={queue.add} />
      <UploadList queue={queue} processingLabel="Reading the profile" />
    </div>
  );
}

// ----------------------------------------------------------------- lists

export function CertificateList({ list, mineId }: { list: Certificate[]; mineId?: number }) {
  return (
    <ul className="list">
      {list.map((c) => {
        const s = certStatus(c);
        return (
          <li key={c.id}>
            <Link to={`/certificates/${c.id}`} className="row">
              <div className="row-main">
                <span className="row-title">{c.name}</span>
                <span className="row-sub">
                  {c.teamName ?? c.commonName ?? '—'} {c.teamId ? `(${c.teamId})` : ''} · expires {date(c.notAfter)}
                </span>
              </div>
              <div className="row-side">
                {scopeBadge(c, mineId, c.ownerId)}
                <Badge tone={s.tone}>{s.label}</Badge>
                <span className="chev">
                  <Icon name="chevron" size={16} />
                </span>
              </div>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

export function ProfileList({ list, mineId }: { list: Profile[]; mineId?: number }) {
  return (
    <ul className="list">
      {list.map((p) => {
        const s = profileStatus(p);
        return (
          <li key={p.id}>
            <Link to={`/profiles/${p.id}`} className="row">
              <div className="row-main">
                <span className="row-title">{p.name}</span>
                <span className="row-sub">
                  {p.bundlePattern ?? p.applicationIdentifier ?? '—'} · {p.type ?? 'unknown type'} · {p.provisionsAllDevices ? 'all devices' : `${p.devices.length} devices`}
                </span>
              </div>
              <div className="row-side">
                {scopeBadge(p, mineId, p.ownerId)}
                <Badge tone={s.tone}>{s.label}</Badge>
                <span className="chev">
                  <Icon name="chevron" size={16} />
                </span>
              </div>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

export function CertificatesPage() {
  useDocumentTitle('Certificates');
  const { can } = useSession();
  const certs = useApi<Certificate[]>('/api/certificates');
  return (
    <>
      <PageHeader title="Certificates" subtitle="Signing certificates you uploaded or were assigned. Private keys stay encrypted on the server." />
      {can('credentials.personal') ? (
        <Section title="Add">
          <CertificateUpload scope="personal" onDone={certs.reload} />
        </Section>
      ) : null}
      {can('credentials.personal') && showGithubImport() ? (
        <Section title="Import from GitHub" hint="Fetch a certificate and its profiles from a public repository. Turn this off in Settings if you don't use it.">
          <GithubImport onDone={certs.reload} />
        </Section>
      ) : null}
      {can('credentials.personal') ? (
        <Section title="Import a .zip bundle" hint="A certificate, its profiles and optionally a password.txt, all in one archive.">
          <BundleUpload scope="personal" onDone={certs.reload} />
        </Section>
      ) : null}
      <Section title="Available certificates">
        <Async value={certs} empty={(l) => (l.length ? null : <Empty title="No certificates">{can('credentials.personal') ? 'Upload a .p12 file, or sign in with an Apple ID to create one.' : 'An administrator can assign one to you.'}</Empty>)}>
          {(l) => <CertificateList list={l} />}
        </Async>
      </Section>
    </>
  );
}

export function ProfilesPage() {
  useDocumentTitle('Provisioning profiles');
  const { can } = useSession();
  const profiles = useApi<Profile[]>('/api/profiles');
  return (
    <>
      <PageHeader title="Provisioning profiles" subtitle="Profiles decide which app IDs, devices and entitlements a signed app gets." />
      {can('credentials.personal') ? (
        <Section title="Add">
          <ProfileUpload scope="personal" onDone={profiles.reload} />
        </Section>
      ) : null}
      <Section title="Available profiles">
        <Async value={profiles} empty={(l) => (l.length ? null : <Empty title="No profiles">{can('credentials.personal') ? 'Upload a .mobileprovision file.' : 'An administrator can assign one to you.'}</Empty>)}>
          {(l) => <ProfileList list={l} />}
        </Async>
      </Section>
    </>
  );
}

/** Administrators: shared credentials, and metadata of everyone's personal ones. */
export function SharedCredentialsPage() {
  useDocumentTitle('Shared credentials');
  const { me } = useSession();
  const certs = useApi<Certificate[]>(`/api/certificates${qs({ all: true })}`);
  const profiles = useApi<Profile[]>(`/api/profiles${qs({ all: true })}`);
  return (
    <>
      <PageHeader title="Shared credentials" subtitle="Certificates and profiles that administrators manage and assign to users. Personal credentials of users are listed for oversight; their keys are never shown." />
      <Note tone="info">
        Assign shared credentials to users on the <Link to="/admin/assignments">Assignments</Link> page. Users only see shared credentials assigned to them.
      </Note>
      <div className="grid-2">
        <CertificateUpload scope="shared" onDone={certs.reload} />
        <ProfileUpload scope="shared" onDone={profiles.reload} />
      </div>
      <Section title="Certificates">
        <Async value={certs} empty={(l) => (l.length ? null : <Empty title="No certificates on the server" />)}>
          {(l) => <CertificateList list={l} mineId={me?.user.id} />}
        </Async>
      </Section>
      <Section title="Profiles">
        <Async value={profiles} empty={(l) => (l.length ? null : <Empty title="No profiles on the server" />)}>
          {(l) => <ProfileList list={l} mineId={me?.user.id} />}
        </Async>
      </Section>
    </>
  );
}

// ----------------------------------------------------------------- detail pages

function RenameDialog({ open, initial, onClose, onSave }: { open: boolean; initial: string; onClose: () => void; onSave: (name: string) => Promise<void> }) {
  const [name, setName] = useState(initial);
  const act = useAction();
  return (
    <Dialog
      open={open}
      title="Rename"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" pending={act.pending} disabled={!name.trim()} onClick={() => act.run(async () => onSave(name.trim()))}>
            Save
          </Button>
        </>
      }
    >
      <Field label="Name">{(p) => <input className="input" {...p} maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />}</Field>
      <ErrorNote error={act.error} />
    </Dialog>
  );
}

export function CertificateDetailPage() {
  const { id } = useParams();
  const { me, can } = useSession();
  const cert = useApi<Certificate>(`/api/certificates/${id}`);
  const [renaming, setRenaming] = useState(false);
  const act = useAction();
  const confirm = useConfirm();
  const toast = useToast();
  useDocumentTitle(cert.data?.name ?? 'Certificate');

  return (
    <>
      <PageHeader back={{ to: '/certificates', label: 'Certificates' }} title={cert.data?.name ?? 'Certificate'} subtitle={cert.data?.commonName ?? undefined} />
      <Async value={cert}>
        {(c) => {
          const s = certStatus(c);
          const canEdit = (c.scope === 'personal' && c.ownerId === me?.user.id) || can('admin.credentials');
          return (
            <>
              <div className="panel panel-body">
                <div className="row-wrap">
                  <Badge tone={s.tone}>{s.label}</Badge>
                  {scopeBadge(c, me?.user.id, c.ownerId)}
                  {c.usableForSigning ? <Badge tone="ok">You can sign with it</Badge> : <Badge>Not usable by you</Badge>}
                </div>
                {!c.hasPrivateKey ? <Note tone="danger">The private key is missing, so this certificate cannot sign. Upload a .p12 that contains the key.</Note> : null}
                {c.revocation.status === 'revoked' ? <Note tone="danger" title="Revoked by Apple">Apps signed with it stop launching. Use another certificate.</Note> : null}
                <KV
                  items={[
                    ['Common name', c.commonName],
                    ['Team', c.teamName ? `${c.teamName} (${c.teamId})` : c.teamId],
                    ['Type', c.type],
                    ['Valid', `${date(c.notBefore)} – ${date(c.notAfter)}${daysUntil(c.notAfter) !== null && !c.expired ? ` (${daysUntil(c.notAfter)} days left)` : ''}`],
                    ['Issuer', c.issuer],
                    ['Serial', c.serial ? <code key="s">{c.serial}</code> : null],
                    ['SHA-1', <code key="h">{c.sha1}</code>],
                    ['Chain', `${c.chainLength} certificate${c.chainLength === 1 ? '' : 's'}`],
                    ['Revocation', `${c.revocation.status ?? 'not checked'}${c.revocation.checkedAt ? `, checked ${relative(c.revocation.checkedAt)}` : ''}${c.revocation.detail ? ` — ${c.revocation.detail}` : ''}`],
                    ['Added', dateTime(c.createdAt)],
                  ]}
                />
                <div className="actions">
                  <Button
                    icon="refresh"
                    pending={act.pending}
                    onClick={() =>
                      act.run(async () => {
                        const r = await post<{ certificate: Certificate }>(`/api/certificates/${c.id}/check-revocation`);
                        cert.setData((prev) => (prev ? { ...prev, ...r.certificate } : prev));
                        toast(`Revocation status: ${r.certificate.revocation.status ?? 'unknown'}`, r.certificate.revocation.status === 'revoked' ? 'danger' : 'ok');
                      })
                    }
                  >
                    Check revocation now
                  </Button>
                  {canEdit ? (
                    <>
                      <Button icon="edit" onClick={() => setRenaming(true)}>
                        Rename
                      </Button>
                      <Button
                        variant="ghost-danger"
                        icon="trash"
                        onClick={async () => {
                          const shared = c.scope === 'shared';
                          if (!(await confirm({ title: `Delete ${c.name}?`, body: shared ? 'Users it is assigned to can no longer sign with it.' : 'The certificate and its private key are removed from the server.', confirm: 'Delete', danger: true, typeToConfirm: shared ? c.name : undefined }))) return;
                          try {
                            await del(`/api/certificates/${c.id}`);
                            toast('Certificate deleted');
                            navigate(shared ? '/admin/credentials' : '/certificates', { replace: true });
                          } catch (e) {
                            toast(errorMessage(e), 'danger');
                          }
                        }}
                      >
                        Delete
                      </Button>
                    </>
                  ) : null}
                </div>
                <ErrorNote error={act.error} />
              </div>
              <RenameDialog
                open={renaming}
                initial={c.name}
                onClose={() => setRenaming(false)}
                onSave={async (name) => {
                  const next = await patch<Certificate>(`/api/certificates/${c.id}`, { name });
                  cert.setData((prev) => (prev ? { ...prev, ...next } : prev));
                  setRenaming(false);
                }}
              />
            </>
          );
        }}
      </Async>
    </>
  );
}

export function ProfileDetailPage() {
  const { id } = useParams();
  const { me, can } = useSession();
  const profile = useApi<Profile>(`/api/profiles/${id}`);
  const [renaming, setRenaming] = useState(false);
  const confirm = useConfirm();
  const toast = useToast();
  useDocumentTitle(profile.data?.name ?? 'Profile');

  return (
    <>
      <PageHeader
        back={{ to: '/profiles', label: 'Profiles' }}
        title={profile.data?.name ?? 'Profile'}
        subtitle={profile.data?.applicationIdentifier ?? undefined}
        actions={profile.data ? <DownloadButton href={`/api/profiles/${profile.data.id}/download`}>Download</DownloadButton> : null}
      />
      <Async value={profile}>
        {(p) => {
          const s = profileStatus(p);
          const canEdit = (p.scope === 'personal' && p.ownerId === me?.user.id) || can('admin.credentials');
          return (
            <>
              <div className="panel panel-body">
                <div className="row-wrap">
                  <Badge tone={s.tone}>{s.label}</Badge>
                  {scopeBadge(p, me?.user.id, p.ownerId)}
                  {p.usableForSigning ? <Badge tone="ok">You can sign with it</Badge> : <Badge>Not usable by you</Badge>}
                </div>
                <KV
                  items={[
                    ['App ID', p.appIdName ? `${p.appIdName} — ${p.applicationIdentifier}` : p.applicationIdentifier],
                    ['Bundle ID pattern', p.bundlePattern ? <code key="b">{p.bundlePattern}</code> : null],
                    ['Type', p.type],
                    ['Team', p.teamName ? `${p.teamName} (${p.teamId})` : p.teamId],
                    ['Valid', `${date(p.created)} – ${date(p.expires)}${!p.expired && daysUntil(p.expires) !== null ? ` (${daysUntil(p.expires)} days left)` : ''}`],
                    ['Devices', p.provisionsAllDevices ? 'All devices (enterprise)' : `${p.devices.length}`],
                    ['Certificates', `${p.certificateSha1s.length}`],
                    ['UUID', <code key="u">{p.uuid}</code>],
                    ['Added', dateTime(p.createdAt)],
                  ]}
                />
                {canEdit ? (
                  <div className="actions">
                    <Button icon="edit" onClick={() => setRenaming(true)}>
                      Rename
                    </Button>
                    <Button
                      variant="ghost-danger"
                      icon="trash"
                      onClick={async () => {
                        const shared = p.scope === 'shared';
                        if (!(await confirm({ title: `Delete ${p.name}?`, body: shared ? 'Users it is assigned to can no longer sign with it.' : 'The profile is removed from the server.', confirm: 'Delete', danger: true, typeToConfirm: shared ? p.name : undefined }))) return;
                        try {
                          await del(`/api/profiles/${p.id}`);
                          toast('Profile deleted');
                          navigate(shared ? '/admin/credentials' : '/profiles', { replace: true });
                        } catch (e) {
                          toast(errorMessage(e), 'danger');
                        }
                      }}
                    >
                      Delete
                    </Button>
                  </div>
                ) : null}
              </div>
              {!p.provisionsAllDevices && p.devices.length ? (
                <Details summary={`Device UDIDs (${p.devices.length})`}>
                  <ul className="list">
                    {p.devices.map((d) => (
                      <li key={d} className="row">
                        <code>{d}</code>
                      </li>
                    ))}
                  </ul>
                </Details>
              ) : null}
              <Details summary="Entitlements">
                <pre className="json">{JSON.stringify(p.entitlements, null, 2)}</pre>
              </Details>
              <Details summary="Certificate fingerprints (SHA-1)">
                <ul className="list">
                  {p.certificateSha1s.map((h) => (
                    <li key={h} className="row">
                      <code>{h}</code>
                    </li>
                  ))}
                </ul>
              </Details>
              <RenameDialog
                open={renaming}
                initial={p.name}
                onClose={() => setRenaming(false)}
                onSave={async (name) => {
                  const next = await patch<Profile>(`/api/profiles/${p.id}`, { name });
                  profile.setData((prev) => (prev ? { ...prev, ...next } : prev));
                  setRenaming(false);
                }}
              />
            </>
          );
        }}
      </Async>
    </>
  );
}

