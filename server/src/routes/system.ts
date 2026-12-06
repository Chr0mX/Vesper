import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { requirePerm, requireUser } from '../auth.js';
import { audit } from '../audit.js';
import { badRequest, notFound, obj, str } from '../http/errors.js';
import { actorOf, body, contentDisposition, numArray } from '../http/util.js';
import { requestHost } from '../http/origin.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function registerSystemRoutes(app: FastifyInstance, ctx: AppContext) {
  // --------------------------------------------------------- notifications

  app.get('/api/notifications', async (req) => {
    const user = requireUser(req);
    return { items: ctx.notify.list(user.id, 100), unread: ctx.notify.unreadCount(user.id) };
  });

  app.post('/api/notifications/read', async (req) => {
    const user = requireUser(req);
    const b = body(req);
    ctx.notify.markRead(user.id, b.ids === 'all' ? 'all' : numArray(b.ids, 'ids', 500));
    return { unread: ctx.notify.unreadCount(user.id) };
  });

  app.get('/api/push/key', async (req) => {
    requireUser(req);
    return { publicKey: ctx.notify.publicKey };
  });

  app.post('/api/push/subscribe', async (req) => {
    const user = requireUser(req);
    const sub = obj(body(req).subscription, 'subscription');
    const keys = obj(sub.keys, 'subscription.keys');
    const endpoint = str(sub.endpoint, 'endpoint', { max: 1000 });
    if (!/^https:\/\//.test(endpoint)) throw badRequest('Invalid push endpoint');
    ctx.notify.subscribe(user.id, { endpoint, keys: { p256dh: str(keys.p256dh, 'p256dh', { max: 200 }), auth: str(keys.auth, 'auth', { max: 100 }) } });
    audit(ctx.db, actorOf(req), 'push.subscribe');
    return { ok: true };
  });

  app.post('/api/push/unsubscribe', async (req) => {
    const user = requireUser(req);
    ctx.notify.unsubscribe(user.id, str(body(req).endpoint, 'endpoint', { max: 1000 }));
    return { ok: true };
  });

  app.post('/api/push/test', async (req) => {
    const user = requireUser(req);
    await ctx.notify.send(user.id, { kind: 'test', title: 'Vesper test notification', body: 'Notifications reach this device.', link: '/settings' });
    return { ok: true };
  });

  // -------------------------------------------------------------- TLS trust

  app.get('/api/tls', async () => ctx.tls.getStatus());

  app.post('/api/admin/tls/regenerate', async (req) => {
    requirePerm(req, 'admin.settings');
    if (ctx.cfg.tls.mode !== 'local-ca') throw badRequest('The server certificate is only managed by Vesper in local-ca mode');
    ctx.tls.ensureServerCert(true);
    audit(ctx.db, actorOf(req), 'tls.regenerate', { type: 'tls' });
    return ctx.tls.getStatus();
  });

  app.get('/ca/vesper-ca.cer', async (_req, reply) => {
    const der = ctx.tls.caDer();
    if (!der) throw notFound('Local CA certificate');
    return reply.header('Content-Type', 'application/x-x509-ca-cert').header('Content-Disposition', contentDisposition('vesper-ca.cer')).header('Cache-Control', 'no-cache').send(der);
  });

  app.get('/ca/vesper.mobileconfig', async (_req, reply) => {
    const mc = ctx.tls.mobileconfig();
    if (!mc) throw notFound('Local CA certificate');
    return reply.header('Content-Type', 'application/x-apple-aspen-config').header('Content-Disposition', contentDisposition('vesper.mobileconfig')).header('Cache-Control', 'no-cache').send(mc);
  });

  /** Plain page reachable over HTTP, so a new device can trust the CA before it can open the HTTPS app. */
  app.get('/trust', async (req, reply) => {
    const st = ctx.tls.getStatus();
    const host = requestHost(req);
    const httpsUrl = host ? `https://${host}/` : ctx.cfg.server.publicBaseUrl ? `${ctx.cfg.server.publicBaseUrl.replace(/\/$/, '')}/` : `https://localhost:${ctx.cfg.server.port}/`;
    const ca = st.mode === 'local-ca';
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Trust this Vesper server</title><style>
body{font:16px/1.5 -apple-system,system-ui,Segoe UI,sans-serif;margin:0;padding:max(24px,env(safe-area-inset-top)) 20px 40px;background:#0b090a;color:#f4f1fa;max-width:640px;margin-inline:auto}
h1{font-size:24px;margin:8px 0 4px}p,li{color:#b3aec0}a{color:#a897ff}a.btn{display:block;text-align:center;background:linear-gradient(135deg,#103b89 0%,#422eab 55%,#6b35c9 100%);color:#fff;text-decoration:none;padding:14px;border-radius:12px;margin:12px 0;font-weight:600}
code{background:#1c1a21;padding:2px 6px;border-radius:6px;color:#e8e9ee;word-break:break-all}ol{padding-left:20px}li{margin:8px 0}.muted{font-size:14px;color:#8a8e9c}
</style></head><body>
<h1>Trust this Vesper server</h1>
${ca ? `<p>This server uses its own certificate authority. Install it once on each iPhone or iPad so Safari, the home-screen app, notifications and app installation work over HTTPS.</p>
<a class="btn" href="/ca/vesper.mobileconfig">Download the configuration profile</a>
<ol><li>Tap the button above in <strong>Safari</strong> and allow the download.</li>
<li>Open <strong>Settings → General → VPN &amp; Device Management</strong>, select <em>Vesper HTTPS trust</em> and install it.</li>
<li>Open <strong>Settings → General → About → Certificate Trust Settings</strong> and turn on full trust for <em>${esc(`Vesper Local CA`)}</em>.</li>
<li>Open <a href="${esc(httpsUrl)}">${esc(httpsUrl)}</a>, then use Share → <strong>Add to Home Screen</strong>.</li></ol>
<p class="muted">CA fingerprint (SHA-256): <code>${esc(st.caFingerprint ?? 'unknown')}</code><br>Compare it with the fingerprint shown in the server's diagnostics before trusting it.</p>
<p class="muted">For Windows or macOS browsers, download the <a href="/ca/vesper-ca.cer" style="color:#a99ff7">certificate file</a> and add it to the trusted root store.</p>`
    : st.enabled ? `<p>This server uses an administrator-provided certificate.</p><a class="btn" href="${esc(httpsUrl)}">Open Vesper</a>`
    : '<p>HTTPS is turned off on this server. Ask the administrator to enable it: installing the app, notifications and over-the-air installation need HTTPS.</p>'}
</body></html>`;
    return reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-cache').header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'").send(html);
  });
}
