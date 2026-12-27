import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { createMock } from "./mock.mjs";

test("W5 candidate HTTP contract", async t => {
  const server = createMock().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port + "/api/v1/practice";
  async function call(path, status, { method = "GET", owner = "alice", input, key = randomUUID() } = {}) {
    const headers = owner ? { Authorization: "Bearer mock-" + owner } : {};
    if (input) Object.assign(headers, { "Idempotency-Key": key, "Content-Type": "application/json" });
    const response = await fetch(base + path, { method, headers, body: input && JSON.stringify(input) });
    const payload = await response.json();
    assert.equal(response.status, status, JSON.stringify(payload));
    return payload.data ?? payload.error.code;
  }
  const selection = { subjectId: "synthetic-math", catalogVersion: "v1", nodeIds: ["limits"], limit: 10 };
  const key = randomUUID();
  let set, attempt;
  await t.test("screening, immutable replay and account isolation", async () => {
    assert.equal(await call("/sets", 401, { owner: null }), "SESSION_INVALID");
    set = await call("/sets", 201, { method: "POST", input: selection, key });
    assert.deepEqual(set.items.map(item => item.id), ["q1"]);
    assert.deepEqual(await call("/sets", 201, { method: "POST", input: selection, key }), set);
    assert.equal(await call("/sets", 409, { method: "POST", input: { ...selection, limit: 1 }, key }), "IDEMPOTENCY_CONFLICT");
    assert.equal(await call("/sets", 409, { method: "POST", input: { ...selection, nodeIds: ["unknown"] } }), "NO_ELIGIBLE_QUESTIONS");
    assert.equal(await call("/sets", 503, { method: "POST", input: { ...selection, catalogVersion: "other" } }), "ASSET_RULES_UNAVAILABLE");
    const other = await call("/sets", 201, { method: "POST", owner: "bob", input: selection, key });
    assert.deepEqual(other.items.map(item => item.id), ["q2"]);
    await call("/sets/" + set.id, 404, { owner: "bob" });
  });
  await t.test("independent attempts, revision conflicts and historical judgment", async () => {
    const start = { method: "POST", input: { setId: set.id, setRevision: set.revision } };
    attempt = await call("/attempts", 201, start);
    const independent = await call("/attempts", 201, start);
    assert.notEqual(attempt.id, independent.id);
    const path = "/attempts/" + attempt.id;
    const answer = { itemId: "q1", text: "0", attachmentIds: [] };
    await call(path + "/answers", 200, { method: "PUT", input: { expectedRevision: 1, answers: [answer] } });
    assert.deepEqual((await call("/attempts/" + independent.id, 200)).answers, []);
    assert.equal(await call(path + "/submission", 409, { method: "POST", input: { expectedRevision: 1 } }), "REVISION_CONFLICT");
    const submitted = await call(path + "/submission", 200, { method: "POST", input: { expectedRevision: 2 } });
    assert.equal(submitted.status, "SUBMITTED");
    assert.equal(await call(path + "/answers", 409, { method: "PUT", input: { expectedRevision: 3, answers: [] } }), "INVALID_STATE");
    const judgment = { expectedRevision: 0, itemId: "q1", referenceRevision: 1, outcome: "CORRECT", rationale: "Checked" };
    const grade = await call(path + "/judgments", 201, { method: "POST", input: judgment });
    assert.deepEqual(grade.answer, answer);
    assert.equal(grade.referenceRevision, 1);
    assert.equal(grade.revision, 1);
    assert.equal(await call(path + "/judgments", 409, { method: "POST", input: judgment }), "REVISION_CONFLICT");
    await call(path, 404, { owner: "bob" });
  });
  await t.test("both A4 layouts and private job status", async () => {
    for (const layout of ["FOLLOW_QUESTION", "AT_END"]) {
      const input = { title: "Revision", scope: selection, sections: ["mistake", "answer"], layout };
      const job = await call("/exports", 202, { method: "POST", input });
      assert.deepEqual(await call("/exports/" + job.id, 200), job);
      assert.equal(job.layout, layout);
      assert.equal(job.pageFormat, "A4_PORTRAIT");
      assert.equal(await call("/exports/" + job.id + "/content", 503), "EXPORT_UNAVAILABLE");
      await call("/exports/" + job.id + "/content", 404, { owner: "bob" });
    }
  });
});
