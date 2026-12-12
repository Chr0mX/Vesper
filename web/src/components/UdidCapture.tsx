import { useEffect, useRef, useState } from 'react';
import { get, post } from '../lib/api';
import { useAction } from '../lib/hooks';
import { Icon } from './Icon';
import { Button, Field, Note, useToast } from './ui';

export const UDID_PATTERN = '[0-9A-Fa-f]{40}|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{16}';
const UDID_RE = new RegExp(`^(?:${UDID_PATTERN})$`);
const PENDING_KEY = 'vesper.udid.pending';

interface UdidStart {
  token: string;
  profileUrl: string;
  expiresAt: number;
}
interface Pending extends UdidStart {
  downloading: boolean;
}
interface UdidState {
  received: boolean;
  udid: string | null;
  product: string | null;
  modelName: string | null;
  version: string | null;
  expired: boolean;
}

/** All iOS browsers run on WebKit, so a UA token is as reliable a check as any: Safari installs a .mobileconfig, Chrome/Firefox/an in-app browser (Telegram, Discord, …) on iOS cannot. */
function isIos(): boolean {
  return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
function isIosSafari(): boolean {
  const ua = navigator.userAgent;
  return /safari/i.test(ua) && !/crios|fxios|edgios|opios|duckduckgo|opr\/|line\/|fban|fbav|instagram|twitter/i.test(ua);
}

function readPending(): Pending | null {
  const raw = sessionStorage.getItem(PENDING_KEY);
  if (!raw) return null;
  try {
    const saved = JSON.parse(raw) as Pending;
    if (saved.expiresAt > Date.now()) return saved;
  } catch {
    /* fall through: a damaged entry is dropped below */
  }
  sessionStorage.removeItem(PENDING_KEY);
  return null;
}

/**
 * Asks the iPhone for its UDID through a one-time "Profile Service" configuration profile and
 * hands the answer back. Steps: tap to generate the profile, proceed to iOS Settings (Safari
 * installs it), then return here and the Device ID fills in by itself. On iOS outside Safari
 * the profile cannot be installed, so this offers a copyable link to open in Safari instead.
 */
export function UdidCapture({ onReceived }: { onReceived: (udid: string, product: string | null, modelName: string | null) => void }) {
  const [req, setReq] = useState<Pending | null>(() => readPending());
  const [status, setStatus] = useState<'waiting' | 'expired' | 'failed'>('waiting');
  const [manual, setManual] = useState(false);
  const [manualUdid, setManualUdid] = useState('');
  const [done, setDone] = useState<{ udid: string; label: string } | null>(null);
  const act = useAction();
  const toast = useToast();
  const reqRef = useRef(req);
  reqRef.current = req;

  const poll = async () => {
    const r = reqRef.current;
    if (!r) return;
    try {
      const s = await get<UdidState>(`/api/udid/${r.token}`);
      if (reqRef.current !== r) return;
      if (s.received && s.udid) {
        const label = s.modelName ?? s.product ?? 'Device';
        sessionStorage.removeItem(PENDING_KEY);
        setDone({ udid: s.udid, label });
        setReq(null);
        onReceived(s.udid, s.product, s.modelName);
        toast(`${label} found`);
      } else if (s.expired || Date.now() > r.expiresAt) {
        sessionStorage.removeItem(PENDING_KEY);
        setStatus('expired');
      }
    } catch {
      setStatus('failed');
    }
  };

  useEffect(() => {
    if (!req?.downloading) return;
    const timer = window.setInterval(() => void poll(), 2000);
    // Switching back from Settings fires both of these; don't wait for the next tick.
    const onVisible = () => {
      if (document.visibilityState === 'visible') void poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req?.token, req?.downloading]);

  const generate = () =>
    act.run(async () => {
      setStatus('waiting');
      setDone(null);
      const r = await post<UdidStart>('/api/udid');
      const pending: Pending = { ...r, downloading: false };
      sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
      setReq(pending);
    });

  const proceed = () => {
    if (!req) return;
    const pending: Pending = { ...req, downloading: true };
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
    setReq(pending);
    window.location.assign(req.profileUrl);
  };

  const cancel = () => {
    sessionStorage.removeItem(PENDING_KEY);
    setReq(null);
    setStatus('waiting');
  };

  if (done) {
    return (
      <div className="udid-capture">
        <button
          type="button"
          className="udid-done"
          title={done.udid}
          onClick={() => {
            void navigator.clipboard.writeText(done.udid).then(() => toast('UDID copied'), () => toast('Copy failed', 'danger'));
          }}
        >
          <span className="udid-done-badge">
            <Icon name="check" size={14} />
          </span>
          {done.label} (…{done.udid.slice(-6)})
        </button>
        <p className="udid-sublink">
          <button type="button" className="link" onClick={() => setDone(null)}>
            Use a different device
          </button>
        </p>
      </div>
    );
  }

  if (manual) {
    return (
      <div className="udid-capture">
        <Field label="Device ID (UDID)" help="Finder or Apple Configurator shows it for a connected device.">
          {(p) => <input className="input" {...p} pattern={UDID_PATTERN} autoCapitalize="characters" spellCheck={false} value={manualUdid} onChange={(e) => setManualUdid(e.target.value)} />}
        </Field>
        <div className="form-actions">
          <Button
            type="button"
            disabled={!UDID_RE.test(manualUdid.trim())}
            onClick={() => {
              const u = manualUdid.trim().toUpperCase();
              setManual(false);
              setManualUdid('');
              onReceived(u, null, null);
            }}
          >
            Use this ID
          </Button>
          <Button type="button" variant="ghost" onClick={() => setManual(false)}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  if (isIos() && !isIosSafari()) {
    const here = window.location.href;
    return (
      <Note tone="warn" title="Open this page in Safari">
        <p>iOS only installs a device-reading profile from Safari, not from this browser.</p>
        <div className="form-actions">
          <Button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(here).then(() => toast('Link copied — open it in Safari'), () => toast('Copy failed', 'danger'));
            }}
          >
            <Icon name="copy" size={16} /> Copy this page's link
          </Button>
        </div>
        <p className="muted">
          Or{' '}
          <button type="button" className="link" onClick={() => setManual(true)}>
            enter the Device ID manually
          </button>
          .
        </p>
      </Note>
    );
  }

  if (!req) {
    return (
      <div className="udid-capture">
        <div className="udid-primary">
          <Button type="button" block onClick={generate} pending={act.pending}>
            <Icon name={act.pending ? 'refresh' : 'phone'} size={16} /> {act.pending ? 'Generating profile…' : 'Tap to Get Device ID'}
          </Button>
        </div>
        <p className="udid-helper">Installs a temporary Apple profile to read your Device ID. Takes about 30 seconds.</p>
        <p className="udid-sublink">
          <button type="button" className="link" onClick={() => setManual(true)}>
            <Icon name="key" size={14} /> Enter Device ID manually instead
          </button>
        </p>
        {act.error ? <p className="error">{act.error}</p> : null}
        {status === 'expired' ? <Note tone="warn">That request expired. Try again.</Note> : null}
      </div>
    );
  }

  if (!req.downloading) {
    return (
      <div className="udid-capture">
        <div className="udid-primary">
          <Button type="button" block onClick={proceed}>
            <Icon name="settings" size={16} /> Proceed in iOS Settings
          </Button>
        </div>
        <p className="udid-helper">Safari asks to allow the profile. Then open Settings to install it, and come back to Vesper.</p>
        <p className="udid-sublink">
          <button type="button" className="link" onClick={cancel}>
            Cancel
          </button>
        </p>
      </div>
    );
  }

  return (
    <div className="udid-banner" role="status">
      <div className="udid-banner-head">
        <span className="udid-gear" aria-hidden>
          <Icon name="settings" size={20} />
        </span>
        <div className="udid-banner-text">
          <strong>Profile downloaded!</strong>
          <p>Open the Settings app, tap Profile Downloaded (or go to General → VPN &amp; Device Management), then tap Install. Your Device ID will be filled in automatically when you return.</p>
        </div>
      </div>
      <div className="udid-banner-foot">
        {status === 'expired' ? (
          <span>
            This request expired.{' '}
            <button type="button" className="link" onClick={() => void generate()}>
              Try again
            </button>
            , or{' '}
            <button type="button" className="link" onClick={() => setManual(true)}>
              enter it manually
            </button>
            .
          </span>
        ) : status === 'failed' ? (
          <span>Lost contact with the server; still trying.</span>
        ) : (
          <span className="udid-waiting">
            <span className="udid-dot" aria-hidden /> Waiting for the iPhone…
          </span>
        )}
        <span className="udid-banner-actions">
          <button
            type="button"
            className="link"
            onClick={() => {
              void navigator.clipboard.writeText(req.profileUrl).then(() => toast('Link copied'), () => toast('Copy failed', 'danger'));
            }}
          >
            Copy link
          </button>
          <button type="button" className="link" onClick={cancel}>
            Cancel
          </button>
        </span>
      </div>
    </div>
  );
}
