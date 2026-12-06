import { useEffect, useRef, useState, type ReactNode } from 'react';
import { errorMessage } from '../lib/api';
import { bytes } from '../lib/format';
import { setNavigationGuard } from '../lib/router';
import type { UploadKind } from '../lib/types';
import { uploadFile, type UploadProgress } from '../lib/upload';
import { Icon } from './Icon';
import { Button } from './ui';

/**
 * File picker plus an upload queue. Files go up in resumable chunks; when a file's bytes are in,
 * `onUploaded` hands the upload id to the endpoint that imports it (IPA, certificate, tweak...).
 *
 * No `accept` filter is set for Apple file types: iOS greys out files whose type it does not
 * recognise when given extensions such as .ipa, so the extension is checked here instead.
 */

export interface UploadItem {
  key: string;
  file: File;
  progress: UploadProgress | null;
  state: 'uploading' | 'processing' | 'done' | 'failed';
  error?: string;
  result?: ReactNode;
}

const busyItems = new Set<string>();
const guard = () => (busyItems.size ? 'Files are still uploading. Leave this page? The upload continues if you come back and pick the same file.' : null);

export function FilePicker({
  label,
  hint,
  extensions,
  multiple,
  onFiles,
  disabled,
}: {
  label: string;
  hint?: ReactNode;
  extensions: string[];
  multiple?: boolean;
  onFiles: (files: File[]) => void;
  disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [rejected, setRejected] = useState<string | null>(null);

  const take = (list: FileList | null) => {
    if (!list || !list.length) return;
    const files = [...list];
    const ok = files.filter((f) => extensions.some((e) => f.name.toLowerCase().endsWith(e)));
    const bad = files.filter((f) => !ok.includes(f));
    setRejected(bad.length ? `${bad.map((f) => f.name).join(', ')}: expected ${extensions.join(' or ')}` : null);
    if (ok.length) onFiles(multiple ? ok : ok.slice(0, 1));
    if (input.current) input.current.value = '';
  };

  return (
    <div className="stack">
      <button
        type="button"
        className={`drop${over ? ' over' : ''}`}
        disabled={disabled}
        onClick={() => input.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          take(e.dataTransfer.files);
        }}
        style={{ font: 'inherit', width: '100%' }}
      >
        <Icon name="upload" size={24} />
        <strong>{label}</strong>
        {hint ? <span className="faint">{hint}</span> : null}
      </button>
      <input ref={input} type="file" multiple={multiple} hidden onChange={(e) => take(e.target.files)} />
      {rejected ? <p className="faint" role="alert" style={{ color: 'var(--danger)' }}>{rejected}</p> : null}
    </div>
  );
}

export function useUploadQueue(kind: UploadKind | ((f: File) => UploadKind), onUploaded: (uploadId: string, file: File) => Promise<ReactNode | void>) {
  const [items, setItems] = useState<UploadItem[]>([]);
  const ctrls = useRef(new Map<string, AbortController>());
  const handler = useRef(onUploaded);
  handler.current = onUploaded;

  useEffect(() => {
    setNavigationGuard(guard);
    const before = (e: BeforeUnloadEvent) => {
      if (busyItems.size) e.preventDefault();
    };
    window.addEventListener('beforeunload', before);
    return () => {
      window.removeEventListener('beforeunload', before);
      for (const c of ctrls.current.values()) c.abort();
      for (const k of ctrls.current.keys()) busyItems.delete(k);
      setNavigationGuard(null);
    };
  }, []);

  const update = (key: string, patch: Partial<UploadItem>) => setItems((list) => list.map((i) => (i.key === key ? { ...i, ...patch } : i)));

  const add = (files: File[]) => {
    for (const file of files) {
      const key = `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2, 7)}`;
      const ctrl = new AbortController();
      ctrls.current.set(key, ctrl);
      busyItems.add(key);
      setItems((list) => [...list, { key, file, progress: { sent: 0, total: file.size, state: 'uploading' }, state: 'uploading' }]);
      void (async () => {
        try {
          const id = await uploadFile(file, typeof kind === 'function' ? kind(file) : kind, (p) => update(key, { progress: p }), ctrl.signal);
          update(key, { state: 'processing' });
          const result = await handler.current(id, file);
          update(key, { state: 'done', result: result ?? undefined });
        } catch (e) {
          if ((e as Error).name === 'AbortError') {
            setItems((list) => list.filter((i) => i.key !== key));
          } else {
            update(key, { state: 'failed', error: errorMessage(e) });
          }
        } finally {
          busyItems.delete(key);
          ctrls.current.delete(key);
        }
      })();
    }
  };

  const cancel = (key: string) => ctrls.current.get(key)?.abort();
  const clearFinished = () => setItems((list) => list.filter((i) => i.state === 'uploading' || i.state === 'processing'));
  const busy = items.some((i) => i.state === 'uploading' || i.state === 'processing');
  return { items, add, cancel, clearFinished, busy };
}

export function UploadList({ queue, processingLabel = 'Checking the file' }: { queue: ReturnType<typeof useUploadQueue>; processingLabel?: string }) {
  if (!queue.items.length) return null;
  const finished = queue.items.some((i) => i.state === 'done' || i.state === 'failed');
  return (
    <div className="stack">
      <ul className="list" aria-label="Uploads">
        {queue.items.map((i) => {
          const p = i.progress;
          const pct = p && p.total ? Math.floor((p.sent / p.total) * 100) : 0;
          return (
            <li key={i.key} className="upload-item">
              <div className="top">
                <span className="name">{i.file.name}</span>
                {i.state === 'uploading' ? (
                  <Button size="sm" variant="ghost-danger" onClick={() => queue.cancel(i.key)}>
                    Cancel
                  </Button>
                ) : null}
              </div>
              {i.state === 'uploading' ? (
                <>
                  <progress value={p?.sent ?? 0} max={p?.total || 1} aria-label={`Upload of ${i.file.name}`} />
                  <span className="faint">
                    {p?.state === 'waiting' ? 'Connection lost, waiting to resume… ' : ''}
                    {bytes(p?.sent ?? 0)} of {bytes(i.file.size)} ({pct}%)
                  </span>
                </>
              ) : i.state === 'processing' ? (
                <span className="faint row-wrap">
                  <span className="spinner" aria-hidden /> {processingLabel}…
                </span>
              ) : i.state === 'failed' ? (
                <span className="faint" style={{ color: 'var(--danger)' }} role="alert">
                  {i.error}
                </span>
              ) : (
                <div className="faint">{i.result ?? 'Done'}</div>
              )}
            </li>
          );
        })}
      </ul>
      {finished ? (
        <div>
          <Button size="sm" variant="ghost" onClick={queue.clearFinished}>
            Clear finished
          </Button>
        </div>
      ) : null}
    </div>
  );
}
