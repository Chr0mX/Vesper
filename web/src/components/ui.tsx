import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactElement,
  type ReactNode,
} from 'react';
import { Link } from '../lib/router';
import { Icon, type IconName } from './Icon';
import type { JobStatus } from '../lib/types';

// ------------------------------------------------------------------ layout

export function PageHeader({ title, subtitle, back, actions }: { title: ReactNode; subtitle?: ReactNode; back?: { to: string; label: string }; actions?: ReactNode }) {
  return (
    <header className="page-header">
      <div className="titles">
        {back ? (
          <Link to={back.to} className="back">
            <Icon name="back" size={16} />
            {back.label}
          </Link>
        ) : null}
        <h1>{title}</h1>
        {subtitle ? <p className="subtitle">{subtitle}</p> : null}
      </div>
      {actions ? <div className="actions">{actions}</div> : null}
    </header>
  );
}

export function Section({ title, hint, actions, children, id }: { title: ReactNode; hint?: ReactNode; actions?: ReactNode; children: ReactNode; id?: string }) {
  const hid = useId();
  return (
    <section className="section" aria-labelledby={hid} id={id}>
      <div className="section-head">
        <div className="stack" style={{ gap: 'var(--s-1)' }}>
          <h2 id={hid}>{title}</h2>
          {hint ? <p className="hint">{hint}</p> : null}
        </div>
        {actions ? <div className="actions">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function Panel({ children }: { children: ReactNode }) {
  return (
    <div className="panel">
      <div className="panel-body">{children}</div>
    </div>
  );
}

// ----------------------------------------------------------------- buttons

type Variant = 'primary' | 'secondary' | 'danger' | 'ghost' | 'ghost-danger';

function btnClass(variant: Variant, size?: 'sm', block?: boolean) {
  const v = variant === 'ghost-danger' ? 'ghost danger-text' : variant;
  return `btn ${v}${size ? ` ${size}` : ''}${block ? ' block' : ''}`;
}

export function Button({
  variant = 'secondary',
  size,
  block,
  icon,
  pending,
  children,
  type = 'button',
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: 'sm'; block?: boolean; icon?: IconName; pending?: boolean }) {
  return (
    <button type={type} className={btnClass(variant, size, block)} disabled={disabled || pending} aria-busy={pending || undefined} {...rest}>
      {pending ? <span className="spinner" aria-hidden /> : icon ? <Icon name={icon} size={size === 'sm' ? 16 : 18} /> : null}
      {children}
    </button>
  );
}

export function LinkButton({ to, variant = 'secondary', size, icon, children, block }: { to: string; variant?: Variant; size?: 'sm'; icon?: IconName; children: ReactNode; block?: boolean }) {
  return (
    <Link to={to} className={btnClass(variant, size, block)}>
      {icon ? <Icon name={icon} size={size === 'sm' ? 16 : 18} /> : null}
      {children}
    </Link>
  );
}

/** A real download: the browser handles the file (Range, resume, Files app on iOS). */
export function DownloadButton({ href, children, variant = 'secondary', size }: { href: string; children: ReactNode; variant?: Variant; size?: 'sm' }) {
  return (
    <a href={href} className={btnClass(variant, size)} download>
      <Icon name="download" size={size === 'sm' ? 16 : 18} />
      {children}
    </a>
  );
}

export function IconButton({ icon, label, onClick }: { icon: IconName; label: string; onClick: () => void }) {
  return (
    <button type="button" className="icon-btn" aria-label={label} title={label} onClick={onClick}>
      <Icon name={icon} />
    </button>
  );
}

// ------------------------------------------------------------------- forms

/** Ties a label, help text and error to one control (the child gets id and aria attributes). */
export function Field({ label, help, error, children }: { label: ReactNode; help?: ReactNode; error?: string | null; children: (props: { id: string; 'aria-describedby'?: string; 'aria-invalid'?: boolean }) => ReactElement }) {
  const id = useId();
  const helpId = help ? `${id}-help` : undefined;
  const errId = error ? `${id}-err` : undefined;
  const describedBy = [helpId, errId].filter(Boolean).join(' ') || undefined;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children({ id, 'aria-describedby': describedBy, 'aria-invalid': error ? true : undefined })}
      {help ? (
        <p className="help" id={helpId}>
          {help}
        </p>
      ) : null}
      {error ? (
        <p className="error" id={errId}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function Check({ checked, onChange, label, help, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; help?: ReactNode; disabled?: boolean }) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="text">
        <span>{label}</span>
        {help ? <small>{help}</small> : null}
      </span>
    </label>
  );
}

export function Segmented<T extends string>({ value, onChange, options, label }: { value: T; onChange: (v: T) => void; options: { value: T; label: ReactNode }[]; label: string }) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={value === o.value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ status

export type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'accent' | 'neutral';

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`badge ${tone === 'neutral' ? '' : tone}`}>{children}</span>;
}

const STATUS_LABEL: Record<JobStatus, string> = {
  queued: 'Queued',
  preparing: 'Preparing',
  inspecting: 'Inspecting',
  validating: 'Validating',
  injecting: 'Injecting',
  customizing: 'Customizing',
  signing: 'Signing',
  verifying: 'Verifying',
  packaging: 'Packaging',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export function statusLabel(s: JobStatus) {
  return STATUS_LABEL[s] ?? s;
}

export function JobStatusBadge({ status }: { status: JobStatus }) {
  const tone: Tone = status === 'completed' ? 'ok' : status === 'failed' ? 'danger' : status === 'cancelled' ? 'neutral' : status === 'queued' ? 'info' : 'accent';
  return <Badge tone={tone}>{statusLabel(status)}</Badge>;
}

const NOTE_ICON: Record<string, IconName> = { info: 'info', warn: 'alert', danger: 'error', ok: 'check' };

export function Note({ tone = 'info', title, children }: { tone?: 'info' | 'warn' | 'danger' | 'ok'; title?: ReactNode; children?: ReactNode }) {
  return (
    <div className={`note ${tone}`} role={tone === 'danger' ? 'alert' : undefined}>
      <Icon name={NOTE_ICON[tone]} size={18} />
      <div className="note-body">
        {title ? <strong>{title}</strong> : null}
        {children}
      </div>
    </div>
  );
}

/** The server's error message for a failed request. */
export function ErrorNote({ error, onRetry }: { error: string | null | undefined; onRetry?: () => void }) {
  if (!error) return null;
  return (
    <Note tone="danger">
      <span>{error}</span>
      {onRetry ? (
        <span>
          <Button size="sm" variant="secondary" onClick={onRetry} icon="refresh">
            Try again
          </Button>
        </span>
      ) : null}
    </Note>
  );
}

export function Messages({ problems, warnings }: { problems?: string[]; warnings?: string[] }) {
  return (
    <>
      {problems && problems.length ? (
        <Note tone="danger" title={problems.length === 1 ? 'This needs fixing' : 'These need fixing'}>
          <ul>
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Note>
      ) : null}
      {warnings && warnings.length ? (
        <Note tone="warn">
          <ul>
            {warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </Note>
      ) : null}
    </>
  );
}

export function Loading({ label = 'Loading' }: { label?: string }) {
  return (
    <div className="loading" role="status">
      <span className="spinner" aria-hidden />
      <span>{label}…</span>
    </div>
  );
}

export function Empty({ title, children, action }: { title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      {children ? <p>{children}</p> : null}
      {action}
    </div>
  );
}

/** Loading, error and empty handling for a loaded value. */
export function Async<T>({ value, children, empty }: { value: { data: T | undefined; error: string | null; loading: boolean; reload: () => void }; children: (data: T) => ReactNode; empty?: (data: T) => ReactNode | null }) {
  if (value.data === undefined) {
    if (value.error) return <ErrorNote error={value.error} onRetry={value.reload} />;
    return <Loading />;
  }
  const e = empty?.(value.data);
  return (
    <>
      {value.error ? <ErrorNote error={value.error} onRetry={value.reload} /> : null}
      {e ?? children(value.data)}
    </>
  );
}

/** Grouped list of figures: one surface with a row per figure, label on the left and value on the right. */
export function StatList({ label, children }: { label: string; children: ReactNode }) {
  return (
    <ul className="list stat-list" aria-label={label}>
      {children}
    </ul>
  );
}

export function Stat({ label, value, to, tone }: { label: ReactNode; value: ReactNode; to?: string; tone?: Tone }) {
  const body = (
    <>
      <span className="row-main">
        <span className="stat-label">{label}</span>
      </span>
      <span className={`stat-value${tone ? ` ${tone}` : ''}`}>{value}</span>
      {to ? (
        <span className="chev" aria-hidden>
          <Icon name="chevron" size={16} />
        </span>
      ) : null}
    </>
  );
  return (
    <li>
      {to ? (
        <Link to={to} className="row stat-row">
          {body}
        </Link>
      ) : (
        <div className="row stat-row">{body}</div>
      )}
    </li>
  );
}

export function KV({ items }: { items: [ReactNode, ReactNode][] }) {
  return (
    <dl className="kv">
      {items.map(([k, v], i) => (
        <div key={i} style={{ display: 'contents' }}>
          <dt>{k}</dt>
          <dd>{v ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Meter({ label, value, max, detail }: { label: ReactNode; value: number; max: number; detail?: ReactNode }) {
  return (
    <div className="meter">
      <div className="meter-label">
        <span>{label}</span>
        <span>{detail}</span>
      </div>
      <progress value={max > 0 ? Math.min(value, max) : 0} max={max > 0 ? max : 1} />
    </div>
  );
}

export function AppIcon({ ipaId, hasIcon, size }: { ipaId: number; hasIcon: boolean; size?: 'lg' }) {
  const [failed, setFailed] = useState(false);
  if (!hasIcon || failed) return <span className={`app-icon${size ? ` ${size}` : ''}`} aria-hidden />;
  return <img className={`app-icon${size ? ` ${size}` : ''}`} src={`/api/ipas/${ipaId}/icon`} alt="" loading="lazy" onError={() => setFailed(true)} />;
}

export function Details({ summary, children, open }: { summary: ReactNode; children: ReactNode; open?: boolean }) {
  return (
    <details className="details" open={open}>
      <summary>{summary}</summary>
      <div className="details-body">{children}</div>
    </details>
  );
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      size="sm"
      variant="secondary"
      icon={done ? 'check' : 'copy'}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {
          window.prompt('Copy this text', text);
        }
      }}
    >
      {done ? 'Copied' : label}
    </Button>
  );
}

// ------------------------------------------------------------------ dialog

export function Dialog({ open, title, onClose, children, footer }: { open: boolean; title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const hid = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby={hid}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      {open ? (
        <div className="dialog-inner">
          <div className="dialog-head">
            <h2 id={hid}>{title}</h2>
            <IconButton icon="close" label="Close" onClick={onClose} />
          </div>
          <div className="dialog-body">{children}</div>
          {footer ? <div className="dialog-foot">{footer}</div> : null}
        </div>
      ) : null}
    </dialog>
  );
}

interface ConfirmOptions {
  title: string;
  body?: ReactNode;
  confirm?: string;
  danger?: boolean;
  /** The user must type this text to confirm (destructive actions on shared data). */
  typeToConfirm?: string;
}

const ConfirmCtx = createContext<(o: ConfirmOptions) => Promise<boolean>>(async () => false);
const ToastCtx = createContext<(message: string, tone?: 'ok' | 'danger' | 'info') => void>(() => undefined);

export function useConfirm() {
  return useContext(ConfirmCtx);
}
export function useToast() {
  return useContext(ToastCtx);
}

export function Feedback({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<(ConfirmOptions & { resolve: (v: boolean) => void }) | null>(null);
  const [typed, setTyped] = useState('');
  const [toasts, setToasts] = useState<{ id: number; message: string; tone: 'ok' | 'danger' | 'info' }[]>([]);
  const seq = useRef(0);

  const confirm = useCallback(
    (o: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        setTyped('');
        setPending({ ...o, resolve });
      }),
    [],
  );
  const toast = useCallback((message: string, tone: 'ok' | 'danger' | 'info' = 'ok') => {
    const id = ++seq.current;
    setToasts((t) => [...t.slice(-3), { id, message, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === 'danger' ? 7000 : 3500);
  }, []);

  const finish = (v: boolean) => {
    pending?.resolve(v);
    setPending(null);
  };
  const blocked = !!pending?.typeToConfirm && typed !== pending.typeToConfirm;

  return (
    <ConfirmCtx.Provider value={confirm}>
      <ToastCtx.Provider value={toast}>
        {children}
        <Dialog
          open={!!pending}
          title={pending?.title ?? ''}
          onClose={() => finish(false)}
          footer={
            <>
              <Button onClick={() => finish(false)}>Cancel</Button>
              <Button variant={pending?.danger ? 'danger' : 'primary'} disabled={blocked} onClick={() => finish(true)}>
                {pending?.confirm ?? 'Confirm'}
              </Button>
            </>
          }
        >
          {typeof pending?.body === 'string' ? <p className="muted">{pending.body}</p> : pending?.body}
          {pending?.typeToConfirm ? (
            <Field label={`Type "${pending.typeToConfirm}" to confirm`}>
              {(p) => <input className="input" {...p} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} />}
            </Field>
          ) : null}
        </Dialog>
        <div className="toasts" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className={`toast ${t.tone}`} role={t.tone === 'danger' ? 'alert' : 'status'}>
              <Icon name={t.tone === 'danger' ? 'error' : t.tone === 'ok' ? 'check' : 'info'} size={18} />
              <span>{t.message}</span>
            </div>
          ))}
        </div>
      </ToastCtx.Provider>
    </ConfirmCtx.Provider>
  );
}
