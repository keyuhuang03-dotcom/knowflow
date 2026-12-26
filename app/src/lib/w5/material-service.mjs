import { randomUUID } from "node:crypto";
import {
  AppError, MAX_IMAGE_BYTES, MAX_QUESTIONS_PER_JOB, canonical, digest, normalizeContent, normalizeQuestionIds,
  normalizeTitle, normalizeUpload, normalizedJobMode, nowIso, questionView,
} from "./material-domain.mjs";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ID = /^[a-z0-9-]{1,64}$/i;
const RETRYABLE_FAILURES = new Set(["ARCHIVE_REPLAY_UNAVAILABLE", "ARCHIVE_TIMEOUT", "EXTRACTOR_UNAVAILABLE", "EXTRACTION_FAILED", "NO_VALID_QUESTIONS"]);
const failure = (status, code, message = code) => [status, { error: { code, message } }];
const success = (status, data) => [status, { data }];
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value, allowed) => isObject(value) && Object.keys(value).every(key => allowed.includes(key));

/**
 * Owner-scoped T01/T02 domain service. All methods are synchronous except the worker method,
 * which performs one async extraction attempt on a durable lease and then commits atomically.
 */
export function createMaterialService({ db, transaction, extractor, maxImageBytes = MAX_IMAGE_BYTES, leaseMs = 60000, clock = () => Date.now() } = {}) {
  if (!db || typeof transaction !== "function" || typeof extractor?.extract !== "function") {
    throw new Error("Material service requires SQLite, transaction and explicit replay extractor");
  }
  if (!Number.isSafeInteger(maxImageBytes) || maxImageBytes < 1 || maxImageBytes > MAX_IMAGE_BYTES) {
    throw new Error("Invalid material image limit");
  }
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new Error("Invalid worker lease");

  const q = sql => db.prepare(sql);
  const imageMeta = q(`SELECT id, file_name, mime_type, byte_size, sha256, created_at FROM w5_material_image WHERE owner_id = ? AND id = ?`);
  const imageBytes = q(`SELECT file_name, mime_type, byte_size, sha256, content, created_at FROM w5_material_image WHERE owner_id = ? AND id = ?`);
  const insertImage = q(`INSERT INTO w5_material_image(owner_id,id,file_name,mime_type,byte_size,sha256,content,created_at) VALUES(?,?,?,?,?,?,?,?)`);
  const ownImage = q(`SELECT 1 AS ok FROM w5_material_image WHERE owner_id = ? AND id = ?`);
  const opGet = q(`SELECT fingerprint, status, reply_json FROM w5_material_operation WHERE owner_id = ? AND idempotency_key = ?`);
  const opPut = q(`INSERT INTO w5_material_operation(owner_id,idempotency_key,operation,fingerprint,status,reply_json,created_at) VALUES(?,?,?,?,?,?,?)`);
  const jobGet = q(`SELECT * FROM w5_material_job WHERE owner_id = ? AND id = ?`);
  const insertJob = q(`INSERT INTO w5_material_job(owner_id,id,source_attachment_id,mode,status,revision,notices_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`);
  const questionRows = q(`SELECT q.id, q.source_key, q.created_at, v.revision, v.content_json
    FROM w5_material_question q JOIN w5_material_question_version v
      ON v.owner_id = q.owner_id AND v.question_id = q.id
      AND v.revision = (SELECT MAX(v2.revision) FROM w5_material_question_version v2 WHERE v2.owner_id = q.owner_id AND v2.question_id = q.id)
    WHERE q.owner_id = ? AND q.job_id = ? AND q.active = 1 ORDER BY q.source_key`);
  const questionById = q(`SELECT q.id, q.job_id, q.source_key, q.created_at, v.revision, v.content_json
    FROM w5_material_question q JOIN w5_material_question_version v
      ON v.owner_id = q.owner_id AND v.question_id = q.id
      AND v.revision = (SELECT MAX(v2.revision) FROM w5_material_question_version v2 WHERE v2.owner_id = q.owner_id AND v2.question_id = q.id)
    WHERE q.owner_id = ? AND q.job_id = ? AND q.id = ? AND q.active = 1`);
  const attemptsForJob = q(`SELECT attempt_no, status, started_at, lease_expires_at, finished_at, failure_code FROM w5_material_attempt WHERE owner_id = ? AND job_id = ? ORDER BY attempt_no`);
  const attemptsCount = q(`SELECT COALESCE(MAX(attempt_no),0) AS n FROM w5_material_attempt WHERE owner_id = ? AND job_id = ?`);
  const nextRevision = q(`SELECT COALESCE(MAX(revision),0) + 1 AS n FROM w5_material_question_version WHERE owner_id = ? AND question_id = ?`);
  const questionMaster = q(`SELECT id FROM w5_material_question WHERE owner_id = ? AND job_id = ? AND source_key = ?`);
  const insertQuestion = q(`INSERT INTO w5_material_question(owner_id,id,job_id,source_key,active,created_at,updated_at) VALUES(?,?,?,?,1,?,?)`);
  const reactivateQuestion = q(`UPDATE w5_material_question SET active = 1, updated_at = ? WHERE owner_id = ? AND id = ?`);
  const withdrawQuestion = q(`UPDATE w5_material_question SET active = 0, updated_at = ? WHERE owner_id = ? AND id = ? AND active = 1`);
  const insertVersion = q(`INSERT INTO w5_material_question_version(owner_id,question_id,revision,job_id,kind,content_json,created_at) VALUES(?,?,?,?,?,?,?)`);
  const touchQuestion = q(`UPDATE w5_material_question SET updated_at = ? WHERE owner_id = ? AND id = ?`);
  const updateJob = q(`UPDATE w5_material_job SET status = ?, revision = ?, failure_code = ?, archive_id = ?, archive_version = ?, notices_json = ?, updated_at = ? WHERE owner_id = ? AND id = ? AND revision = ?`);
  const claimAttemptInsert = q(`INSERT INTO w5_material_attempt(owner_id,job_id,attempt_no,status,lease_token,started_at,lease_expires_at) VALUES(?,?,?,?,?,?,?)`);
  const finishAttempt = q(`UPDATE w5_material_attempt SET status = ?, finished_at = ?, failure_code = ? WHERE owner_id = ? AND job_id = ? AND attempt_no = ? AND lease_token = ? AND status = 'PROCESSING'`);
  const listExpired = q(`SELECT j.owner_id, j.id, j.revision, j.status, a.attempt_no, a.lease_token
    FROM w5_material_job j JOIN w5_material_attempt a ON a.owner_id = j.owner_id AND a.job_id = j.id
      AND a.attempt_no = (SELECT MAX(a2.attempt_no) FROM w5_material_attempt a2 WHERE a2.owner_id = j.owner_id AND a2.job_id = j.id)
    WHERE j.mode = 'ARCHIVE_REPLAY' AND a.status = 'PROCESSING' AND a.lease_expires_at <= ? LIMIT 1`);
  const listQueued = q(`SELECT owner_id, id, revision, status FROM w5_material_job WHERE mode = 'ARCHIVE_REPLAY' AND status = 'QUEUED' ORDER BY updated_at, rowid LIMIT 1`);
  const getHead = q(`SELECT * FROM w5_formal_set WHERE owner_id = ? AND id = ?`);
  const insertHead = q(`INSERT INTO w5_formal_set(owner_id,id,current_revision,created_at,updated_at) VALUES(?,?,?,?,?)`);
  const bumpHead = q(`UPDATE w5_formal_set SET current_revision = ?, updated_at = ? WHERE owner_id = ? AND id = ? AND current_revision = ?`);
  const getSetVersion = q(`SELECT * FROM w5_formal_set_version WHERE owner_id = ? AND set_id = ? AND revision = ?`);
  const insertSetVersion = q(`INSERT INTO w5_formal_set_version(owner_id,set_id,revision,title,source_job_id,source_job_revision,snapshot_json,created_at) VALUES(?,?,?,?,?,?,?,?)`);

  const imageView = row => ({
    id: row.id, fileName: row.file_name, mimeType: row.mime_type, byteSize: row.byte_size,
    sha256: row.sha256, createdAt: nowIso(row.created_at),
  });
  const attachmentExists = (owner, id) => Boolean(ownImage.get(owner, id));
  const parseContent = row => JSON.parse(row.content_json);
  const questionSource = (row, job) => ({ kind: "material-image", jobId: job.id, attachmentId: job.source_attachment_id, sourceKey: row.source_key, page: 1 });
  const activeQuestionViews = (owner, job) => questionRows.all(owner, job.id).map(row =>
    questionView(row.id, row.revision, parseContent(row), questionSource(row, job), nowIso(row.created_at)));
  const attemptViews = (owner, jobId) => attemptsForJob.all(owner, jobId).map(row => ({
    attemptNo: row.attempt_no, status: row.status, startedAt: nowIso(row.started_at),
    finishedAt: row.finished_at == null ? null : nowIso(row.finished_at),
    failureCode: row.failure_code,
    ...(row.status === "PROCESSING" ? { leaseExpiresAt: nowIso(row.lease_expires_at) } : {}),
  }));

  function jobView(owner, job) {
    const source = imageMeta.get(owner, job.source_attachment_id);
    const questions = activeQuestionViews(owner, job);
    const live = job.recognition_origin === "LIVE_DEEPSEEK";
    const retryable = job.status === "FAILED" && job.mode === "ARCHIVE_REPLAY" && RETRYABLE_FAILURES.has(job.failure_code);
    return {
      id: job.id, revision: job.revision, status: job.status, mode: job.mode,
      recognition: {
        mode: job.mode, liveAiUsed: live,
        archive: job.mode === "ARCHIVE_REPLAY" && job.archive_id ? { archiveId: job.archive_id, archiveVersion: job.archive_version } : null,
        ...(live ? {
          origin: "LIVE_DEEPSEEK", provider: job.recognition_provider,
          model: job.recognition_model, uncertainty: job.recognition_uncertainty,
        } : {}),
      },
      source: {
        attachmentId: source.id, fileName: source.file_name, mimeType: source.mime_type,
        byteSize: source.byte_size, sha256: source.sha256,
      },
      failure: job.status === "FAILED" ? {
        code: job.failure_code, retryable,
        message: job.mode === "LIVE_AI"
          ? "实时AI识别失败，已保留原图和失败记录；付费调用不会自动重试"
          : "图片资料识别失败，已保留原图和失败记录，可重试或放弃",
      } : null,
      notices: JSON.parse(job.notices_json),
      questions,
      counts: {
        activeQuestions: questions.length,
        completeQuestions: questions.filter(item => item.status === "COMPLETE").length,
        incompleteQuestions: questions.filter(item => item.status === "INCOMPLETE").length,
        missingAnswerQuestions: questions.filter(item => item.content.answer.status === "MISSING").length,
      },
      attempts: attemptViews(owner, job.id),
      createdAt: nowIso(job.created_at), updatedAt: nowIso(job.updated_at),
    };
  }

  function setView(row, snapshotJson) {
    return {
      id: row.set_id, revision: row.revision, status: "CONFIRMED", title: row.title,
      source: { kind: "material-intake", jobId: row.source_job_id, jobRevision: row.source_job_revision },
      items: JSON.parse(snapshotJson), createdAt: nowIso(row.created_at),
    };
  }

  function runWrite(owner, idempotencyKey, operation, fingerprintInput, action) {
    if (typeof idempotencyKey !== "string" || !UUID.test(idempotencyKey)) throw new AppError(400, "INVALID_REQUEST", "写请求必须带 UUID Idempotency-Key");
    const key = idempotencyKey.toLowerCase();
    const fingerprint = digest({ operation, input: fingerprintInput });
    return transaction(() => {
      const existing = opGet.get(owner, key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) return failure(409, "IDEMPOTENCY_CONFLICT");
        return [existing.status, JSON.parse(existing.reply_json)];
      }
      const result = action();
      if (result[0] < 300) opPut.run(owner, key, operation, fingerprint, result[0], JSON.stringify(result[1]), clock());
      return result;
    });
  }

  function expectRevision(value) {
    if (!Number.isSafeInteger(value) || value < 1) throw new AppError(400, "INVALID_REQUEST", "expectedRevision 必须是正整数");
    return value;
  }
  function requireJob(owner, id) {
    if (typeof id !== "string" || !ID.test(id)) throw new AppError(400, "INVALID_REQUEST");
    const job = jobGet.get(owner, id);
    if (!job) throw new AppError(404, "RESOURCE_NOT_FOUND", "资料任务不存在");
    return job;
  }
  function requireQuestion(owner, job, questionId) {
    if (typeof questionId !== "string" || !ID.test(questionId)) throw new AppError(400, "INVALID_REQUEST");
    const row = questionById.get(owner, job.id, questionId);
    if (!row) throw new AppError(404, "RESOURCE_NOT_FOUND", "题目草稿不存在");
    return row;
  }
  function editable(job) {
    if (!["PARTIAL", "READY"].includes(job.status)) throw new AppError(409, "INVALID_STATE", "只有已产出可用预览的任务可校对或补图");
  }

  return {
    uploadImage(owner, key, input) {
      const upload = normalizeUpload(input, maxImageBytes);
      return runWrite(owner, key, "uploadMaterialImage", { fileName: upload.fileName, mimeType: upload.mimeType, sha256: upload.sha256, byteSize: upload.byteSize }, () => {
        const id = randomUUID();
        const createdAt = clock();
        insertImage.run(owner, id, upload.fileName, upload.mimeType, upload.byteSize, upload.sha256, upload.bytes, createdAt);
        return success(201, { id, fileName: upload.fileName, mimeType: upload.mimeType, byteSize: upload.byteSize, sha256: upload.sha256, createdAt: nowIso(createdAt) });
      });
    },
    getImage(owner, id) {
      const row = imageMeta.get(owner, id);
      return row ? success(200, imageView(row)) : failure(404, "RESOURCE_NOT_FOUND");
    },
    getImageContent(owner, id) {
      const row = imageBytes.get(owner, id);
      return row ? { mimeType: row.mime_type, bytes: Buffer.from(row.content), sha256: row.sha256 } : null;
    },
    createJob(owner, key, input) {
      if (!only(input, ["attachmentId", "mode"]) || typeof input.attachmentId !== "string" || !ID.test(input.attachmentId)) throw new AppError(400, "INVALID_REQUEST");
      const mode = normalizedJobMode(input.mode);
      return runWrite(owner, key, "createMaterialJob", { attachmentId: input.attachmentId, mode }, () => {
        if (!attachmentExists(owner, input.attachmentId)) throw new AppError(404, "RESOURCE_NOT_FOUND", "图片资料不存在");
        const id = randomUUID();
        const now = clock();
        insertJob.run(owner, id, input.attachmentId, mode, "QUEUED", 1, "[]", now, now);
        return success(202, jobView(owner, jobGet.get(owner, id)));
      });
    },
    getJob(owner, id) { const job = jobGet.get(owner, id); return job ? success(200, jobView(owner, job)) : failure(404, "RESOURCE_NOT_FOUND"); },
    retryJob(owner, key, id, input) {
      if (!only(input, ["expectedRevision"])) throw new AppError(400, "INVALID_REQUEST");
      const expectedRevision = expectRevision(input.expectedRevision);
      return runWrite(owner, key, "retryMaterialJob", { id, expectedRevision }, () => {
        const job = requireJob(owner, id);
        if (job.mode === "LIVE_AI") throw new AppError(409, "INVALID_STATE", "实时AI任务不会自动或手动重试；如需再次识别请重新创建任务");
        if (job.status !== "FAILED") throw new AppError(409, "INVALID_STATE", "只有失败任务可以重试");
        if (job.revision !== expectedRevision) throw new AppError(409, "REVISION_CONFLICT", "任务已变化，请刷新后重试");
        const now = clock();
        updateJob.run("QUEUED", job.revision + 1, null, job.archive_id, job.archive_version, job.notices_json, now, owner, id, job.revision);
        return success(202, jobView(owner, jobGet.get(owner, id)));
      });
    },
    abandonJob(owner, key, id, input) {
      if (!only(input, ["expectedRevision"])) throw new AppError(400, "INVALID_REQUEST");
      const expectedRevision = expectRevision(input.expectedRevision);
      return runWrite(owner, key, "abandonMaterialJob", { id, expectedRevision }, () => {
        const job = requireJob(owner, id);
        if (job.status !== "FAILED") throw new AppError(409, "INVALID_STATE", "只有明确失败的任务可以放弃");
        if (job.revision !== expectedRevision) throw new AppError(409, "REVISION_CONFLICT", "任务已变化，请刷新后重试");
        const now = clock();
        updateJob.run("ABANDONED", job.revision + 1, job.failure_code, job.archive_id, job.archive_version, job.notices_json, now, owner, id, job.revision);
        return success(200, jobView(owner, jobGet.get(owner, id)));
      });
    },
    correctQuestion(owner, key, jobId, questionId, input) {
      if (!only(input, ["expectedRevision", "stem", "options", "answer", "analysis", "figureRoles"]) || !Array.isArray(input.figureRoles)) throw new AppError(400, "INVALID_REQUEST");
      const expectedRevision = expectRevision(input.expectedRevision);
      return runWrite(owner, key, "correctMaterialQuestion", { jobId, questionId, ...input }, () => {
        const job = requireJob(owner, jobId); editable(job);
        const row = requireQuestion(owner, job, questionId);
        if (row.revision !== expectedRevision) throw new AppError(409, "REVISION_CONFLICT", "题目草稿已有新版本");
        const current = parseContent(row);
        const roles = new Map(input.figureRoles.map(item => [item?.id, item?.role]));
        if (roles.size !== current.figures.length || current.figures.some(figure => !roles.has(figure.id)) || input.figureRoles.some(item => !only(item, ["id", "role"]))) {
          throw new AppError(400, "INVALID_REQUEST", "figureRoles 必须完整列出当前题目的插图ID及角色");
        }
        const figures = current.figures.map(figure => ({ ...figure, role: roles.get(figure.id) }));
        const nextContent = normalizeContent({ stem: input.stem, options: input.options, answer: input.answer, analysis: input.analysis, figures }, id => attachmentExists(owner, id));
        const now = clock(); const revision = row.revision + 1;
        insertVersion.run(owner, row.id, revision, job.id, "CORRECTION", JSON.stringify(nextContent), now);
        touchQuestion.run(now, owner, row.id);
        updateJob.run(job.status, job.revision + 1, job.failure_code, job.archive_id, job.archive_version, job.notices_json, now, owner, job.id, job.revision);
        return success(200, questionView(row.id, revision, nextContent, questionSource(row, job), nowIso(row.created_at)));
      });
    },
    supplementFigure(owner, key, jobId, questionId, figureId, input) {
      if (!only(input, ["expectedRevision", "attachmentId"]) || typeof input.attachmentId !== "string" || !ID.test(input.attachmentId)) throw new AppError(400, "INVALID_REQUEST");
      const expectedRevision = expectRevision(input.expectedRevision);
      return runWrite(owner, key, "supplementMaterialFigure", { jobId, questionId, figureId, ...input }, () => {
        const job = requireJob(owner, jobId); editable(job);
        const row = requireQuestion(owner, job, questionId);
        if (row.revision !== expectedRevision) throw new AppError(409, "REVISION_CONFLICT", "题目草稿已有新版本");
        const current = parseContent(row);
        const figure = current.figures.find(item => item.id === figureId);
        if (!figure) throw new AppError(404, "RESOURCE_NOT_FOUND", "缺图标记不存在");
        if (figure.attachmentId) throw new AppError(409, "INVALID_STATE", "该插图已有有效引用，不能再次补充");
        if (!attachmentExists(owner, input.attachmentId)) throw new AppError(404, "RESOURCE_NOT_FOUND", "补充图片不存在");
        const nextContent = normalizeContent({ ...current, figures: current.figures.map(item => item.id === figureId ? { ...item, attachmentId: input.attachmentId } : item) }, id => attachmentExists(owner, id));
        const now = clock(); const revision = row.revision + 1;
        insertVersion.run(owner, row.id, revision, job.id, "SUPPLEMENT", JSON.stringify(nextContent), now);
        touchQuestion.run(now, owner, row.id);
        updateJob.run(job.status, job.revision + 1, job.failure_code, job.archive_id, job.archive_version, job.notices_json, now, owner, job.id, job.revision);
        return success(200, questionView(row.id, revision, nextContent, questionSource(row, job), nowIso(row.created_at)));
      });
    },
    createSet(owner, key, input) {
      if (!only(input, ["title", "jobId", "expectedJobRevision", "questionIds"])) throw new AppError(400, "INVALID_REQUEST");
      const title = normalizeTitle(input.title); const questionIds = normalizeQuestionIds(input.questionIds); const expectedJobRevision = expectRevision(input.expectedJobRevision);
      return runWrite(owner, key, "saveFormalQuestionSet", { ...input, title }, () => {
        const job = requireJob(owner, input.jobId);
        if (!["PARTIAL", "READY"].includes(job.status)) throw new AppError(409, "INVALID_STATE", "任务尚无可用题目预览");
        if (job.revision !== expectedJobRevision) throw new AppError(409, "REVISION_CONFLICT", "题目预览已变化，请刷新后确认");
        const byId = new Map(activeQuestionViews(owner, job).map(item => [item.id, item]));
        if (questionIds.some(id => !byId.has(id))) throw new AppError(400, "INVALID_REQUEST", "questionIds 必须来自当前任务的有效预览");
        const items = questionIds.map(id => byId.get(id));
        const incomplete = items.filter(item => item.status === "INCOMPLETE");
        if (incomplete.length) throw new AppError(409, "INCOMPLETE_REQUIRED_FIGURES", `有 ${incomplete.length} 题缺少必要插图，需补图或舍弃该题后才能确认入正式题集`);
        const now = clock(); const id = randomUUID();
        insertHead.run(owner, id, 1, now, now);
        insertSetVersion.run(owner, id, 1, title, job.id, job.revision, JSON.stringify(items), now);
        return success(201, setView(getSetVersion.get(owner, id, 1), JSON.stringify(items)));
      });
    },
    getSet(owner, id, revision = null) {
      if (typeof id !== "string" || !ID.test(id)) throw new AppError(400, "INVALID_REQUEST");
      const head = getHead.get(owner, id);
      if (!head) return failure(404, "RESOURCE_NOT_FOUND");
      const target = revision ?? head.current_revision;
      if (!Number.isSafeInteger(target) || target < 1) throw new AppError(400, "INVALID_REQUEST");
      const row = getSetVersion.get(owner, id, target);
      return row ? success(200, setView(row, row.snapshot_json)) : failure(404, "RESOURCE_NOT_FOUND");
    },
    updateSet(owner, key, id, input) {
      if (!only(input, ["expectedRevision", "title", "questionIds"]) || typeof id !== "string" || !ID.test(id)) throw new AppError(400, "INVALID_REQUEST");
      const expectedRevision = expectRevision(input.expectedRevision); const title = normalizeTitle(input.title); const questionIds = normalizeQuestionIds(input.questionIds);
      return runWrite(owner, key, "reviseFormalQuestionSet", { id, expectedRevision, title, questionIds }, () => {
        const head = getHead.get(owner, id);
        if (!head) throw new AppError(404, "RESOURCE_NOT_FOUND", "正式题集不存在");
        if (head.current_revision !== expectedRevision) throw new AppError(409, "REVISION_CONFLICT", "正式题集已有新版本");
        const currentVersion = getSetVersion.get(owner, id, head.current_revision);
        const job = requireJob(owner, currentVersion.source_job_id);
        if (!["PARTIAL", "READY"].includes(job.status)) throw new AppError(409, "INVALID_STATE", "来源任务当前不可编辑");
        const byId = new Map(activeQuestionViews(owner, job).map(item => [item.id, item]));
        if (questionIds.some(qid => !byId.has(qid))) throw new AppError(400, "INVALID_REQUEST", "修改题集只能选择来源任务的当前有效预览");
        const items = questionIds.map(qid => byId.get(qid));
        if (items.some(item => item.status === "INCOMPLETE")) throw new AppError(409, "INCOMPLETE_REQUIRED_FIGURES", "正式题集不能包含缺少必要插图的题目");
        const now = clock(); const revision = head.current_revision + 1;
        insertSetVersion.run(owner, id, revision, title, job.id, job.revision, JSON.stringify(items), now);
        if (!bumpHead.run(revision, now, owner, id, head.current_revision).changes) throw new AppError(409, "REVISION_CONFLICT");
        return success(200, setView(getSetVersion.get(owner, id, revision), JSON.stringify(items)));
      });
    },
    async processNextJob() {
      const claimed = transaction(() => {
        const now = clock();
        const row = listQueued.get() ?? listExpired.get(now);
        if (!row) return null;
        if (row.status === "PROCESSING") {
          finishAttempt.run("LEASE_EXPIRED", now, "WORKER_LEASE_EXPIRED", row.owner_id, row.id, row.attempt_no, row.lease_token);
        }
        const job = jobGet.get(row.owner_id, row.id);
        const attemptNo = attemptsCount.get(row.owner_id, row.id).n + 1;
        const token = randomUUID();
        claimAttemptInsert.run(row.owner_id, row.id, attemptNo, "PROCESSING", token, now, now + leaseMs);
        const notice = job.notices_json;
        const changed = updateJob.run("PROCESSING", job.revision + 1, null, job.archive_id, job.archive_version, notice, now, job.owner_id, job.id, job.revision);
        if (!changed.changes) throw new Error("Material job lease raced with another revision");
        const source = imageBytes.get(row.owner_id, job.source_attachment_id);
        const attachment = { id: job.source_attachment_id, fileName: source.file_name, mimeType: source.mime_type, byteSize: source.byte_size, sha256: source.sha256, bytes: Buffer.from(source.content) };
        return { owner: row.owner_id, jobId: job.id, attemptNo, token, job, attachment };
      });
      if (!claimed) return false;
      let result;
      try {
        result = await extractor.extract(claimed);
      } catch (error) {
        result = { __failed: true, code: typeof error?.code === "string" && /^[A-Z_]{2,64}$/.test(error.code) ? error.code : "EXTRACTION_FAILED" };
      }
      let outcome;
      try { outcome = this._finalize(claimed, result); }
      catch { outcome = this._finalize(claimed, { __failed: true, code: "EXTRACTION_FAILED" }); }
      return Boolean(outcome);
    },
    _finalize(claimed, result) {
      return transaction(() => {
        const { owner, jobId, attemptNo, token } = claimed;
        const now = clock();
        const job = jobGet.get(owner, jobId);
        const attempt = db.prepare(`SELECT status, lease_token, lease_expires_at FROM w5_material_attempt WHERE owner_id = ? AND job_id = ? AND attempt_no = ?`).get(owner, jobId, attemptNo);
        if (!attempt || attempt.status !== "PROCESSING" || attempt.lease_token !== token || attempt.lease_expires_at <= now || job.status !== "PROCESSING") return false;
        const failed = code => {
          const safeCode = RETRYABLE_FAILURES.has(code) ? code : "EXTRACTION_FAILED";
          if (!finishAttempt.run("FAILED", now, safeCode, owner, jobId, attemptNo, token).changes) return false;
          updateJob.run("FAILED", job.revision + 1, safeCode, job.archive_id, job.archive_version, "[]", now, owner, jobId, job.revision);
          return true;
        };
        if (result?.__failed) return failed(result.code);
        if (!isObject(result) || !Array.isArray(result.questions) || typeof result.archiveId !== "string" || result.archiveId.length < 1 || result.archiveId.length > 128 ||
          typeof result.archiveVersion !== "string" || result.archiveVersion.length < 1 || result.archiveVersion.length > 128 || !["READY", "PARTIAL"].includes(result.outcome)) return failed("EXTRACTION_FAILED");
        const accepted = [];
        let omitted = Number.isSafeInteger(result.omittedCount) && result.omittedCount > 0 ? result.omittedCount : 0;
        const seen = new Set();
        for (const raw of result.questions) {
          if (accepted.length >= MAX_QUESTIONS_PER_JOB) { omitted++; continue; }
          try {
            if (!only(raw, ["sourceKey", "content"]) || typeof raw.sourceKey !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(raw.sourceKey) || seen.has(raw.sourceKey)) { omitted++; continue; }
            const content = normalizeContent(raw.content, id => attachmentExists(owner, id));
            seen.add(raw.sourceKey); accepted.push({ sourceKey: raw.sourceKey, content });
          } catch { omitted++; }
        }
        if (!accepted.length) return failed("NO_VALID_QUESTIONS");
        const status = result.outcome === "READY" && omitted === 0 && accepted.length === result.questions.length ? "READY" : "PARTIAL";
        const notices = status === "PARTIAL" ? ["POSSIBLE_OMISSIONS"] : [];
        const existing = new Map(db.prepare(`SELECT id, source_key FROM w5_material_question WHERE owner_id = ? AND job_id = ?`).all(owner, jobId).map(row => [row.source_key, row.id]));
        for (const raw of accepted) {
          let id = existing.get(raw.sourceKey);
          if (id) reactivateQuestion.run(now, owner, id); else {
            id = randomUUID();
            insertQuestion.run(owner, id, jobId, raw.sourceKey, now, now);
          }
          const revision = nextRevision.get(owner, id).n;
          insertVersion.run(owner, id, revision, jobId, "EXTRACTION", JSON.stringify(raw.content), now);
        }
        const kept = new Set(accepted.map(item => item.sourceKey));
        for (const [sourceKey, id] of existing) if (!kept.has(sourceKey)) withdrawQuestion.run(now, owner, id);
        if (!finishAttempt.run("SUCCEEDED", now, null, owner, jobId, attemptNo, token).changes) return false;
        const updated = updateJob.run(status, job.revision + 1, null, result.archiveId, result.archiveVersion, JSON.stringify(notices), now, owner, jobId, job.revision);
        if (!updated.changes) throw new Error("Material job update lost its lease");
        return true;
      });
    },
    async drain(max = 100) {
      let processed = 0;
      while (processed < max && await this.processNextJob()) processed++;
      return processed;
    },
  };
}
