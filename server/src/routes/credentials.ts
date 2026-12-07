import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { hasPerm, requirePerm, requireUser } from '../auth.js';
import { audit } from '../audit.js';
import { badRequest, forbidden, HttpError, idParam, int, str } from '../http/errors.js';
import { fetchRepoFile, listCertificateFiles, MAX_P12_BYTES, MAX_PROFILE_BYTES, parseGithubUrl } from '../services/github.js';
import { readZipBufferEntries } from '../archive/zip.js';
import { logger } from '../diag.js';

const glog = logger('github');
import { actorOf, body, numArray, params, query, sendFile } from '../http/util.js';

export function registerCredentialRoutes(app: FastifyInstance, ctx: AppContext) {
  const cred = ctx.credentials;

  const canSee = (user: ReturnType<typeof requireUser>, type: 'certificate' | 'profile', id: number) => {
    const row = type === 'certificate' ? cred.getCertificateRow(id) : cred.getProfileRow(id);
    if (cred.canUse(user, type, id) || row.owner_id === user.id || hasPerm(user, 'admin.credentials')) return row;
    throw forbidden();
  };
  const scopeOf = (v: unknown) => {
    const s = v === undefined ? 'personal' : String(v);
    if (s !== 'personal' && s !== 'shared') throw badRequest('scope must be personal or shared');
    return s as 'personal' | 'shared';
  };

  // ------------------------------------------------- import from a GitHub repository

  app.post('/api/credentials/github/list', async (req) => {
    const user = requireUser(req);
    if (!hasPerm(user, 'credentials.personal') && !hasPerm(user, 'admin.credentials')) throw forbidden();
    return listCertificateFiles(parseGithubUrl(str(body(req).url, 'Repository address', { max: 300 })));
  });

  app.post('/api/credentials/github/import', async (req) => {
    const user = requireUser(req);
    const b = body(req);
    const scope = scopeOf(b.scope);
    if (scope === 'shared' ? !hasPerm(user, 'admin.credentials') : !hasPerm(user, 'credentials.personal')) throw forbidden();
    const repo = parseGithubUrl(str(b.url, 'Repository address', { max: 300 }));
    const p12Path = b.p12Path ? str(b.p12Path, 'Certificate file', { max: 400 }) : null;
    const profilePaths = Array.isArray(b.profilePaths) ? b.profilePaths.slice(0, 20).map((x) => str(x, 'Profile file', { max: 400 })) : [];
    if (!p12Path && !profilePaths.length) throw badRequest('Choose a certificate, a profile, or both');
    // Only files the repository's own listing contains can be fetched.
    const listing = await listCertificateFiles(repo);
    const known = new Map(listing.sets.flatMap((set) => [...set.certificates, ...set.profiles]).map((f) => [f.path, f]));
    const pick = (path: string) => known.get(path) ?? (() => { throw badRequest(`${path} is not a certificate or profile file in that repository listing`); })();
    const out: { certificate: unknown; certificateNote: string | null; profiles: { path: string; profile: unknown; note: string | null }[] } = { certificate: null, certificateNote: null, profiles: [] };
    glog.info('importing from repository', { repo: listing.repo, ref: listing.ref, certificate: p12Path, profiles: profilePaths.length, scope });

    if (p12Path) {
      const data = await fetchRepoFile(repo, pick(p12Path), MAX_P12_BYTES);
      try {
        const res = await cred.importCertificate(user, { scope, name: str(b.name, 'Name', { optional: true, max: 120 }), p12: data, password: typeof b.password === 'string' ? b.password : '' });
        out.certificate = res;
        audit(ctx.db, actorOf(req), 'certificate.import_github', { type: 'certificate', id: res.certificate.id }, { repo: listing.repo, ref: listing.ref, path: p12Path, scope, sha1: res.certificate.sha1 });
      } catch (e) {
        if (!(e instanceof HttpError && e.status === 409)) throw e;
        out.certificateNote = e.message;
        out.certificate = { existingId: (e.details as { existingId?: number } | null)?.existingId ?? null };
      } finally {
        data.fill(0);
      }
    }
    for (const path of profilePaths) {
      const data = await fetchRepoFile(repo, pick(path), MAX_PROFILE_BYTES);
      try {
        const res = cred.importProfile(user, { scope, data });
        out.profiles.push({ path, profile: res.profile, note: res.warnings[0] ?? null });
        audit(ctx.db, actorOf(req), 'profile.import_github', { type: 'profile', id: res.profile.id }, { repo: listing.repo, ref: listing.ref, path, scope });
      } catch (e) {
        if (!(e instanceof HttpError && (e.status === 409 || e.status === 400))) throw e;
        out.profiles.push({ path, profile: null, note: e.message });
      }
    }
    return out;
  });

  // ------------------------------------------------- import a .zip bundle (p12 + profile + a password file)

  app.post('/api/credentials/bundle/import', async (req) => {
    const user = requireUser(req);
    const b = body(req);
    const scope = scopeOf(b.scope);
    if (scope === 'shared' ? !hasPerm(user, 'admin.credentials') : !hasPerm(user, 'credentials.personal')) throw forbidden();
    const file = ctx.uploads.takeBuffer(user, str(b.uploadId, 'uploadId', { max: 64 }), ['credbundle']);
    let entries: { name: string; data: Buffer }[];
    try {
      entries = await readZipBufferEntries(file.data, { maxEntries: 200, maxFileBytes: MAX_P12_BYTES });
    } catch (e) {
      throw badRequest(`Not a readable ZIP file: ${(e as Error).message}`);
    } finally {
      file.data.fill(0);
    }
    const p12s = entries.filter((e) => /\.(p12|pfx)$/i.test(e.name));
    const profiles = entries.filter((e) => /\.mobileprovision$/i.test(e.name));
    // A password file, if one is present: common names used by the people who share these bundles.
    const passFile = entries.find((e) => /(^|\/)(password|pass|pw)\.(txt|md)$/i.test(e.name) && e.data.length < 4096);
    const bundledPassword = passFile ? passFile.data.toString('utf8').split(/\r?\n/)[0].trim() : null;
    if (p12s.length > 1) throw badRequest(`The archive has ${p12s.length} certificate files; it must contain at most one`);
    if (!p12s.length && !profiles.length) throw badRequest('The archive has no .p12/.pfx certificate and no .mobileprovision profile');
    glog.info('importing a bundle archive', { filename: file.filename, entries: entries.length, certificate: p12s.length, profiles: profiles.length, passwordFileFound: !!passFile, scope });

    const out: { certificate: unknown; certificateNote: string | null; profiles: { path: string; profile: unknown; note: string | null }[] } = { certificate: null, certificateNote: null, profiles: [] };
    if (p12s.length) {
      const f = p12s[0];
      const password = typeof b.password === 'string' && b.password ? b.password : bundledPassword ?? '';
      try {
        const res = await cred.importCertificate(user, { scope, name: str(b.name, 'Name', { optional: true, max: 120 }) || f.name.replace(/\.(p12|pfx)$/i, ''), p12: f.data, password });
        out.certificate = res;
        audit(ctx.db, actorOf(req), 'certificate.import_bundle', { type: 'certificate', id: res.certificate.id }, { filename: file.filename, scope, sha1: res.certificate.sha1 });
      } catch (e) {
        if (!(e instanceof HttpError && e.status === 409)) throw e;
        out.certificateNote = e.message;
        out.certificate = { existingId: (e.details as { existingId?: number } | null)?.existingId ?? null };
      } finally {
        f.data.fill(0);
      }
    }
    for (const f of profiles) {
      try {
        const res = cred.importProfile(user, { scope, data: f.data });
        out.profiles.push({ path: f.name, profile: res.profile, note: res.warnings[0] ?? null });
        audit(ctx.db, actorOf(req), 'profile.import_bundle', { type: 'profile', id: res.profile.id }, { filename: file.filename, path: f.name, scope });
      } catch (e) {
        if (!(e instanceof HttpError && (e.status === 409 || e.status === 400))) throw e;
        out.profiles.push({ path: f.name, profile: null, note: e.message });
      }
    }
    return out;
  });

  // ----------------------------------------------------------- certificates

  app.get('/api/certificates', async (req) => {
    const user = requireUser(req);
    return cred.listCertificates(user, { all: query(req).all === '1' });
  });

  app.post('/api/certificates', async (req) => {
    const user = requireUser(req);
    const b = body(req);
    const scope = scopeOf(b.scope);
    if (scope === 'shared' ? !hasPerm(user, 'admin.credentials') : !hasPerm(user, 'credentials.personal')) throw forbidden();
    const file = ctx.uploads.takeBuffer(user, str(b.uploadId, 'uploadId', { max: 64 }), ['p12']);
    const res = await cred.importCertificate(user, { scope, name: str(b.name, 'Name', { optional: true, max: 120 }), p12: file.data, password: typeof b.password === 'string' ? b.password : '' });
    file.data.fill(0);
    audit(ctx.db, actorOf(req), 'certificate.import', { type: 'certificate', id: res.certificate.id }, { scope, sha1: res.certificate.sha1, name: res.certificate.name });
    return res;
  });

  app.get('/api/certificates/:id', async (req) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    canSee(user, 'certificate', id);
    return { ...cred.certificateView(id), usableForSigning: cred.canUse(user, 'certificate', id) };
  });

  app.patch('/api/certificates/:id', async (req) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    const name = str(body(req).name, 'Name', { max: 120 });
    cred.renameCertificate(user, id, name);
    audit(ctx.db, actorOf(req), 'certificate.rename', { type: 'certificate', id }, { name });
    return cred.certificateView(id);
  });

  app.delete('/api/certificates/:id', async (req) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    const row = cred.getCertificateRow(id);
    cred.deleteCertificate(user, id);
    audit(ctx.db, actorOf(req), 'certificate.delete', { type: 'certificate', id }, { name: row.name, sha1: row.sha1 });
    return { ok: true };
  });

  app.post('/api/certificates/:id/check-revocation', async (req) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    canSee(user, 'certificate', id);
    const r = await cred.checkRevocation(id);
    return { result: r, certificate: cred.certificateView(id) };
  });

  // --------------------------------------------------------------- profiles

  app.get('/api/profiles', async (req) => {
    const user = requireUser(req);
    return cred.listProfiles(user, { all: query(req).all === '1' });
  });

  app.post('/api/profiles', async (req) => {
    const user = requireUser(req);
    const b = body(req);
    const scope = scopeOf(b.scope);
    const file = ctx.uploads.takeBuffer(user, str(b.uploadId, 'uploadId', { max: 64 }), ['profile']);
    const res = cred.importProfile(user, { scope, name: str(b.name, 'Name', { optional: true, max: 120 }) || undefined, data: file.data });
    audit(ctx.db, actorOf(req), 'profile.import', { type: 'profile', id: res.profile.id }, { scope, name: res.profile.name });
    return res;
  });

  app.get('/api/profiles/:id', async (req) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    canSee(user, 'profile', id);
    return { ...cred.profileView(id), usableForSigning: cred.canUse(user, 'profile', id) };
  });

  app.get('/api/profiles/:id/download', async (req, reply) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    const row = canSee(user, 'profile', id);
    return sendFile(req, reply, cred.profileFile(id), { name: `${String(row.name).replace(/[\\/:*?"<>|]/g, '_')}.mobileprovision`, type: 'application/x-apple-aspen-mobileprovision' });
  });

  app.patch('/api/profiles/:id', async (req) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    const name = str(body(req).name, 'Name', { max: 120 });
    cred.renameProfile(user, id, name);
    audit(ctx.db, actorOf(req), 'profile.rename', { type: 'profile', id }, { name });
    return cred.profileView(id);
  });

  app.delete('/api/profiles/:id', async (req) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    const row = cred.getProfileRow(id);
    cred.deleteProfile(user, id);
    audit(ctx.db, actorOf(req), 'profile.delete', { type: 'profile', id }, { name: row.name });
    return { ok: true };
  });

  app.get('/api/credentials/check', async (req) => {
    const user = requireUser(req);
    const q = query(req);
    const certId = int(q.certificateId, 'certificateId', { min: 1 });
    const profileIds = numArray((q.profileIds ?? '').split(',').filter(Boolean), 'profileIds', 20);
    if (!cred.canUse(user, 'certificate', certId)) throw forbidden('You cannot use this certificate');
    for (const p of profileIds) if (!cred.canUse(user, 'profile', p)) throw forbidden('You cannot use this profile');
    return cred.checkPair(certId, profileIds, q.bundleId ? str(q.bundleId, 'bundleId', { max: 200 }) : null);
  });

  // ------------------------------------------------------------ assignments

  app.get('/api/admin/assignments', async (req) => {
    requirePerm(req, 'admin.assignments');
    const q = query(req);
    return cred.listAssignments({ userId: q.userId ? int(q.userId, 'userId', { min: 1 }) : undefined, includeRevoked: q.includeRevoked === '1' });
  });

  app.post('/api/admin/assignments', async (req) => {
    const admin = requirePerm(req, 'admin.assignments');
    const b = body(req);
    const type = b.type === 'certificate' || b.type === 'profile' ? b.type : null;
    if (!type) throw badRequest('type must be certificate or profile');
    const resourceId = int(b.resourceId, 'resourceId', { min: 1 });
    const userIds = numArray(b.userIds, 'userIds', 500);
    const r = cred.assign(admin, type, resourceId, userIds);
    audit(ctx.db, actorOf(req), 'assignment.create', { type, id: resourceId }, { userIds });
    return r;
  });

  app.delete('/api/admin/assignments/:id', async (req) => {
    const admin = requirePerm(req, 'admin.assignments');
    const id = idParam(params(req).id);
    cred.revokeAssignment(admin, id);
    audit(ctx.db, actorOf(req), 'assignment.revoke', { type: 'assignment', id });
    return { ok: true };
  });
}
