// A04 candidate: isolated AI provider configuration store.
// This is NOT a production database migration. It opens a dedicated SQLite
// file that is only available in an explicitly isolated candidate mode.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const MODEL_LABEL = "通用大模型";
export const KEY_PREVIEW = "****";
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const KEY_RETENTION_MS = 24 * 60 * 60 * 1000;
export const CANDIDATE_MODE = "isolated-candidate";
const MAX_API_KEY_LENGTH = 4096;
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const KEK_VERSION = /^[A-Za-z0-9._-]{1,32}$/;

const schema = `
CREATE TABLE IF NOT EXISTS "AiConfigAccount" (
  "userId" TEXT NOT NULL PRIMARY KEY,
  "revision" INTEGER NOT NULL DEFAULT 0 CHECK ("revision" >= 0),
  "configured" INTEGER NOT NULL DEFAULT 0 CHECK ("configured" IN (0, 1)),
  "activeKeyId" TEXT,
  "updatedAt" TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS "AiConfigKey" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "version" INTEGER NOT NULL CHECK ("version" >= 1),
  "status" TEXT NOT NULL CHECK ("status" IN ('ACTIVE', 'SUPERSEDED', 'REVOKED', 'RETIRED')),
  "algorithm" TEXT NOT NULL DEFAULT 'AES-256-GCM',
  "kekVersion" TEXT NOT NULL,
  "purpose" TEXT NOT NULL DEFAULT 'ai-provider',
  "keyCiphertext" BLOB,
  "keyNonce" BLOB,
  "keyTag" BLOB,
  "wrappedDek" BLOB,
  "dekNonce" BLOB,
  "dekTag" BLOB,
  "createdAt" TEXT NOT NULL,
  "retiredAt" TEXT,
  "retireAfter" TEXT,
  UNIQUE ("userId", "version")
);
CREATE INDEX IF NOT EXISTS "AiConfigKey_user_status" ON "AiConfigKey" ("userId", "status");
CREATE TABLE IF NOT EXISTS "AiConfigIdempotency" (
  "userId" TEXT NOT NULL,
  "idemKey" TEXT NOT NULL,
  "method" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "digest" TEXT NOT NULL,
  "status" INTEGER NOT NULL,
  "response" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL,
  "expiresAt" TEXT NOT NULL,
  PRIMARY KEY ("userId", "idemKey")
);
CREATE TABLE IF NOT EXISTS "AiConfigAudit" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "at" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "channel" TEXT NOT NULL,
  "resultCode" TEXT NOT NULL,
  "revisionBefore" INTEGER NOT NULL,
  "revisionAfter" INTEGER NOT NULL,
  "fields" TEXT NOT NULL,
  "replayed" INTEGER NOT NULL DEFAULT 0
);
`;

function candidateMode() {
  return process.env.W3_AI_CONFIG_MODE === CANDIDATE_MODE;
}

/**
 * @param {{ filename?: string }} [options]
 * @returns {any}
 */
export function openAiConfigStore(options = {}) {
  const filename = options.filename ?? process.env.W3_AI_CONFIG_ISOLATED_STORE;
  if (!candidateMode() || !filename || !path.isAbsolute(filename) || path.basename(filename) !== "w3-ai-config.sqlite") {
    throw new Error("ISOLATED_AI_CONFIG_STORE_REQUIRED");
  }
  if (process.env.DATABASE_URL) {
    const database = path.resolve(/*turbopackIgnore: true*/ process.env.DATABASE_URL.replace(/^file:/, ""));
    if (path.resolve(/*turbopackIgnore: true*/ filename) === database) throw new Error("ISOLATED_AI_CONFIG_STORE_REQUIRED");
  }
  mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filename);
  db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec(schema);
  return db;
}

// Candidate only: synthetic KEK injected by an isolated test harness. A
// production KMS/secret-manager adapter is deliberately not implemented, so
// real account keys cannot be saved in this build.
/** @returns {Buffer} */
export function loadCandidateKek() {
  if (!candidateMode()) throw new Error("KEK_UNAVAILABLE");
  const raw = process.env.W3_AI_CONFIG_TEST_KEK;
  if (!raw) throw new Error("KEK_UNAVAILABLE");
  let key;
  try { key = Buffer.from(raw, "base64"); } catch { throw new Error("KEK_UNAVAILABLE"); }
  if (key.length !== 32 || key.toString("base64") !== raw) throw new Error("KEK_UNAVAILABLE");
  return key;
}

/** @returns {string} */
export function candidateKekVersion() {
  const value = process.env.W3_AI_CONFIG_KEK_VERSION ?? "v1";
  if (!KEK_VERSION.test(value)) throw new Error("KEK_UNAVAILABLE");
  return value;
}

function aadApiKey(userId, keyId, keyVersion) {
  return Buffer.from(`w3-ai-config:apikey:${userId}:${keyId}:v${keyVersion}:purpose:ai-provider`, "utf8");
}

function aadDek(userId, keyId, keyVersion, kekVersion) {
  return Buffer.from(`w3-ai-config:dek:${userId}:${keyId}:v${keyVersion}:kek:${kekVersion}`, "utf8");
}

function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  return null;
}

// AES-256-GCM envelope encryption: every API key has its own data key (DEK),
// and the DEK is wrapped by the key-encryption key (KEK).
/**
 * @param {{ apiKey: string, userId: string, keyId: string, keyVersion: number, kek: Buffer, kekVersion?: string }} params
 * @returns {{ algorithm: string, kekVersion: string, keyCiphertext: Buffer, keyNonce: Buffer, keyTag: Buffer, wrappedDek: Buffer, dekNonce: Buffer, dekTag: Buffer }}
 */
export function encryptApiKey({ apiKey, userId, keyId, keyVersion, kek, kekVersion = candidateKekVersion() }) {
  if (typeof apiKey !== "string" || !apiKey || !Buffer.isBuffer(kek) || kek.length !== 32) {
    throw new Error("ENCRYPTION_UNAVAILABLE");
  }
  const dek = randomBytes(32);
  const keyNonce = randomBytes(12);
  const dekNonce = randomBytes(12);
  try {
    const apiCipher = createCipheriv("aes-256-gcm", dek, keyNonce);
    apiCipher.setAAD(aadApiKey(userId, keyId, keyVersion));
    const keyCiphertext = Buffer.concat([apiCipher.update(apiKey, "utf8"), apiCipher.final()]);
    const keyTag = apiCipher.getAuthTag();
    const dekCipher = createCipheriv("aes-256-gcm", kek, dekNonce);
    dekCipher.setAAD(aadDek(userId, keyId, keyVersion, kekVersion));
    const wrappedDek = Buffer.concat([dekCipher.update(dek), dekCipher.final()]);
    const dekTag = dekCipher.getAuthTag();
    return {
      algorithm: "AES-256-GCM", kekVersion,
      keyCiphertext, keyNonce, keyTag,
      wrappedDek, dekNonce, dekTag,
    };
  } finally {
    dek.fill(0);
  }
}

/**
 * @param {any} record
 * @param {Buffer} kek
 * @returns {string}
 */
export function decryptKeyRecord(record, kek) {
  try {
    if (!record || record.algorithm !== "AES-256-GCM" || !Buffer.isBuffer(kek) || kek.length !== 32) {
      throw new Error("KEY_UNAVAILABLE");
    }
    const keyCiphertext = asBuffer(record.keyCiphertext);
    const keyNonce = asBuffer(record.keyNonce);
    const keyTag = asBuffer(record.keyTag);
    const wrappedDek = asBuffer(record.wrappedDek);
    const dekNonce = asBuffer(record.dekNonce);
    const dekTag = asBuffer(record.dekTag);
    if (!keyCiphertext || !keyNonce || !keyTag || !wrappedDek || !dekNonce || !dekTag) {
      throw new Error("KEY_UNAVAILABLE");
    }
    const keyVersion = Number(record.version);
    const dekDecipher = createDecipheriv("aes-256-gcm", kek, dekNonce);
    dekDecipher.setAAD(aadDek(record.userId, record.id, keyVersion, record.kekVersion));
    dekDecipher.setAuthTag(dekTag);
    const dek = Buffer.concat([dekDecipher.update(wrappedDek), dekDecipher.final()]);
    try {
      const apiDecipher = createDecipheriv("aes-256-gcm", dek, keyNonce);
      apiDecipher.setAAD(aadApiKey(record.userId, record.id, keyVersion));
      apiDecipher.setAuthTag(keyTag);
      return Buffer.concat([apiDecipher.update(keyCiphertext), apiDecipher.final()]).toString("utf8");
    } finally {
      dek.fill(0);
    }
  } catch {
    throw new Error("KEY_UNAVAILABLE");
  }
}

function publicView(row) {
  const configured = row?.configured === 1;
  const revision = Number.isSafeInteger(row?.revision) && row.revision >= 0 ? row.revision : 0;
  return {
    configured,
    revision,
    model: configured ? MODEL_LABEL : null,
    keyPreview: configured ? KEY_PREVIEW : null,
  };
}

/**
 * @param {any} db
 * @param {string} userId
 * @returns {{ configured: boolean, revision: number, model: string | null, keyPreview: string | null }}
 */
export function getAiConfigView(db, userId) {
  const row = db.prepare("SELECT revision, configured FROM AiConfigAccount WHERE userId = ?").get(userId);
  return publicView(row);
}

/**
 * @param {any} db
 * @param {string} userId
 * @param {string} keyId
 * @returns {any}
 */
export function getKeyRecord(db, userId, keyId) {
  return db.prepare("SELECT * FROM AiConfigKey WHERE userId = ? AND id = ?").get(userId, keyId) ?? null;
}

/**
 * @param {any} db
 * @param {string} userId
 * @returns {any[]}
 */
export function listAudit(db, userId) {
  return db.prepare("SELECT * FROM AiConfigAudit WHERE userId = ? ORDER BY id").all(userId);
}

function controlCharacterFree(value) {
  return !/[\u0000-\u001f\u007f]/.test(value);
}

// Contract C6: apiKey omitted = keep; empty/whitespace = invalid; clear is a
// separate explicit action (D5 candidate).
/**
 * @param {any} input
 * @returns {{ revision: number, apiKey: string | null, clearApiKey: boolean } | null}
 */
export function normalizePutInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const keys = Object.keys(input);
  const allowed = new Set(["revision", "apiKey", "clearApiKey"]);
  if (keys.some(key => !allowed.has(key))) return null;
  if (!Number.isSafeInteger(input.revision) || input.revision < 0) return null;
  if ("clearApiKey" in input && typeof input.clearApiKey !== "boolean") return null;
  if (!("apiKey" in input) && input.clearApiKey !== true) return null;
  if (input.clearApiKey === true && "apiKey" in input) return null;
  let apiKey = null;
  if ("apiKey" in input) {
    if (typeof input.apiKey !== "string" || !input.apiKey || input.apiKey.trim().length === 0) return null;
    if (input.apiKey.length > MAX_API_KEY_LENGTH || !controlCharacterFree(input.apiKey)) return null;
    apiKey = input.apiKey;
  }
  return { revision: input.revision, apiKey, clearApiKey: input.clearApiKey === true };
}

function requestDigest({ userId, method, path: requestPath, normalized }) {
  return createHash("sha256").update(JSON.stringify([
    "w3-ai-config:v1", method, requestPath, userId, normalized.revision,
    normalized.apiKey ?? null, normalized.clearApiKey,
  ])).digest("hex");
}

function insertAudit(db, entry) {
  db.prepare(`INSERT INTO "AiConfigAudit"
    (at, requestId, userId, action, channel, resultCode, revisionBefore, revisionAfter, fields, replayed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    entry.at, entry.requestId, entry.userId, entry.action, entry.channel, entry.resultCode,
    entry.revisionBefore, entry.revisionAfter, JSON.stringify(entry.fields), entry.replayed ? 1 : 0,
  );
}

function safeAudit(db, entry) {
  try { insertAudit(db, entry); return true; } catch { return false; }
}

// Cross-revision applicability helper for clients. A late PUT response or an
// idempotent replay carrying an older revision must never overwrite a newer
// local projection.
/**
 * @param {{ currentRevision: number, responseRevision: number, expectedRevision?: number | null }} params
 * @returns {boolean}
 */
export function shouldApplyConfigResponse({ currentRevision, responseRevision, expectedRevision = null }) {
  if (!Number.isSafeInteger(responseRevision) || responseRevision < 0) return false;
  if (!Number.isSafeInteger(currentRevision) || currentRevision < 0) return false;
  if (expectedRevision !== null) return responseRevision === expectedRevision && responseRevision > currentRevision;
  return responseRevision >= currentRevision;
}

/**
 * @param {any} current
 * @param {any} response
 * @param {{ expectedRevision?: number | null }} [options]
 * @returns {any}
 */
export function applyConfigProjection(current, response, options = {}) {
  if (!response || typeof response !== "object") return current;
  const valid = typeof response.configured === "boolean" &&
    (response.configured
      ? typeof response.model === "string" && response.model.length > 0 && response.keyPreview === KEY_PREVIEW
      : response.model === null && response.keyPreview === null);
  if (!valid || !shouldApplyConfigResponse({
    currentRevision: current?.revision ?? 0,
    responseRevision: response.revision,
    expectedRevision: options.expectedRevision ?? null,
  })) return current;
  return Object.freeze({
    configured: response.configured,
    revision: response.revision,
    model: response.model,
    keyPreview: response.keyPreview,
  });
}

/**
 * @param {any} db
 * @param {{ userId?: string, now?: Date, hooks?: { cleanup?: Function } }} [options]
 * @returns {{ idempotency: number, retired: number }}
 */
export function sweepAiConfigStore(db, { userId, now = new Date(), hooks = {} } = {}) {
  if (hooks.cleanup) hooks.cleanup();
  const nowIso = now.toISOString();
  const idempotency = db.prepare("DELETE FROM \"AiConfigIdempotency\" WHERE userId = ? AND expiresAt <= ?").run(userId, nowIso).changes;
  const retired = db.prepare(`UPDATE "AiConfigKey" SET status = 'RETIRED', retiredAt = ?,
      keyCiphertext = NULL, keyNonce = NULL, keyTag = NULL,
      wrappedDek = NULL, dekNonce = NULL, dekTag = NULL
    WHERE userId = ? AND status = 'SUPERSEDED' AND retireAfter IS NOT NULL AND retireAfter <= ?`).run(nowIso, userId, nowIso).changes;
  return { idempotency, retired };
}

// The write path is a single SQLite IMMEDIATE transaction: revision check,
// key version write, account update, audit row and idempotency row either all
// commit or all roll back. Post-commit cleanup is best-effort and never moves
// the committed revision. Failure injection hooks exist for isolated tests.
/**
 * @param {any} db
 * @param {{
 *   userId: string, channel?: string, idempotencyKey: string, input: any,
 *   method?: string, path?: string, requestId?: string, now?: Date,
 *   hooks?: Record<string, Function>, kek?: Buffer
 * }} params
 * @returns {{ ok: true, status: number, data: any, replayed: boolean } | { ok: false, status: number, code: string }}
 */
export function putAiConfig(db, params) {
  const {
    userId, channel = "cookie", idempotencyKey, input, method = "PUT",
    path: requestPath = "/api/v1/ai-config", requestId = randomUUID(), now = new Date(), hooks = {}, kek,
  } = params;
  if (typeof userId !== "string" || !userId || typeof idempotencyKey !== "string" || !UUID.test(idempotencyKey)) {
    return { ok: false, status: 400, code: "INVALID_REQUEST" };
  }
  const normalized = normalizePutInput(input);
  if (!normalized) return { ok: false, status: 400, code: "INVALID_REQUEST" };
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const digest = requestDigest({ userId, method, path: requestPath, normalized });
  const auditBase = { at: nowIso, requestId, userId, channel };

  let open = false;
  let beforeRevision = 0;
  const rollback = () => { if (open) { db.exec("ROLLBACK"); open = false; } };
  try {
    db.exec("BEGIN IMMEDIATE");
    open = true;
    const account = db.prepare("SELECT revision, configured, activeKeyId FROM AiConfigAccount WHERE userId = ?").get(userId) ?? null;
    const currentRevision = account ? Number(account.revision) : 0;
    beforeRevision = currentRevision;
    const currentConfigured = account?.configured === 1;
    const prior = db.prepare("SELECT * FROM AiConfigIdempotency WHERE userId = ? AND idemKey = ?").get(userId, idempotencyKey);

    if (prior && Date.parse(prior.expiresAt) > nowMs) {
      rollback();
      if (prior.method !== method || prior.path !== requestPath || prior.digest !== digest) {
        safeAudit(db, { ...auditBase, action: "PUT", resultCode: "IDEMPOTENCY_CONFLICT",
          revisionBefore: currentRevision, revisionAfter: currentRevision, fields: [], replayed: false });
        return { ok: false, status: 409, code: "IDEMPOTENCY_CONFLICT" };
      }
      safeAudit(db, { ...auditBase, action: prior.action, resultCode: "OK",
        revisionBefore: currentRevision, revisionAfter: currentRevision, fields: [], replayed: true });
      return { ok: true, status: Number(prior.status), data: JSON.parse(prior.response), replayed: true };
    }

    if (normalized.revision !== currentRevision) {
      rollback();
      safeAudit(db, { ...auditBase, action: normalized.clearApiKey ? "CLEAR" : "PUT",
        resultCode: "REVISION_CONFLICT", revisionBefore: currentRevision, revisionAfter: currentRevision,
        fields: [], replayed: false });
      return { ok: false, status: 409, code: "REVISION_CONFLICT" };
    }
    if (normalized.clearApiKey && !currentConfigured) {
      rollback();
      safeAudit(db, { ...auditBase, action: "CLEAR", resultCode: "INVALID_REQUEST",
        revisionBefore: currentRevision, revisionAfter: currentRevision, fields: [], replayed: false });
      return { ok: false, status: 400, code: "INVALID_REQUEST" };
    }

    const newRevision = currentRevision + 1;
    let action;
    let fields;
    if (!normalized.clearApiKey) {
      const keyKek = kek ?? loadCandidateKek();
      const kekVersion = candidateKekVersion();
      const versionRow = db.prepare("SELECT COALESCE(MAX(version), 0) AS version FROM AiConfigKey WHERE userId = ?").get(userId);
      const keyVersion = Number(versionRow.version) + 1;
      const keyId = randomUUID();
      const encrypted = encryptApiKey({
        apiKey: normalized.apiKey, userId, keyId, keyVersion, kek: keyKek, kekVersion,
      });

      // "beforeKeyWrite" represents a failure point in the protected key
      // store, before any account revision is advanced.
      if (hooks.beforeKeyWrite) hooks.beforeKeyWrite({ userId, keyId, keyVersion });
      if (account?.activeKeyId) {
        db.prepare(`UPDATE "AiConfigKey" SET status = 'SUPERSEDED', retiredAt = ?, retireAfter = ?
          WHERE id = ? AND userId = ? AND status = 'ACTIVE'`).run(
          nowIso, new Date(nowMs + KEY_RETENTION_MS).toISOString(), account.activeKeyId, userId);
      }
      db.prepare(`INSERT INTO "AiConfigKey"
        (id, userId, version, status, algorithm, kekVersion, purpose,
         keyCiphertext, keyNonce, keyTag, wrappedDek, dekNonce, dekTag, createdAt)
        VALUES (?, ?, ?, 'ACTIVE', 'AES-256-GCM', ?, 'ai-provider', ?, ?, ?, ?, ?, ?, ?)`).run(
        keyId, userId, keyVersion, encrypted.kekVersion,
        encrypted.keyCiphertext, encrypted.keyNonce, encrypted.keyTag,
        encrypted.wrappedDek, encrypted.dekNonce, encrypted.dekTag, nowIso,
      );
      if (hooks.afterKeyWrite) hooks.afterKeyWrite({ userId, keyId, keyVersion });

      if (hooks.beforeConfigWrite) hooks.beforeConfigWrite({ userId });
      if (account) {
        const changes = db.prepare(`UPDATE "AiConfigAccount"
          SET revision = ?, configured = 1, activeKeyId = ?, updatedAt = ?
          WHERE userId = ? AND revision = ?`).run(newRevision, keyId, nowIso, userId, currentRevision).changes;
        if (changes !== 1) throw new Error("REVISION_RACE");
      } else {
        db.prepare(`INSERT INTO "AiConfigAccount" (userId, revision, configured, activeKeyId, updatedAt)
          VALUES (?, ?, 1, ?, ?)`).run(userId, newRevision, keyId, nowIso);
      }
      action = currentConfigured ? "ROTATE" : "SET";
      fields = ["apiKey"];
    } else {
      if (hooks.beforeConfigWrite) hooks.beforeConfigWrite({ userId });
      db.prepare(`UPDATE "AiConfigKey" SET status = 'REVOKED', retiredAt = ?, retireAfter = NULL,
          keyCiphertext = NULL, keyNonce = NULL, keyTag = NULL,
          wrappedDek = NULL, dekNonce = NULL, dekTag = NULL
        WHERE userId = ? AND status IN ('ACTIVE', 'SUPERSEDED')`).run(nowIso, userId);
      const changes = db.prepare(`UPDATE "AiConfigAccount"
        SET revision = ?, configured = 0, activeKeyId = NULL, updatedAt = ?
        WHERE userId = ? AND revision = ?`).run(newRevision, nowIso, userId, currentRevision).changes;
      if (changes !== 1) throw new Error("REVISION_RACE");
      action = "CLEAR";
      fields = ["clearApiKey"];
    }

    const data = publicView({ configured: normalized.clearApiKey ? 0 : 1, revision: newRevision });
    if (hooks.beforeAuditWrite) hooks.beforeAuditWrite();
    insertAudit(db, { ...auditBase, action, resultCode: "OK", revisionBefore: currentRevision,
      revisionAfter: newRevision, fields, replayed: false });
    if (hooks.beforeIdempotencyWrite) hooks.beforeIdempotencyWrite();
    db.prepare(`INSERT INTO "AiConfigIdempotency"
      (userId, idemKey, method, path, action, digest, status, response, createdAt, expiresAt)
      VALUES (?, ?, ?, ?, ?, ?, 200, ?, ?, ?)
      ON CONFLICT(userId, idemKey) DO UPDATE SET
        method = excluded.method, path = excluded.path, action = excluded.action,
        digest = excluded.digest, status = excluded.status, response = excluded.response,
        createdAt = excluded.createdAt, expiresAt = excluded.expiresAt`).run(
      userId, idempotencyKey, method, requestPath, action, digest,
      JSON.stringify(data), nowIso, new Date(nowMs + IDEMPOTENCY_TTL_MS).toISOString(),
    );
    if (hooks.beforeCommit) hooks.beforeCommit();
    db.exec("COMMIT");
    open = false;
    try { sweepAiConfigStore(db, { userId, now, hooks: { cleanup: hooks.cleanup } }); } catch { /* best effort */ }
    return { ok: true, status: 200, data, replayed: false };
  } catch (error) {
    rollback();
    const kekFailure = error?.message === "KEK_UNAVAILABLE" || error?.message === "ENCRYPTION_UNAVAILABLE";
    const race = error?.message === "REVISION_RACE";
    // D7 candidate: waiting for the same account's serialized writer timed out.
    // Storage busy itself is never exposed as an internal error message.
    const busy = /database (table )?is locked|SQLITE_BUSY/i.test(String(error?.message ?? ""));
    const code = busy ? "IDEMPOTENCY_CONFLICT" : kekFailure ? "SERVICE_UNAVAILABLE" : race ? "REVISION_CONFLICT" : "INTERNAL_ERROR";
    const status = busy || race ? 409 : kekFailure ? 503 : 500;
    safeAudit(db, { ...auditBase, action: normalized.clearApiKey ? "CLEAR" : "PUT", resultCode: code,
      revisionBefore: beforeRevision, revisionAfter: beforeRevision, fields: [], replayed: false });
    return { ok: false, status, code };
  }
}
