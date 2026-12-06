import { useState, type FormEvent, type ReactNode } from 'react';
import { errorMessage, post } from '../lib/api';
import { useSession } from '../lib/session';
import type { Me } from '../lib/types';
import { Button, Check, CopyButton, ErrorNote, Field, Note } from '../components/ui';
import { useDocumentTitle } from '../lib/hooks';

/** Rules the server enforces (server/src/security/passwords.ts), checked here before sending. */
export function passwordHint(password: string, username: string): string | null {
  if (password && password.length < 10) return 'Use at least 10 characters.';
  if (password && username && password.toLowerCase().includes(username.toLowerCase())) return 'Do not include the username.';
  return null;
}

const USERNAME_PATTERN = '[A-Za-z0-9._\\-]{3,40}';

function AuthFrame({ title, subtitle, children }: { title: string; subtitle?: ReactNode; children: ReactNode }) {
  useDocumentTitle(title);
  return (
    <main className="auth">
      <div className="auth-card">
        <div className="auth-brand">
          <img src="/icons/icon-192.png" alt="" width={72} height={72} />
          <h1>{title}</h1>
          {subtitle ? <p className="muted">{subtitle}</p> : null}
        </div>
        {children}
      </div>
    </main>
  );
}

export function LoginPage({ reason }: { reason?: string }) {
  const { signedIn } = useSession();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(null);
    try {
      const me = await post<Me>('/api/auth/login', { username: username.trim(), password }, { quiet401: true });
      signedIn(me);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <AuthFrame title="Sign in to Vesper">
      {reason ? <Note tone="info">{reason}</Note> : null}
      <form className="form panel panel-body" onSubmit={submit}>
        <Field label="Username">
          {(p) => <input className="input" {...p} name="username" autoComplete="username" autoCapitalize="off" autoCorrect="off" spellCheck={false} required value={username} onChange={(e) => setUsername(e.target.value)} />}
        </Field>
        <Field label="Password">
          {(p) => <input className="input" {...p} name="password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />}
        </Field>
        <ErrorNote error={error} />
        <Button type="submit" variant="primary" block pending={pending} disabled={!username || !password}>
          Sign in
        </Button>
      </form>
      <p className="faint" style={{ textAlign: 'center' }}>
        Forgot your password? An administrator can set a temporary one.
      </p>
    </AuthFrame>
  );
}

export function SetupPage({ caAvailable }: { caAvailable: boolean }) {
  const { signedIn } = useSession();
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState<{ me: Me; recoveryKey: string | null } | null>(null);
  const [stored, setStored] = useState(false);

  const hint = passwordHint(password, username);
  const mismatch = confirm && password !== confirm ? 'The passwords do not match.' : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (hint || mismatch) return;
    setPending(true);
    setError(null);
    try {
      const r = await post<Me & { recoveryKey: string | null }>('/api/setup', { username: username.trim(), password }, { quiet401: true });
      const { recoveryKey, ...me } = r;
      if (recoveryKey) setDone({ me, recoveryKey });
      else signedIn(me);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  if (done) {
    return (
      <AuthFrame title="Save your recovery key" subtitle="It is shown only this once.">
        <div className="panel panel-body">
          <p>
            The recovery key restores the encrypted credentials if this computer's key store is lost, and opens backups on another machine. Vesper does not keep a readable copy.
          </p>
          <div className="recovery-key" aria-label="Recovery key">
            {done.recoveryKey}
          </div>
          <div className="row-wrap">
            <CopyButton text={done.recoveryKey ?? ''} label="Copy key" />
          </div>
          <Note tone="warn">Store it in a password manager or print it. Without it, a lost key store means the stored certificates and Apple ID sessions cannot be decrypted.</Note>
          <Check checked={stored} onChange={setStored} label="I have stored the recovery key somewhere safe" />
          <Button variant="primary" block disabled={!stored} onClick={() => signedIn(done.me)}>
            Continue to Vesper
          </Button>
        </div>
      </AuthFrame>
    );
  }

  return (
    <AuthFrame title="Set up Vesper" subtitle="Create the first administrator account.">
      {caAvailable && !window.isSecureContext ? (
        <Note tone="info" title="Use HTTPS on your devices">
          Open <a href="/trust">the trust page</a> on each iPhone or iPad to install this server's certificate authority. The home-screen app, notifications and app installation need it.
        </Note>
      ) : null}
      <form className="form panel panel-body" onSubmit={submit}>
        <Field label="Administrator username" help="3–40 letters, digits, dots, dashes or underscores.">
          {(p) => (
            <input className="input" {...p} autoComplete="username" autoCapitalize="off" spellCheck={false} required pattern={USERNAME_PATTERN} value={username} onChange={(e) => setUsername(e.target.value)} />
          )}
        </Field>
        <Field label="Password" help="At least 10 characters, not containing the username." error={hint}>
          {(p) => <input className="input" {...p} type="password" autoComplete="new-password" required minLength={10} maxLength={256} value={password} onChange={(e) => setPassword(e.target.value)} />}
        </Field>
        <Field label="Repeat the password" error={mismatch}>
          {(p) => <input className="input" {...p} type="password" autoComplete="new-password" required value={confirm} onChange={(e) => setConfirm(e.target.value)} />}
        </Field>
        <ErrorNote error={error} />
        <Button type="submit" variant="primary" block pending={pending} disabled={!username || !password || !!hint || password !== confirm}>
          Create administrator
        </Button>
      </form>
    </AuthFrame>
  );
}

export function PasswordChangeForm({ username, onDone, submitLabel = 'Change password' }: { username: string; onDone: () => void; submitLabel?: string }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const hint = passwordHint(next, username) ?? (next && next === current ? 'Choose a password different from the current one.' : null);
  const mismatch = confirm && next !== confirm ? 'The passwords do not match.' : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (hint || mismatch) return;
    setPending(true);
    setError(null);
    try {
      await post('/api/auth/password', { currentPassword: current, newPassword: next });
      setCurrent('');
      setNext('');
      setConfirm('');
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <form className="form" onSubmit={submit}>
      <input type="text" name="username" autoComplete="username" value={username} readOnly hidden />
      <Field label="Current password">
        {(p) => <input className="input" {...p} type="password" autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)} />}
      </Field>
      <Field label="New password" help="At least 10 characters, not containing your username." error={hint}>
        {(p) => <input className="input" {...p} type="password" autoComplete="new-password" required minLength={10} maxLength={256} value={next} onChange={(e) => setNext(e.target.value)} />}
      </Field>
      <Field label="Repeat the new password" error={mismatch}>
        {(p) => <input className="input" {...p} type="password" autoComplete="new-password" required value={confirm} onChange={(e) => setConfirm(e.target.value)} />}
      </Field>
      <ErrorNote error={error} />
      <div className="form-actions">
        <Button type="submit" variant="primary" pending={pending} disabled={!current || !next || !!hint || next !== confirm}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

export function ForcedPasswordChange() {
  const { me, refresh, signOut } = useSession();
  return (
    <AuthFrame title="Choose a new password" subtitle="Your account has a temporary password. Set your own to continue.">
      <div className="panel panel-body">
        <PasswordChangeForm username={me?.user.username ?? ''} onDone={() => void refresh()} submitLabel="Save and continue" />
      </div>
      <Button variant="ghost" onClick={() => void signOut()}>
        Sign out
      </Button>
    </AuthFrame>
  );
}

export function Unreachable({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <AuthFrame title="Can't reach Vesper" subtitle="Signing keeps running on the server.">
      <Note tone="danger">{message}</Note>
      <Button variant="primary" block icon="refresh" onClick={onRetry}>
        Try again
      </Button>
    </AuthFrame>
  );
}
