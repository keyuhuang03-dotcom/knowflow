import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { digest, now, transaction } from './intake-store.mjs';

const json = (data, status = 200, location) => Response.json({ data }, {
  status, headers: location ? { Location: location } : {},
});
const error = (status, code) => Response.json({ error: { code, message: code, requestId: randomUUID() } }, {
  status, headers: { 'Cache-Control': 'private, no-store' },
});
const iso = value => value == null ? null : new Date(value.includes('T') ? value : value.replace(' ', 'T') + 'Z').toISOString();
const jobPath = id => '/api/v1/intake-jobs/' + id;
const contentPath = id => '/api/v1/attachments/' + id + '/content';

export function routes(db, objects, withAccountAccess) {
  const attachment = db.prepare("SELECT * FROM Attachment WHERE userId=? AND id=? AND state='READY'");
  const job = db.prepare(`SELECT j.* FROM IntakeJob j JOIN IntakeBatch b ON b.id=j.batchId
    WHERE b.userId=? AND j.id=? AND b.discardedAt IS NULL`);
  const pages = db.prepare('SELECT attachmentId FROM BatchAttachmentV2 WHERE userId=? AND batchId=? ORDER BY position');
  const operation = db.prepare('SELECT * FROM ClientOperation WHERE userId=? AND operationId=?');
  const saveOperation = db.prepare('INSERT INTO ClientOperation(userId,operationId,kind,requestHash,resultKind,resultId) VALUES (?,?,?,?,?,?)');
  const detail = (user, j) => ({
    jobId: j.id, batchId: j.batchId, executionMode: j.executionMode, status: j.status,
    inputVersion: j.inputVersion, stateVersion: j.stateVersion, createdAt: iso(j.createdAt), updatedAt: iso(j.updatedAt),
    completedAt: j.status === 'READY' ? iso(j.completedAt) : null, attachmentIds: pages.all(user, j.batchId).map(p => p.attachmentId),
    attempts: j.attempts, maxAttempts: j.maxAttempts,
    pollAfterMs: ['QUEUED','RUNNING'].includes(j.status) ? 2000 : null,
    canRetry: j.status === 'FAILED', result: j.resultJson && JSON.parse(j.resultJson),
    error: j.errorCode && { code: j.errorCode, message: j.errorCode },
  });
  const attachmentView = a => ({
    attachmentId: a.id, state: a.state, mediaType: a.mimeType, byteSize: a.byteSize, contentPath: contentPath(a.id),
  });
  const createdBatch = (user, j) => {
    const { attempts, maxAttempts, pollAfterMs, canRetry, result, error, ...view } = detail(user, j);
    return view;
  };

  const business = withAccountAccess(async () => error(401, 'SESSION_INVALID'), async (req, user) => {
    const path = new URL(req.url).pathname;
    if (req.method === 'GET' && path === '/api/v1/intake-jobs') {
      const url = new URL(req.url);
      const limit = Number(url.searchParams.get('limit') ?? '20');
      const cursor = url.searchParams.get('cursor');
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) return error(400,'INVALID_REQUEST');
      const anchor = cursor ? job.get(user,cursor) : null;
      if (cursor && !anchor) return error(400,'INVALID_REQUEST');
      const rows = db.prepare(`SELECT j.* FROM IntakeJob j JOIN IntakeBatch b ON b.id=j.batchId
        WHERE b.userId=? AND b.discardedAt IS NULL AND (? IS NULL OR (j.createdAt,j.id)<(?,?))
        ORDER BY j.createdAt DESC,j.id DESC LIMIT ?`)
        .all(user,anchor?.createdAt ?? null,anchor?.createdAt ?? null,anchor?.id ?? null,limit+1);
      const items = rows.slice(0,limit).map(j => {
        const { attachmentIds, ...summary } = createdBatch(user,j);
        return summary;
      });
      return json({items,nextCursor: rows.length > limit ? items.at(-1).jobId : null});
    }
    const op = /^\/api\/v1\/operations\/([\w-]+)$/.exec(path);
    if (req.method === 'GET' && op) {
      const row = operation.get(user,op[1]);
      if (!row) return error(404,'RESOURCE_NOT_FOUND');
      return json({operationId:row.operationId,kind:row.kind,state:'COMMITTED',nextAction:null,
        result:{resourceType:row.resultKind,resourceId:row.resultId,
          path:row.resultKind === 'ATTACHMENT' ? contentPath(row.resultId) : row.resultKind === 'NOTE' ? '/api/v1/assets/notes/' + row.resultId : jobPath(row.resultId)}});
    }
    const file = /^\/api\/v1\/attachments\/([\w-]+)\/content$/.exec(path);
    const target = /^\/api\/v1\/intake-jobs\/([\w-]+)(\/retry)?$/.exec(path);
    if (req.method === 'GET' && file) {
      const a = attachment.get(user, file[1]);
      if (!a) return error(404, 'ATTACHMENT_NOT_FOUND');
      const bytes = readFileSync(join(objects, a.storageKey));
      if (bytes.length !== a.byteSize || digest(bytes) !== a.sha256) return error(503, 'FILE_INTEGRITY_FAILED');
      return new Response(bytes, { headers: {
        'Content-Type': a.mimeType, 'Content-Length': String(bytes.length), 'X-Content-Type-Options': 'nosniff',
      } });
    }
    if (req.method === 'GET' && target && !target[2]) {
      const j = job.get(user, target[1]);
      return j ? json(detail(user, j)) : error(404, 'JOB_NOT_FOUND');
    }
    if (req.method !== 'POST') return error(404, 'NOT_FOUND');
    if (path !== '/api/v1/attachments' && path !== '/api/v1/intake-batches' && !target?.[2]) return error(404, 'NOT_FOUND');
    if (target && !job.get(user, target[1])) return error(404, 'JOB_NOT_FOUND');
    const key = req.headers.get('Idempotency-Key');
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(key ?? '')) return error(400, 'INVALID_REQUEST');
    if (path === '/api/v1/attachments') {
      if (!/^multipart\/form-data;/i.test(req.headers.get('content-type') ?? '')) return error(415, 'UNSUPPORTED_MEDIA_TYPE');
      const form = await req.formData().catch(() => null);
      const image = form?.get('file');
      if (!(image instanceof File) || [...form].length !== 1 || !image.size) return error(400, 'INVALID_REQUEST');
      if (image.size > 10 * 1024 * 1024) return error(413, 'PAYLOAD_TOO_LARGE');
      const bytes = Buffer.from(await image.arrayBuffer());
      const png = bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'));
      const jpeg = bytes.subarray(0,3).equals(Buffer.from('ffd8ff','hex'));
      const webp = bytes.toString('ascii',0,4)==='RIFF' && bytes.toString('ascii',8,12)==='WEBP';
      const media = png ? 'image/png' : jpeg ? 'image/jpeg' : webp ? 'image/webp' : null;
      if (!media || image.type !== media) return error(415, 'UNSUPPORTED_MEDIA_TYPE');
      const sha = digest(bytes);
      const id = randomUUID();
      const object = join(objects, id);
      let created = false;
      try {
        return transaction(db, () => {
          const old = operation.get(user, key);
          if (old) {
            if (old.kind !== 'UPLOAD_ATTACHMENT' || old.requestHash !== sha) return error(409, 'IDEMPOTENCY_CONFLICT');
            const saved = attachment.get(user, old.resultId);
            if (!saved) return error(404, 'ATTACHMENT_NOT_FOUND');
            return json(attachmentView(saved), 200, contentPath(old.resultId));
          }
          writeFileSync(object, bytes, { flag: 'wx', mode: 0o600 });
          created = true;
          db.prepare(`INSERT INTO Attachment(id,userId,storageKey,uploadOperationId,uploadRequestHash,mimeType,
            byteSize,sha256,state,updatedAt) VALUES (?,?,?,?,?,?,?,?,'READY',?)`)
            .run(id, user, id, key, sha, media, bytes.length, sha, now());
          saveOperation.run(user, key, 'UPLOAD_ATTACHMENT', sha, 'ATTACHMENT', id);
          return json(attachmentView(attachment.get(user, id)), 201, contentPath(id));
        });
      } catch (e) {
        if (created) unlinkSync(object);
        throw e;
      }
    }
    if (!/^application\/json(?:;|$)/i.test(req.headers.get('content-type') ?? '')) return error(415, 'UNSUPPORTED_MEDIA_TYPE');
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') return error(400, 'INVALID_REQUEST');
    const kind = target ? 'RETRY_INTAKE' : 'CREATE_INTAKE';
    const ids = body.attachmentIds;
    if (target ? Object.keys(body).length !== 2 || body.inputVersion !== 1 || !Number.isSafeInteger(body.expectedStateVersion)
      : Object.keys(body).length !== 1 || !Array.isArray(ids) || ids.length < 1 || ids.length > 6 ||
        ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length) return error(400, 'INVALID_REQUEST');
    const hash = digest(JSON.stringify(target ? [target[1], body.inputVersion, body.expectedStateVersion] : ids));
    return transaction(db, () => {
      const old = operation.get(user, key);
      if (old) {
        if (old.kind !== kind || old.requestHash !== hash) return error(409, 'IDEMPOTENCY_CONFLICT');
        const saved = job.get(user, old.resultId);
        if (!saved) return error(404, 'JOB_NOT_FOUND');
        return json((target ? detail : createdBatch)(user, saved), 200, jobPath(old.resultId));
      }
      let id;
      if (target) {
        id = target[1];
        const current = job.get(user, id);
        if (!current) return error(404, 'JOB_NOT_FOUND');
        if (current.status !== 'FAILED' || current.stateVersion !== body.expectedStateVersion ||
          current.inputVersion !== body.inputVersion || pages.all(user,current.batchId).some(p => !attachment.get(user,p.attachmentId))) {
          return error(409, 'STATE_CONFLICT');
        }
        db.prepare(`UPDATE IntakeJob SET status='QUEUED', stateVersion=stateVersion+1, attempts=0,
          errorCode=NULL, completedAt=NULL, updatedAt=?, availableAt=? WHERE id=?`).run(now(), now(), id);
      } else {
        if (ids.some(id => !attachment.get(user,id))) return error(404, 'ATTACHMENT_NOT_FOUND');
        const batch = randomUUID();
        id = randomUUID();
        db.prepare('INSERT INTO IntakeBatch(id,userId,updatedAt) VALUES (?,?,?)').run(batch,user,now());
        const link = db.prepare("INSERT INTO BatchAttachmentV2(userId,batchId,attachmentId,role,position) VALUES (?,?,?,'ORIGINAL',?)");
        ids.forEach((attachmentId, position) => link.run(user,batch,attachmentId,position));
        db.prepare('INSERT INTO IntakeJob(id,batchId,updatedAt) VALUES (?,?,?)').run(id,batch,now());
      }
      saveOperation.run(user, key, kind, hash, 'INTAKE_JOB', id);
      return json((target ? detail : createdBatch)(user,job.get(user,id)), 202, jobPath(id));
    });
  });
  return business;
}
