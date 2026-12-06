import { ApiError, get, post, putBytes, del } from './api';
import type { UploadKind, UploadView } from './types';

/**
 * Resumable chunked upload (spec 8.1). The server reports how much it has; each chunk is sent at
 * that offset. Network failures (including the PWA being backgrounded) are retried with backoff
 * and resume from the server's count. The upload id is remembered per file, so picking the same
 * file again after a reload continues where it stopped.
 */

export interface UploadProgress {
  sent: number;
  total: number;
  /** 'uploading' | 'waiting' (offline, retrying) */
  state: 'uploading' | 'waiting';
}

const STORE = 'vesper.uploads';

interface Remembered {
  id: string;
  kind: UploadKind;
  name: string;
  size: number;
  lastModified: number;
  at: number;
}

function remembered(): Remembered[] {
  try {
    const list = JSON.parse(localStorage.getItem(STORE) ?? '[]') as Remembered[];
    return list.filter((r) => Date.now() - r.at < 7 * 86_400_000);
  } catch {
    return [];
  }
}

function remember(list: Remembered[]) {
  try {
    localStorage.setItem(STORE, JSON.stringify(list.slice(-20)));
  } catch {
    /* storage full or disabled: resuming after a reload is then not possible */
  }
}

const keyOf = (kind: UploadKind, f: File) => (r: Remembered) => r.kind === kind && r.name === f.name && r.size === f.size && r.lastModified === f.lastModified;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    });
  });

export async function uploadFile(file: File, kind: UploadKind, onProgress?: (p: UploadProgress) => void, signal?: AbortSignal): Promise<string> {
  let upload: UploadView | null = null;
  const prev = remembered().find(keyOf(kind, file));
  if (prev) {
    try {
      const u = await get<UploadView>(`/api/uploads/${encodeURIComponent(prev.id)}`);
      if (u.status === 'receiving' && u.size === file.size) upload = u;
    } catch {
      upload = null;
    }
  }
  if (!upload) {
    upload = await post<UploadView>('/api/uploads', { kind, filename: file.name, size: file.size }, { signal });
    remember([...remembered().filter((r) => !keyOf(kind, file)(r)), { id: upload.id, kind, name: file.name, size: file.size, lastModified: file.lastModified, at: Date.now() }]);
  }
  const id = upload.id;
  const chunk = upload.chunkSize ?? 8 * 1048576;
  let offset = upload.received;
  let failures = 0;
  onProgress?.({ sent: offset, total: file.size, state: 'uploading' });

  while (offset < file.size) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const end = Math.min(offset + chunk, file.size);
    try {
      const r = await putBytes<{ received: number; size: number; complete: boolean }>(`/api/uploads/${encodeURIComponent(id)}?offset=${offset}`, file.slice(offset, end), signal);
      offset = r.received;
      failures = 0;
      onProgress?.({ sent: offset, total: file.size, state: 'uploading' });
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      if (e instanceof ApiError && e.status === 409 && typeof (e.details as { received?: number } | null)?.received === 'number') {
        // The server has a different count (a chunk arrived but its answer was lost): continue from it.
        offset = (e.details as { received: number }).received;
        continue;
      }
      if (e instanceof ApiError && e.status !== 0 && e.status < 500) throw e;
      failures++;
      if (failures > 40) throw e;
      onProgress?.({ sent: offset, total: file.size, state: 'waiting' });
      await sleep(Math.min(30_000, 1000 * 2 ** Math.min(failures, 5)), signal);
      try {
        offset = (await get<UploadView>(`/api/uploads/${encodeURIComponent(id)}`)).received;
      } catch {
        /* still offline: the next attempt asks again */
      }
    }
  }
  remember(remembered().filter((r) => r.id !== id));
  return id;
}

export async function cancelUpload(id: string) {
  remember(remembered().filter((r) => r.id !== id));
  await del(`/api/uploads/${encodeURIComponent(id)}`).catch(() => undefined);
}

export function kindForFile(name: string): UploadKind | null {
  const n = name.toLowerCase();
  if (n.endsWith('.ipa') || n.endsWith('.tipa')) return 'ipa';
  if (n.endsWith('.deb')) return 'deb';
  if (n.endsWith('.dylib')) return 'dylib';
  if (n.endsWith('.p12') || n.endsWith('.pfx')) return 'p12';
  if (n.endsWith('.mobileprovision')) return 'profile';
  if (n.endsWith('.png')) return 'icon';
  return null;
}
