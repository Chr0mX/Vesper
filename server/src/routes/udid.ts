import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import { requirePerm } from '../auth.js';
import { conflict, notFound } from '../http/errors.js';
import { params } from '../http/util.js';
import { requestHost } from '../http/origin.js';
import { sha256Hex } from '../security/passwords.js';
import { buildXmlPlist, parsePlistDict } from '../util/plist.js';
import { now } from '../db.js';
import { publicOrigin } from './jobs.js';
import { signMobileconfig } from '../apple/mobileconfig-sign.js';
import { marketingName } from '../apple/model-names.js';

/**
 * Reading a device's UDID without a computer. iOS can install a "Profile Service" profile that
 * makes the device send its UDID, product type and OS version once to a URL named in the profile.
 * Nothing is installed on the device. The device has no session cookie, so every step is
 * authorised by a long random token that belongs to one signed-in user, works once and expires.
 */
const TTL_MS = 15 * 60 * 1000;
const UDID = /^(?:[0-9A-Fa-f]{40}|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{16})$/;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * The device answers with a CMS (PKCS#7) message signed by the device. The signed content is the
 * property list itself, stored unencrypted, so it is cut out of the message and parsed as a list.
 * The signature is not verified: the token in the address is what authorises the answer, and the
 * value is only offered to the user who asked for it, who still has to register the device.
 */
export function extractDeviceAttributes(body: Buffer): { udid: string; product: string | null; version: string | null; imei: string | null; iccid: string | null; serial: string | null } {
  const text = body.toString('latin1');
  const start = text.indexOf('<?xml');
  const end = text.indexOf('</plist>', start);
  if (start < 0 || end < 0) throw new Error('The answer contains no property list');
  const dict = parsePlistDict(Buffer.from(text.slice(start, end + '</plist>'.length), 'latin1'));
  const udid = typeof dict.UDID === 'string' ? dict.UDID.trim() : '';
  if (!UDID.test(udid)) throw new Error('The answer contains no valid UDID');
  const short = (v: unknown) => (typeof v === 'string' && /^[\w .,()-]{1,40}$/.test(v) ? v : null);
  return {
    udid: udid.toUpperCase(),
    product: short(dict.PRODUCT),
    version: short(dict.VERSION),
    // Wi-Fi-only iPads and eSIM-only phones legitimately omit these; null here means "not reported", not a parse failure.
    imei: short(dict.IMEI),
    iccid: short(dict.ICCID),
    serial: short(dict.SERIAL),
  };
}

export function registerUdidRoutes(app: FastifyInstance, ctx: AppContext) {
  const db = ctx.db;

  const origin = (req: FastifyRequest): string | null => publicOrigin(ctx, req) ?? (requestHost(req) ? `https://${requestHost(req)}` : null);

  const live = (token: string) => {
    if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return undefined;
    return db.get('SELECT * FROM udid_requests WHERE token_hash = ? AND expires_at > ?', sha256Hex(token), now());
  };

  // ---------------------------------------------------------- signed-in user

  app.post('/api/udid', async (req) => {
    const user = requirePerm(req, 'appleid.use');
    const base = publicOrigin(ctx, req);
    if (!base) throw conflict('Reading a UDID needs HTTPS that the iPhone trusts. Open Vesper through its HTTPS address.');
    db.run('DELETE FROM udid_requests WHERE expires_at < ?', now());
    const token = crypto.randomBytes(32).toString('base64url');
    db.run('INSERT INTO udid_requests (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', sha256Hex(token), user.id, now(), now() + TTL_MS);
    return { token, profileUrl: `${base}/udid/profile/${token}`, expiresAt: now() + TTL_MS };
  });

  app.get('/api/udid/:token', async (req) => {
    const user = requirePerm(req, 'appleid.use');
    const token = params(req).token ?? '';
    const row = /^[A-Za-z0-9_-]{40,60}$/.test(token) ? db.get('SELECT * FROM udid_requests WHERE token_hash = ? AND user_id = ?', sha256Hex(token), user.id) : undefined;
    if (!row) throw notFound('UDID request');
    return {
      received: row.received_at !== null,
      udid: row.udid ?? null,
      product: row.product ?? null,
      modelName: marketingName(row.product ?? null),
      version: row.version ?? null,
      imei: row.imei ?? null,
      iccid: row.iccid ?? null,
      serial: row.serial ?? null,
      expiresAt: row.expires_at,
      expired: row.expires_at <= now() && row.received_at === null,
    };
  });

  // ------------------------------------------------- the iPhone (no session)

  app.get('/udid/profile/:token', async (req, reply) => {
    const token = params(req).token ?? '';
    const row = live(token);
    if (!row || row.received_at !== null) throw notFound('UDID request');
    const base = origin(req);
    if (!base) throw conflict('Open this address over HTTPS');
    const h = crypto.createHash('sha256').update(`udid${token}`).digest('hex');
    const uuid = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`.toUpperCase();
    const profile = Buffer.from(buildXmlPlist({
      PayloadContent: { URL: `${base}/udid/receive/${token}`, DeviceAttributes: ['UDID', 'PRODUCT', 'VERSION', 'IMEI', 'ICCID', 'SERIAL'] },
      PayloadDescription: 'Reads this device’s UDID (and, if present, IMEI/ICCID/serial number) to register it. Nothing else is accessed or changed, and this profile removes itself automatically once that is done.',
      PayloadDisplayName: 'Vesper: read this device’s UDID',
      PayloadIdentifier: `org.vesper.udid.${h.slice(0, 16)}`,
      PayloadOrganization: 'Vesper',
      PayloadType: 'Profile Service',
      PayloadUUID: uuid,
      PayloadVersion: 1,
    }));
    const ca = ctx.tls.caMaterial();
    const body = ca ? signMobileconfig(profile, ca) : profile;
    return reply
      .header('Content-Type', 'application/x-apple-aspen-config')
      .header('Content-Disposition', 'attachment; filename="vesper-udid.mobileconfig"')
      .header('Cache-Control', 'no-store')
      .send(body);
  });

  // The device posts a signed message with a content type Fastify has no parser for.
  void app.register(async (scope) => {
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 128 * 1024 }, (_req, b, done) => done(null, b));
    scope.post('/udid/receive/:token', async (req: FastifyRequest, reply: FastifyReply) => {
      const token = params(req).token ?? '';
      const row = live(token);
      if (!row || row.received_at !== null) throw notFound('UDID request');
      const base = origin(req);
      if (!base) throw conflict('Open this address over HTTPS');
      let attrs: ReturnType<typeof extractDeviceAttributes>;
      try {
        attrs = extractDeviceAttributes(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
      } catch (e) {
        return reply.code(400).type('text/plain').send((e as Error).message);
      }
      db.run(
        'UPDATE udid_requests SET received_at = ?, udid = ?, product = ?, version = ?, imei = ?, iccid = ?, serial = ? WHERE token_hash = ? AND received_at IS NULL',
        now(),
        attrs.udid,
        attrs.product,
        attrs.version,
        attrs.imei,
        attrs.iccid,
        attrs.serial,
        row.token_hash,
      );
      // iOS expects a 301 and opens the address in Safari.
      return reply.code(301).header('Location', `${base}/udid/result/${token}`).send();
    });
  });

  app.get('/udid/result/:token', async (req, reply) => {
    const token = params(req).token ?? '';
    const row = /^[A-Za-z0-9_-]{40,60}$/.test(token) ? db.get('SELECT * FROM udid_requests WHERE token_hash = ?', sha256Hex(token)) : undefined;
    const ready = row && row.received_at !== null && row.expires_at + TTL_MS > now();
    const name = ready ? marketingName(row!.product ?? null) : null;
    const base = origin(req);
    // The Vesper tab is waiting on the server; this page only confirms the result and sends the
    // user back to it by hand. An installed home-screen app cannot be relaunched from a web page.
    const back = ready && base ? `${base}/` : null;
    const steps = ['Find Vesper', 'Open', 'Auto-fill Device ID', 'Complete'];
    const body = ready
      ? `<h1>Device ID retrieved successfully!</h1>
<p>Your Device ID has been saved and is ready for registration.</p>
<p class="udid">${esc(String(row.udid))}</p>
<p class="muted">${esc(name ?? String(row.product ?? ''))}${row.version ? ` · iOS ${esc(String(row.version))}` : ''}</p>
<section class="next"><h2>Next step</h2><p>Go back to Vesper to continue your registration. The Device ID fills in by itself.</p>
${back ? `<p><a class="btn" href="${esc(back)}">Back to Vesper</a></p>` : ''}</section>
<section><h2>How to continue</h2><ol class="steps">${steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol></section>
<p class="muted">The profile only read the UDID and installed nothing. You can remove it under Settings → General → VPN &amp; Device Management.</p>`
      : '<h1>Nothing received yet</h1><p>This link has expired or no UDID arrived. Start again from Vesper (Apple ID → Devices).</p>';
    return reply
      .header('Cache-Control', 'no-store')
      .type('text/html; charset=utf-8')
      .send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Vesper UDID</title><style>
body{font:16px/1.5 -apple-system,system-ui,Segoe UI,sans-serif;margin:0;padding:max(24px,env(safe-area-inset-top)) 20px 40px;background:#0b090a;color:#f4f1fa;max-width:640px;margin-inline:auto}
h1{font-size:24px;margin:8px 0 4px}h2{font-size:15px;font-weight:600;margin:24px 0 8px;color:#f4f1fa}p{color:#b3aec0}.udid{font:600 18px/1.4 ui-monospace,Menlo,Consolas,monospace;color:#f4f1fa;background:#1c1a21;padding:16px;border-radius:16px;word-break:break-all;user-select:all;-webkit-user-select:all;border:1px solid #2a2731}.muted{font-size:14px;color:#8a8e9c}
.next{background:#141217;border:1px solid #2a2731;border-radius:16px;padding:16px;margin-top:20px}.next h2{margin-top:0}
.btn{display:inline-block;margin-top:8px;padding:14px 22px;border-radius:999px;background:linear-gradient(135deg,#103b89,#422eab 55%,#6b35c9);color:#fff;text-decoration:none;font-weight:600}
.steps{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(4,1fr);gap:8px;text-align:center;font-size:13px;color:#b3aec0}.steps li{counter-increment:s;padding:12px 4px;border-radius:12px;background:#141217;border:1px solid #2a2731}.steps li::before{content:counter(s);display:block;margin:0 auto 6px;width:28px;height:28px;line-height:28px;border-radius:50%;background:#422eab;color:#fff;font-weight:700}
</style></head><body>${body}</body></html>`);
  });
}
