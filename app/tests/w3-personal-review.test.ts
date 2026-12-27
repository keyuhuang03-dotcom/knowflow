import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createJob, jobView, openAiStore, parseReplay, reviewJob, runAiOne, validQuestions } from "../src/lib/w3-ai/store.mjs";

test("personal review fields are versioned, owner-scoped and backward compatible", async () => {
  const root = mkdtempSync(join(tmpdir(), "w3-personal-review-"));
  const prior = { store: process.env.W3_AI_ISOLATED_STORE, mode: process.env.W3_AI_MODE };
  process.env.W3_AI_ISOLATED_STORE = join(root, "w3-ai-replay.sqlite");
  process.env.W3_AI_MODE = "archive-replay";
  const db = openAiStore();
  try {
    const created = createJob(db, "owner", "request", "image", "a".repeat(64));
    assert.ok(created);
    const { id } = created;
    const questions = [{ id: 1, units: [{ prompt: "2 + 2", latex: "", answer: "4", reasoning: "addition" }] }];
    const envelope = (value: unknown) => ({
      choices: [{ finish_reason: "tool_calls", message: { tool_calls: [
        { type: "function", function: { name: "submit_math_result", arguments: JSON.stringify({ questions: value, uncertainty: "" }) } },
      ] } }],
    });
    await runAiOne(db, async () => envelope(questions));
    const amended = [{ ...questions[0], errorReason: "漏看条件", userWork: "2 + 2 = 5", userNote: "下次复核" }];
    assert.equal(validQuestions(amended, { allowPersonal: true }), true);
    assert.equal(validQuestions([{ ...amended[0], userWork: "x".repeat(4001) }], { allowPersonal: true }), false);
    assert.throws(() => parseReplay(envelope(amended)), /INVALID_RESPONSE/);
    assert.equal(reviewJob(db, "other", id, 1, amended), "NOT_FOUND");
    assert.equal(reviewJob(db, "owner", id, 0, amended), "CONFLICT");
    assert.deepEqual(jobView(db, "owner", id)?.questions, questions);
    assert.notEqual(reviewJob(db, "owner", id, 1, amended), "CONFLICT");
    assert.deepEqual(jobView(db, "owner", id, 2)?.questions, amended);
    assert.deepEqual(jobView(db, "owner", id, 1)?.questions, questions);
    assert.equal(jobView(db, "other", id), null);
    reviewJob(db, "owner", id, 2, questions);
    assert.deepEqual(jobView(db, "owner", id, 3)?.questions, amended);
    reviewJob(db, "owner", id, 3, [{ ...questions[0], userNote: "" }]);
    assert.deepEqual(jobView(db, "owner", id, 4)?.questions, [{ ...amended[0], userNote: "" }]);
  } finally {
    db.close();
    if (prior.store === undefined) delete process.env.W3_AI_ISOLATED_STORE;
    else process.env.W3_AI_ISOLATED_STORE = prior.store;
    if (prior.mode === undefined) delete process.env.W3_AI_MODE;
    else process.env.W3_AI_MODE = prior.mode;
    rmSync(root, { recursive: true, force: true });
  }
});
