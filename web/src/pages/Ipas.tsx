import { useState } from 'react';
import { ApiError, del, errorMessage, patch, post, qs } from '../lib/api';
import { bytes, date, dateTime, relative } from '../lib/format';
import { useAction, useApi, useDocumentTitle } from '../lib/hooks';
import { Link, navigate, useParams } from '../lib/router';
import { useSession } from '../lib/session';
import type { Ipa, IpaHistoryItem } from '../lib/types';
import { Icon } from '../components/Icon';
import { FilePicker, UploadList, useUploadQueue } from '../components/Uploader';
import {
  AppIcon,
  Async,
  Badge,
  Button,
  Dialog,
  DownloadButton,
  Empty,
  ErrorNote,
  Field,
  JobStatusBadge,
  KV,
  LinkButton,
  Messages,
  Note,
  PageHeader,
  Section,
  Segmented,
  useConfirm,
  useToast,
} from '../components/ui';

type Sort = 'newest' | 'name' | 'size' | 'oldest';

export function IpaUploader({ onDone }: { onDone: (ipa: Ipa) => void }) {
  const queue = useUploadQueue('ipa', async (uploadId) => {
    try {
      const r = await post<{ ipa: Ipa; duplicateOf: number | null }>('/api/ipas', { uploadId });
      onDone(r.ipa);
      return (
        <span>
          Added <Link to={`/ipas/${r.ipa.id}`}>{r.ipa.label}</Link>
          {r.ipa.encrypted ? ' — encrypted (App Store), see details' : ''}
        </span>
      );
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && (e.details as { existingId?: number } | null)?.existingId) {
        const existing = (e.details as { existingId: number }).existingId;
        return (
          <span>
            {e.message}. <Link to={`/ipas/${existing}`}>Open it</Link>
          </span>
        );
      }
      throw e;
    }
  });
  return (
    <div className="stack">
      <FilePicker label="Upload IPA files" hint="Choose .ipa or .tipa files. Large files resume if the connection drops." extensions={['.ipa', '.tipa']} multiple onFiles={queue.add} />
      <UploadList queue={queue} processingLabel="Inspecting the app" />
    </div>
  );
}

export function IpasPage() {
  useDocumentTitle('IPA library');
  const { can } = useSession();
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<Sort>('newest');
  const ipas = useApi<Ipa[]>(`/api/ipas${qs({ search: search.trim(), sort: sort === 'newest' ? '' : sort })}`);

  return (
    <>
      <PageHeader title="IPA library" subtitle="Your uploaded apps. Open one to see what it contains, sign it or download the original." />
      {can('ipa.upload') ? (
        <Section title="Upload">
          <IpaUploader onDone={() => ipas.reload()} />
        </Section>
      ) : null}
      <Section title="Your IPAs">
        <div className="toolbar">
          <input className="input" type="search" placeholder="Search name, bundle ID or file" aria-label="Search IPAs" value={search} onChange={(e) => setSearch(e.target.value)} />
          <Segmented
            label="Sort"
            value={sort}
            onChange={setSort}
            options={[
              { value: 'newest', label: 'Newest' },
              { value: 'name', label: 'Name' },
              { value: 'size', label: 'Size' },
            ]}
          />
        </div>
        <Async value={ipas} empty={(list) => (list.length ? null : <Empty title={search ? 'No IPA matches' : 'No IPAs yet'}>{search ? 'Try another search.' : 'Upload an .ipa file to start.'}</Empty>)}>
          {(list) => (
            <ul className="list">
              {list.map((i) => (
                <li key={i.id}>
                  <Link to={`/ipas/${i.id}`} className="row">
                    <AppIcon ipaId={i.id} hasIcon={i.hasIcon} />
                    <div className="row-main">
                      <span className="row-title">{i.label}</span>
                      <span className="row-sub">
                        {i.bundleId ?? 'unknown bundle ID'} · {i.version ?? '?'} ({i.build ?? '?'}) · {bytes(i.size)}
                      </span>
                    </div>
                    <div className="row-side">
                      {i.encrypted ? <Badge tone="warn">Encrypted</Badge> : null}
                      <span className="faint">{relative(i.createdAt)}</span>
                      <span className="chev">
                        <Icon name="chevron" size={16} />
                      </span>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Async>
      </Section>
    </>
  );
}

export function IpaDetailPage() {
  const { id } = useParams();
  const { can } = useSession();
  const ipa = useApi<Ipa>(`/api/ipas/${id}`);
  const history = useApi<IpaHistoryItem[]>(`/api/ipas/${id}/history`, { refreshOnJob: true });
  const [renaming, setRenaming] = useState(false);
  const [label, setLabel] = useState('');
  const act = useAction();
  const confirm = useConfirm();
  const toast = useToast();
  useDocumentTitle(ipa.data?.label ?? 'IPA');

  return (
    <>
      <PageHeader
        back={{ to: '/ipas', label: 'IPA library' }}
        title={ipa.data?.label ?? 'IPA'}
        subtitle={ipa.data ? `${ipa.data.originalName} · uploaded ${dateTime(ipa.data.createdAt)}` : undefined}
        actions={
          ipa.data ? (
            <>
              {can('sign.personal', 'sign.assigned') ? (
                <LinkButton to={`/sign?ipa=${ipa.data.id}`} variant="primary" icon="sign">
                  Sign
                </LinkButton>
              ) : null}
              <DownloadButton href={`/api/ipas/${ipa.data.id}/download`}>Original</DownloadButton>
            </>
          ) : null
        }
      />
      <Async value={ipa}>
        {(i) => (
          <>
            <div className="panel panel-body">
              <div className="row-wrap" style={{ gap: 'var(--s-4)' }}>
                <AppIcon ipaId={i.id} hasIcon={i.hasIcon} size="lg" />
                <div className="stack" style={{ gap: 'var(--s-1)' }}>
                  <strong>{i.appName ?? i.label}</strong>
                  <span className="muted">{i.bundleId}</span>
                  <div className="row-wrap">
                    {i.encrypted ? <Badge tone="warn">FairPlay encrypted</Badge> : <Badge tone="ok">Not encrypted</Badge>}
                    {i.hasWatchApp ? <Badge tone="info">Watch app</Badge> : null}
                    {i.extensionCount ? <Badge tone="info">{i.extensionCount} extensions</Badge> : null}
                  </div>
                </div>
              </div>
              {i.encrypted ? (
                <Note tone="warn" title="This IPA is encrypted">
                  It came from the App Store and its main binary is FairPlay-encrypted. It can be re-signed, but it will not launch on a device that does not own the purchase, and tweaks cannot be injected. Use a decrypted IPA.
                </Note>
              ) : null}
              <Messages warnings={i.warnings} />
              <KV
                items={[
                  ['Version', `${i.version ?? '?'} (build ${i.build ?? '?'})`],
                  ['Minimum iOS', i.minOs],
                  ['Architectures', i.archs.join(', ') || '—'],
                  ['Executable', i.executable],
                  ['Size', bytes(i.size)],
                  ['SHA-256', <code key="h">{i.sha256}</code>],
                ]}
              />
              <div className="actions">
                <Button
                  variant="secondary"
                  icon="edit"
                  onClick={() => {
                    setLabel(i.label);
                    setRenaming(true);
                  }}
                >
                  Rename
                </Button>
                <Button
                  variant="ghost-danger"
                  icon="trash"
                  onClick={async () => {
                    if (!(await confirm({ title: `Delete ${i.label}?`, body: 'The uploaded IPA is removed. Signed copies made from it stay in your downloads.', confirm: 'Delete', danger: true }))) return;
                    try {
                      await del(`/api/ipas/${i.id}`);
                      toast('IPA deleted');
                      navigate('/ipas', { replace: true });
                    } catch (e) {
                      toast(errorMessage(e), 'danger');
                    }
                  }}
                >
                  Delete
                </Button>
              </div>
            </div>
            <Dialog
              open={renaming}
              title="Rename IPA"
              onClose={() => setRenaming(false)}
              footer={
                <>
                  <Button onClick={() => setRenaming(false)}>Cancel</Button>
                  <Button
                    variant="primary"
                    pending={act.pending}
                    disabled={!label.trim()}
                    onClick={() =>
                      act.run(async () => {
                        const next = await patch<Ipa>(`/api/ipas/${i.id}`, { label: label.trim() });
                        ipa.setData(() => next);
                        setRenaming(false);
                      })
                    }
                  >
                    Save
                  </Button>
                </>
              }
            >
              <Field label="Name">{(p) => <input className="input" {...p} maxLength={120} value={label} onChange={(e) => setLabel(e.target.value)} />}</Field>
              <ErrorNote error={act.error} />
            </Dialog>
          </>
        )}
      </Async>
      <Section title="Signing history">
        <Async value={history} empty={(list) => (list.length ? null : <Empty title="Not signed yet" />)}>
          {(list) => (
            <ul className="list">
              {list.map((h) => (
                <li key={h.id}>
                  <Link to={`/jobs/${h.id}`} className="row">
                    <div className="row-main">
                      <span className="row-title">{h.output_name ?? `Job ${h.id}`}</span>
                      <span className="row-sub">{h.status === 'failed' && h.error ? h.error : date(h.finished_at ?? h.created_at)}</span>
                    </div>
                    <div className="row-side">
                      <JobStatusBadge status={h.status} />
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Async>
      </Section>
    </>
  );
}
