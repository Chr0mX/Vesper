import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { requireUser } from '../auth.js';
import { badRequest, int, str } from '../http/errors.js';
import { body, params, query } from '../http/util.js';
import { isUploadKind } from '../services/uploads.js';

/**
 * Resumable chunked uploads (spec 8.1). The client creates an upload, then PUTs chunks at the
 * offset the server reports; after an interruption it asks for the received size and continues.
 */
export function registerUploadRoutes(app: FastifyInstance, ctx: AppContext) {
  app.post('/api/uploads', async (req) => {
    const user = requireUser(req);
    const b = body(req);
    if (!isUploadKind(b.kind)) throw badRequest('Unknown upload kind');
    const filename = str(b.filename, 'filename', { max: 255 });
    const size = int(b.size, 'size', { min: 1 });
    return ctx.uploads.create(user, b.kind, filename, size);
  });

  app.get('/api/uploads', async (req) => ctx.uploads.listActive(requireUser(req)));

  app.get('/api/uploads/:id', async (req) => {
    const user = requireUser(req);
    return { ...ctx.uploads.get(user, str(params(req).id, 'id', { max: 64 })), chunkSize: ctx.uploads.chunkSize };
  });

  app.put('/api/uploads/:id', async (req) => {
    const user = requireUser(req);
    const id = str(params(req).id, 'id', { max: 64 });
    const offset = int(query(req).offset, 'offset', { min: 0 });
    if (!Buffer.isBuffer(req.body)) throw badRequest('Send the chunk as application/octet-stream');
    return ctx.uploads.append(user, id, offset, req.body);
  });

  app.delete('/api/uploads/:id', async (req) => {
    const user = requireUser(req);
    ctx.uploads.cancel(user, str(params(req).id, 'id', { max: 64 }));
    return { ok: true };
  });
}
