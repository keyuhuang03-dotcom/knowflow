import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recognizeDeepSeekCandidate } from "../src/lib/w3-ai/deepseek-candidate.mjs";
import { openCandidateDatabase } from "../src/lib/w3/candidate-db.mjs";
import {
  ensureLiveSchema, initializeLiveBudget, budgetView, createJob, jobView, runLiveOne, spendView,
} from "../src/lib/w3-ai/live-store.mjs";

const image = Buffer.from("synthetic-live-diagnostics-image");
const digest = createHash("sha256").update(image).digest("hex");
const unit = { prompt: "Solve x+1=2", latex: "x+1=2", answer: "1", reasoning: "Subtract one" };
const validRaw = {
  model: "deepseek-flash",
  usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  choices: [{ finish_reason: "tool_calls", message: { content: "", tool_calls: [{ type: "function", function: {
    name: "submit_math_result",
    arguments: JSON.stringify({ uncertainty: "", questions: [{ id: 1, units: [unit] }] }),
  } }] } }],
};
const truncated = {
  ...validRaw,
  choices: [{ finish_reason: "length", message: { content: "PRIVATE_MARKER", reasoning_content: "SECRET_MARKER" } }],
};
const clone = (value: unknown) => JSON.parse(JSON.stringify(value));
const malformedArguments = clone(validRaw);
malformedArguments.choices[0].message.tool_calls[0].function.arguments = '{"questions": [PRIVATE_MARKER';
const emptyQuestions = clone(validRaw);
emptyQuestions.choices[0].message.tool_calls[0].function.arguments = JSON.stringify({ uncertainty: "", questions: [] });
const missingUnitField = clone(validRaw);
missingUnitField.choices[0].message.tool_calls[0].function.arguments = JSON.stringify({
  uncertainty: "", questions: [{ id: 1, units: [{ prompt: "q", latex: "x=1", answer: "1" }] }],
});

type Diagnostic = {
  httpStatus: number;
  failedFields: string[];
  model?: string;
  finishReason?: string;
  usage?: { total_tokens?: number };
  response?: { reasoningContentLength?: number; messageContentLength?: number };
  failure?: string;
};
type CandidateFailure = Error & { diagnostic: Diagnostic };

test("DeepSeek candidate: invalid outputs expose only field diagnostics and never accept them", async () => {
  const job = { id: "diagnostic-job", owner: "diagnostic-owner", digest };
  const permit = { owner: job.owner, jobId: job.id, digest, model: "deepseek-flash",
    expiresAt: Date.now() + 60_000 };
  const options = (raw: unknown) => ({
    job, bytes: image, mimeType: "image/png", apiKey: "synthetic-offline-only", permit,
    reserve: async () => true, transport: async () => Response.json(raw),
  });
  const cases: Array<{ name: string; raw: unknown; field: string }> = [
    { name: "truncated", raw: truncated, field: "choices[0].finish_reason" },
    { name: "malformed arguments", raw: malformedArguments,
      field: "choices[0].message.tool_calls[0].function.arguments" },
    { name: "empty questions", raw: emptyQuestions, field: "arguments.questions.length" },
    { name: "missing unit field", raw: missingUnitField, field: "arguments.questions[0].units[0]" },
    { name: "wrong model", raw: { ...validRaw, model: "deepseek-chat" }, field: "model" },
  ];
  for (const item of cases) {
    let error: CandidateFailure | undefined;
    try {
      await recognizeDeepSeekCandidate(options(item.raw));
    } catch (caught) {
      error = caught as CandidateFailure;
    }
    assert.ok(error, item.name);
    assert.equal(error.message, "AI_INVALID_RESPONSE", item.name);
    assert.ok(error.diagnostic, `${item.name}: missing diagnostic`);
    assert.equal(error.diagnostic.httpStatus, 200, item.name);
    assert.ok(error.diagnostic.failedFields.includes(item.field),
      `${item.name}: ${JSON.stringify(error.diagnostic.failedFields)}`);
    const serialized = JSON.stringify(error.diagnostic);
    assert.equal(serialized.includes("PRIVATE_MARKER"), false, `${item.name}: leaked content`);
    assert.equal(serialized.includes("SECRET_MARKER"), false, `${item.name}: leaked reasoning`);
  }
  const truncatedFailure = await recognizeDeepSeekCandidate(options(truncated)).then(
    () => { throw new Error("truncated response unexpectedly accepted"); },
    (error: unknown) => error as CandidateFailure,
  );
  assert.equal(truncatedFailure.diagnostic.model, "deepseek-flash");
  assert.equal(truncatedFailure.diagnostic.finishReason, "length");
  assert.equal(truncatedFailure.diagnostic.usage?.total_tokens, 120);
  assert.equal(truncatedFailure.diagnostic.response?.reasoningContentLength, "SECRET_MARKER".length);
  assert.equal(truncatedFailure.diagnostic.response?.messageContentLength, "PRIVATE_MARKER".length);
});

test("live DeepSeek: invalid response records sanitized diagnostic and leaves an unreconciled failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "w3-live-diagnostic-"));
  const db = openCandidateDatabase(join(root, "w3-ai-replay.sqlite"));
  try {
    ensureLiveSchema(db);
    initializeLiveBudget(db, 1000);
    const created = createJob(db, "owner", "live-diagnostic", "attachment-1", digest)!;
    let diagnostic: Diagnostic | null = null;
    let calls = 0;
    const worked = await runLiveOne(db, {
      readAttachment: async () => ({ bytes: image, mimeType: "image/png" }),
      transport: async () => { calls++; return Response.json(truncated); },
      apiKey: "synthetic-offline-only",
      authorize: () => ({ authorizationId: "ticket_live_diag", expiresAt: Date.now() + 60_000,
        callCapMicros: 400 }),
      timeoutMs: 1000,
      onDiagnostic: (value: unknown) => { diagnostic = value as Diagnostic; },
    });
    assert.equal(worked, true);
    assert.equal(calls, 1);
    const current = jobView(db, "owner", created.id)!;
    assert.equal(current.status, "FAILED");
    assert.equal(current.failure, "AI_INVALID_RESPONSE");
    assert.equal(current.questions, null);
    assert.equal(jobView(db, "owner", created.id, 1), null);
    assert.equal(db.prepare('SELECT count(*) n FROM "AiLiveVersion" WHERE job=?').get(created.id).n, 0);
    assert.equal(diagnostic!.failure, "AI_INVALID_RESPONSE");
    assert.ok(diagnostic!.failedFields.includes("choices[0].finish_reason"));
    assert.equal(JSON.stringify(diagnostic).includes("PRIVATE_MARKER"), false);
    assert.equal(JSON.stringify(diagnostic).includes("SECRET_MARKER"), false);
    const [spend] = spendView(db, "owner", created.id);
    assert.equal(spend.state, "UNRECONCILED");
    assert.equal(spend.failure, "AI_INVALID_RESPONSE");
    assert.equal(budgetView(db)!.spentMicros, 400);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("live DeepSeek: a response arriving after lease expiry is rejected and recovered as interrupted", async () => {
  const root = mkdtempSync(join(tmpdir(), "w3-live-late-"));
  const db = openCandidateDatabase(join(root, "w3-ai-replay.sqlite"));
  try {
    ensureLiveSchema(db);
    initializeLiveBudget(db, 1000);
    const created = createJob(db, "owner", "late-response", "attachment-1", digest)!;
    let clock = 1_000_000;
    let calls = 0;
    const worked = await runLiveOne(db, {
      readAttachment: async () => ({ bytes: image, mimeType: "image/png" }),
      transport: async () => { calls++; clock += 100_000; return Response.json(validRaw); },
      apiKey: "synthetic-offline-only",
      authorize: () => ({ authorizationId: "ticket_late", expiresAt: Date.now() + 60_000,
        callCapMicros: 400 }),
      timeoutMs: 1000,
      now: () => clock,
    });
    assert.equal(worked, false);
    assert.equal(calls, 1);
    const current = jobView(db, "owner", created.id)!;
    assert.equal(current.status, "FAILED");
    assert.equal(current.failure, "WORKER_INTERRUPTED");
    assert.equal(current.questions, null);
    assert.equal(db.prepare('SELECT count(*) n FROM "AiLiveVersion" WHERE job=?').get(created.id).n, 0);
    const [spend] = spendView(db, "owner", created.id);
    assert.equal(spend.state, "UNRECONCILED");
    assert.equal(budgetView(db)!.spentMicros, 400);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
