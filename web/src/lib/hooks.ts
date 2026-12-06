import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage, get } from './api';
import { onEvent } from './events';

export interface Loaded<T> {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  reload: () => void;
  setData: (fn: (prev: T | undefined) => T | undefined) => void;
}

/**
 * Loads a GET endpoint; reloads when the path changes, on reload(), and after the live
 * connection resyncs. Keeps the last data while reloading so lists do not flash.
 */
export function useApi<T>(path: string | null, opts: { refreshOnJob?: boolean | ((j: { id: number; userId: number }) => boolean) } = {}): Loaded<T> {
  const [data, setDataState] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(!!path);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const refreshRef = useRef(opts.refreshOnJob);
  refreshRef.current = opts.refreshOnJob;

  useEffect(() => {
    if (!path) {
      setLoading(false);
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    get<T>(path, { signal: ctrl.signal })
      .then((d) => {
        setDataState(d);
        setError(null);
      })
      .catch((e) => {
        if ((e as Error).name !== 'AbortError') setError(errorMessage(e));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [path, tick]);

  useEffect(() => onEvent('resync', reload), [reload]);
  useEffect(() => {
    if (!opts.refreshOnJob) return;
    let timer: number | null = null;
    // Job updates arrive in bursts while a job runs; coalesce them.
    const off = onEvent('job', (j) => {
      const f = refreshRef.current;
      if (typeof f === 'function' && !f(j)) return;
      if (timer === null) timer = window.setTimeout(() => {
        timer = null;
        reload();
      }, 600);
    });
    return () => {
      off();
      if (timer !== null) clearTimeout(timer);
    };
  }, [!!opts.refreshOnJob, reload]);

  const setData = useCallback((fn: (prev: T | undefined) => T | undefined) => setDataState(fn), []);
  return { data, error, loading, reload, setData };
}

/** Runs an async action with a pending flag and an error message. */
export function useAction() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async <R,>(fn: () => Promise<R>): Promise<R | undefined> => {
    setPending(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError(errorMessage(e));
      return undefined;
    } finally {
      setPending(false);
    }
  }, []);
  return { pending, error, setError, run };
}

export function useDocumentTitle(title: string) {
  useEffect(() => {
    document.title = title ? `${title} · Vesper` : 'Vesper';
  }, [title]);
}
