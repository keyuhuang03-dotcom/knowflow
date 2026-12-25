import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createArchiveReplayExtractor, syntheticMaterialImage } from "./material-fixtures.mjs";
import { createMaterialCandidate } from "./material-server.mjs";

// Isolated T01/T02 acceptance only. Every dependency is local and synthetic: a real loopback HTTP
// server, a fresh temporary SQLite database, generated PNG bytes, and in-memory test tokens.
// No W3/W4 database, real account, provider key or paid AI is opened or called.
const tokens = { "synthetic-owner-a-token": "synthetic-owner-a", "synthetic-owner-b-token": "synthetic-owner-b" };
const checks = [];
const requests = [];
const check = (name, condition, detail = {}) => {
  if (!condition) throw new Error(`Acceptance check failed: ${name}`);
  checks.push({ name, ...detail });
};
const same = (left, right, message) => assert.deepEqual(left, right, message);
const dir = mkdtempSync(join(tmpdir(), "w5-material-http-"));
const file = join(dir, "material-isolated.w5.sqlite");
const candidate = createMaterialCandidate({
  file,
  authenticate(req) {
    const header = req.headers.authorization ?? "";
    return header.startsWith("Bearer ") ? tokens[header.slice(7)] ?? null : null;
  },
});
let base;
let stepNo = 0;
async function call(method, path, { owner = "a", key, body } = {}) {
  const headers = {};
  if (owner) headers.Authorization = `Bearer synthetic-owner-${owner}-token`;
  if (key) headers["Idempotency-Key"] = key;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const type = response.headers.get("content-type") ?? "";
  const data = type.includes("json") ? await response.json() : Buffer.from(await response.arrayBuffer());
  const entry = { seq: ++stepNo, method, path, owner, status: response.status };
  if (data?.error?.code) entry.errorCode = data.error.code;
  requests.push(entry);
  return { status: response.status, data, headers: response.headers, type };
}
const media = variant => syntheticMaterialImage(variant);
async function upload(variant, owner = "a") {
  const image = media(variant);
  return call("POST", "/material-images", { owner, key: randomUUID(), body: {
    fileName: image.fileName, mimeType: image.mimeType, contentBase64: image.contentBase64,
  } });
}
const q = (job, key) => job.questions.find(item => item.source.sourceKey === key);
const Q1 = "replay:algebra:1", Q2 = "replay:geometry:2", Q3 = "replay:arithmetic:3";
let transcript;
try {
  await new Promise((resolve, reject) => {
    candidate.server.once("error", reject);
    candidate.server.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${candidate.server.address().port}/api/v1/practice`;
  const db = candidate.storage.db;

  // Authentication and private original bytes.
  check("missing session rejected", (await call("GET", "/material-images/not-present", { owner: null })).status === 401);
  const uploadKey = randomUUID();
  const uploadBody = {
    fileName: media("partial").fileName, mimeType: media("partial").mimeType, contentBase64: media("partial").contentBase64,
  };
  const original = await call("POST", "/material-images", { key: uploadKey, body: uploadBody });
  check("synthetic PNG uploaded through real HTTP", original.status === 201, { digest: original.data.data.sha256, bytes: original.data.data.byteSize });
  check("digest matches generated source", original.data.data.sha256 === media("partial").sha256);
  same((await call("POST", "/material-images", { key: uploadKey, body: uploadBody })).data, original.data, "same-key upload replay");
  check("same-key upload replay returns original", true);
  check("upload idempotency row reused", db.prepare("SELECT count(*) AS n FROM w5_material_image").get().n === 1);
  check("changed input under same idempotency key conflicts",
    (await call("POST", "/material-images", { key: uploadKey, body: { ...uploadBody, fileName: "changed.png" } })).data.error.code === "IDEMPOTENCY_CONFLICT");
  const imageId = original.data.data.id;
  const content = await call("GET", `/material-images/${imageId}/content`);
  check("private original bytes round trip", content.status === 200 && Buffer.compare(content.data, media("partial").bytes) === 0);
  check("original response is private", content.headers.get("cache-control") === "private, no-store" && content.type === "image/png");
  const otherSameKey = await call("POST", "/material-images", { owner: "b", key: uploadKey, body: { ...uploadBody, fileName: "other.png" } });
  check("idempotency is scoped by real synthetic owner principal", otherSameKey.status === 201 && otherSameKey.data.data.id !== imageId);
  check("cross-account original content hidden", (await call("GET", `/material-images/${imageId}/content`, { owner: "b" })).status === 404);

  // Queue and explicitly non-live archived replay.
  const live = await call("POST", "/material-jobs", { key: randomUUID(), body: { attachmentId: imageId, mode: "LIVE_AI" } });
  check("live paid mode is explicitly disabled", live.status === 400 && live.data.error.code === "LIVE_AI_NOT_ENABLED");
  check("live attempt did not create a job", db.prepare("SELECT count(*) AS n FROM w5_material_job").get().n === 0);
  const queued = await call("POST", "/material-jobs", { key: randomUUID(), body: { attachmentId: imageId, mode: "ARCHIVE_REPLAY" } });
  check("job queued for isolated worker", queued.status === 202 && queued.data.data.status === "QUEUED");
  check("foreign owner cannot enqueue another owner's image",
    (await call("POST", "/material-jobs", { owner: "b", key: randomUUID(), body: { attachmentId: imageId, mode: "ARCHIVE_REPLAY" } })).status === 404);
  const jobId = queued.data.data.id;
  check("worker processed one queued job", await candidate.processNextJob() === true);
  let job = (await call("GET", `/material-jobs/${jobId}`)).data.data;
  const extractedRevision = job.revision;
  const initialCounts = { ...job.counts };
  const q1extract = q(job, Q1), q2 = q(job, Q2), q3 = q(job, Q3);
  check("archived multi-question preview returned", job.status === "PARTIAL" && job.questions.length === 3 && job.counts.incompleteQuestions === 1,
    { jobStatus: job.status, counts: job.counts, archive: job.recognition.archive });
  check("archive is not represented as live AI", job.recognition.mode === "ARCHIVE_REPLAY" && job.recognition.liveAiUsed === false);
  check("required figure is marked missing", q2.status === "INCOMPLETE" && q2.content.figures.length === 1 &&
    q2.content.figures[0].role === "REQUIRED" && q2.content.figures[0].status === "MISSING" && q2.content.figures[0].attachmentId === undefined);
  check("optional missing figure does not invent image or block question", q3.status === "COMPLETE" && q3.optionalMissingFigureIds.includes("fig-optional") &&
    !q3.content.figures.some(figure => figure.id === "fig-optional" && figure.status === "PRESENT"));
  check("missing answer is preserved as missing", q3.content.answer.status === "MISSING" && q3.content.answer.text === "" && q3.content.analysis === "");
  same((await call("GET", `/material-images/${imageId}/content`)).data, media("partial").bytes, "extract leaves original untouched");
  check("extract leaves original bytes untouched", true);

  // Manual correction is versioned and cannot erase a required missing marker.
  const correctedQ1 = await call("PUT", `/material-jobs/${jobId}/questions/${q1extract.id}`, { key: randomUUID(), body: {
    expectedRevision: q1extract.revision,
    stem: [{ kind: "text", value: "人工修订：一次函数 f(x)=2x+1，计算 f(3)。" }],
    options: q1extract.content.options, answer: q1extract.content.answer,
    analysis: "人工复核：代入 x=3，f(3)=7。", figureRoles: q1extract.content.figures.map(figure => ({ id: figure.id, role: figure.role })),
  } });
  check("manual correction creates next immutable question revision", correctedQ1.status === 200 && correctedQ1.data.data.revision === 2 &&
    correctedQ1.data.data.content.analysis.includes("人工复核"));
  const staleCorrection = await call("PUT", `/material-jobs/${jobId}/questions/${q1extract.id}`, { key: randomUUID(), body: {
    expectedRevision: 1, stem: [{ kind: "text", value: "不应覆盖" }], options: q1extract.content.options,
    answer: q1extract.content.answer, analysis: "旧版本提交", figureRoles: [],
  } });
  check("stale manual correction is rejected", staleCorrection.status === 409 && staleCorrection.data.error.code === "REVISION_CONFLICT");
  const erased = await call("PUT", `/material-jobs/${jobId}/questions/${q2.id}`, { key: randomUUID(), body: {
    expectedRevision: q2.revision, stem: q2.content.stem, options: q2.content.options, answer: q2.content.answer,
    analysis: q2.content.analysis, figureRoles: [],
  } });
  check("missing-figure marker cannot be erased by correction", erased.status === 400);
  job = (await call("GET", `/material-jobs/${jobId}`)).data.data;
  check("job revision advances with correction", job.revision === extractedRevision + 1 && q(job, Q1).revision === 2 && q(job, Q2).revision === 1);

  // Required missing blocks the entire save, without partial rows or a consumed idempotency key.
  const blockedKey = randomUUID();
  const blockedBody = { title: "缺必图阻断（合成）", jobId, expectedJobRevision: job.revision,
    questionIds: [q(job, Q1).id, q(job, Q2).id] };
  const blocked = await call("POST", "/question-sets", { key: blockedKey, body: blockedBody });
  check("required missing figure blocks formal save", blocked.status === 409 && blocked.data.error.code === "INCOMPLETE_REQUIRED_FIGURES");
  check("blocked save leaves no set/version/idempotency row",
    db.prepare("SELECT count(*) AS n FROM w5_formal_set").get().n === 0 &&
    db.prepare("SELECT count(*) AS n FROM w5_formal_set_version").get().n === 0 &&
    db.prepare("SELECT count(*) AS n FROM w5_material_operation WHERE operation = 'saveFormalQuestionSet'").get().n === 0);

  // Optional absence is allowed and remains visible in the confirmed snapshot.
  const createKey = randomUUID();
  const createBody = { title: "合成图片提题正式题集", jobId, expectedJobRevision: job.revision,
    questionIds: [q(job, Q1).id, q(job, Q3).id] };
  const created = await call("POST", "/question-sets", { key: createKey, body: createBody });
  const set = created.data.data;
  check("confirm/save allowed with optional missing figure and missing answer", created.status === 201 && set.revision === 1 &&
    set.status === "CONFIRMED" && set.items.length === 2 && set.items[1].status === "COMPLETE" && set.items[1].content.answer.status === "MISSING");
  same((await call("POST", "/question-sets", { key: createKey, body: createBody })).data, created.data, "same-key formal save replay");
  check("same-key formal save returns identical response", true);
  check("formal save materializes one set and one version", db.prepare("SELECT count(*) AS n FROM w5_formal_set").get().n === 1 &&
    db.prepare("SELECT count(*) AS n FROM w5_formal_set_version").get().n === 1);
  const keyReuse = await call("POST", "/question-sets", { key: createKey, body: { ...createBody, title: "不同标题" } });
  check("changed formal-save payload under same key conflicts", keyReuse.status === 409 && keyReuse.data.error.code === "IDEMPOTENCY_CONFLICT");
  const originalRead = await call("GET", `/question-sets/${set.id}`);
  check("saved formal set reads back for owner", originalRead.status === 200 && originalRead.data.data.title === createBody.title &&
    originalRead.data.data.revision === 1 && originalRead.data.data.items.length === 2);
  check("other account cannot read formal set", (await call("GET", `/question-sets/${set.id}`, { owner: "b" })).status === 404);

  // Cross-account image cannot fill a required slot; own image can, with replay and stale-state rules.
  const readyA = (await upload("ready", "a")).data.data;
  const readyB = (await upload("ready", "b")).data.data;
  const foreignSupplement = await call("POST", `/material-jobs/${jobId}/questions/${q2.id}/figures/fig-hypotenuse/supplement`, {
    key: randomUUID(), body: { expectedRevision: 1, attachmentId: readyB.id },
  });
  check("foreign-account image reference rejected without mutation", foreignSupplement.status === 404 &&
    db.prepare("SELECT count(*) AS n FROM w5_material_question_version WHERE question_id = ?").get(q2.id).n === 1);
  const supplementKey = randomUUID();
  const supplementBody = { expectedRevision: 1, attachmentId: readyA.id };
  const supplemented = await call("POST", `/material-jobs/${jobId}/questions/${q2.id}/figures/fig-hypotenuse/supplement`, { key: supplementKey, body: supplementBody });
  check("own synthetic image fills required figure", supplemented.status === 200 && supplemented.data.data.revision === 2 &&
    supplemented.data.data.status === "COMPLETE" &&
    supplemented.data.data.content.figures[0].status === "PRESENT" &&
    supplemented.data.data.content.figures[0].attachmentId === readyA.id);
  same((await call("POST", `/material-jobs/${jobId}/questions/${q2.id}/figures/fig-hypotenuse/supplement`, { key: supplementKey, body: supplementBody })).data,
    supplemented.data, "same-key supplement replay");
  check("same-key supplement replay returns identical response", true);
  check("stale supplement attempt rejected", (await call("POST", `/material-jobs/${jobId}/questions/${q2.id}/figures/fig-hypotenuse/supplement`, {
    key: randomUUID(), body: { expectedRevision: 1, attachmentId: readyA.id },
  })).data.error.code === "REVISION_CONFLICT");
  check("supplement attachment remains private", (await call("GET", `/material-images/${readyA.id}/content`, { owner: "b" })).status === 404);
  job = (await call("GET", `/material-jobs/${jobId}`)).data.data;
  check("corrected and supplemented revision is readable", job.revision === extractedRevision + 2 && q(job, Q2).revision === 2 && q(job, Q2).status === "COMPLETE");

  // Publish a new formal snapshot with the fixed geometry and the optional-missing item.
  const updateKey = randomUUID();
  const updateBody = { expectedRevision: 1, title: "合成图片提题正式题集（补图后）",
    questionIds: [q(job, Q1).id, q(job, Q2).id, q(job, Q3).id] };
  const updated = await call("PUT", `/question-sets/${set.id}`, { key: updateKey, body: updateBody });
  check("formal set v2 published after supplement", updated.status === 200 && updated.data.data.revision === 2 &&
    updated.data.data.title === updateBody.title && updated.data.data.items.length === 3 &&
    updated.data.data.items.map(item => item.revision).join(",") === "2,2,1");
  same((await call("PUT", `/question-sets/${set.id}`, { key: updateKey, body: updateBody })).data, updated.data, "same-key set update replay");
  check("same-key update replay returns identical response", true);
  check("stale formal-set update rejected", (await call("PUT", `/question-sets/${set.id}`, {
    key: randomUUID(), body: { expectedRevision: 1, title: "过期更新", questionIds: [q(job, Q1).id] },
  })).data.error.code === "REVISION_CONFLICT");
  const latest = (await call("GET", `/question-sets/${set.id}`)).data.data;
  const oldVersion = (await call("GET", `/question-sets/${set.id}?revision=1`)).data.data;
  check("latest set head is v2", latest.revision === 2 && latest.items.length === 3);
  same(oldVersion.items, set.items, "v1 items preserved");
  same(oldVersion.title, set.title, "v1 title preserved");
  check("published v1 snapshot remains unchanged after v2", oldVersion.revision === 1 && oldVersion.title === createBody.title && oldVersion.items.length === 2);
  check("formal versions preserved", db.prepare("SELECT count(*) AS n FROM w5_formal_set_version WHERE set_id = ?").get(set.id).n === 2);
  const q1History = db.prepare("SELECT kind, revision FROM w5_material_question_version WHERE owner_id = ? AND question_id = ? ORDER BY revision").all("synthetic-owner-a", q1extract.id);
  same(q1History.map(row => ({ kind: row.kind, revision: row.revision })), [{ kind: "EXTRACTION", revision: 1 }, { kind: "CORRECTION", revision: 2 }], "immutable question history");
  check("question extraction and correction revisions both retained", true);
  function immutable(sql, parameters) {
    try { db.prepare(sql).run(...parameters); return false; }
    catch (error) { return /immutable/i.test(error.message); }
  }
  check("published formal-set version cannot be updated", immutable("UPDATE w5_formal_set_version SET title = 'tampered' WHERE owner_id = ? AND set_id = ? AND revision = 1", ["synthetic-owner-a", set.id]));
  check("published formal-set version cannot be deleted", immutable("DELETE FROM w5_formal_set_version WHERE owner_id = ? AND set_id = ? AND revision = 1", ["synthetic-owner-a", set.id]));
  check("extracted question version cannot be overwritten", immutable("UPDATE w5_material_question_version SET content_json = '{}' WHERE owner_id = ? AND question_id = ? AND revision = 1", ["synthetic-owner-a", q1extract.id]));
  check("extracted question version cannot be deleted", immutable("DELETE FROM w5_material_question_version WHERE owner_id = ? AND question_id = ? AND revision = 1", ["synthetic-owner-a", q1extract.id]));

  // A forced database failure inside the save must roll back head, version and idempotency together.
  const countsBefore = {
    sets: db.prepare("SELECT count(*) AS n FROM w5_formal_set").get().n,
    versions: db.prepare("SELECT count(*) AS n FROM w5_formal_set_version").get().n,
    operations: db.prepare("SELECT count(*) AS n FROM w5_material_operation WHERE operation = 'saveFormalQuestionSet'").get().n,
  };
  db.exec("CREATE TRIGGER synthetic_save_failure BEFORE INSERT ON w5_formal_set_version BEGIN SELECT RAISE(ABORT, 'injected W5 acceptance transaction failure'); END");
  const txKey = randomUUID();
  const txBody = { title: "注入事务失败（合成）", jobId, expectedJobRevision: job.revision, questionIds: [q(job, Q1).id] };
  const txFailed = await call("POST", "/question-sets", { key: txKey, body: txBody });
  const countsAfterFailure = {
    sets: db.prepare("SELECT count(*) AS n FROM w5_formal_set").get().n,
    versions: db.prepare("SELECT count(*) AS n FROM w5_formal_set_version").get().n,
    operations: db.prepare("SELECT count(*) AS n FROM w5_material_operation WHERE operation = 'saveFormalQuestionSet'").get().n,
  };
  check("injected transaction failure becomes sanitized 503", txFailed.status === 503 && txFailed.data.error.code === "SERVICE_UNAVAILABLE");
  same(countsAfterFailure, countsBefore, "failed transaction leaves no partial head/version/idempotency");
  check("transaction rollback leaves no half-written relation", Object.values(countsAfterFailure).every((value, index) => value === Object.values(countsBefore)[index]), countsBefore);
  db.exec("DROP TRIGGER synthetic_save_failure");
  const repaired = await call("POST", "/question-sets", { key: txKey, body: txBody });
  check("same idempotency key succeeds after transaction repair", repaired.status === 201 && repaired.data.data.revision === 1 &&
    repaired.data.data.items.length === 1 && repaired.data.data.title === txBody.title);
  check("successful retry materializes exactly one head/version/idempotency record",
    db.prepare("SELECT count(*) AS n FROM w5_formal_set").get().n === countsBefore.sets + 1 &&
    db.prepare("SELECT count(*) AS n FROM w5_formal_set_version").get().n === countsBefore.versions + 1 &&
    db.prepare("SELECT count(*) AS n FROM w5_material_operation WHERE operation = 'saveFormalQuestionSet'").get().n === countsBefore.operations + 1);

  // Worker failure keeps only original + failed attempt; same job recovers idempotently.
  const retryImage = await upload("retryOnce");
  check("retryOnce fixture stored as private original", retryImage.status === 201);
  const retryQueued = await call("POST", "/material-jobs", { key: randomUUID(), body: { attachmentId: retryImage.data.data.id, mode: "ARCHIVE_REPLAY" } });
  check("retryOnce job queued", retryQueued.status === 202);
  check("worker first attempt processed", await candidate.processNextJob() === true);
  const failedJobId = retryQueued.data.data.id;
  let failedJob = (await call("GET", `/material-jobs/${failedJobId}`)).data.data;
  check("first worker attempt fails explicitly and retryably", failedJob.status === "FAILED" && failedJob.failure.code === "ARCHIVE_TIMEOUT" &&
    failedJob.failure.retryable === true && failedJob.questions.length === 0 && failedJob.attempts[0].status === "FAILED");
  same((await call("GET", `/material-images/${retryImage.data.data.id}/content`)).data, media("retryOnce").bytes, "original retained after worker failure");
  check("worker failure retains original bytes", true);
  check("stale retry request rejected", (await call("POST", `/material-jobs/${failedJobId}/retry`, { key: randomUUID(), body: { expectedRevision: 1 } })).data.error.code === "REVISION_CONFLICT");
  const retryKey = randomUUID();
  const retryBody = { expectedRevision: failedJob.revision };
  const retried = await call("POST", `/material-jobs/${failedJobId}/retry`, { key: retryKey, body: retryBody });
  check("failed job retries in place with same job ID", retried.status === 202 && retried.data.data.id === failedJobId &&
    retried.data.data.status === "QUEUED" && retried.data.data.failure === null);
  same((await call("POST", `/material-jobs/${failedJobId}/retry`, { key: retryKey, body: retryBody })).data, retried.data, "same-key retry replay");
  check("same-key retry replay identical", true);
  check("worker recovered on second attempt", await candidate.processNextJob() === true);
  failedJob = (await call("GET", `/material-jobs/${failedJobId}`)).data.data;
  check("retry recovers same job with one structured complete question", failedJob.status === "READY" && failedJob.questions.length === 1 &&
    failedJob.questions[0].status === "COMPLETE" && failedJob.recognition.liveAiUsed === false &&
    failedJob.attempts.map(item => item.status).join(",") === "FAILED,SUCCEEDED");
  check("retry does not duplicate job rows", db.prepare("SELECT count(*) AS n FROM w5_material_job").get().n === 2);
  check("completed job cannot retry again", (await call("POST", `/material-jobs/${failedJobId}/retry`, {
    key: randomUUID(), body: { expectedRevision: failedJob.revision },
  })).data.error.code === "INVALID_STATE");

  // Non-retryable terminal abandon is idempotent and does not delete the original.
  const failImage = await upload("fail");
  const doomed = (await call("POST", "/material-jobs", { key: randomUUID(), body: { attachmentId: failImage.data.data.id, mode: "ARCHIVE_REPLAY" } })).data.data;
  check("always-failing fixture processed", await candidate.processNextJob() === true);
  const failedAgain = (await call("GET", `/material-jobs/${doomed.id}`)).data.data;
  check("failed worker job exposes stable reason and retry policy", failedAgain.status === "FAILED" &&
    typeof failedAgain.failure.code === "string" && typeof failedAgain.failure.retryable === "boolean" && failedAgain.questions.length === 0);
  const abandonKey = randomUUID();
  const abandonBody = { expectedRevision: failedAgain.revision };
  const abandoned = await call("POST", `/material-jobs/${doomed.id}/abandon`, { key: abandonKey, body: abandonBody });
  same((await call("POST", `/material-jobs/${doomed.id}/abandon`, { key: abandonKey, body: abandonBody })).data, abandoned.data, "same-key abandon replay");
  check("failed job can be explicitly abandoned and replayed", abandoned.status === 200 && abandoned.data.data.status === "ABANDONED");
  same((await call("GET", `/material-images/${failImage.data.data.id}/content`)).data, media("fail").bytes, "original kept after abandon");
  check("worker failure or abandon does not remove original", true);
  check("no queued work remains", await candidate.processNextJob() === false);

  // Isolation boundaries and inheritance boundaries.
  check("cross-account preview hidden", (await call("GET", `/material-jobs/${jobId}`, { owner: "b" })).status === 404);
  check("cross-account job reuse rejected",
    (await call("POST", "/question-sets", { owner: "b", key: randomUUID(), body: { title: "越权保存", jobId,
      expectedJobRevision: job.revision, questionIds: [q(job, Q1).id] } })).status === 404);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(row => row.name);
  check("isolated database contains only dedicated W5 candidate schema",
    db.prepare("PRAGMA application_id").get().application_id === 0x4b465735 && db.prepare("PRAGMA user_version").get().user_version === 2 &&
    tables.every(name => !/^(AccountMistake|knowledge_system|knowledge_version_node)$/.test(name)), { tables });
  const actualPath = realpathSync(file);
  check("database is a fresh real file outside every W3/W4 runtime directory",
    actualPath.toLowerCase().startsWith(realpathSync(tmpdir()).toLowerCase()) && !actualPath.toLowerCase().includes("w3-") && !actualPath.toLowerCase().includes("w4-"));
  transcript = {
    acceptance: "W5-B.T01/T02 isolated real-HTTP acceptance",
    generatedAt: new Date().toISOString(), baseUrl: base, database: actualPath, mode: "ARCHIVE_REPLAY", liveAiUsed: false,
    result: "PASS", checksPassed: checks.length, requestsIssued: requests.length,
    checks, requests,
    summary: {
      uploadedOriginalSha256: original.data.data.sha256, uploadedOriginalBytes: original.data.data.byteSize,
      previewStatus: "PARTIAL", previewCounts: initialCounts, finalJobCounts: job.counts,
      questionHistories: db.prepare("SELECT question_id, kind, revision FROM w5_material_question_version WHERE owner_id = ? ORDER BY question_id, revision").all("synthetic-owner-a")
        .map(row => ({ questionId: row.question_id, kind: row.kind, revision: row.revision })),
      confirmedSet: { id: set.id, v1Revision: 1, v2Revision: 2, v1Items: 2, v2Items: 3 },
      rollbackCountsBefore: countsBefore, rollbackCountsAfterFailure: countsAfterFailure,
      retryAttempts: failedJob.attempts.map(item => item.status), abandonedFailure: failedAgain.failure, abandonedStatus: abandoned.data.data.status,
      workerJobs: db.prepare("SELECT count(*) AS n FROM w5_material_job").get().n,
      formalSets: db.prepare("SELECT count(*) AS n FROM w5_formal_set").get().n,
      publishedFormalVersions: db.prepare("SELECT count(*) AS n FROM w5_formal_set_version").get().n,
    },
  };
  if (process.env.W5_HTTP_EVIDENCE) writeFileSync(process.env.W5_HTTP_EVIDENCE, `${JSON.stringify(transcript, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify(transcript)}\n`);
} finally {
  await candidate.close();
  rmSync(dir, { recursive: true, force: true });
}
