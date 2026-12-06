import { EventEmitter } from 'node:events';
import webpush from 'web-push';
import type { AppContext } from '../context.js';
import { now } from '../db.js';

export interface NotificationInput {
  kind: string;
  title: string;
  body: string;
  link?: string;
}

const VAPID_PURPOSE = 'vapid-private-key';

/** In-app notifications plus optional Web Push to the user's subscribed devices. */
export class NotificationService {
  private vapidPublic: string | null = null;
  /** Emits 'notification' with the user id, for live streams. */
  readonly events = new EventEmitter().setMaxListeners(1000);

  constructor(private ctx: AppContext) {}

  init() {
    let pub = this.ctx.db.getSetting<string | null>('vapid.public', null);
    let enc = this.ctx.db.getSetting<string | null>('vapid.private', null);
    if (!pub || !enc) {
      const keys = webpush.generateVAPIDKeys();
      pub = keys.publicKey;
      enc = this.ctx.vault.encryptJson(keys.privateKey, VAPID_PURPOSE);
      this.ctx.db.setSetting('vapid.public', pub);
      this.ctx.db.setSetting('vapid.private', enc);
    }
    const priv = this.ctx.vault.decryptJson<string>(enc, VAPID_PURPOSE);
    webpush.setVapidDetails(this.ctx.cfg.push.subject || 'mailto:admin@vesper.invalid', pub, priv);
    this.vapidPublic = pub;
  }

  get publicKey() {
    return this.vapidPublic;
  }

  subscribe(userId: number, sub: { endpoint: string; keys: { p256dh: string; auth: string } }) {
    if (!/^https:\/\//.test(sub.endpoint)) throw new Error('Invalid push endpoint');
    this.ctx.db.run(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`,
      userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth, now(),
    );
  }

  unsubscribe(userId: number, endpoint: string) {
    this.ctx.db.run('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?', userId, endpoint);
  }

  list(userId: number, limit = 50) {
    return this.ctx.db.all('SELECT * FROM notifications WHERE user_id = ? ORDER BY ts DESC LIMIT ?', userId, limit).map((n) => ({
      id: n.id, ts: n.ts, kind: n.kind, title: n.title, body: n.body, link: n.link, read: !!n.read_at,
    }));
  }

  unreadCount(userId: number): number {
    return this.ctx.db.scalar('SELECT COUNT(*) FROM notifications WHERE user_id = ? AND read_at IS NULL', userId);
  }

  markRead(userId: number, ids: number[] | 'all') {
    if (ids === 'all') this.ctx.db.run('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', now(), userId);
    else for (const id of ids) this.ctx.db.run('UPDATE notifications SET read_at = ? WHERE user_id = ? AND id = ?', now(), userId, id);
  }

  async send(userId: number, n: NotificationInput): Promise<void> {
    this.ctx.db.run('INSERT INTO notifications (user_id, ts, kind, title, body, link) VALUES (?, ?, ?, ?, ?, ?)', userId, now(), n.kind, n.title, n.body, n.link ?? null);
    this.events.emit('notification', userId);
    if (!this.vapidPublic) return;
    const subs = this.ctx.db.all('SELECT * FROM push_subscriptions WHERE user_id = ?', userId);
    const payload = JSON.stringify({ title: n.title, body: n.body, link: n.link ?? '/', kind: n.kind });
    await Promise.all(subs.map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 86400, urgency: 'normal' });
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) this.ctx.db.run('DELETE FROM push_subscriptions WHERE id = ?', s.id);
      }
    }));
  }
}
