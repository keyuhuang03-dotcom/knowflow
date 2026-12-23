import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void };
};

// The test asserts response shapes at runtime across a plain HTTP boundary.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic response fixture, not product code
type Json = Record<string, any>;
const PASSWORD = " Shared Material Fixture Pass 2026! ";
const WEB_ORIGIN = "https://web.example.test";
const traceFile = process.env.W5_SHARED_HTTP_TRACE;
const trace = (event: Record<string, unknown>) => {
  if (traceFile) appendFileSync(traceFile, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n");
};

test("W5 material HTTP candidate uses real W2 sessions, shared isolated SQLite and the accepted archive-replay worker", async t => {
  const dir = await mkdtemp(join(tmpdir(), "knowflow-w5-shared-http-"));
  const dbPath = join(dir, "authority.sqlite");
  process.env.DATABASE_URL = "file:" + dbPath.replaceAll("\\", "/");
  process.env.W2_AUTH_PROFILE = "integration";
  process.env.AUTH_TRUST_PROXY_IP = "true";
  process.env.APP_ORIGIN = WEB_ORIGIN;
  delete process.env.W4_KNOWLEDGE_ADMIN_IDS;
  delete process.env.W4_KNOWLEDGE_READONLY_IDS;
  const migrations = (await readdir(new URL("../prisma/migrations/", import.meta.url), { withFileTypes: true }))
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  const fixture = new DatabaseSync(dbPath);
  try {
    for (const name of migrations) fixture.exec(await readFile(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8"));
  } finally { fixture.close(); }

  const { prisma } = await import("../src/lib/prisma");
  const { POST: register } = await import("../src/app/api/v1/auth/register/route");
  const { createW2BearerAuthenticate } = await import("../src/lib/w5/shared-material-auth");
  const { createSharedMaterialRuntime } = await import("../../contracts/w5/shared-material-runtime.mjs");
  const { syntheticMaterialImage } = await import("../../contracts/w5/material-fixtures.mjs");
  const runtime = createSharedMaterialRuntime({ file: dbPath, authenticate: createW2BearerAuthenticate() });
  t.after(async () => {
    await runtime.close();
    await prisma.$disconnect();
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => runtime.server.listen(0, "127.0.0.1", resolve));
  const address = runtime.server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/api/v1/practice`;

  async function signup(username: string): Promise<{ token: string; id: string }> {
    const response = await register(new Request(WEB_ORIGIN + "/api/v1/auth/register", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: PASSWORD }),
    }));
    assert.equal(response.status, 201);
    const json = await response.json() as Json;
    return { token: json.data.accessToken as string, id: json.data.user.id as string };
  }
  async function call(method: string, path: string, auth?: { token: string; id: string }, options: { key?: string; body?: unknown; expected?: string } = {}) {
    const headers: Record<string, string> = {};
    if (auth) headers.authorization = `Bearer ${auth.token}`;
    if (options.expected !== undefined) headers["x-expected-user-id"] = options.expected;
    if (options.key) headers["Idempotency-Key"] = options.key;
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(base + path, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
    const json = await response.json() as Json;
    trace({ kind: "http", method, path: path.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, ":uuid"), status: response.status,
      auth: !auth ? "none" : auth === owner ? "owner" : auth === other ? "other" : "invalid", idempotencyKey: Boolean(options.key), expectedOwner: options.expected !== undefined });
    return { status: response.status, json };
  }

  const owner = await signup("sharedmaterialowner");
  const other = await signup("sharedmaterialother");
  const bytes = syntheticMaterialImage("ready");
  const upload = { fileName: bytes.fileName, mimeType: bytes.mimeType, contentBase64: bytes.contentBase64 };

  // Missing/invalid W2 credentials never reach the material service.
  assert.equal((await call("POST", "/material-images", undefined, { key: randomUUID(), body: upload })).status, 401);
  assert.equal((await call("POST", "/material-images", { token: "invalid", id: owner.id }, { key: randomUUID(), body: upload })).status, 401);
  // Writes require both a valid session and its owner binding.
  assert.equal((await call("POST", "/material-images", owner, { key: randomUUID(), body: upload })).status, 401);
  assert.equal((await call("POST", "/material-images", owner, { key: randomUUID(), body: upload, expected: other.id })).status, 401);

  const uploadKey = randomUUID();
  const image = await call("POST", "/material-images", owner, { key: uploadKey, body: upload, expected: owner.id });
  assert.equal(image.status, 201);
  assert.equal(image.json.data.sha256, bytes.sha256);
  assert.deepEqual((await call("POST", "/material-images", owner, { key: uploadKey, body: upload, expected: owner.id })).json, image.json);
  assert.equal((await call("GET", `/material-images/${image.json.data.id}/content`, other)).status, 404);
  const content = await fetch(`${base}/material-images/${image.json.data.id}/content`, { headers: { authorization: `Bearer ${owner.token}` } });
  assert.equal(content.status, 200);
  trace({ kind: "http-binary", method: "GET", path: "/material-images/:uuid/content", status: content.status, auth: "owner", bytesMatchExpectedLength: bytes.bytes.length });
  assert.deepEqual(Buffer.from(await content.arrayBuffer()), bytes.bytes);

  // Cross-owner references are rejected and create no operation or job for the caller.
  assert.equal((await call("POST", "/material-jobs", other, {
    key: randomUUID(), body: { attachmentId: image.json.data.id, mode: "ARCHIVE_REPLAY" }, expected: other.id,
  })).status, 404);
  const jobKey = randomUUID();
  const queued = await call("POST", "/material-jobs", owner, {
    key: jobKey, body: { attachmentId: image.json.data.id, mode: "ARCHIVE_REPLAY" }, expected: owner.id,
  });
  assert.equal(queued.status, 202);
  assert.equal(queued.json.data.status, "QUEUED");
  assert.deepEqual((await call("POST", "/material-jobs", owner, {
    key: jobKey, body: { attachmentId: image.json.data.id, mode: "ARCHIVE_REPLAY" }, expected: owner.id,
  })).json, queued.json);

  // Drive the same scheduler entry used by the worker CLI, not a test-only direct finalizer.
  const workerErrors: unknown[] = [];
  const worker = runtime.startWorker({ pollMs: 10, onError: error => workerErrors.push(error) });
  trace({ kind: "worker", event: "scheduler-started", pollMs: 10 });
  let job: Awaited<ReturnType<typeof call>> = await call("GET", `/material-jobs/${queued.json.data.id}`, owner);
  for (let i = 0; i < 100 && job.json.data?.status !== "READY"; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    job = await call("GET", `/material-jobs/${queued.json.data.id}`, owner);
  }
  worker.stop();
  trace({ kind: "worker", event: "scheduler-stopped", errors: workerErrors.length, observedJobStatus: job.json.data?.status, attempts: job.json.data?.attempts?.map((item: Json) => item.status) });
  assert.equal(job.status, 200);
  assert.equal(job.json.data.status, "READY");
  assert.deepEqual(workerErrors, []);
  assert.equal(job.json.data.recognition.mode, "ARCHIVE_REPLAY");
  assert.equal(job.json.data.recognition.liveAiUsed, false);
  assert.equal(job.json.data.attempts.length, 1);
  assert.equal(job.json.data.attempts[0].status, "SUCCEEDED");
  assert.equal((await call("GET", `/material-jobs/${queued.json.data.id}`, other)).status, 404);

  // Accepted formal-set save is now persisted in the same authority SQLite file, while
  // W5 material rows remain separate from W3 canonical mistakes until signed promotion.
  const questionId = job.json.data.questions[0].id as string;
  const createSet = { title: "W5 共享鉴权真实 HTTP 合成题集", jobId: job.json.data.id, expectedJobRevision: job.json.data.revision, questionIds: [questionId] };
  const setKey = randomUUID();
  const saved = await call("POST", "/question-sets", owner, { key: setKey, body: createSet, expected: owner.id });
  assert.equal(saved.status, 201);
  assert.equal(saved.json.data.status, "CONFIRMED");
  assert.equal(saved.json.data.revision, 1);
  assert.deepEqual((await call("POST", "/question-sets", owner, { key: setKey, body: createSet, expected: owner.id })).json, saved.json);
  assert.equal((await call("GET", `/question-sets/${saved.json.data.id}`, other)).status, 404);
  assert.equal((await call("POST", "/question-sets", owner, { key: setKey, body: { ...createSet, title: "changed" }, expected: owner.id })).status, 409);

  // The same real-auth runtime recovers a failed worker job without creating another asset.
  const retryImage = syntheticMaterialImage("retryOnce");
  const retryUpload = await call("POST", "/material-images", owner, {
    key: randomUUID(), body: { fileName: retryImage.fileName, mimeType: retryImage.mimeType, contentBase64: retryImage.contentBase64 }, expected: owner.id,
  });
  assert.equal(retryUpload.status, 201);
  const retryQueued = await call("POST", "/material-jobs", owner, {
    key: randomUUID(), body: { attachmentId: retryUpload.json.data.id, mode: "ARCHIVE_REPLAY" }, expected: owner.id,
  });
  assert.equal(retryQueued.status, 202);
  const waitForJob = async (id: string, wanted: string[], worker: { stop(): void }) => {
    let current = await call("GET", `/material-jobs/${id}`, owner);
    for (let i = 0; i < 100 && !wanted.includes(current.json.data?.status); i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      current = await call("GET", `/material-jobs/${id}`, owner);
    }
    worker.stop();
    return current;
  };
  let recoveryErrors: unknown[] = [];
  const failedWorker = runtime.startWorker({ pollMs: 10, onError: error => recoveryErrors.push(error) });
  trace({ kind: "worker", event: "scheduler-started", purpose: "recoverable-failure" });
  const failedJob = await waitForJob(retryQueued.json.data.id, ["FAILED"], failedWorker);
  assert.equal(failedJob.json.data.status, "FAILED");
  assert.equal(failedJob.json.data.failure.code, "ARCHIVE_TIMEOUT");
  assert.equal(failedJob.json.data.failure.retryable, true);
  assert.equal(failedJob.json.data.questions.length, 0);
  assert.deepEqual(recoveryErrors, []);
  trace({ kind: "worker", event: "scheduler-stopped", attempts: failedJob.json.data.attempts.map((item: Json) => item.status) });
  const retryKey = randomUUID();
  const retried = await call("POST", `/material-jobs/${failedJob.json.data.id}/retry`, owner, {
    key: retryKey, body: { expectedRevision: failedJob.json.data.revision }, expected: owner.id,
  });
  assert.equal(retried.status, 202);
  assert.equal(retried.json.data.id, failedJob.json.data.id);
  assert.equal(retried.json.data.status, "QUEUED");
  assert.deepEqual((await call("POST", `/material-jobs/${failedJob.json.data.id}/retry`, owner, {
    key: retryKey, body: { expectedRevision: failedJob.json.data.revision }, expected: owner.id,
  })).json, retried.json);
  recoveryErrors = [];
  const recoveredWorker = runtime.startWorker({ pollMs: 10, onError: error => recoveryErrors.push(error) });
  trace({ kind: "worker", event: "scheduler-started", purpose: "retry-after-failure" });
  const recovered = await waitForJob(failedJob.json.data.id, ["READY"], recoveredWorker);
  assert.equal(recovered.json.data.status, "READY");
  assert.equal(recovered.json.data.questions.length, 1);
  assert.deepEqual(recovered.json.data.attempts.map((item: Json) => item.status), ["FAILED", "SUCCEEDED"]);
  assert.deepEqual(recoveryErrors, []);
  trace({ kind: "worker", event: "scheduler-stopped", attempts: recovered.json.data.attempts.map((item: Json) => item.status) });

  const tables = runtime.storage.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'w5_%' ORDER BY name").all().map((row: Json) => row.name);
  assert.ok(tables.includes("w5_material_job") && tables.includes("w5_formal_set_version"));
  assert.equal(Number(runtime.storage.db.prepare("SELECT count(*) AS n FROM w5_material_job WHERE owner_id = ?").get(owner.id).n), 2);
  assert.equal(Number(runtime.storage.db.prepare("SELECT count(*) AS n FROM w5_material_job WHERE owner_id = ?").get(other.id).n), 0);
  assert.equal(Number(runtime.storage.db.prepare("SELECT count(*) AS n FROM w5_formal_set_version WHERE owner_id = ? AND set_id = ?").get(owner.id, saved.json.data.id).n), 1);
  assert.equal(await prisma.accountMistake.count(), 0);
  assert.equal(await prisma.accountMistakeNode.count(), 0);
});
