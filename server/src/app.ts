import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import type { AppContext } from './context.js';
import { CSRF_HEADER, SESSION_COOKIE } from './auth.js';
import { HttpError } from './http/errors.js';
import { mimeFor } from './http/util.js';
import { requestContext, requestHost, requestIsHttps } from './http/origin.js';
import { errInfo, logger, safeUrl } from './diag.js';
import { makeTrustProxy } from './http/trust.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerCredentialRoutes } from './routes/credentials.js';
import { registerUploadRoutes } from './routes/uploads.js';
import { registerIpaRoutes } from './routes/ipas.js';
import { registerJobRoutes } from './routes/jobs.js';
import { registerTweakRoutes } from './routes/tweaks.js';
import { registerAppleRoutes } from './routes/apple.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerInstallRoutes } from './routes/install.js';
import { registerUdidRoutes } from './routes/udid.js';

const here = path.dirname(fileURLToPath(import.meta.url));

const hlog = logger('http');

export function webRoot(): string {
  return process.env.VESPER_WEB_DIR ? path.resolve(process.env.VESPER_WEB_DIR) : path.resolve(here, '../../web/dist');
}

/**
 * Paths allowed while the user must change a temporary password. /api/setup and /api/health are
 * public and the app reads them on every start, including a reload on the password-change screen.
 */
const PASSWORD_CHANGE_ALLOWED = ['/api/auth/me', '/api/auth/password', '/api/auth/logout', '/api/setup', '/api/health'];

export interface AppOptions {
  secure: boolean;
  /** Plain HTTP while HTTPS is on: everything except trust material redirects to HTTPS on the same port. */
  redirectToHttps?: boolean;
  logger?: boolean;
  https?: { key: string; cert: string } | null;
}

export async function buildApp(ctx: AppContext, opts: AppOptions): Promise<FastifyInstance> {
  const chunkLimit = ctx.cfg.limits.chunkSizeMB * 1048576 + 65536;
  const app = Fastify({
    ...(opts.https ? { https: { key: opts.https.key, cert: opts.https.cert, minVersion: 'TLSv1.2' as const } } : {}),
    logger: opts.logger ? { level: 'info', redact: ['req.headers.cookie', 'req.headers.authorization', `req.headers["${CSRF_HEADER}"]`] } : false,
    trustProxy: makeTrustProxy(() => ctx.cfg.server),
    bodyLimit: 1 << 20,
  });
  await app.register(cookie);

  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: chunkLimit }, (_req, b, done) => done(null, b));

  app.decorateRequest('session', null);

  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('X-Frame-Options', 'DENY');
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
    if (opts.secure || requestIsHttps(req)) reply.header('Strict-Transport-Security', 'max-age=15552000');

    if (opts.redirectToHttps) {
      const p = req.url.split('?')[0];
      const open = p.startsWith('/ca/') || p === '/trust' || p === '/api/health';
      // A trusted proxy that already terminated HTTPS says so with X-Forwarded-Proto: redirecting
      // again would loop forever.
      if (!open && !requestIsHttps(req)) {
        // The Host header names the address and port the client used, and HTTP and HTTPS share the port.
        const host = requestHost(req);
        const base = host ? `https://${host}` : ctx.cfg.server.publicBaseUrl ? ctx.cfg.server.publicBaseUrl.replace(/\/$/, '') : `https://localhost${ctx.cfg.server.port === 443 ? '' : `:${ctx.cfg.server.port}`}`;
        return reply.redirect(`${base}${req.url}`, 302);
      }
    }

    req.session = ctx.auth.resolve(req.cookies[SESSION_COOKIE]);
    const p = req.url.split('?')[0];
    if (!p.startsWith('/api/')) return;
    reply.header('Cache-Control', 'no-store');
    const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (unsafe && req.session) {
      const token = req.headers[CSRF_HEADER];
      if (token !== req.session.csrfToken) throw new HttpError(403, 'The request is missing its security token. Reload the page.', 'csrf');
    }
    if (req.session?.user.mustChangePassword && !PASSWORD_CHANGE_ALLOWED.includes(p)) {
      throw new HttpError(403, 'Change your temporary password first', 'password_change_required');
    }
  });

  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof HttpError) {
      // Handled errors with a 5xx status (Apple or Anisette trouble) were invisible in the log.
      if (err.status >= 500) hlog.error('request failed', { method: req.method, url: safeUrl(req.url), status: err.status, code: err.code, message: err.message, err: errInfo(err), ...requestContext(req) });
      else if (/^\/(install|udid)\//.test(req.url)) hlog.warn('device-facing request rejected', { method: req.method, url: safeUrl(req.url), status: err.status, code: err.code, ...requestContext(req) });
      return reply.code(err.status).send({ error: err.message, code: err.code, details: err.details ?? null });
    }
    const e = err as { statusCode?: number; message?: string; code?: string };
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      hlog.warn('bad request rejected by the framework', { method: req.method, url: safeUrl(req.url), status: e.statusCode, code: e.code, message: e.message, ...requestContext(req) });
      const msg = e.code === 'FST_ERR_CTP_BODY_TOO_LARGE' ? 'The request body is too large' : e.message ?? 'Bad request';
      return reply.code(e.statusCode).send({ error: msg, code: e.code ?? 'bad_request', details: null });
    }
    req.log.error(err);
    hlog.error('unhandled error in a request handler (500)', { method: req.method, url: safeUrl(req.url), err: errInfo(err), ...requestContext(req) });
    return reply.code(500).send({ error: 'Internal server error. The details are in the server log.', code: 'internal', details: null });
  });

  registerAuthRoutes(app, ctx, opts.secure);
  registerAdminRoutes(app, ctx);
  registerCredentialRoutes(app, ctx);
  registerUploadRoutes(app, ctx);
  registerIpaRoutes(app, ctx);
  registerJobRoutes(app, ctx);
  registerTweakRoutes(app, ctx);
  registerAppleRoutes(app, ctx);
  registerSystemRoutes(app, ctx);
  registerInstallRoutes(app, ctx);
  registerUdidRoutes(app, ctx);

  registerStatic(app);
  return app;
}

function registerStatic(app: FastifyInstance) {
  const root = webRoot();
  const serve = async (req: FastifyRequest, reply: import('fastify').FastifyReply) => {
    const urlPath = decodeURIComponent(req.url.split('?')[0]);
    if (urlPath.startsWith('/api/') || urlPath.startsWith('/install/')) return reply.code(404).send({ error: 'Not found', code: 'not_found', details: null });
    const index = path.join(root, 'index.html');
    if (!fs.existsSync(index)) {
      return reply
        .code(503)
        .type('text/plain; charset=utf-8')
        .send(`The web app has not been built. Run "npm run build" in the project folder (expected ${index}).`);
    }
    const rel = path.normalize(urlPath).replace(/^([/\\])+/, '');
    const candidate = path.join(root, rel);
    if (rel && candidate.startsWith(root + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const name = path.basename(candidate);
      const immutable = rel.startsWith('assets/') && /-[A-Za-z0-9_-]{8,}\./.test(name);
      reply.header('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
      if (name === 'sw.js') reply.header('Service-Worker-Allowed', '/');
      return reply.type(mimeFor(candidate)).send(fs.createReadStream(candidate));
    }
    // Client-side routes fall back to the app shell; requests for missing files do not.
    if (path.extname(rel)) return reply.code(404).type('text/plain').send('Not found');
    reply.header('Cache-Control', 'no-cache');
    return reply.type('text/html; charset=utf-8').send(fs.createReadStream(index));
  };
  app.get('/*', serve);
  app.get('/', serve);
}
