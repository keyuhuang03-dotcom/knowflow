// A04 candidate policies for task snapshots, key lifecycle resolution, cost
// attribution and client-side stale-response handling. These are candidate
// rules that still require joint sign-off; they do not call any model.
import { decryptKeyRecord } from "./config-store.mjs";

export const CONFIG_SOURCES = Object.freeze({ ACCOUNT: "account", BASELINE: "baseline" });
export const BASELINE_FALLBACK = Object.freeze({ mode: "forbidden", reason: "current-round requirement: clearing a personal key never invokes the platform/environment baseline" });
export const KEY_PURPOSE = "ai-provider";

// Candidate resolution: only an account override is ever selected automatically.
// Clearing the personal key yields "none" and must NOT fall back to the
// deployment/environment baseline or to another account.
/**
 * @param {{ accountConfigured: boolean }} params
 * @returns {string}
 */
export function resolveEffectiveSource({ accountConfigured }) {
  return accountConfigured === true ? CONFIG_SOURCES.ACCOUNT : "none";
}

// Immutable task snapshot. Only references and versions are stored: no
// plaintext API key, no reversible ciphertext, no full configuration.
/**
 * @param {{ publicConfig: any, keyRef: any, serviceId?: string | null, now?: Date }} params
 * @returns {any}
 */
export function buildTaskConfigSnapshot({ publicConfig, keyRef, serviceId = null, now = new Date() }) {
  if (!publicConfig || publicConfig.configured !== true ||
      typeof publicConfig.model !== "string" || !publicConfig.model ||
      !Number.isSafeInteger(publicConfig.revision) || publicConfig.revision < 1) {
    throw new Error("CONFIG_NOT_READY");
  }
  if (!keyRef || typeof keyRef.keyId !== "string" || !keyRef.keyId ||
      !Number.isSafeInteger(keyRef.keyVersion) || keyRef.keyVersion < 1) {
    throw new Error("KEY_REF_INVALID");
  }
  return Object.freeze({
    configSource: CONFIG_SOURCES.ACCOUNT,
    accountConfigRevision: publicConfig.revision,
    model: publicConfig.model,
    serviceId: serviceId ?? null,
    keyRef: Object.freeze({ keyId: keyRef.keyId, keyVersion: keyRef.keyVersion }),
    capturedAt: now.toISOString(),
  });
}

// Resolve a snapshot against the protected key store. Retries keep their
// original snapshot and key reference; they never silently move to a newer
// configuration. Baseline is rejected in this candidate build because the
// current requirement forbids automatically invoking it after a personal key
// is cleared. Failures are generic and never expose key material or internals.
/**
 * @param {{ snapshot: any, userId: string, loadKey: Function, kek?: Buffer, now?: Date }} params
 * @returns {any}
 */
export function resolveTaskKey({ snapshot, userId, loadKey, kek, now = new Date() }) {
  if (!snapshot || typeof snapshot !== "object") return { ok: false, code: "NOT_CONFIGURED" };
  if (snapshot.configSource === CONFIG_SOURCES.BASELINE) return { ok: false, code: "BASELINE_DISABLED" };
  if (snapshot.configSource !== CONFIG_SOURCES.ACCOUNT) return { ok: false, code: "NOT_CONFIGURED" };
  const ref = snapshot.keyRef;
  if (!ref || typeof userId !== "string" || !userId || typeof loadKey !== "function") {
    return { ok: false, code: "KEY_UNAVAILABLE" };
  }
  let record;
  try { record = loadKey(userId, ref.keyId); } catch { return { ok: false, code: "KEY_UNAVAILABLE" }; }
  if (!record || record.userId !== userId || Number(record.version) !== ref.keyVersion) {
    return { ok: false, code: "KEY_UNAVAILABLE" };
  }
  if (record.status === "REVOKED" || record.status === "RETIRED") return { ok: false, code: "KEY_REVOKED" };
  if (record.status === "SUPERSEDED") {
    if (!record.retireAfter || Date.parse(record.retireAfter) <= now.getTime()) {
      return { ok: false, code: "KEY_EXPIRED" };
    }
  } else if (record.status !== "ACTIVE") {
    return { ok: false, code: "KEY_UNAVAILABLE" };
  }
  try {
    const apiKey = decryptKeyRecord(record, kek);
    return {
      ok: true, configSource: CONFIG_SOURCES.ACCOUNT, model: snapshot.model,
      keyRef: Object.freeze({ keyId: ref.keyId, keyVersion: ref.keyVersion }), apiKey,
    };
  } catch {
    return { ok: false, code: "KEY_UNAVAILABLE" };
  }
}

// Candidate cost attribution. Account-configured calls are charged only to the
// owning account. A deployment-baseline call belongs to the deployment-global
// bucket and never silently debits any account. Whether baseline is allowed at
// all remains a product/finance decision pending sign-off.
/**
 * @param {{ snapshot: any, userId?: string | null, usage?: any, occurredAt?: Date }} params
 * @returns {any}
 */
export function attributeCost({ snapshot, userId, usage, occurredAt = new Date() }) {
  if (!snapshot || typeof snapshot !== "object") throw new Error("SNAPSHOT_REQUIRED");
  const occurredAtIso = occurredAt.toISOString();
  if (snapshot.configSource === CONFIG_SOURCES.ACCOUNT) {
    if (typeof userId !== "string" || !userId) throw new Error("ACCOUNT_REQUIRED");
    return {
      userId,
      configSource: CONFIG_SOURCES.ACCOUNT,
      accountConfigRevision: snapshot.accountConfigRevision,
      keyRef: snapshot.keyRef,
      model: snapshot.model ?? null,
      serviceId: snapshot.serviceId ?? null,
      quotaBucket: "account:" + userId,
      usage: usage ?? null,
      occurredAt: occurredAtIso,
    };
  }
  if (snapshot.configSource === CONFIG_SOURCES.BASELINE) {
    return {
      userId: null,
      configSource: CONFIG_SOURCES.BASELINE,
      accountConfigRevision: null,
      keyRef: null,
      model: snapshot.model ?? null,
      serviceId: snapshot.serviceId ?? null,
      quotaBucket: "deployment-global",
      usage: usage ?? null,
      occurredAt: occurredAtIso,
    };
  }
  throw new Error("CONFIG_SOURCE_INVALID");
}
