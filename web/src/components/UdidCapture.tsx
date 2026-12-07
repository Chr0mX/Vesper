import { useEffect, useState } from 'react';
import { get, post } from '../lib/api';
import { useAction } from '../lib/hooks';
import { Icon } from './Icon';
import { Button, ErrorNote, Note, useToast } from './ui';

interface UdidStart {
  token: string;
  profileUrl: string;
  expiresAt: number;
}
interface UdidState {
  received: boolean;
  udid: string | null;
  product: string | null;
  version: string | null;
  expired: boolean;
}

/** Asks the iPhone for its UDID through a one-time configuration profile and hands the answer back. */
export function UdidCapture({ onReceived }: { onReceived: (udid: string, product: string | null) => void }) {
  const [req, setReq] = useState<UdidStart | null>(null);
  const [status, setStatus] = useState<'waiting' | 'expired' | 'failed'>('waiting');
  const act = useAction();
  const toast = useToast();

  useEffect(() => {
    if (!req) return;
    let stopped = false;
    const tick = async () => {
      try {
        const s = await get<UdidState>(`/api/udid/${req.token}`);
        if (stopped) return;
        if (s.received && s.udid) {
          stopped = true;
          onReceived(s.udid, s.product);
          setReq(null);
        } else if (s.expired || Date.now() > req.expiresAt) {
          stopped = true;
          setStatus('expired');
        }
      } catch {
        if (!stopped) setStatus('failed');
      }
    };
    const timer = window.setInterval(() => void tick(), 2000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [req, onReceived]);

  const begin = () =>
    act.run(async () => {
      setStatus('waiting');
      setReq(await post<UdidStart>('/api/udid'));
    });

  if (!req) {
    return (
      <div className="form-actions">
        <Button type="button" onClick={begin} pending={act.pending}>
          <Icon name="phone" size={16} /> Get UDID from an iPhone
        </Button>
        <ErrorNote error={act.error} />
        {status === 'expired' ? <Note tone="warn">That request expired. Start a new one.</Note> : null}
      </div>
    );
  }
  return (
    <Note title="Install the profile on the iPhone">
      <ol>
        <li>
          Open this link in <strong>Safari</strong> on the iPhone: <code>{req.profileUrl}</code>
        </li>
        <li>Allow the download, then open Settings and choose Profile Downloaded, then Install.</li>
        <li>This page fills in the UDID by itself. The profile only reports the UDID, model and iOS version and leaves nothing behind that you need to keep.</li>
      </ol>
      <div className="form-actions">
        <Button
          type="button"
          onClick={() => {
            void navigator.clipboard.writeText(req.profileUrl).then(() => toast('Link copied'), () => toast('Copy failed', 'danger'));
          }}
        >
          <Icon name="copy" size={16} /> Copy link
        </Button>
        <Button type="button" variant="ghost" onClick={() => setReq(null)}>
          Cancel
        </Button>
      </div>
      {status === 'expired' ? <p>This request expired. Cancel and start a new one.</p> : status === 'failed' ? <p>Lost contact with the server; still trying.</p> : <p>Waiting for the iPhone…</p>}
    </Note>
  );
}
