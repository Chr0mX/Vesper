import { useState } from 'react';
import { del, errorMessage, post, put } from '../lib/api';
import { bytes, dateTime, relative } from '../lib/format';
import { useAction, useApi, useDocumentTitle } from '../lib/hooks';
import { Link, navigate, useParams } from '../lib/router';
import { useSession } from '../lib/session';
import type { InjectionConfig, Tweak } from '../lib/types';
import { Icon } from '../components/Icon';
import { FilePicker, UploadList, useUploadQueue } from '../components/Uploader';
import {
  Async,
  Badge,
  Button,
  Check,
  Details,
  Dialog,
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

interface TweakList {
  tweaks: Tweak[];
  defaultRuntimeId: number | null;
}

const KIND_LABEL: Record<Tweak['kind'], string> = { deb: '.deb package', dylib: '.dylib', runtime: 'Hooking runtime' };

function TweakRow({ t, isDefault }: { t: Tweak; isDefault?: boolean }) {
  return (
    <li>
      <Link to={`/tweaks/${t.id}`} className="row">
        <div className="row-main">
          <span className="row-title">{t.name}</span>
          <span className="row-sub">
            {KIND_LABEL[t.kind]}
            {t.version ? ` · ${t.version}` : ''} · {t.analysis.scheme !== 'unknown' ? `${t.analysis.scheme} · ` : ''}
            {bytes(t.size)} · {relative(t.createdAt)}
          </span>
        </div>
        <div className="row-side">
          {isDefault ? <Badge tone="accent">Default</Badge> : null}
          {t.analysis.needsHookingRuntime ? <Badge tone="info">Needs runtime</Badge> : null}
          <Badge tone={t.compatible ? 'ok' : 'danger'}>{t.compatible ? 'Compatible' : 'Not injectable'}</Badge>
          <span className="chev">
            <Icon name="chevron" size={16} />
          </span>
        </div>
      </Link>
    </li>
  );
}

function ConfigDialog({ open, tweaks, initial, onClose, onSaved }: { open: boolean; tweaks: Tweak[]; initial: InjectionConfig | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(initial?.name ?? '');
  const [ids, setIds] = useState<number[]>(initial?.tweakIds ?? []);
  const [weak, setWeak] = useState(!!initial?.options?.injectWeak);
  const act = useAction();
  const toggle = (id: number, on: boolean) => setIds((cur) => (on ? [...cur, id] : cur.filter((x) => x !== id)));
  const usable = tweaks.filter((t) => t.kind !== 'runtime');
  return (
    <Dialog
      open={open}
      title={initial ? 'Edit injection configuration' : 'New injection configuration'}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            pending={act.pending}
            disabled={!name.trim() || !ids.length}
            onClick={() =>
              act.run(async () => {
                await post('/api/injection-configs', { id: initial?.id ?? null, name: name.trim(), tweakIds: ids, options: { injectWeak: weak } });
                onSaved();
                onClose();
              })
            }
          >
            Save
          </Button>
        </>
      }
    >
      <Field label="Name">{(p) => <input className="input" {...p} maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />}</Field>
      <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="field label" style={{ fontWeight: 'var(--w-semibold)', fontSize: 'var(--t-small)', marginBottom: 'var(--s-2)' }}>
          Tweaks, injected in this order
        </legend>
        {usable.length ? (
          usable.map((t) => <Check key={t.id} checked={ids.includes(t.id)} onChange={(v) => toggle(t.id, v)} label={t.name} help={`${KIND_LABEL[t.kind]}${t.compatible ? '' : ' — not injectable'}`} disabled={!t.compatible} />)
        ) : (
          <p className="faint">Upload a tweak first.</p>
        )}
      </fieldset>
      <Check checked={weak} onChange={setWeak} label="Weak load commands" help="The app still launches if a library is missing (LC_LOAD_WEAK_DYLIB)." />
      <ErrorNote error={act.error} />
    </Dialog>
  );
}

export function TweaksPage() {
  useDocumentTitle('Tweaks');
  const { can } = useSession();
  const tweaks = useApi<TweakList>('/api/tweaks');
  const configs = useApi<InjectionConfig[]>(can('tweak.use') ? '/api/injection-configs' : null);
  const [editing, setEditing] = useState<InjectionConfig | null | 'new'>(null);
  const confirm = useConfirm();
  const toast = useToast();

  const queue = useUploadQueue(
    (f) => (f.name.toLowerCase().endsWith('.deb') ? 'deb' : 'dylib'),
    async (uploadId) => {
      const t = await post<Tweak>('/api/tweaks', { uploadId });
      tweaks.reload();
      return (
        <span>
          Added <Link to={`/tweaks/${t.id}`}>{t.name}</Link>
          {t.compatible ? '' : ' — cannot be injected, see details'}
        </span>
      );
    },
  );

  return (
    <>
      <PageHeader title="Tweaks" subtitle="Inject .deb packages and .dylib libraries into apps before signing. Package scripts are never run." />
      {can('tweak.upload') ? (
        <Section title="Upload">
          <FilePicker label="Upload tweaks" hint=".deb packages or .dylib files." extensions={['.deb', '.dylib']} multiple onFiles={queue.add} />
          <UploadList queue={queue} processingLabel="Inspecting the package" />
        </Section>
      ) : null}
      <Async value={tweaks}>
        {(d) => {
          const own = d.tweaks.filter((t) => t.kind !== 'runtime');
          const runtimes = d.tweaks.filter((t) => t.kind === 'runtime');
          return (
            <>
              <Section title="Your tweaks">
                {own.length ? (
                  <ul className="list">
                    {own.map((t) => (
                      <TweakRow key={t.id} t={t} />
                    ))}
                  </ul>
                ) : (
                  <Empty title="No tweaks yet">Upload a .deb or .dylib to inject it when signing.</Empty>
                )}
              </Section>
              <Section title="Hooking runtimes" hint="Tweaks that hook with Substrate-style functions need a runtime injected alongside them. Administrators provide these.">
                {runtimes.length ? (
                  <ul className="list">
                    {runtimes.map((t) => (
                      <TweakRow key={t.id} t={t} isDefault={t.id === d.defaultRuntimeId} />
                    ))}
                  </ul>
                ) : (
                  <Note tone="info">No hooking runtime is installed. {can('admin.tweaks') ? 'Add one in System settings.' : 'Tweaks that need one cannot be injected until an administrator adds it.'}</Note>
                )}
              </Section>
              {can('tweak.use') ? (
                <Section
                  title="Saved injection configurations"
                  hint="Reusable sets of tweaks to pick when signing."
                  actions={
                    <Button size="sm" icon="plus" onClick={() => setEditing('new')} disabled={!own.length}>
                      New configuration
                    </Button>
                  }
                >
                  <Async value={configs} empty={(l) => (l.length ? null : <Empty title="No saved configurations" />)}>
                    {(list) => (
                      <ul className="list">
                        {list.map((c) => (
                          <li key={c.id} className="row">
                            <div className="row-main">
                              <span className="row-title">{c.name}</span>
                              <span className="row-sub">
                                {c.tweakIds.map((id) => d.tweaks.find((t) => t.id === id)?.name ?? `#${id}`).join(', ')}
                                {c.options?.injectWeak ? ' · weak' : ''}
                              </span>
                            </div>
                            <div className="row-side">
                              <LinkButton to={`/sign?config=${c.id}`} size="sm" variant="ghost">
                                Use
                              </LinkButton>
                              <Button size="sm" variant="ghost" onClick={() => setEditing(c)}>
                                Edit
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost-danger"
                                onClick={async () => {
                                  if (!(await confirm({ title: `Delete “${c.name}”?`, confirm: 'Delete', danger: true }))) return;
                                  try {
                                    await del(`/api/injection-configs/${c.id}`);
                                    configs.reload();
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
                    )}
                  </Async>
                  {editing ? <ConfigDialog open tweaks={d.tweaks} initial={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={configs.reload} /> : null}
                </Section>
              ) : null}
            </>
          );
        }}
      </Async>
    </>
  );
}

/** Administrators: hooking runtimes (used from System settings). */
export function RuntimeAdmin() {
  const tweaks = useApi<TweakList>('/api/tweaks');
  const act = useAction();
  const toast = useToast();
  const queue = useUploadQueue('runtime', async (uploadId) => {
    const t = await post<Tweak>('/api/tweaks', { uploadId, asRuntime: true });
    tweaks.reload();
    return `Added ${t.name}${t.analysis.runtimeProvider ? ` (${t.analysis.runtimeProvider})` : ''}`;
  });
  return (
    <Section title="Hooking runtimes" hint="A Substrate-compatible runtime (for example ElleKit or libsubstrate as a .deb or .dylib) that is injected with tweaks that need one.">
      <FilePicker label="Add a hooking runtime" hint=".deb or .dylib" extensions={['.deb', '.dylib']} onFiles={queue.add} />
      <UploadList queue={queue} processingLabel="Checking the runtime" />
      <Async value={tweaks}>
        {(d) => {
          const runtimes = d.tweaks.filter((t) => t.kind === 'runtime');
          return runtimes.length ? (
            <ul className="list">
              {runtimes.map((t) => (
                <li key={t.id} className="row">
                  <div className="row-main">
                    <Link to={`/tweaks/${t.id}`} className="row-title">
                      {t.name}
                    </Link>
                    <span className="row-sub">
                      {t.analysis.runtimeProvider ?? t.analysis.hookingRuntimeProvider ?? 'runtime'} · {bytes(t.size)}
                    </span>
                  </div>
                  <div className="row-side">
                    {t.id === d.defaultRuntimeId ? (
                      <Badge tone="accent">Default</Badge>
                    ) : (
                      <Button
                        size="sm"
                        pending={act.pending}
                        onClick={() =>
                          act.run(async () => {
                            await put('/api/admin/tweaks/default-runtime', { id: t.id });
                            toast(`${t.name} is now the default runtime`);
                            tweaks.reload();
                          })
                        }
                      >
                        Make default
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <Empty title="No hooking runtime installed" />
          );
        }}
      </Async>
      <ErrorNote error={act.error} />
    </Section>
  );
}

export function TweakDetailPage() {
  const { id } = useParams();
  const { me, can } = useSession();
  const tweak = useApi<Tweak>(`/api/tweaks/${id}`);
  const confirm = useConfirm();
  const toast = useToast();
  useDocumentTitle(tweak.data?.name ?? 'Tweak');

  return (
    <>
      <PageHeader back={{ to: '/tweaks', label: 'Tweaks' }} title={tweak.data?.name ?? 'Tweak'} subtitle={tweak.data ? `${KIND_LABEL[tweak.data.kind]} · ${tweak.data.originalName}` : undefined} />
      <Async value={tweak}>
        {(t) => {
          const a = t.analysis;
          const canDelete = t.kind === 'runtime' ? can('admin.tweaks') : t.ownerId === me?.user.id;
          return (
            <>
              <div className="panel panel-body">
                <div className="row-wrap">
                  <Badge tone={t.compatible ? 'ok' : 'danger'}>{t.compatible ? 'Can be injected' : 'Cannot be injected'}</Badge>
                  {a.scheme !== 'unknown' ? <Badge tone="info">{a.scheme}</Badge> : null}
                  {a.needsHookingRuntime ? <Badge tone="warn">Needs hooking runtime{a.hookingRuntimeProvider ? ` (${a.hookingRuntimeProvider})` : ''}</Badge> : null}
                </div>
                <Messages problems={a.problems} warnings={a.warnings} />
                {a.maintainerScripts.length ? (
                  <Note tone="info" title="Package scripts are not run">
                    This package contains {a.maintainerScripts.join(', ')}. Vesper never executes them; only the files are injected. A tweak that depends on what its scripts do may not work.
                  </Note>
                ) : null}
                <KV
                  items={[
                    ['Identifier', a.identifier ? <code key="i">{a.identifier}</code> : null],
                    ['Version', a.version || t.version],
                    ['Architecture', a.architecture],
                    ['Maintainer', a.maintainer],
                    ['Description', a.description],
                    ['Depends on', a.depends.length ? a.depends.join(', ') : 'nothing'],
                    ['Size', bytes(t.size)],
                    ['SHA-256', <code key="h">{t.sha256}</code>],
                    ['Data compression', a.dataCompression],
                    ['Added', dateTime(t.createdAt)],
                  ]}
                />
                {canDelete ? (
                  <div className="actions">
                    <Button
                      variant="ghost-danger"
                      icon="trash"
                      onClick={async () => {
                        if (!(await confirm({ title: `Delete ${t.name}?`, body: 'Saved configurations that use it stop working.', confirm: 'Delete', danger: true }))) return;
                        try {
                          await del(`/api/tweaks/${t.id}`);
                          toast('Tweak deleted');
                          navigate('/tweaks', { replace: true });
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
              <Section title={`Mach-O components (${a.components.length})`}>
                {a.components.length ? (
                  <ul className="list">
                    {a.components.map((c) => (
                      <li key={c.path} className="row">
                        <div className="row-main">
                          <span className="row-title">{c.name}</span>
                          <span className="row-sub">
                            {c.role} · {c.fileType} · {c.archs.join(', ') || 'no slices'} · {c.signed ? 'signed' : 'unsigned'}
                          </span>
                          {c.filter?.bundles.length ? <span className="row-sub">Loads into: {c.filter.bundles.join(', ')}</span> : null}
                          {c.dependencies.length ? <span className="row-sub">Links: {c.dependencies.map((d) => `${d.name}${d.weak ? ' (weak)' : ''}`).join(', ')}</span> : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <Empty title="No Mach-O files" />
                )}
              </Section>
              {a.frameworks.length || a.resourceBundles.length ? (
                <Details summary="Frameworks and resources">
                  <KV
                    items={[
                      ['Frameworks', a.frameworks.join(', ') || 'none'],
                      ['Resource bundles', a.resourceBundles.join(', ') || 'none'],
                    ]}
                  />
                </Details>
              ) : null}
              <Details summary={`Files (${a.files.length})`}>
                <div className="table-wrap">
                  <table className="data">
                    <thead>
                      <tr>
                        <th scope="col">Path</th>
                        <th scope="col">Type</th>
                        <th scope="col">Size</th>
                      </tr>
                    </thead>
                    <tbody>
                      {a.files.slice(0, 500).map((f) => (
                        <tr key={f.path}>
                          <td className="mono">{f.path}</td>
                          <td>{f.type}</td>
                          <td className="num">{bytes(f.size)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {a.files.length > 500 ? <span className="faint">First 500 of {a.files.length} files.</span> : null}
              </Details>
              {a.ignored.length ? (
                <Details summary={`Not injected (${a.ignored.length})`}>
                  <ul>
                    {a.ignored.map((i) => (
                      <li key={i.path}>
                        <code>{i.path}</code> — {i.reason}
                      </li>
                    ))}
                  </ul>
                </Details>
              ) : null}
            </>
          );
        }}
      </Async>
    </>
  );
}
