import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCandidateDatabase } from "../src/lib/w3/candidate-db.mjs";
import {
  ensureLiveSchema, initializeLiveBudget, budgetView, createJob, jobView,
  jobHistory, reviewJob, retryJob, runLiveOne, recoverExpiredLive, spendView,
} from "../src/lib/w3-ai/live-store.mjs";

const image = Buffer.from("synthetic-live-image-transport-fixture");
const digest = createHash("sha256").update(image).digest("hex");
const raw = {
  model: "deepseek-flash",
  usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
  choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ type: "function", function: {
    name: "submit_math_result",
    arguments: JSON.stringify({ uncertainty: "synthetic offline fixture", questions: [{
      id: 1, units: [{ prompt: "Solve x+1=2", latex: "x+1=2", answer: "1", reasoning: "Subtract one" }],
    }] }),
  } }] } }],
};
const readAttachment = async () => ({ bytes: image, mimeType: "image/png" });
const ticket = (jobId: string, extra: Record<string, unknown> = {}) => ({
  authorizationId: "ticket_synthetic_01", expiresAt: Date.now() + 60_000, callCapMicros: 400, ...extra,
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "w3-live-"));
  const db = openCandidateDatabase(join(root, "w3-ai-replay.sqlite"));
  ensureLiveSchema(db);
  initializeLiveBudget(db, 1000);
  return { root, db, close() { db.close(); rmSync(root, { recursive: true, force: true }); } };
}
test("live DeepSeek: durable reservation, single call, LIVE provenance, review history, owner isolation", async () => {
  const f = fixture();
  try {
    const db = f.db;
    const created = createJob(db, "owner", "live-op-1", "attachment-1", digest)!;
    assert.equal(created.created, true);
    assert.equal(createJob(db, "owner", "live-op-1", "attachment-1", digest)!.id, created.id);
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const transport = async (url: string, init: RequestInit) => {
      assert.equal(budgetView(db)!.spentMicros, 400, "reservation is durable before transport");
      const spend = spendView(db, "owner", created.id);
      assert.equal(spend.length, 1);
      assert.equal(spend[0].state, "RESERVED");
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json(raw);
    };
    assert.equal(await runLiveOne(db, { readAttachment, transport, apiKey: "offline-only",
      authorize: row => ticket(row.id) }), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.deepseek.com/chat/completions");
    assert.equal(calls[0].body.model, "deepseek-flash");
    assert.equal(calls[0].body.max_tokens, 512);
    const current = jobView(db, "owner", created.id)!;
    assert.equal(current.status, "READY");
    assert.equal(current.version, 1);
    assert.equal(current.origin, "LIVE_DEEPSEEK");
    assert.deepEqual({ attachmentId: current.attachmentId, executionMode: current.executionMode, liveAiUsed: current.liveAiUsed },
      { attachmentId: "attachment-1", executionMode: "live-deepseek", liveAiUsed: true });
    assert.equal(current.questions[0].units[0].answer, "1");
    assert.deepEqual(jobHistory(db, "owner", created.id), { jobId: created.id, currentVersion: 1,
      versions: [{ version: 1, origin: "LIVE_AI", live: true, provider: "deepseek", model: "deepseek-flash" }] });
    assert.deepEqual(budgetView(db), { limitMicros: 1000, spentMicros: 400, remainingMicros: 600, updatedAt: budgetView(db)!.updatedAt });
    const [spend] = spendView(db, "owner", created.id);
    assert.equal(spend.state, "SETTLED"); assert.equal(spend.usageTotal, 165);
    assert.equal(db.prepare("SELECT count(*) n FROM AiReplayVersion").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM AiReplayJob").get().n, 0);
    assert.equal(jobView(db, "other", created.id), null);
    assert.equal(jobHistory(db, "other", created.id), null);
    assert.deepEqual(spendView(db, "other", created.id), []);
    assert.equal(reviewJob(db, "other", created.id, 1, current.questions), "NOT_FOUND");
    assert.equal(reviewJob(db, "owner", created.id, 0, current.questions), "CONFLICT");
    const reviewedQuestions = [{ ...current.questions[0], units: [{ ...current.questions[0].units[0], reasoning: "Reviewed offline" }] }];
    const reviewed = reviewJob(db, "owner", created.id, 1, reviewedQuestions)!;
    assert.equal(reviewed.status, "READY"); assert.equal(reviewed.version, 2); assert.equal(reviewed.origin, "MANUAL_REVIEW");
    assert.equal(reviewed.questions[0].units[0].reasoning, "Reviewed offline");
    assert.equal(jobView(db, "owner", created.id, 1)!.questions[0].units[0].reasoning, "Subtract one");
    assert.deepEqual(jobHistory(db, "owner", created.id)!.versions.map((v: { version: number; origin: string; live: boolean }) => [v.version, v.origin, v.live]),
      [[2, "REVIEW", false], [1, "LIVE_AI", true]]);
    assert.throws(() => db.prepare("UPDATE AiLiveVersion SET origin='MANUAL_REVIEW' WHERE version=1").run(), /LIVE_AI_VERSION_IMMUTABLE/);
    assert.throws(() => db.prepare("UPDATE AiLiveJob SET owner='other'").run(), /LIVE_AI_JOB_OWNER_IMMUTABLE/);
    assert.throws(() => db.prepare("DELETE FROM AiLiveJob").run(), /LIVE_AI_JOB_HAS_VERSIONS/);
    assert.equal(retryJob(), false);
    assert.equal(budgetView(db)!.spentMicros, 400);
    assert.equal(await runLiveOne(db, { readAttachment, transport, apiKey: "offline-only", authorize: row => ticket(row.id) }), false);
    assert.equal(calls.length, 1, "a READY job is never dispatched twice");
  } finally { f.close(); }
});
test("live DeepSeek: no authorization, denied budget or bad digest makes zero calls and zero debit", async () => {
  const f = fixture();
  try {
    const db = f.db;
    const first = createJob(db, "owner", "no-ticket", "attachment-1", digest)!;
    let calls = 0;
    const transport = async () => { calls++; return Response.json(raw); };
    assert.equal(await runLiveOne(db, { readAttachment, transport, apiKey: "offline-only", authorize: () => null }), false);
    assert.equal(jobView(db, "owner", first.id)!.status, "QUEUED");
    assert.equal(calls, 0); assert.equal(budgetView(db)!.spentMicros, 0);
    assert.equal(await runLiveOne(db, { readAttachment, transport, apiKey: "offline-only",
      authorize: row => ticket(row.id, { callCapMicros: 1001 }) }), true);
    assert.equal(jobView(db, "owner", first.id)!.status, "FAILED");
    assert.equal(jobView(db, "owner", first.id)!.failure, "AI_BUDGET_DENIED");
    assert.equal(calls, 0); assert.equal(budgetView(db)!.spentMicros, 0);
    assert.deepEqual(spendView(db, "owner", first.id), []);
    const second = createJob(db, "owner", "wrong-digest", "attachment-2", digest)!;
    assert.equal(await runLiveOne(db, { readAttachment: async () => ({ bytes: Buffer.from("wrong"), mimeType: "image/png" }),
      transport, apiKey: "offline-only", authorize: row => ticket(row.id) }), true);
    assert.equal(jobView(db, "owner", second.id)!.failure, "AI_INPUT_INVALID");
    assert.equal(calls, 0); assert.equal(budgetView(db)!.spentMicros, 0);
    const third = createJob(db, "owner", "expired", "attachment-3", digest)!;
    assert.equal(await runLiveOne(db, { readAttachment, transport, apiKey: "offline-only",
      authorize: row => ticket(row.id, { expiresAt: Date.now() - 1 }) }), true);
    assert.equal(jobView(db, "owner", third.id)!.failure, "AI_NOT_AUTHORIZED");
    assert.equal(calls, 0); assert.equal(budgetView(db)!.spentMicros, 0);
  } finally { f.close(); }
});
test("live DeepSeek: timeout/errors are never retried or refunded; crash recovery never requeues paid work", async () => {
  const f = fixture();
  try {
    const db = f.db;
    const created = createJob(db, "owner", "timeout", "attachment-1", digest)!;
    let calls = 0;
    const hanging = async (_url: string, init: RequestInit) => {
      calls++;
      await new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(Error("aborted")), { once: true }));
      throw Error("unreachable");
    };
    assert.equal(await runLiveOne(db, { readAttachment, transport: hanging, apiKey: "offline-only",
      timeoutMs: 20, authorize: row => ticket(row.id) }), true);
    assert.equal(calls, 1);
    const failed = jobView(db, "owner", created.id)!;
    assert.equal(failed.status, "FAILED"); assert.equal(failed.failure, "AI_TIMEOUT");
    assert.equal(failed.questions, null);
    const [spend] = spendView(db, "owner", created.id);
    assert.equal(spend.state, "UNRECONCILED"); assert.equal(spend.failure, "AI_TIMEOUT");
    assert.equal(spend.reservedMicros, 400); assert.equal(budgetView(db)!.spentMicros, 400);
    assert.equal(retryJob(), false);
    assert.equal(jobView(db, "owner", created.id)!.status, "FAILED");
    assert.equal(await runLiveOne(db, { readAttachment, transport: hanging, apiKey: "offline-only",
      timeoutMs: 20, authorize: row => ticket(row.id) }), false);
    assert.equal(calls, 1, "failed paid work is not automatically retried");
    let upstreamCalls = 0;
    const second = createJob(db, "owner", "rate-limited", "attachment-2", digest)!;
    assert.equal(await runLiveOne(db, { readAttachment, transport: async () => { upstreamCalls++; return new Response("busy", { status: 429 }); },
      apiKey: "offline-only", authorize: row => ticket(row.id, { authorizationId: "rate-limit-ticket" }) }), true);
    assert.equal(jobView(db, "owner", second.id)!.failure, "AI_RATE_LIMIT");
    assert.equal(upstreamCalls, 1); assert.equal(budgetView(db)!.spentMicros, 800);
    assert.equal(spendView(db, "owner", second.id)[0].state, "UNRECONCILED");
    // Simulate a Worker dying after its durable reservation but before finalize.
    const third = createJob(db, "owner", "crashed", "attachment-3", digest)!;
    db.prepare("UPDATE AiLiveBudget SET limitMicros=1200 WHERE id=1").run();
    db.prepare("UPDATE AiLiveJob SET status='RUNNING',lease='dead-worker',leaseUntil=? WHERE owner='owner' AND id=?").run(Date.now() - 1, third.id);
    db.prepare(`INSERT INTO AiLiveSpend(id,owner,job,attempt,authorizationId,state,reservedMicros,provider,model,createdAt)
      VALUES ('spent-crash','owner',?,'dead-worker','ticket-crash','RESERVED',400,'deepseek','deepseek-flash',?)`).run(third.id, Date.now());
    db.prepare("UPDATE AiLiveBudget SET spentMicros=spentMicros+400 WHERE id=1").run();
    assert.equal(recoverExpiredLive(db, Date.now()), 1);
    assert.equal(jobView(db, "owner", third.id)!.status, "FAILED");
    assert.equal(jobView(db, "owner", third.id)!.failure, "WORKER_INTERRUPTED");
    assert.equal(spendView(db, "owner", third.id)[0].state, "UNRECONCILED");
    assert.equal(budgetView(db)!.spentMicros, 1200);
    assert.equal(await runLiveOne(db, { readAttachment, transport: hanging, apiKey: "offline-only", authorize: row => ticket(row.id) }), false);
  } finally { f.close(); }
});
test("live DeepSeek: gateway selects the opt-in live store only in live mode", async () => {
  const root = mkdtempSync(join(tmpdir(), "w3-live-gateway-"));
  const filename = join(root, "w3-ai-replay.sqlite");
  const previous = { ...process.env };
  try {
    process.env.W3_AI_MODE = "archive-replay";
    process.env.W3_AI_ISOLATED_STORE = join(root, "notallowed.sqlite");
    process.env.DATABASE_URL = "file:" + join(root, "main.db");
    const gateway = await import("../src/lib/w3-ai/gateway.mjs");
    assert.throws(() => gateway.openAiStore(), /ISOLATED_STORE_REQUIRED/);
    process.env.W3_AI_MODE = "live-deepseek";
    process.env.W3_AI_ISOLATED_STORE = filename;
    const db = gateway.openAiStore();
    try {
      initializeLiveBudget(db, 500);
      const created = gateway.createJob(db, "owner", "gateway-live", "attachment-1", digest)!;
      assert.equal((gateway.jobView(db, "owner", created.id) as { origin?: unknown } | null)?.origin, null);
      assert.equal(db.prepare("SELECT count(*) n FROM AiLiveJob").get().n, 1);
      assert.equal(db.prepare("SELECT count(*) n FROM AiReplayJob").get().n, 0);
    } finally { db.close(); }
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test("authorization is consumed across owners, concurrent workers and reopening", async () => {
  const f = fixture();
  try {
    const second = openCandidateDatabase(join(f.root, "w3-ai-replay.sqlite"));
    let calls = 0;
    const opts = {readAttachment, apiKey:"offline-only",
      transport: async () => { calls++; throw Error("unknown delivery"); },
      authorize: (row: {id:string}) => ticket(row.id)};
    try {
      createJob(f.db,"a","a1","photo1",digest);
      createJob(f.db,"b","b1","photo2",digest);
      await Promise.all([runLiveOne(f.db,opts),runLiveOne(second,opts)]);
      assert.equal(calls,1);
      assert.equal(budgetView(f.db)!.spentMicros,400);
    } finally {second.close();}
    const reopened = openCandidateDatabase(join(f.root,"w3-ai-replay.sqlite"));
    try {
      createJob(reopened,"b","b2","photo2",digest);
      await runLiveOne(reopened,opts);
      assert.equal(calls,1);
      createJob(reopened,"b","b3","photo2",digest);
      await runLiveOne(reopened,{...opts,authorize:row=>ticket(row.id,{authorizationId:"fresh-ticket"})});
      assert.equal(calls,2);
    } finally {reopened.close();}
  } finally {f.close();}
});

test("multitask policy binds the output cap and requires all three ordered questions", async () => {
  for (const {output,count,reason,invalidJson,pass} of [
    {output:800,count:3,reason:"tool_calls",pass:true},
    {output:1025,count:3,reason:"tool_calls",pass:false},
    {output:512,count:2,reason:"tool_calls",pass:false},
    {output:1024,count:3,reason:"length",pass:false},
    {output:800,count:3,reason:"tool_calls",invalidJson:true,pass:false},
  ]) {
    const f=fixture();
    try{
      const j=createJob(f.db,"owner","multi","photo",digest)!;
      let calls=0;
      await runLiveOne(f.db,{readAttachment,apiKey:"offline-only",
        authorize:row=>ticket(row.id,{taskType:"THREE_QUESTION_EXTRACTION"}),
        transport:async (_url,init)=>{
          calls++;
          assert.equal(JSON.parse(init.body as string).max_tokens,1024);
          const reply=structuredClone(raw);
          reply.usage={prompt_tokens:120,completion_tokens:output,total_tokens:120+output};
          reply.choices[0].finish_reason=reason;
          reply.choices[0].message.tool_calls[0].function.arguments=invalidJson?"{":JSON.stringify({
            uncertainty:"",questions:Array.from({length:count},(_,i)=>({id:i+1,
              units:[{prompt:"Solve",latex:"x=1",answer:"1",reasoning:"Given"}]}))});
          return Response.json(reply);
        }});
      assert.equal(calls,1);
      assert.equal(jobView(f.db,"owner",j.id)!.status,pass?"READY":"FAILED");
      if (!pass) assert.equal(spendView(f.db,"owner",j.id)[0].state,"UNRECONCILED");
    } finally {f.close();}
  }
});
