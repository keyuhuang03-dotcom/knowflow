import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Node 22 provides node:sqlite. This project still uses Node 20 declarations.
type Row = Record<string, unknown>;
type SqlDb = {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...args: unknown[]): Row | undefined;
    all(...args: unknown[]): Row[];
    run(...args: unknown[]): { changes: number };
  };
  close(): void;
};
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => SqlDb;
};

const URL_BASE = "https://web.example.test";
const ENDPOINT = "/api/v1/ai-config";
const COOKIE = "knowflow_v1_session";
const MODEL = "通用大模型";
const PREVIEW = "****";
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

test("A04 candidate AI config API: auth, encryption, revision, idempotency and atomicity", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "knowflow-a04-test-"));
  const authPath = join(dir, "auth.sqlite");
  const configPath = join(dir, "w3-ai-config.sqlite");
  process.env.DATABASE_URL = "file:" + authPath.replaceAll("\\", "/");
  process.env.W2_AUTH_PROFILE = "integration";
  process.env.APP_ORIGIN = "https://web.example.test";
  process.env.W3_AI_CONFIG_MODE = "isolated-candidate";
  process.env.W3_AI_CONFIG_ISOLATED_STORE = configPath;
  process.env.W3_AI_CONFIG_KEK_VERSION = "v1";
  const testKek = randomBytes(32);
  process.env.W3_AI_CONFIG_TEST_KEK = testKek.toString("base64");
  // Synthetic baseline values prove the candidate never uses deployment keys.
  process.env.DEEPSEEK_API_KEY = "sk-platform-baseline-synthetic-unused";
  process.env.MISTAKE_AI_API_KEY = "sk-platform-baseline-synthetic-unused-2";

  const prismaModule = await import("../src/lib/prisma");
  const { prisma } = prismaModule;
  const route = await import("../src/app/api/v1/ai-config/route");
  const store = await import("../src/lib/w3-ai/config-store.mjs");
  const policy = await import("../src/lib/w3-ai/config-policy.mjs");
  const kek = Buffer.from(process.env.W3_AI_CONFIG_TEST_KEK, "base64");

  const makeUser = (sql: SqlDb, name: string) => {
    const userId = randomUUID();
    const accountId = randomUUID();
    sql.prepare('INSERT INTO "User" (id, name, examDate) VALUES (?, ?, CURRENT_TIMESTAMP)').run(userId, name);
    sql.prepare('INSERT INTO "Account" (id, userId, loginName, passwordHash) VALUES (?, ?, ?, ?)')
      .run(accountId, userId, "user-" + name, "synthetic-password-hash");
    const session = (channel: "bearer" | "cookie") => {
      const token = randomBytes(32).toString("base64url");
      const hash = createHash("sha256").update(channel + "\0" + token).digest("hex");
      sql.prepare('INSERT INTO "AccountSession" (id, accountId, tokenHash, expiresAt) VALUES (?, ?, ?, ?)')
        .run(randomUUID(), accountId, hash, new Date(Date.now() + 3_600_000).toISOString());
      return token;
    };
    return { userId, accountId, bearer: session("bearer"), cookie: session("cookie") };
  };

  try {
    const migrations = (await readdir(new URL("../prisma/migrations/", import.meta.url), { withFileTypes: true }))
      .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
    const fixture = new DatabaseSync(authPath);
    let A!: ReturnType<typeof makeUser>;
    let B!: ReturnType<typeof makeUser>;
    let C!: ReturnType<typeof makeUser>;
    try {
      for (const name of migrations) {
        fixture.exec(await readFile(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8"));
      }
      A = makeUser(fixture, "A");
      B = makeUser(fixture, "B");
      C = makeUser(fixture, "C");
    } finally {
      fixture.close();
    }

    const req = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
      new Request(URL_BASE + path, {
        method,
        headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      });
    const bearer = (token: string) => ({ Authorization: "Bearer " + token });
    const putHeaders = (token: string, userId: string, idem: string | null, extra: Record<string, string> = {}) => ({
      ...bearer(token), "X-Expected-User-Id": userId,
      ...(idem === null ? {} : { "Idempotency-Key": idem }), ...extra,
    });
    const put = (token: string, userId: string, idem: string | null, body: unknown, extra: Record<string, string> = {}) =>
      route.PUT(req("PUT", ENDPOINT, putHeaders(token, userId, idem, extra), body));
    const get = (token: string, id?: string, extra: Record<string, string> = {}) =>
      route.GET(req("GET", ENDPOINT, { ...bearer(token), ...(id ? { "X-Expected-User-Id": id } : {}), ...extra }));
    const cookieGet = (token: string) => route.GET(req("GET", ENDPOINT, { Cookie: COOKIE + "=" + token }));
    const expectError = async (response: Response, status: number, code: string) => {
      assert.equal(response.status, status);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      if (status === 401) assert.equal(response.headers.get("www-authenticate"), "Bearer");
      const body = await response.json();
      assert.equal(body.error.code, code);
      assert.equal(typeof body.error.message, "string");
      assert.ok(body.error.message.length > 0);
      assert.match(body.error.requestId, UUID);
      assert.deepEqual(Object.keys(body), ["error"]);
      return body;
    };
    const expectProjection = async (response: Response, expected: Record<string, unknown>) => {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const body = await response.json();
      assert.deepEqual(body.data, expected);
      assert.deepEqual(Object.keys(body), ["data"]);
      return body.data;
    };
    const inspect = <T>(fn: (db: SqlDb) => T): T => {
      const db = new DatabaseSync(configPath);
      try { return fn(db); } finally { db.close(); }
    };
    const activeKeyRecord = (userId: string) => inspect(db => {
      const account = db.prepare('SELECT activeKeyId FROM "AiConfigAccount" WHERE userId = ?').get(userId);
      if (!account?.activeKeyId) return null;
      return db.prepare('SELECT * FROM "AiConfigKey" WHERE userId = ? AND id = ?')
        .get(userId, String(account.activeKeyId)) ?? null;
    });
    const keyRows = (userId: string) => inspect(db =>
      db.prepare('SELECT * FROM "AiConfigKey" WHERE userId = ? ORDER BY version').all(userId));
    const auditRows = (userId: string) => inspect(db =>
      db.prepare('SELECT * FROM "AiConfigAudit" WHERE userId = ? ORDER BY id').all(userId));
    const loadKey = (userId: string, keyId: string) => {
      const db = store.openAiConfigStore();
      try { return store.getKeyRecord(db, userId, keyId); } finally { db.close(); }
    };
    const assertNoPlaintext = async (secret: string, label: string) => {
      const raw = await readFile(configPath);
      assert.equal(raw.includes(Buffer.from(secret, "utf8")), false, label + " leaked into store file");
      const serialized = inspect(db => JSON.stringify([
        db.prepare('SELECT * FROM "AiConfigAccount"').all(),
        db.prepare('SELECT * FROM "AiConfigKey"').all(),
        db.prepare('SELECT * FROM "AiConfigIdempotency"').all(),
        db.prepare('SELECT * FROM "AiConfigAudit"').all(),
      ]));
      assert.equal(serialized.includes(secret), false, label + " leaked into store rows");
    };

    const key1 = "sk-test-a04-key-1-" + randomBytes(8).toString("hex");
    const key2 = "sk-test-a04-key-2-" + randomBytes(8).toString("hex");
    const idem1 = randomUUID();
    let aRevision = 0;

    await t.test("authentication, cookie/bearer parity, ownership and cross-account isolation", async () => {
      await expectError(await route.GET(req("GET", ENDPOINT)), 401, "SESSION_INVALID");
      await expectError(await get("not-a-session-token-" + "x".repeat(30)), 401, "SESSION_INVALID");
      await expectError(await route.GET(req("GET", ENDPOINT, { ...bearer(A.bearer), Cookie: COOKIE + "=" + A.cookie })), 401, "SESSION_INVALID");

      await expectProjection(await get(A.bearer), { configured: false, revision: 0, model: null, keyPreview: null });
      await expectProjection(await cookieGet(A.cookie), { configured: false, revision: 0, model: null, keyPreview: null });
      await expectProjection(await get(B.bearer), { configured: false, revision: 0, model: null, keyPreview: null });
      await expectError(await route.GET(req("GET", ENDPOINT + "?userId=" + B.userId, bearer(A.bearer))), 400, "INVALID_REQUEST");
      await expectError(await route.GET(req("GET", ENDPOINT + "?ownerId=" + A.userId, bearer(B.bearer))), 400, "INVALID_REQUEST");
      await expectError(await route.GET(req("GET", ENDPOINT + "?accountId=" + A.accountId, bearer(A.bearer))), 400, "INVALID_REQUEST");

      // PUT without the expected owner header, or with someone else's id.
      await expectError(await route.PUT(req("PUT", ENDPOINT,
        { ...bearer(A.bearer), "Idempotency-Key": randomUUID() }, { revision: 0, apiKey: key1 })), 401, "SESSION_INVALID");
      await expectError(await put(A.bearer, B.userId, randomUUID(), { revision: 0, apiKey: key1 }), 401, "SESSION_INVALID");
      // Cookie writes need the configured https origin.
      await expectError(await route.PUT(req("PUT", ENDPOINT,
        { Cookie: COOKIE + "=" + A.cookie, "X-Expected-User-Id": A.userId, "Idempotency-Key": randomUUID() },
        { revision: 0, apiKey: key1 })), 403, "ORIGIN_NOT_ALLOWED");
      await expectError(await route.PUT(req("PUT", ENDPOINT,
        { ...bearer(A.bearer), Cookie: COOKIE + "=" + A.cookie, "X-Expected-User-Id": A.userId, "Idempotency-Key": randomUUID() },
        { revision: 0, apiKey: key1 })), 401, "SESSION_INVALID");
      // Ownership query parameters are rejected before any write.
      await expectError(await route.PUT(req("PUT", ENDPOINT + "?userId=" + B.userId,
        putHeaders(A.bearer, A.userId, randomUUID()), { revision: 0, apiKey: key1 })), 400, "INVALID_REQUEST");
      // Unconfigured clear is rejected without moving the revision.
      await expectError(await put(A.bearer, A.userId, randomUUID(), { revision: 0, clearApiKey: true }), 400, "INVALID_REQUEST");
      await expectError(await put(A.bearer, A.userId, randomUUID(), { revision: 0, clearApiKey: false }), 400, "INVALID_REQUEST");
    });

    await t.test("validation, model semantics, fixed mask and idempotent replay", async () => {
      await expectError(await put(A.bearer, A.userId, null, { revision: 0, apiKey: key1 }), 400, "INVALID_REQUEST");
      await expectError(await put(A.bearer, A.userId, "not-a-uuid", { revision: 0, apiKey: key1 }), 400, "INVALID_REQUEST");
      await expectError(await route.PUT(req("PUT", ENDPOINT, { ...putHeaders(A.bearer, A.userId, randomUUID()), "Content-Type": "text/plain" }, JSON.stringify({ revision: 0, apiKey: key1 }))), 415, "UNSUPPORTED_MEDIA_TYPE");
      await expectError(await route.PUT(req("PUT", ENDPOINT, putHeaders(A.bearer, A.userId, randomUUID()), "{")), 400, "INVALID_REQUEST");
      for (const invalidBody of [
        { apiKey: key1 }, { revision: "0", apiKey: key1 }, { revision: -1, apiKey: key1 },
        { revision: 0, apiKey: "" }, { revision: 0, apiKey: "   " }, { revision: 0, apiKey: key1, model: "custom" },
        { revision: 0, apiKey: key1, clearApiKey: true }, { revision: 0, apiKey: "sk-has\nnewline" },
        { revision: 0, apiKey: 123 }, { revision: 0 }, { revision: 0, clearApiKey: false },
      ]) {
        await expectError(await put(A.bearer, A.userId, randomUUID(), invalidBody), 400, "INVALID_REQUEST");
      }
      const hugeBody = JSON.stringify({ revision: 0, apiKey: "k".repeat(20_000) });
      await expectError(await route.PUT(req("PUT", ENDPOINT, putHeaders(A.bearer, A.userId, randomUUID()), hugeBody)), 413, "REQUEST_TOO_LARGE");
      const rejected = await route.POST();
      await expectError(rejected, 405, "METHOD_NOT_ALLOWED");
      assert.equal(rejected.headers.get("allow"), "GET, PUT");

      const created = await expectProjection(await route.PUT(req("PUT", ENDPOINT, {
        Cookie: COOKIE + "=" + A.cookie, "X-Expected-User-Id": A.userId,
        "Idempotency-Key": idem1, Origin: "https://web.example.test",
      }, { revision: 0, apiKey: key1 })),
      { configured: true, revision: 1, model: MODEL, keyPreview: PREVIEW });
      assert.equal(created.model, MODEL);
      aRevision = 1;
      await expectProjection(await get(A.bearer), { configured: true, revision: 1, model: MODEL, keyPreview: PREVIEW });
      await expectProjection(await cookieGet(A.cookie), { configured: true, revision: 1, model: MODEL, keyPreview: PREVIEW });
      // Other account still sees its own empty projection.
      await expectProjection(await get(B.bearer), { configured: false, revision: 0, model: null, keyPreview: null });

      // Replay of the same key and body: original revision, marked as replay.
      const replay = await put(A.bearer, A.userId, idem1, { revision: 0, apiKey: key1 });
      assert.equal(replay.headers.get("idempotency-replayed"), "true");
      await expectProjection(replay, { configured: true, revision: 1, model: MODEL, keyPreview: PREVIEW });
      // Same key, different content: conflict without changing state.
      await expectError(await put(A.bearer, A.userId, idem1, { revision: 0, apiKey: key2 }), 409, "IDEMPOTENCY_CONFLICT");
      await expectError(await put(A.bearer, A.userId, idem1, { revision: 1, clearApiKey: true }), 409, "IDEMPOTENCY_CONFLICT");
      // Stale base revision is rejected and never overwrites a newer state.
      await expectError(await put(A.bearer, A.userId, randomUUID(), { revision: 0, apiKey: key2 }), 409, "REVISION_CONFLICT");
      await expectProjection(await get(A.bearer), { configured: true, revision: 1, model: MODEL, keyPreview: PREVIEW });
      const audits = auditRows(A.userId);
      assert.ok(audits.some(row => row.resultCode === "OK" && row.replayed === 0));
      assert.ok(audits.some(row => row.resultCode === "OK" && row.replayed === 1));
      assert.ok(audits.some(row => row.resultCode === "IDEMPOTENCY_CONFLICT"));
      assert.ok(audits.some(row => row.resultCode === "REVISION_CONFLICT"));
      assert.equal(JSON.stringify(audits).includes(key1), false);
      assert.equal(JSON.stringify(audits).includes(key2), false);
      for (const row of audits) assert.doesNotMatch(String(row.fields), /sk-test/);
    });

    await t.test("at-rest encryption, AAD binding, key rotation and snapshot resolution", async () => {
      const created = await expectProjection(await put(A.bearer, A.userId, randomUUID(), { revision: 1, apiKey: key2 }),
        { configured: true, revision: 2, model: MODEL, keyPreview: PREVIEW });
      aRevision = created.revision;
      const rows = keyRows(A.userId);
      assert.equal(rows.length, 2);
      assert.equal(rows[0].status, "SUPERSEDED");
      assert.ok(rows[0].retireAfter && Date.parse(String(rows[0].retireAfter)) > Date.now());
      assert.equal(rows[1].status, "ACTIVE");
      assert.equal(rows[1].algorithm, "AES-256-GCM");
      assert.equal(rows[1].kekVersion, "v1");
      assert.equal(rows[1].purpose, "ai-provider");
      assert.ok(rows[1].keyCiphertext && rows[1].wrappedDek);
      assert.notEqual(Buffer.from(rows[1].keyCiphertext as Uint8Array).toString("utf8"), key2);
      assert.equal(store.decryptKeyRecord(rows[1], kek), key2);
      assert.throws(() => store.decryptKeyRecord(rows[1], Buffer.alloc(32, 7)), /KEY_UNAVAILABLE/);
      assert.throws(() => store.decryptKeyRecord({ ...rows[1], userId: B.userId }, kek), /KEY_UNAVAILABLE/);
      assert.throws(() => store.decryptKeyRecord({ ...rows[1], version: 99 }, kek), /KEY_UNAVAILABLE/);
      await assertNoPlaintext(key1, "key1");
      await assertNoPlaintext(key2, "key2");
      // Response body is only the public projection, never key material or ciphertext.
      const raw = await get(A.bearer);
      const text = await raw.text();
      for (const forbidden of [key1, key2, "ciphertext", "wrappedDek", "keyTag", "kekVersion", "sk-test"]) {
        assert.equal(text.includes(forbidden), false);
      }

      const publicV1 = { configured: true, revision: 1, model: MODEL, keyPreview: PREVIEW };
      const snapshot1 = policy.buildTaskConfigSnapshot({
        publicConfig: publicV1,
        keyRef: { keyId: String(rows[0].id), keyVersion: Number(rows[0].version) },
        serviceId: "deepseek-chat",
        now: new Date("2026-12-18T00:00:00.000Z"),
      });
      assert.deepEqual(Object.keys(snapshot1).sort(),
        ["accountConfigRevision", "capturedAt", "configSource", "keyRef", "model", "serviceId"]);
      const snapshotText = JSON.stringify(snapshot1);
      for (const forbidden of [key1, key2, "ciphertext", "wrappedDek", "keyCiphertext"]) {
        assert.equal(snapshotText.includes(forbidden), false);
      }
      // The old key is still usable by its immutable snapshot during overlap.
      const resolvedOld = policy.resolveTaskKey({
        snapshot: snapshot1, userId: A.userId, loadKey, kek, now: new Date(),
      });
      assert.equal(resolvedOld.ok, true);
      assert.equal(resolvedOld.apiKey, key1);
      assert.equal(resolvedOld.model, MODEL);
      // After the retention window neither the snapshot nor a new task can use it.
      const resolvedExpired = policy.resolveTaskKey({
        snapshot: snapshot1, userId: A.userId, loadKey, kek, now: new Date(Date.now() + 25 * 3600_000),
      });
      assert.equal(resolvedExpired.ok, false);
      assert.equal(resolvedExpired.code, "KEY_EXPIRED");
      const snapshot2 = policy.buildTaskConfigSnapshot({
        publicConfig: { ...publicV1, revision: 2 },
        keyRef: { keyId: String(rows[1].id), keyVersion: Number(rows[1].version) },
        serviceId: "deepseek-chat",
      });
      const resolvedNew = policy.resolveTaskKey({ snapshot: snapshot2, userId: A.userId, loadKey, kek });
      assert.equal(resolvedNew.ok, true);
      assert.equal(resolvedNew.apiKey, key2);
      // A snapshot can never be decrypted through a different account.
      assert.equal(policy.resolveTaskKey({ snapshot: snapshot2, userId: B.userId, loadKey, kek }).ok, false);
      // Sweep retires and wipes the superseded material after its window.
      const sweepDb = store.openAiConfigStore();
      try {
        store.sweepAiConfigStore(sweepDb, { userId: A.userId, now: new Date(Date.now() + 25 * 3600_000) });
      } finally { sweepDb.close(); }
      const retired = keyRows(A.userId)[0];
      assert.equal(retired.status, "RETIRED");
      assert.equal(retired.keyCiphertext, null);
      assert.equal(retired.wrappedDek, null);
      const resolvedRetired = policy.resolveTaskKey({ snapshot: snapshot1, userId: A.userId, loadKey, kek });
      assert.equal(resolvedRetired.ok, false);
      assert.equal(resolvedRetired.code, "KEY_REVOKED");
      // @ts-expect-error deliberately verifies CONFIG_NOT_READY before keyRef validation
      assert.throws(() => policy.buildTaskConfigSnapshot({ publicConfig: { configured: false, revision: 2 } }), /CONFIG_NOT_READY/);
    });

    await t.test("clear semantics never fall back to platform baseline and keep revision monotonic", async () => {
      const cleared = await expectProjection(await put(A.bearer, A.userId, randomUUID(), { revision: aRevision, clearApiKey: true }),
        { configured: false, revision: aRevision + 1, model: null, keyPreview: null });
      aRevision = cleared.revision;
      assert.equal(cleared.model, null);
      await expectProjection(await get(A.bearer), { configured: false, revision: aRevision, model: null, keyPreview: null });
      const rows = keyRows(A.userId);
      assert.ok(rows.every(row => row.status === "REVOKED" || row.status === "RETIRED"));
      assert.ok(rows.some(row => row.status === "REVOKED"));
      assert.ok(rows.every(row => row.keyCiphertext === null && row.wrappedDek === null && row.dekTag === null));
      assert.equal(activeKeyRecord(A.userId), null);
      await expectError(await put(A.bearer, A.userId, randomUUID(), { revision: aRevision, clearApiKey: true }), 400, "INVALID_REQUEST");
      await expectError(await put(A.bearer, A.userId, randomUUID(), { revision: aRevision - 1, apiKey: key1 }), 409, "REVISION_CONFLICT");
      // Baseline fallback is forbidden; clearing yields no effective source.
      assert.equal(policy.resolveEffectiveSource({ accountConfigured: false }), "none");
      assert.equal(policy.BASELINE_FALLBACK.mode, "forbidden");
      const baselineSnapshot = Object.freeze({ configSource: "baseline", model: MODEL, serviceId: "deepseek-chat" });
      const baselineResolved = policy.resolveTaskKey({ snapshot: baselineSnapshot, userId: A.userId, loadKey, kek });
      assert.equal(baselineResolved.ok, false);
      assert.equal(baselineResolved.code, "BASELINE_DISABLED");
      assert.equal(process.env.DEEPSEEK_API_KEY, "sk-platform-baseline-synthetic-unused");
      // Revision continues monotonically after clear; key version does not reset.
      const setAgain = await expectProjection(await put(A.bearer, A.userId, randomUUID(), { revision: aRevision, apiKey: key1 }),
        { configured: true, revision: aRevision + 1, model: MODEL, keyPreview: PREVIEW });
      aRevision = setAgain.revision;
      const rowsAfter = keyRows(A.userId);
      assert.equal(Number(rowsAfter[rowsAfter.length - 1].version), 3);
      assert.equal(rowsAfter[rowsAfter.length - 1].status, "ACTIVE");
    });

    await t.test("cross-account idempotency scope and stale idempotency expiration", async () => {
      const createdB = await expectProjection(await put(B.bearer, B.userId, idem1, { revision: 0, apiKey: "sk-test-b-" + randomBytes(6).toString("hex") }),
        { configured: true, revision: 1, model: MODEL, keyPreview: PREVIEW });
      assert.equal(createdB.revision, 1);
      const viewA = await get(A.bearer);
      assert.equal((await viewA.json()).data.revision, aRevision);
      // Same key for A is still A's own old record; B never changed it.
      await expectProjection(await get(B.bearer), { configured: true, revision: 1, model: MODEL, keyPreview: PREVIEW });
      // An expired idempotency record is treated as a new request: the same body
      // is re-evaluated against the now-current revision and rejected as stale.
      const expKey = "sk-test-a-expire-" + randomBytes(8).toString("hex");
      const expIdem = randomUUID();
      const expRevision = aRevision;
      await expectProjection(await put(A.bearer, A.userId, expIdem, { revision: expRevision, apiKey: expKey }),
        { configured: true, revision: expRevision + 1, model: MODEL, keyPreview: PREVIEW });
      aRevision = expRevision + 1;
      inspect(db => {
        db.prepare('UPDATE "AiConfigIdempotency" SET expiresAt = ? WHERE userId = ? AND idemKey = ?')
          .run(new Date(Date.now() - 1000).toISOString(), A.userId, expIdem);
      });
      await expectError(await put(A.bearer, A.userId, expIdem, { revision: expRevision, apiKey: expKey }), 409, "REVISION_CONFLICT");
      // Client-side stale-response protection: older or unexpected revisions never overwrite.
      const current = { configured: true, revision: 5, model: MODEL, keyPreview: PREVIEW };
      assert.equal(store.shouldApplyConfigResponse({ currentRevision: 5, responseRevision: 4 }), false);
      assert.equal(store.shouldApplyConfigResponse({ currentRevision: 5, responseRevision: 5 }), true);
      assert.equal(store.shouldApplyConfigResponse({ currentRevision: 5, responseRevision: 6, expectedRevision: 6 }), true);
      assert.equal(store.shouldApplyConfigResponse({ currentRevision: 5, responseRevision: 4, expectedRevision: 4 }), false);
      assert.equal(store.applyConfigProjection(current, { configured: false, revision: 4, model: null, keyPreview: null }), current);
      assert.equal(store.applyConfigProjection(current, { configured: false, revision: 6, model: MODEL, keyPreview: PREVIEW }), current);
    });

    await t.test("failure atomicity with injected faults at every write stage", async () => {
      const keyC1 = "sk-test-c-1-" + randomBytes(8).toString("hex");
      const keyC2 = "sk-test-c-2-" + randomBytes(8).toString("hex");
      await expectProjection(await put(C.bearer, C.userId, randomUUID(), { revision: 0, apiKey: keyC1 }),
        { configured: true, revision: 1, model: MODEL, keyPreview: PREVIEW });
      const baseKey = activeKeyRecord(C.userId);
      assert.ok(baseKey);
      assert.equal(store.decryptKeyRecord(baseKey, kek), keyC1);
      const hooksToFail = ["beforeKeyWrite", "afterKeyWrite", "beforeConfigWrite", "beforeAuditWrite", "beforeIdempotencyWrite", "beforeCommit"];
      for (const hook of hooksToFail) {
        const idem = randomUUID();
        const db = store.openAiConfigStore();
        let result: { ok: boolean; status?: number; code?: string };
        try {
          result = store.putAiConfig(db, {
            userId: C.userId, channel: "bearer", idempotencyKey: idem,
            input: { revision: 1, apiKey: "sk-test-fail-" + hook + "-" + randomBytes(4).toString("hex") },
            hooks: { [hook]: () => { throw new Error("injected fault: " + hook); } },
          });
        } finally { db.close(); }
        assert.equal(result.ok, false, hook);
        assert.equal(result.status, 500, hook);
        assert.equal(result.code, "INTERNAL_ERROR", hook);
        await expectProjection(await get(C.bearer), { configured: true, revision: 1, model: MODEL, keyPreview: PREVIEW });
        const active = activeKeyRecord(C.userId);
        assert.equal(active?.id, baseKey.id, hook);
        assert.equal(active?.version, baseKey.version, hook);
        assert.equal(store.decryptKeyRecord(active!, kek), keyC1, hook);
        assert.equal(keyRows(C.userId).length, 1, hook);
        const idemRows = inspect(d => d.prepare('SELECT count(*) AS n FROM "AiConfigIdempotency" WHERE userId = ? AND idemKey = ?').get(C.userId, idem));
        assert.equal(Number(idemRows?.n), 0, hook);
        const auditList = auditRows(C.userId);
        const latestAudit = auditList[auditList.length - 1];
        assert.equal(latestAudit?.resultCode, "INTERNAL_ERROR", hook);
        assert.equal(latestAudit?.revisionBefore, 1, hook);
        assert.equal(latestAudit?.revisionAfter, 1, hook);
      }
      // Cleanup failure occurs after commit: the write is complete and retryable.
      const cleanupIdem = randomUUID();
      const cleanupDb = store.openAiConfigStore();
      let cleanupResult: { ok: boolean; status?: number; data?: { revision: number } };
      try {
        cleanupResult = store.putAiConfig(cleanupDb, {
          userId: C.userId, channel: "bearer", idempotencyKey: cleanupIdem,
          input: { revision: 1, apiKey: keyC2 },
          hooks: { cleanup: () => { throw new Error("injected cleanup failure"); } },
        });
      } finally { cleanupDb.close(); }
      assert.equal(cleanupResult.ok, true);
      assert.equal(cleanupResult.status, 200);
      assert.equal(cleanupResult.data?.revision, 2);
      await expectProjection(await get(C.bearer), { configured: true, revision: 2, model: MODEL, keyPreview: PREVIEW });
      assert.equal(store.decryptKeyRecord(activeKeyRecord(C.userId)!, kek), keyC2);
      // A clear that fails after key revocation and account update must roll back both.
      const failedClearIdem = randomUUID();
      const failedClearDb = store.openAiConfigStore();
      let failedClearResult: { ok: boolean; status?: number; code?: string };
      try {
        failedClearResult = store.putAiConfig(failedClearDb, {
          userId: C.userId, channel: "bearer", idempotencyKey: failedClearIdem,
          input: { revision: 2, clearApiKey: true },
          hooks: { beforeAuditWrite: () => { throw new Error("injected clear fault"); } },
        });
      } finally { failedClearDb.close(); }
      assert.equal(failedClearResult.ok, false);
      assert.equal(failedClearResult.status, 500);
      assert.equal(failedClearResult.code, "INTERNAL_ERROR");
      await expectProjection(await get(C.bearer), { configured: true, revision: 2, model: MODEL, keyPreview: PREVIEW });
      assert.equal(store.decryptKeyRecord(activeKeyRecord(C.userId)!, kek), keyC2);
      const failedClearRows = inspect(d => d.prepare('SELECT count(*) AS n FROM "AiConfigIdempotency" WHERE userId = ? AND idemKey = ?').get(C.userId, failedClearIdem));
      assert.equal(Number(failedClearRows?.n), 0);
      // The failed cleanup can be retried later without touching the revision.
      const retryDb = store.openAiConfigStore();
      try {
        store.sweepAiConfigStore(retryDb, { userId: C.userId, now: new Date(Date.now() + 25 * 3600_000) });
      } finally { retryDb.close(); }
      assert.equal(activeKeyRecord(C.userId)?.status, "ACTIVE");
      await expectProjection(await get(C.bearer), { configured: true, revision: 2, model: MODEL, keyPreview: PREVIEW });
    });

    await t.test("cost attribution and isolation guard", async () => {
      const snapshot = policy.buildTaskConfigSnapshot({
        publicConfig: { configured: true, revision: 4, model: MODEL, keyPreview: PREVIEW },
        keyRef: { keyId: "key-ref", keyVersion: 3 },
      });
      const accountCost = policy.attributeCost({ snapshot, userId: A.userId, usage: { inputTokens: 10 }, occurredAt: new Date("2026-12-18T00:00:00Z") });
      assert.equal(accountCost.userId, A.userId);
      assert.equal(accountCost.configSource, "account");
      assert.equal(accountCost.quotaBucket, "account:" + A.userId);
      assert.equal(accountCost.accountConfigRevision, 4);
      assert.deepEqual(accountCost.keyRef, { keyId: "key-ref", keyVersion: 3 });
      const baselineCost = policy.attributeCost({
        snapshot: { configSource: "baseline", model: MODEL, serviceId: "deepseek-chat" },
        userId: A.userId, usage: { inputTokens: 10 }, occurredAt: new Date("2026-12-18T00:00:00Z"),
      });
      assert.equal(baselineCost.userId, null);
      assert.equal(baselineCost.quotaBucket, "deployment-global");
      assert.equal(baselineCost.keyRef, null);
      assert.notEqual(baselineCost.quotaBucket, "account:" + A.userId);

      // Candidate store refuses to open outside the isolated mode or at a wrong path.
      const savedMode = process.env.W3_AI_CONFIG_MODE;
      delete process.env.W3_AI_CONFIG_MODE;
      assert.throws(() => store.openAiConfigStore(), /ISOLATED_AI_CONFIG_STORE_REQUIRED/);
      process.env.W3_AI_CONFIG_MODE = savedMode;
      assert.throws(() => store.openAiConfigStore({ filename: join(dir, "other.sqlite") }), /ISOLATED_AI_CONFIG_STORE_REQUIRED/);
      const savedDb = process.env.DATABASE_URL;
      process.env.DATABASE_URL = "file:" + configPath.replaceAll("\\", "/");
      try {
        assert.throws(() => store.openAiConfigStore({ filename: configPath }), /ISOLATED_AI_CONFIG_STORE_REQUIRED/);
      } finally { process.env.DATABASE_URL = savedDb; }
      // Clearing again/expired cleanup never revives a key or baseline.
      assert.equal(process.env.MISTAKE_AI_API_KEY, "sk-platform-baseline-synthetic-unused-2");
    });
  } finally {
    await prisma.$disconnect().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});
