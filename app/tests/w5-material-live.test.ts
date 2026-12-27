// Offline tests for the opt-in W5 live material adapter.
// No network: every transport is an injected fake and all keys are dummy text.
/* eslint-disable @typescript-eslint/no-explicit-any -- test doubles stand in for SQLite rows and injected fakes */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import * as w5Sqlite from "../src/lib/w5/sqlite-candidate.mjs";
import * as w5Service from "../src/lib/w5/material-service.mjs";
import * as w5Fixtures from "../src/lib/w5/material-fixtures.mjs";
import * as w5Live from "../src/lib/w5/material-live.mjs";

// Node 22 provides node:sqlite, but this project still carries Node 20 type declarations.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (file: string) => any;
};
// The W5 implementation modules are plain ESM JavaScript. These test-only loose aliases keep the
// strict TypeScript project checkable without weakening the runtime code.
const openPracticeDatabase = w5Sqlite.openPracticeDatabase as unknown as (file: string) => any;
const createMaterialService = w5Service.createMaterialService as unknown as (options: any) => any;
const createArchiveReplayExtractor = w5Fixtures.createArchiveReplayExtractor as unknown as (options?: any) => any;
const syntheticMaterialImage = w5Fixtures.syntheticMaterialImage as unknown as (variant: string) => any;
const initializeMaterialLiveBudget = w5Live.initializeMaterialLiveBudget as unknown as (db: any, limitMicros: number, now?: number) => any;
const materialLiveBudgetView = w5Live.materialLiveBudgetView as unknown as (db: any) => any;
const materialLiveSpendView = w5Live.materialLiveSpendView as unknown as (db: any, owner: string, job: string) => any[];
const recoverExpiredMaterialLive = w5Live.recoverExpiredMaterialLive as unknown as (db: any, now?: number) => any;
const runMaterialLiveOne = w5Live.runMaterialLiveOne as unknown as (db: any, options: any) => Promise<boolean>;

const PNGBytes = syntheticMaterialImage("ready");

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "w5-material-live-"));
  const file = join(dir, "material.w5.sqlite");
  const storage = openPracticeDatabase(file);
  return { dir, file, storage, close() { try { storage.db.close(); } catch { /* already closed */ } rmSync(dir, { recursive: true, force: true }); } };
}

function unwrap(service: any) {
  return new Proxy(service, {
    get(target: any, prop: PropertyKey) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop === "getJob" || prop === "createJob" || prop === "uploadImage") {
        return (...args: any[]) => {
          const reply = value.apply(target, args);
          return Array.isArray(reply) && reply.length === 2 && reply[1] && typeof reply[1] === "object" && "data" in reply[1] ? [reply[0], reply[1].data] : reply;
        };
      }
      return value.bind(target);
    },
  });
}

function serviceOn(storage: any, extractor: any = { extract: async () => { throw new Error("archive extractor must not be called for LIVE_AI"); } }) {
  return unwrap(createMaterialService({ db: storage.db, transaction: storage.transaction, extractor }));
}

function uploadImage(service: any, owner = "alice") {
  const [status, image] = service.uploadImage(owner, randomUUID(), { fileName: PNGBytes.fileName, mimeType: PNGBytes.mimeType, contentBase64: PNGBytes.contentBase64 });
  assert.equal(status, 201);
  return image;
}

async function withLiveMode(fn: () => Promise<any> | any) {
  const before = process.env.W5_MATERIAL_AI_MODE;
  process.env.W5_MATERIAL_AI_MODE = "live-deepseek";
  try { return await fn(); } finally {
    if (before === undefined) delete process.env.W5_MATERIAL_AI_MODE; else process.env.W5_MATERIAL_AI_MODE = before;
  }
}

function materialQuestion(overrides: any = {}) {
  return {
    id: 1, stem: [{ kind: "text", value: "已知一次函数 f(x)=2x+1，求 f(3) 的值。" }],
    options: [{ label: "A", text: "5" }, { label: "B", text: "6" }, { label: "C", text: "7" }, { label: "D", text: "8" }],
    answer: { status: "PRESENT", text: "C" }, analysis: "f(3)=2×3+1=7，故选 C。", figures: [], ...overrides,
  };
}

function rawWith(questions: any[], { name = "submit_material_result", uncertainty = "离线合成图，仅用于测试" }: any = {}) {
  return {
    id: "offline-chatcmpl-1", model: "deepseek-flash",
    choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null,
      tool_calls: [{ id: "call-offline-1", type: "function", function: { name, arguments: JSON.stringify({ questions, uncertainty }) } }] } }],
    usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
  };
}

const jsonResponse = (value: any, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

function recorder(respond: (n: number, url: string, init: any) => any) {
  const calls: any[] = [];
  const transport = async (url: string, init: any) => { calls.push({ url, init, body: JSON.parse(init.body) }); return respond(calls.length, url, init); };
  return { calls, transport };
}

function ticketFor(jobId: string, callCapMicros = 400): any {
  return (row: any) => row.id === jobId ? { expiresAt: Date.now() + 60_000, authorizationId: "offline-auth-1", callCapMicros } : null;
}

test("W5 live AI stays disabled by default; archive replay output is unchanged", async () => {
  const before = process.env.W5_MATERIAL_AI_MODE;
  delete process.env.W5_MATERIAL_AI_MODE;
  const { storage, close } = freshDb();
  try {
    assert.equal(storage.db.prepare("PRAGMA user_version").get().user_version, 3);
    const archive = unwrap(createMaterialService({ db: storage.db, transaction: storage.transaction, extractor: createArchiveReplayExtractor() }));
    const image = uploadImage(archive);
    assert.throws(() => archive.createJob("alice", randomUUID(), { attachmentId: image.id, mode: "LIVE_AI" }),
      (error: any) => error.status === 400 && error.code === "LIVE_AI_NOT_ENABLED");
    assert.throws(() => archive.createJob("alice", randomUUID(), { attachmentId: image.id, mode: "SOMETHING_ELSE" }),
      (error: any) => error.code === "INVALID_REQUEST");
    assert.equal(storage.db.prepare("SELECT COUNT(*) AS n FROM w5_material_job").get().n, 0);
    assert.equal(storage.db.prepare("SELECT COUNT(*) AS n FROM w5_material_operation WHERE operation = 'createMaterialJob'").get().n, 0);
    const created = archive.createJob("alice", randomUUID(), { attachmentId: image.id, mode: "ARCHIVE_REPLAY" });
    assert.equal(created[0], 202);
    assert.equal(created[1].status, "QUEUED");
    assert.equal(await archive.processNextJob(), true);
    const [, job] = archive.getJob("alice", created[1].id);
    assert.equal(job.status, "READY");
    assert.equal(job.mode, "ARCHIVE_REPLAY");
    assert.equal(job.recognition.liveAiUsed, false);
    assert.deepEqual(Object.keys(job.recognition).sort(), ["archive", "liveAiUsed", "mode"]);
    assert.equal(job.recognition.archive.archiveId, "w5-synthetic-math");
    assert.equal(await archive.processNextJob(), false);
  } finally {
    close();
    if (before === undefined) delete process.env.W5_MATERIAL_AI_MODE; else process.env.W5_MATERIAL_AI_MODE = before;
  }
});

test("live gate accepts a durable LIVE_AI job but the auto-polling archive worker never claims it", async () => {
  const { storage, close } = freshDb();
  try {
    let archiveCalls = 0;
    const service = serviceOn(storage, { extract: async () => { archiveCalls += 1; throw new Error("archive extractor must not run for a LIVE_AI job"); } });
    const image = uploadImage(service);
    const created = await withLiveMode(() => service.createJob("alice", randomUUID(), { attachmentId: image.id, mode: "LIVE_AI" }));
    assert.equal(created[0], 202);
    assert.equal(created[1].mode, "LIVE_AI");
    assert.equal(created[1].status, "QUEUED");
    assert.deepEqual(created[1].recognition, { mode: "LIVE_AI", liveAiUsed: false, archive: null });
    assert.equal(await service.processNextJob(), false);
    assert.equal(await service.drain(10), 0);
    assert.equal(archiveCalls, 0);
    const [, job] = service.getJob("alice", created[1].id);
    assert.equal(job.status, "QUEUED");
    assert.equal(job.revision, 1);
    assert.equal(storage.db.prepare("SELECT COUNT(*) AS n FROM w5_material_attempt").get().n, 0);
    delete process.env.W5_MATERIAL_AI_MODE;
    assert.throws(() => service.createJob("alice", randomUUID(), { attachmentId: image.id, mode: "LIVE_AI" }),
      (error: any) => error.code === "LIVE_AI_NOT_ENABLED");
  } finally { close(); }
});

test("authorized live call is single-shot, reserved before I/O and records LIVE_DEEPSEEK provenance", async () => {
  const { storage, close } = freshDb();
  try {
    const service = serviceOn(storage);
    await withLiveMode(async () => {
      initializeMaterialLiveBudget(storage.db, 1000, 1);
      const image = uploadImage(service);
      const created = service.createJob("alice", randomUUID(), { attachmentId: image.id, mode: "LIVE_AI" })[1];
      const { calls, transport } = recorder(() => jsonResponse(rawWith([materialQuestion()])));
      let worked = await runMaterialLiveOne(storage.db, { authorize: ticketFor(created.id, 400), transport, apiKey: "offline-only" });
      assert.equal(worked, true);
      assert.equal(calls.length, 1);
      const call = calls[0];
      assert.equal(call.url, "https://api.deepseek.com/chat/completions");
      assert.equal(call.init.method, "POST");
      assert.equal(call.init.redirect, "error");
      assert.equal(call.init.headers.Authorization, "Bearer offline-only");
      assert.equal(call.body.model, "deepseek-flash");
      assert.equal(call.body.stream, false);
      assert.equal(call.body.max_tokens, 512);
      assert.equal(call.body.temperature, 0);
      assert.deepEqual(call.body.thinking, { type: "disabled" });
      assert.equal(call.body.tool_choice.function.name, "submit_material_result");
      assert.equal(call.body.tools[0].function.name, "submit_material_result");
      assert.equal(call.body.messages[0].content[1].image_url.url, "data:image/png;base64," + PNGBytes.contentBase64);
      assert.equal(call.body.messages[0].content[1].image_url.detail, "high");
      const [, job] = service.getJob("alice", created.id);
      assert.equal(job.status, "READY");
      assert.equal(job.mode, "LIVE_AI");
      assert.equal(job.failure, null);
      assert.equal(job.recognition.mode, "LIVE_AI");
      assert.equal(job.recognition.liveAiUsed, true);
      assert.equal(job.recognition.archive, null);
      assert.equal(job.recognition.origin, "LIVE_DEEPSEEK");
      assert.equal(job.recognition.provider, "deepseek");
      assert.equal(job.recognition.model, "deepseek-flash");
      assert.equal(job.recognition.uncertainty, "离线合成图，仅用于测试");
      assert.equal(job.questions.length, 1);
      assert.equal(job.questions[0].status, "COMPLETE");
      assert.equal(job.questions[0].source.kind, "material-image");
      assert.equal(job.questions[0].source.jobId, created.id);
      assert.equal(job.questions[0].source.sourceKey, "live:1");
      assert.equal(job.questions[0].content.answer.text, "C");
      assert.deepEqual(job.questions[0].content.figures, []);
      const row = storage.db.prepare("SELECT mode, archive_id, archive_version, recognition_origin, recognition_provider, recognition_model FROM w5_material_job WHERE id = ?").get(created.id);
      assert.deepEqual({ ...row }, { mode: "LIVE_AI", archive_id: null, archive_version: null, recognition_origin: "LIVE_DEEPSEEK", recognition_provider: "deepseek", recognition_model: "deepseek-flash" });
      assert.equal(materialLiveBudgetView(storage.db).spentMicros, 400);
      assert.equal(materialLiveBudgetView(storage.db).remainingMicros, 600);
      const spend = materialLiveSpendView(storage.db, "alice", created.id);
      assert.equal(spend.length, 1);
      assert.equal(spend[0].state, "SETTLED");
      assert.equal(spend[0].reservedMicros, 400);
      assert.equal(spend[0].provider, "deepseek");
      assert.equal(spend[0].model, "deepseek-flash");
      assert.equal(spend[0].usageInput, 120);
      assert.equal(spend[0].usageOutput, 40);
      assert.equal(spend[0].usageTotal, 160);
      assert.equal(typeof spend[0].responseSha256, "string");
      assert.equal(spend[0].responseSha256.length, 64);
      assert.equal(spend[0].failure, null);
      assert.notEqual(spend[0].settledAt, null);
      assert.equal(materialLiveSpendView(storage.db, "mallory", created.id).length, 0);
      worked = await runMaterialLiveOne(storage.db, { authorize: ticketFor(created.id, 400), transport, apiKey: "offline-only" });
      assert.equal(worked, false);
      assert.equal(calls.length, 1);
      assert.equal(materialLiveBudgetView(storage.db).spentMicros, 400);
    });
  } finally { close(); }
});

test("budget denial, expired ticket and digest mismatch make zero paid calls and never debit", async () => {
  const { storage, close } = freshDb();
  try {
    const service = serviceOn(storage);
    await withLiveMode(async () => {
      initializeMaterialLiveBudget(storage.db, 1000, 5);
      assert.throws(() => initializeMaterialLiveBudget(storage.db, 2000), /LIVE_AI_BUDGET_POLICY_MISMATCH/);
      assert.throws(() => initializeMaterialLiveBudget(storage.db, 0), /LIVE_AI_BUDGET_MICROS_INVALID/);
      assert.deepEqual({ ...materialLiveBudgetView(storage.db) }, { limitMicros: 1000, spentMicros: 0, remainingMicros: 1000, updatedAt: 5 });
      const image = uploadImage(service);
      const noCall = recorder(() => { throw new Error("transport must not be called"); });

      const budgetJob = service.createJob("alice", randomUUID(), { attachmentId: image.id, mode: "LIVE_AI" })[1];
      assert.equal(await runMaterialLiveOne(storage.db, { authorize: ticketFor(budgetJob.id, 1001), transport: noCall.transport, apiKey: "offline-only" }), true);
      let [, job] = service.getJob("alice", budgetJob.id);
      assert.equal(job.status, "FAILED");
      assert.equal(job.failure.code, "AI_BUDGET_DENIED");
      assert.equal(job.failure.retryable, false);
      assert.equal(noCall.calls.length, 0);
      assert.equal(materialLiveBudgetView(storage.db).spentMicros, 0);
      assert.equal(materialLiveSpendView(storage.db, "alice", budgetJob.id).length, 0);

      const expiredJob = service.createJob("alice", randomUUID(), { attachmentId: image.id, mode: "LIVE_AI" })[1];
      const expiredAuth = (row: any) => row.id === expiredJob.id ? { expiresAt: Date.now() - 1, authorizationId: "offline-auth-expired", callCapMicros: 100 } : null;
      assert.equal(await runMaterialLiveOne(storage.db, { authorize: expiredAuth, transport: noCall.transport, apiKey: "offline-only" }), true);
      [, job] = service.getJob("alice", expiredJob.id);
      assert.equal(job.failure.code, "AI_NOT_AUTHORIZED");
      assert.equal(noCall.calls.length, 0);
      assert.equal(materialLiveBudgetView(storage.db).spentMicros, 0);
      assert.equal(materialLiveSpendView(storage.db, "alice", expiredJob.id).length, 0);

      const badId = randomUUID();
      storage.db.prepare("INSERT INTO w5_material_image(owner_id, id, file_name, mime_type, byte_size, sha256, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run("alice", badId, "tampered.png", "image/png", PNGBytes.byteSize, "0".repeat(64), PNGBytes.bytes, Date.now());
      const badJob = service.createJob("alice", randomUUID(), { attachmentId: badId, mode: "LIVE_AI" })[1];
      assert.equal(await runMaterialLiveOne(storage.db, { authorize: ticketFor(badJob.id, 100), transport: noCall.transport, apiKey: "offline-only" }), true);
      [, job] = service.getJob("alice", badJob.id);
      assert.equal(job.failure.code, "AI_INPUT_INVALID");
      assert.equal(noCall.calls.length, 0);
      assert.equal(materialLiveBudgetView(storage.db).spentMicros, 0);
      assert.equal(materialLiveSpendView(storage.db, "alice", badJob.id).length, 0);

      const queuedJob = service.createJob("alice", randomUUID(), { attachmentId: image.id, mode: "LIVE_AI" })[1];
      assert.equal(await runMaterialLiveOne(storage.db, { authorize: () => null, transport: noCall.transport, apiKey: "offline-only" }), false);
      [, job] = service.getJob("alice", queuedJob.id);
      assert.equal(job.status, "QUEUED");
      assert.equal(job.revision, 1);
      assert.equal(noCall.calls.length, 0);
    });
  } finally { close(); }
});

test("timeout, 429 and invalid payload are charged once, unreconciled and never retried", async () => {
  const { storage, close } = freshDb();
  try {
    const service = serviceOn(storage);
    await withLiveMode(async () => {
      initializeMaterialLiveBudget(storage.db, 5000, 1);
      const image = uploadImage(service);

      const timeoutJob = service.createJob("alice", randomUUID(), { attachmentId: image.id, mode: "LIVE_AI" })[1];
      const hanging = recorder((n, url, init) => new Promise((resolvePromise, reject) => {
        init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted by test"), { name: "AbortError" })), { once: true });
      }));
      assert.equal(await runMaterialLiveOne(storage.db, { authorize: ticketFor(timeoutJob.id, 400), transport: hanging.transport, apiKey: "offline-only", timeoutMs: 25 }), true);
      let [, job] = service.getJob("alice", timeoutJob.id);
      assert.equal(job.status, "FAILED");
      assert.equal(job.failure.code, "AI_TIMEOUT");
      assert.equal(job.failure.retryable, false);
      assert.equal(hanging.calls.length, 1);
      let budget = materialLiveBudgetView(storage.db);
      assert.equal(budget.spentMicros, 400);
      let spend = materialLiveSpendView(storage.db, "alice", timeoutJob.id);
      assert.equal(spend.length, 1);
      assert.equal(spend[0].state, "UNRECONCILED");
      assert.equal(spend[0].reservedMicros, 400);
      assert.notEqual(spend[0].settledAt, null);
      assert.equal(await runMaterialLiveOne(storage.db, { authorize: ticketFor(timeoutJob.id, 400), transport: hanging.transport, apiKey: "offline-only", timeoutMs: 25 }), false);
      assert.equal(hanging.calls.length, 1);
      assert.throws(() => service.retryJob("alice", randomUUID(), timeoutJob.id, { expectedRevision: job.revision }),
        (error: any) => error.status === 409 && error.code === "INVALID_STATE");
      [, job] = service.getJob("alice", timeoutJob.id);
      assert.equal(job.status, "FAILED");

      const limitedJob = service.createJob("alice", randomUUID(), { attachmentId: image.id, mode: "LIVE_AI" })[1];
      const limited = recorder(() => new Response("busy", { status: 429 }));
      assert.equal(await runMaterialLiveOne(storage.db, { authorize: ticketFor(limitedJob.id, 300), transport: limited.transport, apiKey: "offline-only" }), true);
      [, job] = service.getJob("alice", limitedJob.id);
      assert.equal(job.failure.code, "AI_RATE_LIMIT");
      assert.equal(job.failure.retryable, false);
      assert.equal(limited.calls.length, 1);
      budget = materialLiveBudgetView(storage.db);
      assert.equal(budget.spentMicros, 700);
      spend = materialLiveSpendView(storage.db, "alice", limitedJob.id);
      assert.equal(spend[0].state, "UNRECONCILED");
      assert.equal(spend[0].failure, "AI_RATE_LIMIT");

      const invalidJob = service.createJob("alice", randomUUID(), { attachmentId: image.id, mode: "LIVE_AI" })[1];
      const invalidRaw = rawWith([materialQuestion()], { name: "submit_other_tool" });
      const invalid = recorder(() => jsonResponse(invalidRaw));
      const diagnostics: any[] = [];
      assert.equal(await runMaterialLiveOne(storage.db, { authorize: ticketFor(invalidJob.id, 200), transport: invalid.transport, apiKey: "offline-only-secret", onDiagnostic: (item: any) => diagnostics.push(item) }), true);
      [, job] = service.getJob("alice", invalidJob.id);
      assert.equal(job.failure.code, "AI_INVALID_RESPONSE");
      assert.equal(job.failure.retryable, false);
      assert.equal(job.questions.length, 0);
      assert.equal(invalid.calls.length, 1);
      assert.equal(diagnostics.length, 1);
      assert.equal(diagnostics[0].failure, "AI_INVALID_RESPONSE");
      assert.equal(diagnostics[0].httpStatus, 200);
      assert.ok(diagnostics[0].failedFields.includes("choices[0].message.tool_calls[0].function.name"));
      assert.equal(JSON.stringify(diagnostics).includes("offline-only-secret"), false);
      budget = materialLiveBudgetView(storage.db);
      assert.equal(budget.spentMicros, 900);
      assert.equal(budget.remainingMicros, 4100);
      assert.equal(materialLiveSpendView(storage.db, "alice", invalidJob.id)[0].state, "UNRECONCILED");
      assert.equal(await service.processNextJob(), false);
      assert.equal(await service.drain(10), 0);
      assert.equal(storage.db.prepare("SELECT COUNT(*) AS n FROM w5_material_question").get().n, 0);
    });
  } finally { close(); }
});

test("lost lease and late response fail as WORKER_INTERRUPTED with unreconciled spend", async () => {
  const { storage, close } = freshDb();
  try {
    const service = serviceOn(storage);
    await withLiveMode(async () => {
      initializeMaterialLiveBudget(storage.db, 1000, 1);
      const image = uploadImage(service);
      const created = service.createJob("alice", randomUUID(), { attachmentId: image.id, mode: "LIVE_AI" })[1];
      let clock = 1_000_000;
      const slow = recorder(() => { clock += 100_000; return jsonResponse(rawWith([materialQuestion()])); });
      const worked = await runMaterialLiveOne(storage.db, { authorize: ticketFor(created.id, 400), transport: slow.transport, apiKey: "offline-only", timeoutMs: 1000, now: () => clock });
      assert.equal(worked, false);
      const [, job] = service.getJob("alice", created.id);
      assert.equal(job.status, "FAILED");
      assert.equal(job.failure.code, "WORKER_INTERRUPTED");
      assert.equal(job.failure.retryable, false);
      assert.equal(job.questions.length, 0);
      assert.equal(job.attempts[0].status, "LEASE_EXPIRED");
      assert.equal(job.attempts[0].failureCode, "WORKER_LEASE_EXPIRED");
      const spend = materialLiveSpendView(storage.db, "alice", created.id);
      assert.equal(spend[0].state, "UNRECONCILED");
      assert.equal(spend[0].failure, "WORKER_INTERRUPTED");
      assert.equal(spend[0].usageTotal, null);
      assert.equal(materialLiveBudgetView(storage.db).spentMicros, 400);
      assert.equal(storage.db.prepare("SELECT recognition_origin FROM w5_material_job WHERE id = ?").get(created.id).recognition_origin, null);
      assert.equal(slow.calls.length, 1);
      assert.equal(await service.processNextJob(), false);
      assert.equal(await service.drain(10), 0);
      assert.equal(recoverExpiredMaterialLive(storage.db), 0);
    });
  } finally { close(); }
});

test("figure-only model output yields PARTIAL live provenance and never a fabricated attachment", async () => {
  const { storage, close } = freshDb();
  try {
    const service = serviceOn(storage);
    await withLiveMode(async () => {
      initializeMaterialLiveBudget(storage.db, 1000, 1);
      const image = uploadImage(service);
      const created = service.createJob("alice", randomUUID(), { attachmentId: image.id, mode: "LIVE_AI" })[1];
      const geometry = materialQuestion({
        stem: [{ kind: "text", value: "如图，在直角三角形 ABC 中，求斜边 AB 的长。" }, { kind: "latex", value: "AC=3, BC=4" }],
        options: [], answer: { status: "MISSING", text: "" }, analysis: "", figures: [{ id: "fig-1", role: "REQUIRED", caption: "三角形示意图" }],
      });
      const { transport } = recorder(() => jsonResponse(rawWith([geometry], { uncertainty: "图中插图需人工补图" })));
      assert.equal(await runMaterialLiveOne(storage.db, { authorize: ticketFor(created.id, 250), transport, apiKey: "offline-only" }), true);
      const [, job] = service.getJob("alice", created.id);
      assert.equal(job.status, "PARTIAL");
      assert.deepEqual(job.notices, ["POSSIBLE_OMISSIONS"]);
      assert.equal(job.recognition.liveAiUsed, true);
      assert.equal(job.recognition.origin, "LIVE_DEEPSEEK");
      assert.equal(job.questions[0].status, "INCOMPLETE");
      assert.deepEqual(job.questions[0].reasonCodes, ["REQUIRED_FIGURE_MISSING"]);
      assert.deepEqual(job.questions[0].missingRequiredFigureIds, ["fig-1"]);
      assert.equal(job.questions[0].content.figures[0].status, "MISSING");
      assert.equal(job.questions[0].content.figures[0].attachmentId, undefined);
      assert.equal(job.questions[0].content.figures[0].role, "REQUIRED");
      assert.equal(job.questions[0].content.answer.status, "MISSING");
      assert.equal(job.counts.incompleteQuestions, 1);
      const stored = JSON.parse(storage.db.prepare("SELECT content_json FROM w5_material_question_version WHERE owner_id = ? AND job_id = ?").get("alice", created.id).content_json);
      assert.deepEqual(stored.figures, [{ id: "fig-1", role: "REQUIRED", attachmentId: null, caption: "三角形示意图" }]);
      assert.equal(materialLiveSpendView(storage.db, "alice", created.id)[0].state, "SETTLED");

      assert.throws(() => storage.db.prepare("UPDATE w5_material_job SET recognition_origin = 'MANUAL_REVIEW' WHERE id = ?").run(created.id), /immutable W5 live provenance/);
      assert.throws(() => storage.db.prepare("UPDATE w5_material_job SET recognition_uncertainty = 'tampered' WHERE id = ?").run(created.id), /immutable W5 live provenance/);
      assert.throws(() => storage.db.prepare("UPDATE w5_material_job SET mode = 'ARCHIVE_REPLAY' WHERE id = ?").run(created.id), /immutable W5 material job mode/);
      assert.throws(() => storage.db.prepare("UPDATE w5_material_job SET archive_id = 'forged', archive_version = 'v1' WHERE id = ?").run(created.id), /CHECK constraint failed/);
      assert.throws(() => storage.db.prepare("DELETE FROM w5_material_job WHERE id = ?").run(created.id), /immutable W5 material job history/);
    });
  } finally { close(); }
});

test("live claim is owner-scoped and only the authorized job is sent", async () => {
  const { storage, close } = freshDb();
  try {
    const service = serviceOn(storage);
    await withLiveMode(async () => {
      initializeMaterialLiveBudget(storage.db, 1000, 1);
      const aliceImage = uploadImage(service, "alice");
      const bobImage = uploadImage(service, "bob");
      const aliceJob = service.createJob("alice", randomUUID(), { attachmentId: aliceImage.id, mode: "LIVE_AI" })[1];
      const bobJob = service.createJob("bob", randomUUID(), { attachmentId: bobImage.id, mode: "LIVE_AI" })[1];
      const { calls, transport } = recorder(() => jsonResponse(rawWith([materialQuestion()])));
      assert.equal(await runMaterialLiveOne(storage.db, { authorize: ticketFor(bobJob.id, 300), transport, apiKey: "offline-only" }), true);
      assert.equal(calls.length, 1);
      const [, bob] = service.getJob("bob", bobJob.id);
      assert.equal(bob.status, "READY");
      const [, alice] = service.getJob("alice", aliceJob.id);
      assert.equal(alice.status, "QUEUED");
      assert.equal(alice.questions.length, 0);
      assert.equal(service.getJob("alice", bobJob.id)[0], 404);
      assert.equal(service.getJob("bob", aliceJob.id)[0], 404);
      assert.equal(materialLiveSpendView(storage.db, "alice", bobJob.id).length, 0);
      assert.equal(materialLiveSpendView(storage.db, "bob", bobJob.id).length, 1);
      assert.equal(await runMaterialLiveOne(storage.db, { authorize: ticketFor(aliceJob.id, 300), transport, apiKey: "offline-only" }), true);
      assert.equal(calls.length, 2);
      assert.equal(service.getJob("alice", aliceJob.id)[1].status, "READY");
      assert.equal(materialLiveBudgetView(storage.db).spentMicros, 600);
    });
  } finally { close(); }
});

test("schema v2 upgrades in place to v3 without touching archive rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "w5-material-live-migrate-"));
  const file = join(dir, "legacy.w5.sqlite");
  try {
    const schema = readFileSync(resolve(process.cwd(), "src/lib/w5/001-isolated.sql"), "utf8");
    const materialSchema = readFileSync(resolve(process.cwd(), "src/lib/w5/002-material-intake.sql"), "utf8");
    const legacy = new DatabaseSync(file);
    legacy.exec("PRAGMA foreign_keys = ON");
    legacy.exec(`PRAGMA application_id = ${0x4b465735}; ${schema} ${materialSchema} PRAGMA user_version = 2;`);
    const content = { stem: [{ kind: "text", value: "旧版归档题干" }], options: [], answer: { status: "MISSING", text: "" }, analysis: "", figures: [] };
    legacy.prepare("INSERT INTO w5_material_image(owner_id,id,file_name,mime_type,byte_size,sha256,content,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .run("legacy", "image-legacy", "legacy.png", "image/png", PNGBytes.byteSize, PNGBytes.sha256, PNGBytes.bytes, 1);
    legacy.prepare(`INSERT INTO w5_material_job(owner_id,id,source_attachment_id,mode,status,revision,failure_code,archive_id,archive_version,notices_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run("legacy", "job-legacy", "image-legacy", "ARCHIVE_REPLAY", "READY", 2, null, "w5-archive-legacy", "2026-12-23.v1", "[]", 1, 2);
    legacy.prepare("INSERT INTO w5_material_attempt(owner_id,job_id,attempt_no,status,lease_token,started_at,lease_expires_at,finished_at,failure_code) VALUES(?,?,?,?,?,?,?,?,?)")
      .run("legacy", "job-legacy", 1, "SUCCEEDED", "lease-legacy", 1, 2, 2, null);
    legacy.prepare("INSERT INTO w5_material_question(owner_id,id,job_id,source_key,active,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
      .run("legacy", "question-legacy", "job-legacy", "replay:algebra:1", 1, 1, 2);
    legacy.prepare("INSERT INTO w5_material_question_version(owner_id,question_id,revision,job_id,kind,content_json,created_at) VALUES(?,?,?,?,?,?,?)")
      .run("legacy", "question-legacy", 1, "job-legacy", "EXTRACTION", JSON.stringify(content), 2);
    legacy.close();

    const reopened = openPracticeDatabase(file);
    try {
      assert.equal(reopened.db.prepare("PRAGMA user_version").get().user_version, 3);
      assert.equal(reopened.db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
      assert.equal(reopened.db.prepare("PRAGMA foreign_key_check").all().length, 0);
      const row = reopened.db.prepare("SELECT * FROM w5_material_job WHERE owner_id = 'legacy' AND id = 'job-legacy'").get();
      assert.equal(row.mode, "ARCHIVE_REPLAY");
      assert.equal(row.archive_id, "w5-archive-legacy");
      assert.equal(row.archive_version, "2026-12-23.v1");
      assert.equal(row.status, "READY");
      assert.equal(row.recognition_origin, null);
      assert.equal(row.recognition_provider, null);
      assert.equal(row.recognition_model, null);
      assert.equal(row.recognition_uncertainty, null);
      assert.equal(reopened.db.prepare("SELECT COUNT(*) AS n FROM w5_material_attempt WHERE owner_id = 'legacy'").get().n, 1);
      assert.equal(reopened.db.prepare("SELECT COUNT(*) AS n FROM w5_material_question_version WHERE owner_id = 'legacy'").get().n, 1);
      const service = unwrap(createMaterialService({ db: reopened.db, transaction: reopened.transaction, extractor: createArchiveReplayExtractor() }));
      const [status, view] = service.getJob("legacy", "job-legacy");
      assert.equal(status, 200);
      assert.equal(view.status, "READY");
      assert.equal(view.recognition.liveAiUsed, false);
      assert.equal(view.recognition.archive.archiveId, "w5-archive-legacy");
      assert.deepEqual(Object.keys(view.recognition).sort(), ["archive", "liveAiUsed", "mode"]);

      const insert = reopened.db.prepare("INSERT INTO w5_material_job(owner_id,id,source_attachment_id,mode,status,revision,notices_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)");
      insert.run("legacy", "job-live", "image-legacy", "LIVE_AI", "QUEUED", 1, "[]", 1, 1);
      assert.throws(() => insert.run("legacy", "job-bad", "image-legacy", "LIVE_AI_X", "QUEUED", 1, "[]", 1, 1), /CHECK constraint failed/);
      assert.throws(() => reopened.db.prepare("UPDATE w5_material_job SET recognition_origin = 'LIVE_DEEPSEEK', recognition_provider = 'deepseek', recognition_model = 'deepseek-flash', recognition_uncertainty = '' WHERE owner_id = 'legacy' AND id = 'job-legacy'").run(), /CHECK constraint failed/);
      assert.throws(() => reopened.db.prepare("UPDATE w5_material_job SET archive_id = 'forged', archive_version = 'v1' WHERE owner_id = 'legacy' AND id = 'job-live'").run(), /CHECK constraint failed/);
      reopened.db.prepare(`INSERT INTO w5_material_job(owner_id,id,source_attachment_id,mode,status,revision,notices_json,created_at,updated_at,
        recognition_origin,recognition_provider,recognition_model,recognition_uncertainty) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run("legacy", "job-live-forged", "image-legacy", "LIVE_AI", "READY", 1, "[]", 1, 1, "LIVE_DEEPSEEK", "deepseek", "deepseek-flash", "");
      assert.throws(() => reopened.db.prepare("UPDATE w5_material_job SET recognition_uncertainty = 'tampered' WHERE owner_id = 'legacy' AND id = 'job-live-forged'").run(), /immutable W5 live provenance/);
      assert.throws(() => reopened.db.prepare("UPDATE w5_material_job SET recognition_origin = 'MANUAL_REVIEW', recognition_provider = 'other', recognition_model = 'other', recognition_uncertainty = 'x' WHERE owner_id = 'legacy' AND id = 'job-live-forged'").run(), /immutable W5 live provenance/);
      const names = reopened.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('w5_material_job_no_delete','w5_material_job_mode_immutable','w5_material_job_provenance_guard','w5_live_spend_no_delete','w5_live_budget_no_delete') ORDER BY name").all().map((item: any) => item.name);
      assert.deepEqual(names, ["w5_live_budget_no_delete", "w5_live_spend_no_delete", "w5_material_job_mode_immutable", "w5_material_job_no_delete", "w5_material_job_provenance_guard"]);
      assert.equal(reopened.db.prepare("PRAGMA foreign_key_check").all().length, 0);
    } finally { reopened.db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("W5 live worker refuses to start without all explicit operator flags and never touches the network", () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("W5_MATERIAL_LIVE_") || key === "W5_MATERIAL_AI_MODE") delete env[key];
  const cwd = process.cwd();
  const blocked = spawnSync(process.execPath, ["scripts/w5-material-live-worker.mjs", "--once"], { cwd, env: { ...env, W5_MATERIAL_LIVE_ENABLED: "" }, encoding: "utf8", timeout: 30_000 });
  assert.equal(blocked.status, 2);
  assert.equal(blocked.stderr.trim(), "LIVE_AI_DISABLED");
  assert.equal(blocked.stdout, "");
  const incomplete = spawnSync(process.execPath, ["scripts/w5-material-live-worker.mjs", "--once"], { cwd, env: { ...env, W5_MATERIAL_LIVE_ENABLED: "true" }, encoding: "utf8", timeout: 30_000 });
  assert.equal(incomplete.status, 2);
  assert.equal(incomplete.stderr.trim(), "LIVE_AI_CONFIG_INVALID");
  assert.equal(incomplete.stdout, "");
});

test("worker --once initializes the budget on a real W5 database with no job and exits without I/O", () => {
  const dir = mkdtempSync(join(tmpdir(), "w5-material-live-worker-"));
  const file = join(dir, "worker.w5.sqlite");
  try {
    const storage = openPracticeDatabase(file);
    storage.db.close();
    const env = {
      ...process.env, W5_MATERIAL_LIVE_ENABLED: "true", W5_MATERIAL_LIVE_AUTHORIZATION_ID: "offline-auth-1",
      W5_MATERIAL_LIVE_AUTHORIZED_JOB_ID: "offline-job-missing", W5_MATERIAL_LIVE_AUTHORIZATION_EXPIRES_AT: String(Date.now() + 60_000),
      W5_MATERIAL_LIVE_CALL_CAP_MICROS: "100", W5_MATERIAL_LIVE_BUDGET_MICROS: "1000", W5_MATERIAL_LIVE_TIMEOUT_MS: "15000",
      DEEPSEEK_API_KEY: "offline-only", W5_MATERIAL_DB_PATH: file,
    };
    const run = spawnSync(process.execPath, ["scripts/w5-material-live-worker.mjs", "--once"], { cwd: process.cwd(), env, encoding: "utf8", timeout: 30_000 });
    assert.equal(run.status, 0);
    assert.equal(run.stdout, "");
    const reopened = openPracticeDatabase(file);
    try {
      const budget = materialLiveBudgetView(reopened.db);
      assert.equal(budget.limitMicros, 1000);
      assert.equal(budget.spentMicros, 0);
      assert.equal(budget.remainingMicros, 1000);
      assert.equal(budget.updatedAt > 0, true);
      assert.equal(reopened.db.prepare("SELECT COUNT(*) AS n FROM w5_material_job").get().n, 0);
      assert.equal(reopened.db.prepare("SELECT COUNT(*) AS n FROM w5_live_spend").get().n, 0);
    } finally { reopened.db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
