import type { Job } from './types';

/**
 * One server-sent-events connection per app (/api/events). iOS suspends a home-screen app in
 * the background and drops the connection; it is reopened when the app becomes visible again
 * and listeners get a "resync" so pages reload whatever they show.
 */

type EventMap = {
  job: Job;
  notification: { unread: number };
  hello: { unread: number };
  'signed-out': Record<string, never>;
  resync: Record<string, never>;
  connection: { online: boolean };
};
type Handler<K extends keyof EventMap> = (data: EventMap[K]) => void;

const handlers: { [K in keyof EventMap]?: Set<Handler<K>> } = {};
let source: EventSource | null = null;
let url = '/api/events';
let wanted = false;
let retry: number | null = null;
let online = true;

function emit<K extends keyof EventMap>(type: K, data: EventMap[K]) {
  for (const h of (handlers[type] ?? []) as Set<Handler<K>>) h(data);
}

function setOnline(v: boolean) {
  if (v === online) return;
  online = v;
  emit('connection', { online: v });
}

function open() {
  close();
  if (!wanted) return;
  const es = new EventSource(url, { withCredentials: true });
  source = es;
  let first = true;
  es.addEventListener('hello', (e) => {
    setOnline(true);
    emit('hello', JSON.parse((e as MessageEvent).data));
    if (!first) emit('resync', {});
    first = false;
  });
  es.addEventListener('job', (e) => emit('job', JSON.parse((e as MessageEvent).data)));
  es.addEventListener('notification', (e) => emit('notification', JSON.parse((e as MessageEvent).data)));
  es.addEventListener('signed-out', () => {
    emit('signed-out', {});
    stopEvents();
  });
  es.onerror = () => {
    // The browser retries by itself while readyState is CONNECTING; after CLOSED we reopen.
    setOnline(false);
    if (es.readyState === EventSource.CLOSED) schedule();
  };
}

function schedule() {
  if (retry !== null || !wanted) return;
  retry = window.setTimeout(() => {
    retry = null;
    open();
    emit('resync', {});
  }, 3000);
}

function close() {
  source?.close();
  source = null;
}

export function startEvents(all = false) {
  const next = all ? '/api/events?all=1' : '/api/events';
  if (wanted && next === url && source && source.readyState !== EventSource.CLOSED) return;
  url = next;
  wanted = true;
  open();
}

export function stopEvents() {
  wanted = false;
  if (retry !== null) clearTimeout(retry);
  retry = null;
  close();
}

export function onEvent<K extends keyof EventMap>(type: K, fn: Handler<K>): () => void {
  const table = handlers as Record<keyof EventMap, Set<Handler<K>> | undefined>;
  const set = (table[type] ??= new Set<Handler<K>>());
  set.add(fn);
  return () => {
    set.delete(fn);
  };
}

export function isOnline() {
  return online;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !wanted) return;
  if (!source || source.readyState === EventSource.CLOSED) {
    open();
  }
  emit('resync', {});
});
window.addEventListener('online', () => {
  if (wanted && (!source || source.readyState === EventSource.CLOSED)) open();
  emit('resync', {});
});
