import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AppError, MAX_IMAGE_BYTES, MAX_QUESTIONS_PER_JOB, normalizeQuestionIds, normalizeUpload } from "./material-domain.mjs";
import { createArchiveReplayExtractor, syntheticMaterialImage } from "./material-fixtures.mjs";
import { createMaterialCandidate } from "./material-server.mjs";
import { openPracticeDatabase } from "./sqlite-candidate.mjs";

const OWNER = "synthetic-owner-a";
const OTHER = "synthetic-owner-b";
const tokens = { "synthetic-token-a": OWNER, "synthetic-token-b": OTHER };
async function harness(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "w5-material-test-"));
  const candidate = createMaterialCandidate({ file: join(dir, "material.w5.sqlite"),
    authenticate: req => tokens[(req.headers.authorization ?? "").replace(/^Bearer /, "")] ?? null, ...options });
  await new Promise(resolve => candidate.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${candidate.server.address().port}/api/v1/practice`;
  t.after(async () => { await candidate.close(); rmSync(dir, { recursive: true, force: true }); });
  return { candidate, base };
}
async function call(base, method, path, { owner = "a", key, body, rawBody, contentType } = {}) {
  const headers = {};
  if (owner) headers.Authorization = `Bearer synthetic-token-${owner}`;
  if (key) headers["Idempotency-Key"] = key;
  if (body !== undefined || rawBody !== undefined) headers["Content-Type"] = contentType ?? "application/json";
  const response = await fetch(base + path, { method, headers, body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const type = response.headers.get("content-type") ?? "";
  const data = type.includes("json") ? await response.json() : Buffer.from(await response.arrayBuffer());
  return { status: response.status, data, headers: response.headers, type };
}
const request = { fileName: "synthetic-partial.png", mimeType: "image/png", contentBase64: syntheticMaterialImage("partial").contentBase64 };
async function upload(ctx, variant = "partial", options = {}) {
  const image = syntheticMaterialImage(variant);
  return call(ctx.base, "POST", "/material-images", { key: randomUUID(), body: { fileName: image.fileName, mimeType: image.mimeType, contentBase64: image.contentBase64 }, ...options });
}
async function enqueue(ctx, attachmentId, options = {}) {
  return call(ctx.base, "POST", "/material-jobs", { key: randomUUID(), body: { attachmentId, mode: "ARCHIVE_REPLAY" }, ...options });
}
async function preview(ctx, variant = "partial") {
  const image = await upload(ctx, variant);
  assert.equal(image.status, 201);
  const queued = await enqueue(ctx, image.data.data.id);
  assert.equal(queued.status, 202);
  assert.equal(await ctx.candidate.processNextJob(), true);
  const job = await call(ctx.base, "GET", `/material-jobs/${queued.data.data.id}`);
  assert.equal(job.status, 200);
  return { job: job.data.data, attachment: image.data.data };
}
const q1 = job => job.questions.find(item => item.source.kind === "material-image" && item.source.sourceKey === "replay:algebra:1");
const q2 = job => job.questions.find(item => item.source.sourceKey === "replay:geometry:2");
const q3 = job => job.questions.find(item => item.source.sourceKey === "replay:arithmetic:3");
const corrected = question => ({ expectedRevision: question.revision, stem: [{ kind: "text", value: "人工修订：一次函数 f(x)=2x+1，计算 f(3)。" }],
  options: question.content.options, answer: question.content.answer, analysis: "人工复核：代入 x=3，f(3)=7。",
  figureRoles: question.content.figures.map(figure => ({ id: figure.id, role: figure.role })) });

test("T01 private upload: real HTTP content integrity, idempotent replay, validation and owner isolation", async t => {
  const ctx = await harness(t, { maxImageBytes: 600 });
  const key = randomUUID();
  const first = await call(ctx.base, "POST", "/material-images", { key, body: request });
  assert.equal(first.status, 201);
  assert.equal(first.data.data.sha256, syntheticMaterialImage("partial").sha256);
  const replay = await call(ctx.base, "POST", "/material-images", { key, body: request });
  assert.deepEqual(replay.data, first.data);
  assert.equal(ctx.candidate.storage.db.prepare("SELECT count(*) AS n FROM w5_material_image").get().n, 1);
  const changed = await call(ctx.base, "POST", "/material-images", { key, body: { ...request, fileName: "different.png" } });
  assert.equal(changed.status, 409); assert.equal(changed.data.error.code, "IDEMPOTENCY_CONFLICT");
  const own = await call(ctx.base, "GET", `/material-images/${first.data.data.id}`);
  assert.equal(own.status, 200); assert.equal(own.data.data.fileName, "synthetic-partial.png");
  const content = await call(ctx.base, "GET", `/material-images/${first.data.data.id}/content`);
  assert.equal(content.status, 200); assert.equal(content.type, "image/png");
  assert.deepEqual(content.data, syntheticMaterialImage("partial").bytes);
  assert.equal(content.headers.get("cache-control"), "private, no-store");
  assert.equal((await call(ctx.base, "GET", `/material-images/${first.data.data.id}`, { owner: "b" })).status, 404);
  assert.equal((await call(ctx.base, "GET", `/material-images/${first.data.data.id}/content`, { owner: "b" })).status, 404);
  assert.equal((await call(ctx.base, "GET", `/material-images/${first.data.data.id}`, { owner: null })).status, 401);
  const otherSameKey = await call(ctx.base, "POST", "/material-images", { owner: "b", key, body: request });
  assert.equal(otherSameKey.status, 201); assert.notEqual(otherSameKey.data.data.id, first.data.data.id);
  const small = await call(ctx.base, "POST", "/material-images", { key: randomUUID(), body: { ...request, contentBase64: syntheticMaterialImage("ready").contentBase64 } });
  assert.equal(small.status, 201);
  const big = await call(ctx.base, "POST", "/material-images", { key: randomUUID(), body: request });
  assert.equal(big.status, 201, "the fixture fits the configured test limit");
  const wrongMagic = await call(ctx.base, "POST", "/material-images", { key: randomUUID(), body: { fileName: "fake.png", mimeType: "image/png", contentBase64: Buffer.from("not a png").toString("base64") } });
  assert.equal(wrongMagic.status, 415); assert.equal(wrongMagic.data.error.code, "UNSUPPORTED_MEDIA_TYPE");
  const gif = await call(ctx.base, "POST", "/material-images", { key: randomUUID(), body: { ...request, mimeType: "image/gif" } });
  assert.equal(gif.status, 415);
  const badKey = await call(ctx.base, "POST", "/material-images", { key: "not-uuid", body: request });
  assert.equal(badKey.status, 400);
  const missingKey = await call(ctx.base, "POST", "/material-images", { body: request });
  assert.equal(missingKey.status, 400);
  const invalidJson = await call(ctx.base, "POST", "/material-images", { key: randomUUID(), rawBody: "{bad", contentType: "application/json" });
  assert.equal(invalidJson.status, 400);
});

test("T01 upload limit, ownership-scoped idempotency and explicit non-live mode", async t => {
  const ctx = await harness(t, { maxImageBytes: syntheticMaterialImage("ready").byteSize + 1 });
  const tooBig = await call(ctx.base, "POST", "/material-images", { key: randomUUID(), body: request });
  assert.equal(tooBig.status, 413); assert.equal(tooBig.data.error.code, "FILE_TOO_LARGE");
  const image = await call(ctx.base, "POST", "/material-images", { key: randomUUID(), body: { ...request, contentBase64: syntheticMaterialImage("ready").contentBase64, fileName: "ready.png" } });
  assert.equal(image.status, 201);
  const live = await call(ctx.base, "POST", "/material-jobs", { key: randomUUID(), body: { attachmentId: image.data.data.id, mode: "LIVE_AI" } });
  assert.equal(live.status, 400); assert.equal(live.data.error.code, "LIVE_AI_NOT_ENABLED");
  assert.equal(ctx.candidate.storage.db.prepare("SELECT count(*) AS n FROM w5_material_job").get().n, 0);
  const cross = await call(ctx.base, "POST", "/material-jobs", { owner: "b", key: randomUUID(), body: { attachmentId: image.data.data.id, mode: "ARCHIVE_REPLAY" } });
  assert.equal(cross.status, 404);
});

test("T01 partial replay gives multi-question structured preview and preserves missing optional figures/answers without inventing them", async t => {
  const ctx = await harness(t);
  const { job, attachment } = await preview(ctx);
  assert.equal(job.status, "PARTIAL");
  assert.equal(job.recognition.mode, "ARCHIVE_REPLAY"); assert.equal(job.recognition.liveAiUsed, false);
  assert.deepEqual(job.recognition.archive, { archiveId: "w5-synthetic-math", archiveVersion: "2026-12-23.v1" });
  assert.deepEqual(job.notices, ["POSSIBLE_OMISSIONS"]);
  assert.deepEqual(job.counts, { activeQuestions: 3, completeQuestions: 2, incompleteQuestions: 1, missingAnswerQuestions: 1 });
  assert.equal(job.source.attachmentId, attachment.id); assert.equal(job.attempts.length, 1); assert.equal(job.attempts[0].status, "SUCCEEDED");
  const complete = q1(job), missing = q2(job), optional = q3(job);
  assert.equal(complete.status, "COMPLETE"); assert.equal(complete.revision, 1); assert.equal(complete.content.stem.length, 1);
  assert.equal(complete.content.answer.status, "PRESENT"); assert.equal(complete.content.figures.length, 0);
  assert.equal(missing.status, "INCOMPLETE"); assert.deepEqual(missing.reasonCodes, ["REQUIRED_FIGURE_MISSING"]);
  assert.deepEqual(missing.content.figures, [{ id: "fig-hypotenuse", role: "REQUIRED", status: "MISSING", caption: "直角边为 3 和 4 的三角形示意图" }]);
  assert.equal(optional.status, "COMPLETE"); assert.deepEqual(optional.optionalMissingFigureIds, ["fig-optional"]);
  assert.equal(optional.content.answer.status, "MISSING"); assert.equal(optional.content.answer.text, ""); assert.equal(optional.content.analysis, "");
  assert.deepEqual(job.questions.map(item => item.source.sourceKey), ["replay:algebra:1", "replay:arithmetic:3", "replay:geometry:2"]);
  assert.equal(await ctx.candidate.processNextJob(), false);
  const original = await call(ctx.base, "GET", `/material-images/${attachment.id}/content`);
  assert.deepEqual(original.data, syntheticMaterialImage("partial").bytes);
});

test("T02 incomplete required figure blocks confirmation atomically; supplement unlocks it; optional missing and missing answer do not block", async t => {
  const ctx = await harness(t);
  const { job } = await preview(ctx);
  const initialRev = job.revision;
  const blockedKey = randomUUID();
  const blocked = await call(ctx.base, "POST", "/question-sets", { key: blockedKey, body: { title: "高等数学合成题集", jobId: job.id, expectedJobRevision: initialRev, questionIds: [q1(job).id, q2(job).id] } });
  assert.equal(blocked.status, 409); assert.equal(blocked.data.error.code, "INCOMPLETE_REQUIRED_FIGURES");
  const db = ctx.candidate.storage.db;
  assert.equal(db.prepare("SELECT count(*) AS n FROM w5_formal_set").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM w5_formal_set_version").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM w5_material_operation WHERE operation = 'saveFormalQuestionSet'").get().n, 0);
  const optionalOnly = await call(ctx.base, "POST", "/question-sets", { key: randomUUID(), body: { title: "缺答案但仍可确认的合成题集", jobId: job.id, expectedJobRevision: initialRev, questionIds: [q1(job).id, q3(job).id] } });
  assert.equal(optionalOnly.status, 201);
  assert.equal(optionalOnly.data.data.items[1].status, "COMPLETE"); assert.equal(optionalOnly.data.data.items[1].content.answer.status, "MISSING");
  const supplement = (await upload(ctx, "ready")).data.data;
  const stale = await call(ctx.base, "POST", `/material-jobs/${job.id}/questions/${q2(job).id}/figures/fig-hypotenuse/supplement`, { key: randomUUID(), body: { expectedRevision: 1, attachmentId: supplement.id } });
  assert.equal(stale.status, 200); assert.equal(stale.data.data.status, "COMPLETE"); assert.equal(stale.data.data.revision, 2);
  assert.deepEqual(stale.data.data.content.figures[0], { id: "fig-hypotenuse", role: "REQUIRED", status: "PRESENT", caption: "直角边为 3 和 4 的三角形示意图", attachmentId: supplement.id });
  assert.equal(stale.data.data.source.revision, 2);
  const again = await call(ctx.base, "POST", `/material-jobs/${job.id}/questions/${q2(job).id}/figures/fig-hypotenuse/supplement`, { key: randomUUID(), body: { expectedRevision: 2, attachmentId: supplement.id } });
  assert.equal(again.status, 409); assert.equal(again.data.error.code, "INVALID_STATE");
  const oldRevisionConflict = await call(ctx.base, "POST", `/material-jobs/${job.id}/questions/${q2(job).id}/figures/fig-hypotenuse/supplement`, { key: randomUUID(), body: { expectedRevision: 1, attachmentId: supplement.id } });
  assert.equal(oldRevisionConflict.status, 409); assert.equal(oldRevisionConflict.data.error.code, "REVISION_CONFLICT");
  const refreshed = (await call(ctx.base, "GET", `/material-jobs/${job.id}`)).data.data;
  assert.equal(refreshed.revision, initialRev + 1); assert.equal(q2(refreshed).revision, 2); assert.equal(q2(refreshed).status, "COMPLETE");
  const saved = await call(ctx.base, "POST", "/question-sets", { key: randomUUID(), body: { title: "补图后的完整合成题集", jobId: job.id, expectedJobRevision: refreshed.revision, questionIds: [q1(refreshed).id, q2(refreshed).id] } });
  assert.equal(saved.status, 201); assert.equal(saved.data.data.items.length, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM w5_material_question_version WHERE question_id = ?").get(q2(job).id).n, 2);
});

test("T02 cross-account file references are rejected and never mutate the other owner's preview", async t => {
  const ctx = await harness(t);
  const { job } = await preview(ctx);
  const foreignImage = (await upload(ctx, "ready", { owner: "b" })).data.data;
  const attemptsBefore = ctx.candidate.storage.db.prepare("SELECT count(*) AS n FROM w5_material_question_version").get().n;
  const foreignSupplement = await call(ctx.base, "POST", `/material-jobs/${job.id}/questions/${q2(job).id}/figures/fig-hypotenuse/supplement`, { key: randomUUID(), body: { expectedRevision: 1, attachmentId: foreignImage.id } });
  assert.equal(foreignSupplement.status, 404); assert.equal(foreignSupplement.data.error.code, "RESOURCE_NOT_FOUND");
  const foreignJob = await call(ctx.base, "GET", `/material-jobs/${job.id}`, { owner: "b" });
  assert.equal(foreignJob.status, 404);
  const foreignSet = await call(ctx.base, "POST", "/question-sets", { key: randomUUID(), body: { title: "cross-owner", jobId: job.id, expectedJobRevision: job.revision, questionIds: [q1(job).id] } });
  assert.equal(foreignSet.status, 201);
  const setReadByOwner = await call(ctx.base, "GET", `/question-sets/${foreignSet.data.data.id}`);
  assert.equal(setReadByOwner.status, 200, "the creating synthetic owner can read its saved set");
  const setReadByOther = await call(ctx.base, "GET", `/question-sets/${foreignSet.data.data.id}`, { owner: "b" });
  assert.equal(setReadByOther.status, 404);
  assert.equal(ctx.candidate.storage.db.prepare("SELECT count(*) AS n FROM w5_formal_set_version").get().n, 1);
  assert.equal(ctx.candidate.storage.db.prepare("SELECT count(*) AS n FROM w5_material_question_version").get().n, attemptsBefore);
  assert.equal((await call(ctx.base, "GET", `/material-images/${foreignImage.id}`)).status, 404);
});

test("T01 manual correction is revisioned, stale writes conflict, and missing figure markers cannot be erased", async t => {
  const ctx = await harness(t);
  const { job } = await preview(ctx);
  const before = q1(job);
  const body = corrected(before);
  const first = await call(ctx.base, "PUT", `/material-jobs/${job.id}/questions/${before.id}`, { key: randomUUID(), body });
  assert.equal(first.status, 200); assert.equal(first.data.data.revision, 2);
  assert.equal(first.data.data.content.analysis, "人工复核：代入 x=3，f(3)=7。");
  const jobAfter = (await call(ctx.base, "GET", `/material-jobs/${job.id}`)).data.data;
  assert.equal(jobAfter.revision, job.revision + 1); assert.equal(q1(jobAfter).revision, 2);
  const stale = await call(ctx.base, "PUT", `/material-jobs/${job.id}/questions/${before.id}`, { key: randomUUID(), body });
  assert.equal(stale.status, 409); assert.equal(stale.data.error.code, "REVISION_CONFLICT");
  const droppedMarker = corrected(q2(job)); droppedMarker.figureRoles = [];
  const refused = await call(ctx.base, "PUT", `/material-jobs/${job.id}/questions/${q2(job).id}`, { key: randomUUID(), body: droppedMarker });
  assert.equal(refused.status, 400);
  const db = ctx.candidate.storage.db;
  const history = db.prepare("SELECT kind, content_json FROM w5_material_question_version WHERE owner_id = ? AND question_id = ? ORDER BY revision").all(OWNER, before.id);
  assert.deepEqual(history.map(row => row.kind), ["EXTRACTION", "CORRECTION"]);
  assert.equal(JSON.parse(history[0].content_json).stem[0].value, "已知一次函数 f(x)=2x+1，求 f(3) 的值。");
  assert.throws(() => db.prepare("UPDATE w5_material_question_version SET content_json = '{}' WHERE owner_id = ? AND question_id = ? AND revision = 1").run(OWNER, before.id), /immutable/);
  assert.throws(() => db.prepare("DELETE FROM w5_material_question_version WHERE owner_id = ? AND question_id = ? AND revision = 1").run(OWNER, before.id), /immutable/);
  const badAttachment = corrected(q2(job)); badAttachment.figureRoles = [{ id: "fig-hypotenuse", role: "REQUIRED" }];
  badAttachment.answer = { status: "PRESENT", text: "C" };
  const invalidContent = await call(ctx.base, "PUT", `/material-jobs/${job.id}/questions/${q2(job).id}`, { key: randomUUID(), body: { ...badAttachment, stem: [] } });
  assert.equal(invalidContent.status, 400);
});

test("T02 formal set save/read/update: same-key replay, idempotency conflict, stale revision, immutable historical snapshot and continuation from newest curated question", async t => {
  const ctx = await harness(t);
  const { job } = await preview(ctx);
  const firstKey = randomUUID();
  const createBody = { title: "合成高等数学题集", jobId: job.id, expectedJobRevision: job.revision, questionIds: [q1(job).id] };
  const created = await call(ctx.base, "POST", "/question-sets", { key: firstKey, body: createBody });
  assert.equal(created.status, 201);
  const set = created.data.data;
  assert.equal(set.revision, 1); assert.equal(set.status, "CONFIRMED"); assert.equal(set.items[0].content.stem[0].value, "已知一次函数 f(x)=2x+1，求 f(3) 的值。");
  const replay = await call(ctx.base, "POST", "/question-sets", { key: firstKey, body: createBody });
  assert.deepEqual(replay.data, created.data);
  assert.equal(ctx.candidate.storage.db.prepare("SELECT count(*) AS n FROM w5_formal_set").get().n, 1);
  assert.equal(ctx.candidate.storage.db.prepare("SELECT count(*) AS n FROM w5_formal_set_version").get().n, 1);
  const conflict = await call(ctx.base, "POST", "/question-sets", { key: firstKey, body: { ...createBody, title: "另一个标题" } });
  assert.equal(conflict.status, 409); assert.equal(conflict.data.error.code, "IDEMPOTENCY_CONFLICT");
  const editedQuestion = (await call(ctx.base, "PUT", `/material-jobs/${job.id}/questions/${q1(job).id}`, { key: randomUUID(), body: corrected(q1(job)) })).data.data;
  assert.equal(editedQuestion.revision, 2);
  const oldRead = await call(ctx.base, "GET", `/question-sets/${set.id}?revision=1`);
  assert.equal(oldRead.status, 200); assert.deepEqual(oldRead.data.data.items[0], created.data.data.items[0]);
  assert.equal(oldRead.data.data.items[0].revision, 1);
  const supplement = (await upload(ctx, "ready")).data.data;
  const fixedQ2 = (await call(ctx.base, "POST", `/material-jobs/${job.id}/questions/${q2(job).id}/figures/fig-hypotenuse/supplement`, { key: randomUUID(), body: { expectedRevision: 1, attachmentId: supplement.id } })).data.data;
  const freshJob = (await call(ctx.base, "GET", `/material-jobs/${job.id}`)).data.data;
  const staleUpdate = await call(ctx.base, "PUT", `/question-sets/${set.id}`, { key: randomUUID(), body: { expectedRevision: 99, title: "不应生效", questionIds: [q1(freshJob).id] } });
  assert.equal(staleUpdate.status, 409); assert.equal(staleUpdate.data.error.code, "REVISION_CONFLICT");
  const updateKey = randomUUID();
  const updateBody = { expectedRevision: 1, title: "合成高等数学题集（修订）", questionIds: [q1(freshJob).id, fixedQ2.id] };
  const updated = await call(ctx.base, "PUT", `/question-sets/${set.id}`, { key: updateKey, body: updateBody });
  assert.equal(updated.status, 200); assert.equal(updated.data.data.revision, 2); assert.equal(updated.data.data.title, "合成高等数学题集（修订）");
  assert.equal(updated.data.data.items[0].revision, 2); assert.equal(updated.data.data.items[1].revision, 2);
  assert.deepEqual((await call(ctx.base, "PUT", `/question-sets/${set.id}`, { key: updateKey, body: updateBody })).data, updated.data);
  const after = await call(ctx.base, "GET", `/question-sets/${set.id}`);
  assert.equal(after.data.data.revision, 2); assert.equal(after.data.data.items.length, 2);
  const stillOld = await call(ctx.base, "GET", `/question-sets/${set.id}?revision=1`);
  assert.equal(stillOld.data.data.items.length, 1); assert.equal(stillOld.data.data.items[0].revision, 1);
  assert.equal(stillOld.data.data.title, "合成高等数学题集");
  const db = ctx.candidate.storage.db;
  assert.equal(db.prepare("SELECT count(*) AS n FROM w5_formal_set_version WHERE owner_id = ? AND set_id = ?").get(OWNER, set.id).n, 2);
  assert.throws(() => db.prepare("UPDATE w5_formal_set_version SET title = 'tampered' WHERE owner_id = ? AND set_id = ? AND revision = 1").run(OWNER, set.id), /immutable/);
  assert.throws(() => db.prepare("DELETE FROM w5_formal_set_version WHERE owner_id = ? AND set_id = ? AND revision = 1").run(OWNER, set.id), /immutable/);
});

test("T01/T02 failure recovery: failure retains original and no partial questions; retry reuses same job and item id; abandon is final", async t => {
  const ctx = await harness(t);
  const attachment = (await upload(ctx, "retryOnce")).data.data;
  const queued = await enqueue(ctx, attachment.id);
  assert.equal(queued.status, 202); assert.equal(queued.data.data.status, "QUEUED");
  assert.equal(await ctx.candidate.processNextJob(), true);
  let job = (await call(ctx.base, "GET", `/material-jobs/${queued.data.data.id}`)).data.data;
  assert.equal(job.status, "FAILED"); assert.equal(job.failure.code, "ARCHIVE_TIMEOUT"); assert.equal(job.failure.retryable, true);
  assert.equal(job.questions.length, 0); assert.equal(job.attempts.length, 1); assert.equal(job.attempts[0].status, "FAILED");
  assert.deepEqual((await call(ctx.base, "GET", `/material-images/${attachment.id}/content`)).data, syntheticMaterialImage("retryOnce").bytes);
  assert.equal(ctx.candidate.storage.db.prepare("SELECT count(*) AS n FROM w5_material_question").get().n, 0);
  const staleRetry = await call(ctx.base, "POST", `/material-jobs/${job.id}/retry`, { key: randomUUID(), body: { expectedRevision: 1 } });
  assert.equal(staleRetry.status, 409); assert.equal(staleRetry.data.error.code, "REVISION_CONFLICT");
  const retryKey = randomUUID();
  const retry = await call(ctx.base, "POST", `/material-jobs/${job.id}/retry`, { key: retryKey, body: { expectedRevision: job.revision } });
  assert.equal(retry.status, 202); assert.equal(retry.data.data.id, job.id); assert.equal(retry.data.data.status, "QUEUED"); assert.equal(retry.data.data.failure, null);
  assert.deepEqual((await call(ctx.base, "POST", `/material-jobs/${job.id}/retry`, { key: retryKey, body: { expectedRevision: job.revision } })).data, retry.data);
  assert.equal(await ctx.candidate.processNextJob(), true);
  job = (await call(ctx.base, "GET", `/material-jobs/${job.id}`)).data.data;
  assert.equal(job.status, "READY"); assert.equal(job.questions.length, 1); assert.equal(job.questions[0].status, "COMPLETE"); assert.equal(job.recognition.liveAiUsed, false);
  assert.deepEqual(job.attempts.map(item => item.status), ["FAILED", "SUCCEEDED"]); assert.equal(job.attempts.length, 2);
  assert.equal(ctx.candidate.storage.db.prepare("SELECT count(*) AS n FROM w5_material_job").get().n, 1);
  assert.equal((await call(ctx.base, "POST", `/material-jobs/${job.id}/retry`, { key: randomUUID(), body: { expectedRevision: job.revision } })).data.error.code, "INVALID_STATE");
  const failing = await upload(ctx, "fail");
  const doomed = (await enqueue(ctx, failing.data.data.id)).data.data;
  assert.equal(await ctx.candidate.processNextJob(), true);
  const failed = (await call(ctx.base, "GET", `/material-jobs/${doomed.id}`)).data.data;
  assert.equal(failed.status, "FAILED");
  const abandonKey = randomUUID();
  const abandoned = await call(ctx.base, "POST", `/material-jobs/${failed.id}/abandon`, { key: abandonKey, body: { expectedRevision: failed.revision } });
  assert.equal(abandoned.status, 200); assert.equal(abandoned.data.data.status, "ABANDONED");
  assert.deepEqual((await call(ctx.base, "POST", `/material-jobs/${failed.id}/abandon`, { key: abandonKey, body: { expectedRevision: failed.revision } })).data, abandoned.data);
  assert.equal(await ctx.candidate.processNextJob(), false);
  assert.deepEqual((await call(ctx.base, "GET", `/material-images/${failing.data.data.id}/content`)).data, syntheticMaterialImage("fail").bytes);
});

test("T01 expired worker lease is reclaimable and a delayed old result is discarded, not committed", async t => {
  let now = 1000;
  let release; let calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const baseExtractor = createArchiveReplayExtractor();
  const extractor = { async extract(ctx) { calls++; if (calls === 1) await gate; return baseExtractor.extract(ctx); } };
  const ctx = await harness(t, { extractor, leaseMs: 100, clock: () => now });
  const image = (await upload(ctx, "ready")).data.data;
  const queued = (await enqueue(ctx, image.id)).data.data;
  const delayed = ctx.candidate.processNextJob();
  assert.equal(ctx.candidate.storage.db.prepare("SELECT status FROM w5_material_attempt").get().status, "PROCESSING");
  now += 101;
  assert.equal(await ctx.candidate.processNextJob(), true);
  let job = (await call(ctx.base, "GET", `/material-jobs/${queued.id}`)).data.data;
  assert.equal(job.status, "READY"); assert.equal(job.questions.length, 1); assert.deepEqual(job.attempts.map(item => item.status), ["LEASE_EXPIRED", "SUCCEEDED"]);
  release();
  assert.equal(await delayed, false);
  job = (await call(ctx.base, "GET", `/material-jobs/${queued.id}`)).data.data;
  assert.equal(job.status, "READY"); assert.equal(job.revision, 4); assert.equal(job.questions.length, 1); assert.equal(job.questions[0].revision, 1);
  const db = ctx.candidate.storage.db;
  assert.equal(db.prepare("SELECT count(*) AS n FROM w5_material_question_version").get().n, 1);
  assert.equal(db.prepare("SELECT status, failure_code FROM w5_material_attempt WHERE attempt_no = 1").get().status, "LEASE_EXPIRED");
  assert.equal(db.prepare("SELECT status, failure_code FROM w5_material_attempt WHERE attempt_no = 1").get().failure_code, "WORKER_LEASE_EXPIRED");
});

test("T02 database error inside a save rolls back head, snapshot and idempotency record together; same key succeeds after repair", async t => {
  const ctx = await harness(t);
  const { job } = await preview(ctx);
  const db = ctx.candidate.storage.db;
  db.exec("CREATE TRIGGER injected_save_failure BEFORE INSERT ON w5_formal_set_version BEGIN SELECT RAISE(ABORT, 'injected W5 save failure'); END");
  const key = randomUUID();
  const body = { title: "事务回滚合成题集", jobId: job.id, expectedJobRevision: job.revision, questionIds: [q1(job).id] };
  const failed = await call(ctx.base, "POST", "/question-sets", { key, body });
  assert.equal(failed.status, 503); assert.equal(failed.data.error.code, "SERVICE_UNAVAILABLE");
  assert.equal(db.prepare("SELECT count(*) AS n FROM w5_formal_set").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM w5_formal_set_version").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM w5_material_operation WHERE operation = 'saveFormalQuestionSet'").get().n, 0);
  db.exec("DROP TRIGGER injected_save_failure");
  const repaired = await call(ctx.base, "POST", "/question-sets", { key, body });
  assert.equal(repaired.status, 201); assert.equal(repaired.data.data.revision, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM w5_formal_set").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM w5_formal_set_version").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM w5_material_operation WHERE operation = 'saveFormalQuestionSet'").get().n, 1);
});

test("T01 full replay failure leaves a retryable failed job and W3/W4 tables are not touched", async t => {
  const ctx = await harness(t);
  const unknown = Buffer.from("RIFF\u0010\u0000\u0000\u0000WEBPVP8 synthetic bytes", "binary");
  const uploadResponse = await call(ctx.base, "POST", "/material-images", { key: randomUUID(), body: { fileName: "unknown.webp", mimeType: "image/webp", contentBase64: unknown.toString("base64") } });
  assert.equal(uploadResponse.status, 201);
  const queued = await enqueue(ctx, uploadResponse.data.data.id);
  assert.equal(queued.status, 202);
  assert.equal(await ctx.candidate.processNextJob(), true);
  const job = (await call(ctx.base, "GET", `/material-jobs/${queued.data.data.id}`)).data.data;
  assert.equal(job.status, "FAILED"); assert.equal(job.failure.code, "ARCHIVE_REPLAY_UNAVAILABLE"); assert.equal(job.failure.retryable, true);
  assert.equal(job.questions.length, 0);
  const tables = ctx.candidate.storage.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(row => row.name);
  assert.ok(tables.every(name => !/^(AccountMistake|knowledge_system|knowledge_version_node)$/.test(name)));
  assert.equal(ctx.candidate.storage.db.prepare("PRAGMA user_version").get().user_version, 2);
  assert.equal(ctx.candidate.storage.db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
});

test("T01 domain boundary enforces the 20 MiB official image limit, 100-question selection limit and PNG signature", () => {
  assert.equal(MAX_IMAGE_BYTES, 20 * 1024 * 1024);
  assert.equal(MAX_QUESTIONS_PER_JOB, 100);
  const exact = Buffer.alloc(MAX_IMAGE_BYTES);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(exact);
  const accepted = normalizeUpload({ fileName: "boundary.png", mimeType: "image/png", contentBase64: exact.toString("base64") });
  assert.equal(accepted.byteSize, 20 * 1024 * 1024);
  const tooLarge = Buffer.concat([exact, Buffer.from([0])]);
  assert.throws(() => normalizeUpload({ fileName: "boundary.png", mimeType: "image/png", contentBase64: tooLarge.toString("base64") }),
    error => error instanceof AppError && error.status === 413 && error.code === "FILE_TOO_LARGE");
  assert.throws(() => normalizeUpload({ fileName: "mismatch.png", mimeType: "image/png", contentBase64: Buffer.from("RIFF0000WEBPdata").toString("base64") }),
    error => error instanceof AppError && error.status === 415 && error.code === "UNSUPPORTED_MEDIA_TYPE");
  assert.doesNotThrow(() => normalizeQuestionIds(Array.from({ length: 100 }, (_, i) => `q${i}`)));
  assert.throws(() => normalizeQuestionIds(Array.from({ length: 101 }, (_, i) => `q${i}`)),
    error => error instanceof AppError && error.status === 400);
});

test("W5 candidate migrates its own v1 SQLite in place without dropping legacy data, and rejects another application database", t => {
  const dir = mkdtempSync(join(tmpdir(), "w5-material-migrate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "isolated.w5.sqlite");
  const legacy = new DatabaseSync(file);
  legacy.exec("PRAGMA application_id = 0x4b465735;");
  legacy.exec(readFileSync(new URL("./001-isolated.sql", import.meta.url), "utf8"));
  legacy.exec("PRAGMA user_version = 1;");
  legacy.prepare("INSERT INTO practice_document VALUES (?, ?, ?, ?)").run("sets", "synthetic-owner-a", "legacy-set", JSON.stringify({ id: "legacy-set", value: "retained" }));
  legacy.close();
  const upgraded = openPracticeDatabase(file);
  assert.equal(upgraded.db.prepare("PRAGMA user_version").get().user_version, 2);
  assert.equal(upgraded.db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  assert.deepEqual(upgraded.stores.sets.get(JSON.stringify(["synthetic-owner-a", "legacy-set"])), { id: "legacy-set", value: "retained" });
  assert.equal(upgraded.db.prepare("SELECT count(*) AS n FROM w5_material_image").get().n, 0);
  upgraded.db.close();
  const foreign = join(dir, "foreign.w5.sqlite");
  const other = new DatabaseSync(foreign);
  other.exec("PRAGMA application_id = 12345; PRAGMA user_version = 1;");
  other.close();
  assert.throws(() => openPracticeDatabase(foreign), /Unsupported W5 database/);
});
