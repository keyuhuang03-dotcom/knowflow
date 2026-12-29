import { ensureLedgerExtension, recordCacheUsage } from './ledger-extension.mjs';
// Opt-in live DeepSeek intake. The archive-replay tables are deliberately not
// reused: an archived response can never acquire a LIVE_DEEPSEEK provenance.
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { openCandidateDatabase, ensureCandidateAttachment } from '../w3/candidate-db.mjs';
import { validQuestions, identifier } from './store.mjs';

export { identifier, validQuestions };

const liveSchema = `
CREATE TABLE IF NOT EXISTS "AiLiveBudget" (
  "id" INTEGER NOT NULL PRIMARY KEY CHECK ("id" = 1),
  "limitMicros" INTEGER NOT NULL CHECK ("limitMicros" > 0),
  "spentMicros" INTEGER NOT NULL DEFAULT 0 CHECK ("spentMicros" >= 0),
  "updatedAt" INTEGER NOT NULL,
  CHECK ("spentMicros" <= "limitMicros")
);
CREATE TABLE IF NOT EXISTS "AiLiveJob" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "owner" TEXT NOT NULL,
  "operation" TEXT NOT NULL,
  "attachment" TEXT NOT NULL,
  "digest" TEXT NOT NULL CHECK (length("digest") = 64 AND "digest" NOT GLOB '*[^0-9a-f]*'),
  "status" TEXT NOT NULL CHECK ("status" IN ('QUEUED','RUNNING','READY','FAILED')),
  "lease" TEXT,
  "leaseUntil" INTEGER,
  "failure" TEXT,
  "version" INTEGER NOT NULL DEFAULT 0 CHECK ("version" >= 0),
  UNIQUE ("owner", "id"),
  UNIQUE ("owner", "operation"),
  FOREIGN KEY ("owner", "attachment") REFERENCES "Attachment"("userId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CHECK (("status" = 'RUNNING' AND "lease" IS NOT NULL AND "leaseUntil" IS NOT NULL)
    OR ("status" <> 'RUNNING' AND "lease" IS NULL AND "leaseUntil" IS NULL)),
  CHECK ("status" <> 'READY' OR "version" >= 1)
);
CREATE TABLE IF NOT EXISTS "AiLiveSpend" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "owner" TEXT NOT NULL,
  "job" TEXT NOT NULL,
  "attempt" TEXT NOT NULL UNIQUE,
  "authorizationId" TEXT NOT NULL,
  "state" TEXT NOT NULL CHECK ("state" IN ('RESERVED','SETTLED','UNRECONCILED')),
  "reservedMicros" INTEGER NOT NULL CHECK ("reservedMicros" > 0),
  "provider" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "usageInput" INTEGER,
  "usageOutput" INTEGER,
  "usageTotal" INTEGER,
  "responseSha256" TEXT,
  "failure" TEXT,
  "createdAt" INTEGER NOT NULL,
  "settledAt" INTEGER,
  FOREIGN KEY ("owner", "job") REFERENCES "AiLiveJob"("owner", "id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS "AiLiveSpend_authorization_once" ON "AiLiveSpend"("authorizationId");
CREATE INDEX IF NOT EXISTS "AiLiveSpend_owner_job_idx" ON "AiLiveSpend"("owner", "job");
CREATE TABLE IF NOT EXISTS "AiLiveVersion" (
  "owner" TEXT NOT NULL,
  "job" TEXT NOT NULL,
  "version" INTEGER NOT NULL CHECK ("version" >= 1),
  "origin" TEXT NOT NULL CHECK ("origin" IN ('LIVE_DEEPSEEK','MANUAL_REVIEW')),
  "payload" TEXT NOT NULL CHECK (json_valid("payload") AND json_type("payload") = 'object'),
  "provider" TEXT,
  "model" TEXT,
  "execution" TEXT,
  PRIMARY KEY ("job", "version"),
  FOREIGN KEY ("owner", "job") REFERENCES "AiLiveJob"("owner", "id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE TRIGGER IF NOT EXISTS "AiLiveJob_owner_immutable"
BEFORE UPDATE OF "owner" ON "AiLiveJob"
FOR EACH ROW WHEN NEW."owner" <> OLD."owner"
BEGIN SELECT RAISE(ABORT, 'LIVE_AI_JOB_OWNER_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS "AiLiveVersion_append_only"
BEFORE UPDATE ON "AiLiveVersion"
FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'LIVE_AI_VERSION_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS "AiLiveVersion_no_delete"
BEFORE DELETE ON "AiLiveVersion"
FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'LIVE_AI_VERSION_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS "AiLiveJob_delete_guard"
BEFORE DELETE ON "AiLiveJob"
FOR EACH ROW WHEN EXISTS (SELECT 1 FROM "AiLiveVersion" v WHERE v."owner" = OLD."owner" AND v."job" = OLD."id")
BEGIN SELECT RAISE(ABORT, 'LIVE_AI_JOB_HAS_VERSIONS'); END;
CREATE TRIGGER IF NOT EXISTS "AiLiveVersion_pointer_gap_insert"
BEFORE INSERT ON "AiLiveVersion"
FOR EACH ROW WHEN EXISTS (SELECT 1 FROM "AiLiveJob" j WHERE j."owner" = NEW."owner" AND j."id" = NEW."job" AND NEW."version" > j."version" + 1)
BEGIN SELECT RAISE(ABORT, 'LIVE_AI_VERSION_POINTER_GAP'); END;
CREATE TRIGGER IF NOT EXISTS "AiLiveVersion_advance_pointer"
AFTER INSERT ON "AiLiveVersion"
FOR EACH ROW BEGIN
  UPDATE "AiLiveJob" SET "version" = NEW."version"
  WHERE "owner" = NEW."owner" AND "id" = NEW."job" AND "version" < NEW."version";
END;
`;

function tx(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function assertMicros(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) throw Error(`LIVE_AI_${name}_INVALID`);
}

export function ensureLiveSchema(db) {
  db.exec(liveSchema);
  ensureLedgerExtension(db);
}

export function openLiveAiStore() {
  const filename = process.env.W3_AI_ISOLATED_STORE;
  if (process.env.W3_AI_MODE !== 'live-deepseek' || !filename || !path.isAbsolute(filename) ||
      path.basename(filename) !== 'w3-ai-replay.sqlite' ||
      path.resolve(filename) === path.resolve((process.env.DATABASE_URL ?? '').replace(/^file:/, ''))) {
    throw Error('ISOLATED_STORE_REQUIRED');
  }
  const db = openCandidateDatabase(filename);
  ensureLiveSchema(db);
  return db;
}

// The limit is persisted on first initialization. Changing the environment
// cannot silently raise an already-established allowance.
export function initializeLiveBudget(db, limitMicros, now = Date.now()) {
  assertMicros(limitMicros, 'BUDGET_MICROS');
  return tx(db, () => {
    const current = db.prepare('SELECT * FROM "AiLiveBudget" WHERE id=1').get();
    if (!current) {
      db.prepare('INSERT INTO "AiLiveBudget"(id,limitMicros,spentMicros,updatedAt) VALUES (1,?,0,?)')
        .run(limitMicros, now);
    } else if (current.limitMicros !== limitMicros) {
      throw Error('LIVE_AI_BUDGET_POLICY_MISMATCH');
    }
    return db.prepare('SELECT * FROM "AiLiveBudget" WHERE id=1').get();
  });
}

export function budgetView(db) {
  const row = db.prepare('SELECT * FROM "AiLiveBudget" WHERE id=1').get();
  return row ? { limitMicros: row.limitMicros, spentMicros: row.spentMicros,
    remainingMicros: row.limitMicros - row.spentMicros, updatedAt: row.updatedAt } : null;
}

export function createJob(db, owner, operation, attachment, digest) {
  if (!identifier(owner) || !identifier(operation) || !identifier(attachment) ||
      !/^[0-9a-f]{64}$/.test(digest)) throw Error('LIVE_AI_JOB_INVALID');
  ensureCandidateAttachment(db, owner, attachment);
  const id = randomUUID();
  const created = db.prepare(`INSERT OR IGNORE INTO "AiLiveJob"
    (id,owner,operation,attachment,digest,status) VALUES (?,?,?,?,?,'QUEUED')`)
    .run(id, owner, operation, attachment, digest).changes === 1;
  const row = db.prepare('SELECT * FROM "AiLiveJob" WHERE owner=? AND operation=?').get(owner, operation);
  return row && row.attachment === attachment && row.digest === digest ? { id: row.id, created } : null;
}

export function jobView(db, owner, id, version) {
  const row = db.prepare('SELECT * FROM "AiLiveJob" WHERE owner=? AND id=?').get(owner, id);
  if (!row) return null;
  const selected = version ?? row.version;
  const entry = db.prepare('SELECT payload,origin FROM "AiLiveVersion" WHERE job=? AND version=? AND owner=?')
    .get(id, selected, owner);
  if (version !== undefined && !entry) return null;
  const data = entry ? JSON.parse(entry.payload) : null;
  const liveAiUsed = Boolean(db.prepare(`SELECT 1 FROM AiLiveVersion WHERE owner=? AND job=?
    AND version<=? AND origin='LIVE_DEEPSEEK' LIMIT 1`).get(owner, id, selected));
  return { jobId: id, attachmentId: row.attachment, executionMode: 'live-deepseek', liveAiUsed,
    status: row.status, version: selected, questions: data?.questions ?? null,
    uncertainty: data?.uncertainty ?? null, failure: row.failure, origin: entry?.origin ?? null };
}

export function jobHistory(db, owner, id) {
  const job = db.prepare('SELECT version FROM "AiLiveJob" WHERE owner=? AND id=?').get(owner, id);
  if (!job) return null;
  const rows = db.prepare(`SELECT version,origin,provider,model,execution FROM "AiLiveVersion"
    WHERE owner=? AND job=? ORDER BY version DESC`).all(owner, id);
  return { jobId: id, currentVersion: job.version,
    versions: rows.map(row => ({ version: row.version,
      origin: row.origin === 'LIVE_DEEPSEEK' ? 'LIVE_AI' : 'REVIEW',
      live: row.origin === 'LIVE_DEEPSEEK', provider: row.provider ?? null, model: row.model ?? null })) };
}

function insertVersion(db, owner, id, version, payload, origin, details = {}) {
  db.prepare(`INSERT INTO "AiLiveVersion"
    (owner,job,version,origin,payload,provider,model,execution) VALUES (?,?,?,?,?,?,?,?)`)
    .run(owner, id, version, origin, JSON.stringify(payload), details.provider ?? null,
      details.model ?? null, details.execution ?? null);
}

export function reviewJob(db, owner, id, version, questions) {
  try {
    return tx(db, () => {
      const row = jobView(db, owner, id);
      if (!row || row.status !== 'READY' || row.version !== version) return row ? 'CONFLICT' : 'NOT_FOUND';
      const originals = new Map(row.questions.map(question => [question.id, question]));
      const fields = ['errorReason', 'userWork', 'userNote'];
      const reviewed = questions.map(question => {
        const previous = originals.get(question.id);
        const personal = Object.fromEntries(fields.flatMap(field => previous &&
          !Object.hasOwn(question, field) && Object.hasOwn(previous, field) ? [[field, previous[field]]] : []));
        return { ...personal, ...question };
      });
      insertVersion(db, owner, id, version + 1, { questions: reviewed, uncertainty: row.uncertainty }, 'MANUAL_REVIEW');
      db.prepare("UPDATE \"AiLiveJob\" SET status='READY', lease=NULL, leaseUntil=NULL, failure=NULL WHERE owner=? AND id=?")
        .run(owner, id);
      return jobView(db, owner, id);
    });
  } catch (error) {
    if (error?.code === 'LIVE_AI_CONFLICT') return 'CONFLICT';
    throw error;
  }
}

// Paid failures are never automatically requeued. A fresh authorization must
// create a fresh job; this keeps retry policy outside the Worker.
export function retryJob() { return false; }

export function recoverExpiredLive(db, now = Date.now()) {
  return tx(db, () => {
    const expired = db.prepare("SELECT id,owner,lease FROM \"AiLiveJob\" WHERE status='RUNNING' AND leaseUntil<=?").all(now);
    for (const row of expired) {
      db.prepare("UPDATE \"AiLiveJob\" SET status='FAILED',failure='WORKER_INTERRUPTED',lease=NULL,leaseUntil=NULL WHERE owner=? AND id=? AND status='RUNNING'")
        .run(row.owner, row.id);
      db.prepare(`UPDATE "AiLiveSpend" SET state='UNRECONCILED',failure=COALESCE(failure,'WORKER_INTERRUPTED'),settledAt=?
        WHERE owner=? AND job=? AND attempt=? AND state='RESERVED'`).run(now, row.owner, row.id, row.lease);
    }
    return expired.length;
  });
}

function failureCode(error, fallback) {
  return /^AI_[A-Z_]+$/.test(error?.message ?? '') ? error.message : fallback;
}

// `authorize(row)` is supplied by the operator boundary. It must bind a fresh
// ticket to this owner/job/digest/model, one call cap, and an expiry.
// `readAttachment(row)` returns {bytes: Buffer, mimeType}. `transport` is
// injected by the Worker (or an offline test); this module never reads ambient
// credentials and never retries a paid request.
/**
 * @param {any} db
 * @param {{readAttachment?: (row: any) => Promise<{bytes: Buffer, mimeType: string}>,
 *   transport?: (url: string, init: RequestInit) => Promise<Response>, apiKey?: string,
 *   authorize?: (row: any) => any, timeoutMs?: number, now?: () => number,
 *   onDiagnostic?: (diagnostic: Record<string, unknown>) => void}} options
 */
export async function runLiveOne(db, { readAttachment, transport, apiKey, authorize,
  timeoutMs = 15000, now = () => Date.now(), onDiagnostic } = {}) {
  if (typeof readAttachment !== 'function' || typeof transport !== 'function' || typeof authorize !== 'function') {
    throw Error('LIVE_AI_WORKER_CONFIG_INVALID');
  }
  recoverExpiredLive(db, now());
  // Drain only the explicitly authorized job. Unauthorized queued jobs remain
  // durable and cannot generate accidental calls.
  const queued = db.prepare("SELECT * FROM \"AiLiveJob\" WHERE status='QUEUED' ORDER BY rowid").all();
  let row;
  let ticket;
  for (const candidate of queued) {
    const allowed = authorize(candidate);
    if (!allowed) continue;
    row = candidate;
    ticket = allowed;
    break;
  }
  if (!row) return false;
  const lease = randomUUID();
  const leaseUntil = now() + timeoutMs + 5000;
  const claimed = tx(db, () => {
    const result = db.prepare(`UPDATE "AiLiveJob" SET status='RUNNING',lease=?,leaseUntil=?,failure=NULL
      WHERE owner=? AND id=? AND status='QUEUED'`).run(lease, leaseUntil, row.owner, row.id);
    return result.changes === 1;
  });
  if (!claimed) return false;
  let reservation = null;
  let result;
  let failure = 'AI_FAILED';
  let diagnostic = null;
  const permit = { owner: row.owner, jobId: row.id, digest: row.digest, model: 'deepseek-flash',
    expiresAt: ticket.expiresAt, authorizationId: ticket.authorizationId, callCapMicros: ticket.callCapMicros, taskType: ticket.taskType };
  try {
    if (!identifier(ticket.authorizationId)) throw Error('AI_NOT_AUTHORIZED');
    assertMicros(ticket.callCapMicros, 'CALL_CAP_MICROS');
    const input = await readAttachment(row);
    const bytes = input?.bytes;
    if (!Buffer.isBuffer(bytes) || createHash('sha256').update(bytes).digest('hex') !== row.digest) throw Error('AI_INPUT_INVALID');
    const { recognizeDeepSeekCandidate } = await import('./deepseek-candidate.mjs');
    result = await recognizeDeepSeekCandidate({ job: { id: row.id, owner: row.owner, digest: row.digest },
      bytes, mimeType: input.mimeType, apiKey, permit, timeoutMs,
      reserve: (received) => {
        if (received !== permit || typeof apiKey !== 'string' || !apiKey.trim() || now() >= received.expiresAt) return false;
        return tx(db, () => {
          const budget = db.prepare('SELECT * FROM "AiLiveBudget" WHERE id=1').get();
          const owner = db.prepare(`SELECT id FROM "AiLiveJob" WHERE owner=? AND id=? AND status='RUNNING' AND lease=? AND leaseUntil>?`)
            .get(row.owner, row.id, lease, now());
          if (!budget || !owner || budget.spentMicros + received.callCapMicros > budget.limitMicros) return false;
          const consumed = db.prepare("SELECT 1 FROM AiLiveSpend WHERE authorizationId=?").get(received.authorizationId);
          if (consumed) return false;
          reservation = randomUUID();
          db.prepare(`INSERT INTO "AiLiveSpend"
            (id,owner,job,attempt,authorizationId,state,reservedMicros,provider,model,createdAt)
            VALUES (?,?,?,?,?,'RESERVED',?,'deepseek','deepseek-flash',?)`)
            .run(reservation, row.owner, row.id, lease, received.authorizationId, received.callCapMicros, now());
          db.prepare('UPDATE "AiLiveBudget" SET spentMicros=spentMicros+?,updatedAt=? WHERE id=1')
            .run(received.callCapMicros, now());
          return true;
        });
      },
      transport });
  } catch (error) {
    failure = failureCode(error, reservation ? 'AI_TRANSPORT_FAILED' : 'AI_INPUT_INVALID');
    diagnostic = { failure, jobId: row.id, ...(error?.diagnostic ?? { stage: 'worker-preflight' }) };
  }
  if (diagnostic && typeof onDiagnostic === 'function') {
    try { onDiagnostic(diagnostic); } catch {}
  }
  const finalized = tx(db, () => {
    const stillOwned = db.prepare(`SELECT id FROM "AiLiveJob" WHERE owner=? AND id=? AND status='RUNNING' AND lease=? AND leaseUntil>?`)
      .get(row.owner, row.id, lease, now());
    if (!stillOwned) return false;
    if (result) {
      const responseSha256 = createHash('sha256').update(JSON.stringify(result.raw)).digest('hex');
      if (reservation) db.prepare(`UPDATE "AiLiveSpend" SET state='SETTLED',usageInput=?,usageOutput=?,usageTotal=?,
        responseSha256=?,settledAt=? WHERE id=? AND state='RESERVED'`)
        .run(result.usage.input, result.usage.output, result.usage.total, responseSha256, now(), reservation);
      if (reservation) recordCacheUsage(db, reservation, result.raw.usage);
      insertVersion(db, row.owner, row.id, row.version + 1,
        { questions: result.candidate.questions, uncertainty: result.candidate.uncertainty },
        'LIVE_DEEPSEEK', { provider: 'deepseek', model: 'deepseek-flash', execution: reservation });
      db.prepare("UPDATE \"AiLiveJob\" SET status='READY',lease=NULL,leaseUntil=NULL,failure=NULL WHERE owner=? AND id=?")
        .run(row.owner, row.id);
    } else {
      if (reservation) db.prepare(`UPDATE "AiLiveSpend" SET state='UNRECONCILED',failure=?,settledAt=?
        WHERE id=? AND state='RESERVED'`).run(failure, now(), reservation);
      db.prepare("UPDATE \"AiLiveJob\" SET status='FAILED',failure=?,lease=NULL,leaseUntil=NULL WHERE owner=? AND id=?")
        .run(failure, row.owner, row.id);
    }
    return true;
  });
  if (!finalized) {
    // The lease expired while the paid request was in flight. The late
    // response must not overwrite a newer state (or leave a zombie RUNNING
    // row with a stale reservation): recover as an interrupted worker.
    recoverExpiredLive(db, now());
  }
  return finalized;
}

export function spendView(db, owner, job) {
  return db.prepare(`SELECT id,state,reservedMicros,provider,model,usageInput,usageOutput,usageTotal,
    responseSha256,failure,createdAt,settledAt FROM "AiLiveSpend" WHERE owner=? AND job=? ORDER BY rowid`).all(owner, job);
}
