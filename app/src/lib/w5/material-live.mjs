// Opt-in live DeepSeek material extraction for W5.
//
// Mirrors the proven W3 live-store contract: only an operator-authorized job is
// claimed, a durable reservation is taken before the single paid request, the
// request is never retried automatically, and every failure remains visible as
// UNRECONCILED spend. The archive-replay worker never claims LIVE_AI jobs.
import { createHash, randomUUID } from "node:crypto";
import { MAX_QUESTIONS_PER_JOB, normalizeContent } from "./material-domain.mjs";
import { MATERIAL_AI_MODEL, MATERIAL_AI_PROVIDER, recognizeMaterialWithDeepSeek } from "./material-deepseek.mjs";

const SOURCE_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const AUTHORIZATION_ID = /^[a-zA-Z0-9_-]{1,128}$/;

function tx(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** One persistent paid-call budget per W5 database; a different later limit is refused. */
export function initializeMaterialLiveBudget(db, limitMicros, now = Date.now()) {
  if (!Number.isSafeInteger(limitMicros) || limitMicros <= 0) throw Error("LIVE_AI_BUDGET_MICROS_INVALID");
  return tx(db, () => {
    const current = db.prepare("SELECT * FROM w5_live_budget WHERE id = 1").get();
    if (!current) {
      db.prepare("INSERT INTO w5_live_budget(id, limit_micros, spent_micros, updated_at) VALUES (1, ?, 0, ?)").run(limitMicros, now);
    } else if (current.limit_micros !== limitMicros) throw Error("LIVE_AI_BUDGET_POLICY_MISMATCH");
    return db.prepare("SELECT * FROM w5_live_budget WHERE id = 1").get();
  });
}

export function materialLiveBudgetView(db) {
  const row = db.prepare("SELECT * FROM w5_live_budget WHERE id = 1").get();
  return row ? { limitMicros: row.limit_micros, spentMicros: row.spent_micros, remainingMicros: row.limit_micros - row.spent_micros, updatedAt: row.updated_at } : null;
}

export function materialLiveSpendView(db, owner, job) {
  return db.prepare(`SELECT id, state, reserved_micros, provider, model, usage_input, usage_output, usage_total,
    response_sha256, failure, created_at, settled_at FROM w5_live_spend WHERE owner_id = ? AND job_id = ? ORDER BY rowid`)
    .all(owner, job).map(row => ({
      id: row.id, state: row.state, reservedMicros: row.reserved_micros, provider: row.provider, model: row.model,
      usageInput: row.usage_input, usageOutput: row.usage_output, usageTotal: row.usage_total,
      responseSha256: row.response_sha256, failure: row.failure, createdAt: row.created_at, settledAt: row.settled_at,
    }));
}

const EXPIRED_ATTEMPTS = `SELECT j.owner_id, j.id, j.revision, a.attempt_no, a.lease_token
  FROM w5_material_job j JOIN w5_material_attempt a ON a.owner_id = j.owner_id AND a.job_id = j.id
    AND a.attempt_no = (SELECT MAX(a2.attempt_no) FROM w5_material_attempt a2 WHERE a2.owner_id = j.owner_id AND a2.job_id = j.id)
  WHERE j.mode = 'LIVE_AI' AND j.status = 'PROCESSING' AND a.status = 'PROCESSING' AND a.lease_expires_at <= ?`;

/** Lease loss is never retried automatically: the job fails and any reservation is UNRECONCILED. */
export function recoverExpiredMaterialLive(db, now = Date.now()) {
  return tx(db, () => {
    const expired = db.prepare(EXPIRED_ATTEMPTS).all(now);
    for (const row of expired) {
      db.prepare(`UPDATE w5_material_attempt SET status = 'LEASE_EXPIRED', finished_at = ?, failure_code = 'WORKER_LEASE_EXPIRED'
        WHERE owner_id = ? AND job_id = ? AND attempt_no = ? AND lease_token = ? AND status = 'PROCESSING'`)
        .run(now, row.owner_id, row.id, row.attempt_no, row.lease_token);
      db.prepare(`UPDATE w5_material_job SET status = 'FAILED', revision = revision + 1, failure_code = 'WORKER_INTERRUPTED',
        notices_json = '[]', updated_at = ? WHERE owner_id = ? AND id = ? AND status = 'PROCESSING' AND revision = ?`)
        .run(now, row.owner_id, row.id, row.revision);
      db.prepare(`UPDATE w5_live_spend SET state = 'UNRECONCILED', failure = COALESCE(failure, 'WORKER_INTERRUPTED'), settled_at = ?
        WHERE owner_id = ? AND job_id = ? AND attempt = ? AND state = 'RESERVED'`)
        .run(now, row.owner_id, row.id, row.lease_token);
    }
    return expired.length;
  });
}

function finalizeLive(db, claimed, { result, failureCode, reservation, now }) {
  return tx(db, () => {
    const at = now();
    const { owner, jobId, attemptNo, token } = claimed;
    const job = db.prepare("SELECT * FROM w5_material_job WHERE owner_id = ? AND id = ?").get(owner, jobId);
    const attempt = db.prepare("SELECT status, lease_token, lease_expires_at FROM w5_material_attempt WHERE owner_id = ? AND job_id = ? AND attempt_no = ?").get(owner, jobId, attemptNo);
    if (!job || job.mode !== "LIVE_AI" || job.status !== "PROCESSING" || !attempt || attempt.status !== "PROCESSING" ||
        attempt.lease_token !== token || attempt.lease_expires_at <= at) return false;
    const finishAttempt = (status, code) => db.prepare(`UPDATE w5_material_attempt SET status = ?, finished_at = ?, failure_code = ?
      WHERE owner_id = ? AND job_id = ? AND attempt_no = ? AND lease_token = ? AND status = 'PROCESSING'`)
      .run(status, at, code, owner, jobId, attemptNo, token);
    const unreconciled = code => {
      if (reservation) {
        db.prepare("UPDATE w5_live_spend SET state = 'UNRECONCILED', failure = ?, settled_at = ? WHERE id = ? AND state = 'RESERVED'")
          .run(code, at, reservation);
      }
    };
    const failJob = code => {
      unreconciled(code);
      if (!finishAttempt("FAILED", code).changes) return false;
      const updated = db.prepare(`UPDATE w5_material_job SET status = 'FAILED', revision = revision + 1, failure_code = ?, notices_json = '[]', updated_at = ?
        WHERE owner_id = ? AND id = ? AND revision = ?`).run(code, at, owner, jobId, job.revision);
      if (!updated.changes) throw Error("W5 live job update lost its lease");
      return true;
    };
    if (!result) return failJob(failureCode);
    if (!result.candidate || !Array.isArray(result.candidate.questions) || typeof result.candidate.uncertainty !== "string") {
      return failJob("EXTRACTION_FAILED");
    }
    const accepted = [];
    const seen = new Set();
    let omitted = 0;
    for (const raw of result.candidate.questions) {
      if (accepted.length >= MAX_QUESTIONS_PER_JOB || !raw || typeof raw !== "object" ||
          typeof raw.sourceKey !== "string" || !SOURCE_KEY.test(raw.sourceKey) || seen.has(raw.sourceKey)) {
        omitted += 1;
        continue;
      }
      try {
        const content = normalizeContent(raw.content, () => false);
        seen.add(raw.sourceKey);
        accepted.push({ sourceKey: raw.sourceKey, content });
      } catch { omitted += 1; }
    }
    if (!accepted.length) return failJob("NO_VALID_QUESTIONS");
    const missingRequired = accepted.some(item => item.content.figures.some(figure => figure.role === "REQUIRED" && !figure.attachmentId));
    const status = omitted === 0 && accepted.length === result.candidate.questions.length && !missingRequired ? "READY" : "PARTIAL";
    const notices = status === "PARTIAL" ? ["POSSIBLE_OMISSIONS"] : [];
    const existing = new Map(db.prepare("SELECT id, source_key FROM w5_material_question WHERE owner_id = ? AND job_id = ?").all(owner, jobId)
      .map(row => [row.source_key, row.id]));
    for (const item of accepted) {
      let id = existing.get(item.sourceKey);
      if (id) {
        db.prepare("UPDATE w5_material_question SET active = 1, updated_at = ? WHERE owner_id = ? AND id = ?").run(at, owner, id);
      } else {
        id = randomUUID();
        db.prepare("INSERT INTO w5_material_question(owner_id, id, job_id, source_key, active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)")
          .run(owner, id, jobId, item.sourceKey, at, at);
      }
      const revision = db.prepare("SELECT COALESCE(MAX(revision), 0) + 1 AS n FROM w5_material_question_version WHERE owner_id = ? AND question_id = ?").get(owner, id).n;
      db.prepare("INSERT INTO w5_material_question_version(owner_id, question_id, revision, job_id, kind, content_json, created_at) VALUES (?, ?, ?, ?, 'EXTRACTION', ?, ?)")
        .run(owner, id, revision, jobId, JSON.stringify(item.content), at);
    }
    const kept = new Set(accepted.map(item => item.sourceKey));
    for (const [sourceKey, id] of existing) {
      if (!kept.has(sourceKey)) db.prepare("UPDATE w5_material_question SET active = 0, updated_at = ? WHERE owner_id = ? AND id = ? AND active = 1").run(at, owner, id);
    }
    if (!finishAttempt("SUCCEEDED", null).changes) return false;
    if (reservation) {
      const responseSha256 = createHash("sha256").update(JSON.stringify(result.raw)).digest("hex");
      db.prepare(`UPDATE w5_live_spend SET state = 'SETTLED', usage_input = ?, usage_output = ?, usage_total = ?, response_sha256 = ?, settled_at = ?
        WHERE id = ? AND state = 'RESERVED'`).run(result.usage.input, result.usage.output, result.usage.total, responseSha256, at, reservation);
    }
    const updated = db.prepare(`UPDATE w5_material_job SET status = ?, revision = revision + 1, failure_code = NULL, notices_json = ?,
      recognition_origin = 'LIVE_DEEPSEEK', recognition_provider = ?, recognition_model = ?, recognition_uncertainty = ?, updated_at = ?
      WHERE owner_id = ? AND id = ? AND revision = ?`)
      .run(status, JSON.stringify(notices), MATERIAL_AI_PROVIDER, MATERIAL_AI_MODEL, result.candidate.uncertainty, at, owner, jobId, job.revision);
    if (!updated.changes) throw Error("W5 live job update lost its lease");
    return true;
  });
}

/**
 * Claim at most one QUEUED LIVE_AI job for which authorize(job) returns a
 * ticket, reserve before I/O, make exactly one call and finalize the lease.
 * Never throws for provider/validation failures; those become FAILED rows.
 */
export async function runMaterialLiveOne(db, { authorize, transport, apiKey, timeoutMs = 15000, now = () => Date.now(), onDiagnostic } = {}) {
  if (typeof authorize !== "function" || typeof transport !== "function") throw Error("LIVE_AI_WORKER_CONFIG_INVALID");
  recoverExpiredMaterialLive(db, now());
  const queued = db.prepare("SELECT * FROM w5_material_job WHERE mode = 'LIVE_AI' AND status = 'QUEUED' ORDER BY updated_at, rowid").all();
  let row = null;
  let ticket = null;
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
    const job = db.prepare("SELECT * FROM w5_material_job WHERE owner_id = ? AND id = ?").get(row.owner_id, row.id);
    if (!job || job.mode !== "LIVE_AI" || job.status !== "QUEUED") return null;
    const attemptNo = db.prepare("SELECT COALESCE(MAX(attempt_no), 0) + 1 AS n FROM w5_material_attempt WHERE owner_id = ? AND job_id = ?").get(row.owner_id, row.id).n;
    db.prepare("INSERT INTO w5_material_attempt(owner_id, job_id, attempt_no, status, lease_token, started_at, lease_expires_at) VALUES (?, ?, ?, 'PROCESSING', ?, ?, ?)")
      .run(row.owner_id, row.id, attemptNo, lease, now(), leaseUntil);
    const changed = db.prepare(`UPDATE w5_material_job SET status = 'PROCESSING', revision = revision + 1, failure_code = NULL, updated_at = ?
      WHERE owner_id = ? AND id = ? AND status = 'QUEUED' AND revision = ?`).run(now(), row.owner_id, row.id, job.revision);
    if (!changed.changes) throw Error("MATERIAL_LIVE_CLAIM_RACED");
    const source = db.prepare("SELECT file_name, mime_type, byte_size, sha256, content FROM w5_material_image WHERE owner_id = ? AND id = ?").get(row.owner_id, job.source_attachment_id);
    return { owner: row.owner_id, jobId: row.id, attemptNo, token: lease, source };
  });
  if (!claimed) return false;

  let reservation = null;
  let result = null;
  let failureCode = "AI_FAILED";
  let diagnostic = null;
  try {
    const source = claimed.source;
    if (!source) throw Error("AI_INPUT_INVALID");
    const bytes = Buffer.from(source.content);
    if (!Number.isInteger(source.byte_size) || bytes.length !== source.byte_size ||
        createHash("sha256").update(bytes).digest("hex") !== source.sha256) throw Error("AI_INPUT_INVALID");
    if (!ticket || typeof ticket !== "object" || typeof ticket.authorizationId !== "string" ||
        !AUTHORIZATION_ID.test(ticket.authorizationId) || !Number.isSafeInteger(ticket.callCapMicros) ||
        ticket.callCapMicros <= 0 || !Number.isFinite(ticket.expiresAt)) throw Error("AI_NOT_AUTHORIZED");
    const permit = {
      owner: claimed.owner, jobId: claimed.jobId, digest: source.sha256, model: MATERIAL_AI_MODEL,
      expiresAt: ticket.expiresAt, authorizationId: ticket.authorizationId, callCapMicros: ticket.callCapMicros,
    };
    result = await recognizeMaterialWithDeepSeek({
      job: { id: claimed.jobId, owner: claimed.owner, digest: source.sha256 },
      bytes, mimeType: source.mime_type, apiKey, permit, timeoutMs, transport,
      reserve: (received) => {
        if (received !== permit || typeof apiKey !== "string" || !apiKey.trim() || now() >= received.expiresAt) return false;
        return tx(db, () => {
          const budget = db.prepare("SELECT * FROM w5_live_budget WHERE id = 1").get();
          const owned = db.prepare(`SELECT 1 AS ok FROM w5_material_job j JOIN w5_material_attempt a ON a.owner_id = j.owner_id AND a.job_id = j.id
            WHERE j.owner_id = ? AND j.id = ? AND j.mode = 'LIVE_AI' AND j.status = 'PROCESSING' AND a.attempt_no = ? AND a.status = 'PROCESSING'
              AND a.lease_token = ? AND a.lease_expires_at > ?`).get(claimed.owner, claimed.jobId, claimed.attemptNo, lease, now());
          if (!budget || !owned || budget.spent_micros + received.callCapMicros > budget.limit_micros) return false;
          reservation = randomUUID();
          db.prepare(`INSERT INTO w5_live_spend(id, owner_id, job_id, attempt, authorization_id, state, reserved_micros, provider, model, created_at)
            VALUES (?, ?, ?, ?, ?, 'RESERVED', ?, ?, ?, ?)`)
            .run(reservation, claimed.owner, claimed.jobId, lease, received.authorizationId, received.callCapMicros, MATERIAL_AI_PROVIDER, MATERIAL_AI_MODEL, now());
          db.prepare("UPDATE w5_live_budget SET spent_micros = spent_micros + ?, updated_at = ? WHERE id = 1").run(received.callCapMicros, now());
          return true;
        });
      },
    });
  } catch (error) {
    failureCode = /^AI_[A-Z_]+$/.test(error?.message ?? "") ? error.message : (reservation ? "AI_TRANSPORT_FAILED" : "AI_INPUT_INVALID");
    diagnostic = { failure: failureCode, jobId: claimed.jobId, ...(error?.diagnostic ?? { stage: "worker-preflight" }) };
  }
  if (diagnostic && typeof onDiagnostic === "function") {
    try { onDiagnostic(diagnostic); } catch { /* diagnostics never alter paid-call accounting */ }
  }
  const finalized = finalizeLive(db, claimed, { result, failureCode, reservation, now });
  if (!finalized) recoverExpiredMaterialLive(db, now());
  return finalized;
}
