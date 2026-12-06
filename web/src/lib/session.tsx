import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ApiError, errorMessage, get, onSignedOut, post, setCsrfToken } from './api';
import { onEvent, startEvents, stopEvents } from './events';
import type { Me, Permission, SetupState } from './types';

export type SessionState =
  | { status: 'loading' }
  | { status: 'unreachable'; message: string }
  | { status: 'setup'; setup: SetupState }
  | { status: 'signed-out'; setup: SetupState; reason?: string }
  | { status: 'signed-in'; me: Me; setup: SetupState };

interface SessionApi {
  state: SessionState;
  me: Me | null;
  can: (...perms: Permission[]) => boolean;
  canAll: (...perms: Permission[]) => boolean;
  unread: number;
  setUnread: (n: number) => void;
  signedIn: (me: Me) => void;
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
}

const Ctx = createContext<SessionApi | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ status: 'loading' });
  const [unread, setUnread] = useState(0);

  const load = useCallback(async () => {
    let setup: SetupState;
    try {
      setup = await get<SetupState>('/api/setup');
    } catch (e) {
      setState({ status: 'unreachable', message: errorMessage(e) });
      return;
    }
    if (setup.needsSetup) {
      setState({ status: 'setup', setup });
      return;
    }
    try {
      const me = await get<Me>('/api/auth/me', { quiet401: true });
      setCsrfToken(me.csrfToken);
      setUnread(me.unreadNotifications);
      setState({ status: 'signed-in', me, setup });
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setState({ status: 'signed-out', setup });
      else setState({ status: 'unreachable', message: errorMessage(e) });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const signedOutHere = useCallback(
    (reason?: string) => {
      setCsrfToken('');
      stopEvents();
      setState((s) => {
        const setup = 'setup' in s ? s.setup : { needsSetup: false, recoveryKeyPending: false, tls: { mode: 'none', enabled: false, names: [], caFingerprint: null, serverNotAfter: null, note: '' } };
        return { status: 'signed-out', setup, reason };
      });
    },
    [],
  );

  useEffect(() => onSignedOut(() => signedOutHere('Your session ended. Sign in again.')), [signedOutHere]);
  useEffect(() => onEvent('signed-out', () => signedOutHere('Your session ended. Sign in again.')), [signedOutHere]);
  useEffect(() => onEvent('notification', (d) => setUnread(d.unread)), []);
  useEffect(() => onEvent('hello', (d) => setUnread(d.unread)), []);

  const me = state.status === 'signed-in' ? state.me : null;

  useEffect(() => {
    // Job administrators receive every user's job updates, so the all-jobs page stays live.
    if (me && !me.user.mustChangePassword) startEvents(me.user.permissions.includes('admin.jobs'));
    else stopEvents();
  }, [me]);

  const api = useMemo<SessionApi>(
    () => ({
      state,
      me,
      can: (...perms) => !!me && perms.some((p) => me.user.permissions.includes(p)),
      canAll: (...perms) => !!me && perms.every((p) => me.user.permissions.includes(p)),
      unread,
      setUnread,
      signedIn: (next: Me) => {
        setCsrfToken(next.csrfToken);
        setUnread(next.unreadNotifications);
        setState((s) => ({ status: 'signed-in', me: next, setup: 'setup' in s ? { ...s.setup, needsSetup: false } : { needsSetup: false, recoveryKeyPending: false, tls: { mode: 'none', enabled: false, names: [], caFingerprint: null, serverNotAfter: null, note: '' } } }));
      },
      refresh: load,
      signOut: async () => {
        await post('/api/auth/logout').catch(() => undefined);
        signedOutHere();
      },
    }),
    [state, me, unread, load, signedOutHere],
  );

  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}

export function useSession(): SessionApi {
  const v = useContext(Ctx);
  if (!v) throw new Error('useSession outside SessionProvider');
  return v;
}
