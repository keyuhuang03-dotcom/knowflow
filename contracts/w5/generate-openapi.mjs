import { writeFileSync } from "node:fs";
const text = { type: "string", minLength: 1 };
const rev = { type: "integer", minimum: 1 };
const enumeration = (...values) => ({ type: "string", enum: values });
const ref = name => ({ $ref: "#/components/schemas/" + name });
const list = (items, minItems = 0) => ({ type: "array", items, minItems });
const record = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const nullable = schema => ({ anyOf: [schema, { type: "null" }] });
const schemas = {
  Error: record({ error: record({ code: enumeration("INVALID_REQUEST", "SESSION_INVALID", "RESOURCE_NOT_FOUND", "NO_ELIGIBLE_QUESTIONS", "ASSET_RULES_UNAVAILABLE", "REVISION_CONFLICT", "IDEMPOTENCY_CONFLICT", "INVALID_STATE", "EXPORT_UNAVAILABLE", "SERVICE_UNAVAILABLE", "FILE_TOO_LARGE", "UNSUPPORTED_MEDIA_TYPE", "LIVE_AI_NOT_ENABLED", "INCOMPLETE_REQUIRED_FIGURES", "MISTAKE_NOT_ELIGIBLE", "CATALOG_SCOPE_INVALID", "MISTAKE_HISTORY_RETAINED", "AUTH_REQUIRED", "REVIEW_SHEET_STALE", "REVIEW_SHEET_EMPTY", "REVIEW_SHEET_SELECTION_INVALID", "REVIEW_SHEET_SOURCE_UNAVAILABLE", "REVIEW_SHEET_TOO_LARGE"), message: text, requestId: text }) }),
  Block: record({ kind: enumeration("text", "latex", "image"), value: text }),
  AssetRef: record({ kind: enumeration("mistake", "question-set", "understanding", "note"), id: text, revision: rev }),
  MistakeReturn: record({ itemId: text, attemptRevision: rev, judgmentRevision: rev, subjectId: text, catalogVersion: text, nodeIds: { ...list(text, 1), maxItems: 3, uniqueItems: true } }),
  MistakeReturnProvenance: record({ source: ref("AssetRef"), itemId: text, setId: text, setRevision: rev, attemptId: text, attemptRevision: rev, judgmentId: text, judgmentRevision: rev, referenceRevision: rev, subjectId: text, catalogVersion: text, nodeIds: list(text, 1) }),
  MistakeReturnReceipt: record({ mistakeId: text, created: { type: "boolean" }, provenance: ref("MistakeReturnProvenance") }),
  Selection: record({ subjectId: text, catalogVersion: text, nodeIds: list(text), limit: { type: "integer", minimum: 1, maximum: 50 } }),
  Item: record({ id: text, blocks: list(ref("Block"), 1), source: ref("AssetRef"), referenceRevision: rev }),
  Set: { ...record({ id: text, revision: rev, title: text, items: list(ref("Item"), 1), deletedAt: nullable(text) }, ["id", "revision", "title", "items"]), description: "A revision is immutable. deletedAt is a logical tombstone; the latest deleted revision is omitted from normal lists and cannot start attempts." },
  Attempt: record({ id: text, revision: rev, status: enumeration("IN_PROGRESS", "SUBMITTED"), setId: text, setRevision: rev, items: list(ref("Item"), 1), answers: list(ref("Answer")) }),
  Start: record({ setId: text, setRevision: rev }),
  EditSet: record({ expectedRevision: rev, title: text, itemIds: list(text, 1) }),
  Answer: record({ itemId: text, text: { type: "string", maxLength: 12000 }, attachmentIds: list(text) }),
  Save: record({ expectedRevision: rev, answers: list(ref("Answer")) }),
  Transition: record({ expectedRevision: rev }),
  Judgment: record({ expectedRevision: { type: "integer", minimum: 0 }, itemId: text, outcome: enumeration("CORRECT", "INCORRECT", "UNDETERMINED"), rationale: text, referenceRevision: rev }),
  Grade: record({ id: text, attemptId: text, submissionRevision: rev, revision: rev, answer: ref("Answer"), referenceRevision: rev, outcome: enumeration("CORRECT", "INCORRECT", "UNDETERMINED"), rationale: text, gradingMode: enumeration("MANUAL"), supersedesGradeId: text }, ["id", "attemptId", "submissionRevision", "revision", "answer", "referenceRevision", "outcome", "rationale", "gradingMode"]),
  AutoGrade: record({ id: text, attemptId: text, itemId: text, submissionRevision: rev, revision: rev, answer: ref("Answer"), referenceRevision: rev, outcome: enumeration("CORRECT", "INCORRECT"), gradingMode: enumeration("AUTO"), reason: enumeration("OBJECTIVE_OPTION_EXACT") }),
  GradingState: record({ itemId: text, status: enumeration("AUTO_GRADED", "MANUAL_GRADED", "NEEDS_MANUAL"), outcome: nullable(enumeration("CORRECT", "INCORRECT", "UNDETERMINED")), gradingMode: nullable(enumeration("AUTO", "MANUAL")), referenceRevision: nullable(rev), manualOverridesAuto: { type: "boolean" } }),
  ExportSource: { oneOf: [record({ kind: enumeration("authority"), scope: ref("Selection") }), record({ kind: enumeration("question-set"), setId: text, setRevision: rev, attemptId: text }, ["kind", "setId", "setRevision"])], description: "Authority selection or an immutable question-set snapshot. Supplying setId+setRevision selects the snapshot; scope alone selects live read-only authority assets. attemptId is only valid with that exact set/version." },
  Export: { ...record({ title: text, scope: ref("Selection"), sections: list(enumeration("definition", "formula", "understanding", "note", "mistake", "cause", "answer"), 1), layout: enumeration("FOLLOW_QUESTION", "AT_END"), setId: text, setRevision: rev, attemptId: text }, ["title", "sections", "layout"]), description: "At least one of scope or setId+setRevision is required. Never invent a catalogVersion for snapshot exports. Schema-level source selection is enforced by the handler." },
  Preview: record({ title: text, layout: enumeration("FOLLOW_QUESTION", "AT_END"), items: list(ref("Item"), 1), references: list(ref("Reference")), source: ref("ExportSource") }),
  RefEdit: record({ itemId: text, expectedRevision: rev, text }),
  Reference: record({ itemId: text, revision: rev, text }),
  History: record({ attempt: ref("Attempt"), grades: list(ref("Grade")), references: list(ref("Reference")), autoGrades: list(ref("AutoGrade")), gradingStates: list(ref("GradingState")) }),
  ExportJob: record({ id: text, status: enumeration("QUEUED", "RUNNING", "READY", "FAILED"), layout: enumeration("FOLLOW_QUESTION", "AT_END"), pageFormat: enumeration("A4_PORTRAIT"), revision: rev, source: ref("ExportSource") }, ["id", "status", "layout", "pageFormat"]),
};
const endpoints = [
  ["/sets", "post", "composePracticeSet", "Selection", "Set", 201],
  ["/sets/{id}", "get", "getPracticeSet", null, "Set", 200],
  ["/sets/{id}", "put", "revisePracticeSet", "EditSet", "Set", 200],
  ["/sets/{id}", "delete", "deletePracticeSet", "Transition", "Set", 200],
  ["/sets/{id}/items", "post", "addPracticeSetItems", "ExtendSet", "Set", 200],
  ["/attempts", "post", "startPracticeAttempt", "Start", "Attempt", 201],
  ["/attempts/{id}", "get", "getPracticeAttempt", null, "Attempt", 200],
  ["/attempts/{id}/answers", "put", "savePracticeAnswers", "Save", "Attempt", 200],
  ["/attempts/{id}/submission", "post", "submitPracticeAttempt", "Transition", "Attempt", 200],
  ["/attempts/{id}/judgments", "post", "recordManualJudgment", "Judgment", "Grade", 201],
  ["/attempts/{id}/mistakes", "post", "returnPracticeMistake", "MistakeReturn", "MistakeReturnReceipt", 201],
  ["/attempts/{id}/history", "get", "getAttemptHistory", null, "History", 200],
  ["/attempts/{id}/references", "post", "reviseReference", "RefEdit", "Reference", 201],
  ["/export-preview", "post", "previewA4Export", "Export", "Preview", 200],
  ["/exports", "post", "requestA4Export", "Export", "ExportJob", 202],
  ["/exports/{id}", "get", "getA4Export", null, "ExportJob", 200],
  ["/exports/{id}/retry", "post", "retryA4Export", "Transition", "ExportJob", 202],
  ["/exports/{id}/content", "get", "downloadA4Export", null, "PDF", 200],
];
const media = schema => ({ "application/json": { schema } });
const paths = {};
for (const [path, method, operationId, input, output, status] of endpoints) {
  const parameters = path.includes("{id}") ? [{ name: "id", in: "path", required: true, schema: text }] : [];
  if (input) parameters.push({ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", format: "uuid" } });
  const responses = Object.fromEntries([400, 401, 404, 409, 503].map(code => [code, { description: "Candidate error", content: media(ref("Error")) }]));
  responses[status] = { description: "Success", content: output === "PDF"
    ? { "application/pdf": { schema: { type: "string", format: "binary" } } }
    : media(record({ data: ref(output) })) };
  (paths["/api/v1/practice" + path] ??= {})[method] = { operationId, parameters, responses,
    ...(input ? { requestBody: { required: true, content: media(ref(input)) } } : {}) };
}
// W5-B.T01/T02 material intake and formal question sets (same owner scope and /api/v1/practice prefix).
// ExtendSet deliberately uses immutable Material snapshot ids; it never mutates that source.
schemas.ExtendSet = record({ expectedRevision: rev, materialSetId: text, materialSetRevision: rev, questionIds: { ...list(text, 1), maxItems: 100, uniqueItems: true } });
// Existing compatibility facade used by the reviewed W5 practice flow. Keeping it in the
// generator (not only in the checked-in artifact) makes the frozen route reproducible.
schemas.ComposePracticeSetFromMaterial = record({ materialSetId: text, materialSetRevision: rev });
schemas.ComposePracticeSetFromMistakes = record({
  subjectId: text, catalogVersion: text, title: { ...text, maxLength: 80 },
  mistakeIds: { ...list(text, 1), maxItems: 50, uniqueItems: true },
});
const nonNegative = { type: "integer", minimum: 0 };
const materialSchemas = {
  MaterialImage: record({ id: text, fileName: text, mimeType: enumeration("image/png", "image/jpeg", "image/webp"), byteSize: rev, sha256: text, createdAt: text }),
  UploadMaterialImage: record({ fileName: text, mimeType: enumeration("image/png", "image/jpeg", "image/webp"), contentBase64: { type: "string", minLength: 1, maxLength: 27962036 } }),
  CreateMaterialJob: record({ attachmentId: text, mode: enumeration("ARCHIVE_REPLAY", "LIVE_AI") }),
  MaterialBlock: record({ kind: enumeration("text", "latex"), value: text }),
  MaterialOption: record({ label: text, text: text }),
  MaterialAnswer: record({ status: enumeration("PRESENT", "MISSING", "UNMATCHED"), text: { type: "string", maxLength: 20000 } }),
  MaterialFigure: record({ id: text, role: enumeration("REQUIRED", "OPTIONAL"), status: enumeration("PRESENT", "MISSING"), caption: { type: "string", maxLength: 500 }, attachmentId: text }, ["id", "role", "status", "caption"]),
  MaterialQuestionContent: record({ stem: list(ref("MaterialBlock"), 1), options: list(ref("MaterialOption")), answer: ref("MaterialAnswer"), analysis: { type: "string", maxLength: 20000 }, figures: list(ref("MaterialFigure")) }),
  MaterialQuestionSource: record({ kind: enumeration("material-image"), jobId: text, attachmentId: text, sourceKey: text, page: { type: "integer", minimum: 1 }, revision: rev }),
  MaterialQuestion: record({ id: text, revision: rev, status: enumeration("COMPLETE", "INCOMPLETE"), reasonCodes: list(enumeration("REQUIRED_FIGURE_MISSING")), missingRequiredFigureIds: list(text), optionalMissingFigureIds: list(text), content: ref("MaterialQuestionContent"), source: ref("MaterialQuestionSource"), createdAt: text }),
  MaterialAttempt: record({ attemptNo: rev, status: enumeration("PROCESSING", "SUCCEEDED", "FAILED", "LEASE_EXPIRED"), startedAt: text, finishedAt: nullable(text), failureCode: nullable(text), leaseExpiresAt: text }, ["attemptNo", "status", "startedAt", "finishedAt", "failureCode"]),
  MaterialJobSource: record({ attachmentId: text, fileName: text, mimeType: enumeration("image/png", "image/jpeg", "image/webp"), byteSize: rev, sha256: text }),
  MaterialJobFailure: record({ code: text, retryable: { type: "boolean" }, message: text }),
  MaterialArchive: record({ archiveId: text, archiveVersion: text }),
  MaterialRecognition: record({
    mode: enumeration("ARCHIVE_REPLAY", "LIVE_AI"), liveAiUsed: { type: "boolean" }, archive: nullable(ref("MaterialArchive")),
    // Present only for liveAiUsed results; ARCHIVE_REPLAY omits these keys entirely.
    origin: enumeration("LIVE_DEEPSEEK"), provider: text, model: text, uncertainty: { type: "string", maxLength: 12000 },
  }, ["mode", "liveAiUsed", "archive"]),
  MaterialCounts: record({ activeQuestions: nonNegative, completeQuestions: nonNegative, incompleteQuestions: nonNegative, missingAnswerQuestions: nonNegative }),
  MaterialJob: record({ id: text, revision: rev, status: enumeration("QUEUED", "PROCESSING", "PARTIAL", "READY", "FAILED", "ABANDONED"), mode: enumeration("ARCHIVE_REPLAY", "LIVE_AI"), recognition: ref("MaterialRecognition"), source: ref("MaterialJobSource"), failure: nullable(ref("MaterialJobFailure")), notices: list(text), questions: list(ref("MaterialQuestion")), counts: ref("MaterialCounts"), attempts: list(ref("MaterialAttempt")), createdAt: text, updatedAt: text }),
  CorrectMaterialQuestion: record({ expectedRevision: rev, stem: list(ref("MaterialBlock"), 1), options: list(ref("MaterialOption")), answer: ref("MaterialAnswer"), analysis: { type: "string", maxLength: 20000 }, figureRoles: list(record({ id: text, role: enumeration("REQUIRED", "OPTIONAL") })) }),
  SupplementMaterialFigure: record({ expectedRevision: rev, attachmentId: text }),
  CreateFormalQuestionSet: record({ title: text, jobId: text, expectedJobRevision: rev, questionIds: { ...list(text, 1), maxItems: 100, uniqueItems: true } }),
  UpdateFormalQuestionSet: record({ expectedRevision: rev, title: text, questionIds: { ...list(text, 1), maxItems: 100, uniqueItems: true } }),
  FormalQuestionSet: record({ id: text, revision: rev, status: enumeration("CONFIRMED"), title: text, source: record({ kind: enumeration("material-intake"), jobId: text, jobRevision: rev }), items: list(ref("MaterialQuestion"), 1), createdAt: text }),
};

const materialEndpoints = [
  ["/sets/from-material", "post", "composePracticeSetFromMaterial", "ComposePracticeSetFromMaterial", "Set", 201, [400, 401, 404, 409, 503]],
  ["/sets/from-mistakes", "post", "composePracticeSetFromMistakes", "ComposePracticeSetFromMistakes", "Set", 201, [400, 401, 404, 409, 503]],
  ["/material-images", "post", "uploadMaterialImage", "UploadMaterialImage", "MaterialImage", 201, [400, 401, 413, 415, 503]],
  ["/material-images/{imageId}", "get", "getMaterialImage", null, "MaterialImage", 200, [400, 401, 404, 503]],
  ["/material-images/{imageId}/content", "get", "getMaterialImageContent", null, "IMAGE", 200, [400, 401, 404, 503]],
  ["/material-jobs", "post", "createMaterialJob", "CreateMaterialJob", "MaterialJob", 202, [400, 401, 404, 409, 503]],
  ["/material-jobs/{jobId}", "get", "getMaterialJob", null, "MaterialJob", 200, [400, 401, 404, 503]],
  ["/material-jobs/{jobId}/retry", "post", "retryMaterialJob", "ReviseMaterialJob", "MaterialJob", 202, [400, 401, 404, 409, 503]],
  ["/material-jobs/{jobId}/abandon", "post", "abandonMaterialJob", "ReviseMaterialJob", "MaterialJob", 200, [400, 401, 404, 409, 503]],
  ["/material-jobs/{jobId}/questions/{questionId}", "put", "correctMaterialQuestion", "CorrectMaterialQuestion", "MaterialQuestion", 200, [400, 401, 404, 409, 503]],
  ["/material-jobs/{jobId}/questions/{questionId}/figures/{figureId}/supplement", "post", "supplementMaterialFigure", "SupplementMaterialFigure", "MaterialQuestion", 200, [400, 401, 404, 409, 503]],
  ["/question-sets", "post", "saveFormalQuestionSet", "CreateFormalQuestionSet", "FormalQuestionSet", 201, [400, 401, 404, 409, 503]],
  ["/question-sets/{setId}", "get", "getFormalQuestionSet", null, "FormalQuestionSet", 200, [400, 401, 404, 503]],
  ["/question-sets/{setId}", "put", "reviseFormalQuestionSet", "UpdateFormalQuestionSet", "FormalQuestionSet", 200, [400, 401, 404, 409, 503]],
];
for (const [path, method, operationId, input, output, status, errorCodes] of materialEndpoints) {
  const parameters = [...path.matchAll(/\{([^}]+)\}/g)].map(match => ({ name: match[1], in: "path", required: true, schema: text }));
  if (path === "/question-sets/{setId}" && method === "get") parameters.push({ name: "revision", in: "query", required: false, schema: rev });
  if (input) parameters.push({ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", format: "uuid" } });
  const responses = Object.fromEntries(errorCodes.map(code => [code, { description: "Candidate error", content: media(ref("Error")) }]));
  responses[status] = { description: "Success", content: output === "IMAGE"
    ? Object.fromEntries(["image/png", "image/jpeg", "image/webp"].map(type => [type, { schema: { type: "string", format: "binary" } }]))
    : media(record({ data: ref(output) })) };
  (paths["/api/v1/practice" + path] ??= {})[method] = { operationId, tags: ["material-intake"], parameters, responses,
    ...(input ? { requestBody: { required: true, content: media(ref(input)) } } : {}) };
}
// Request schema name matches the DTO while retaining the already generated CAS shape.
materialSchemas.ReviseMaterialJob = schemas.Transition;

paths["/api/v1/practice/attempts/{id}/mistakes"].post.responses[200] = {
  description: "Existing canonical mistake; no overwrite", content: media(record({ data: ref("MistakeReturnReceipt") }))
};
// Also preserve the already-shipped owner-scoped list facade in the generator.
(paths["/api/v1/practice/sets"] ??= {}).get = {
  operationId: "listPracticeSets",
  summary: "List the caller's latest non-deleted practice sets.",
  responses: { 200: { description: "Latest practice-set revisions owned by the caller", content: media(record({ data: record({ items: list(ref("Set")) }) })) } },
};

// RC2-B05: owner-scoped, stateless knowledge review sheet. Source content is never accepted
// from the request. The PDF operation recompiles canonical sources and refuses a stale digest.
const reviewSheetContentTypes = enumeration("DEFINITIONS", "FORMULAS", "PERSONAL_UNDERSTANDINGS", "NOTES", "MISTAKES", "MISTAKE_REASONS", "ANSWERS_AND_EXPLANATIONS");
const reviewSheetWarningCodes = enumeration("NO_PUBLISHED_DEFINITION", "NO_PUBLISHED_FORMULA", "NO_PERSONAL_UNDERSTANDING", "NO_LINKED_NOTES", "NO_LINKED_MISTAKES", "MISSING_MISTAKE_REASON", "MISSING_ANSWER_OR_EXPLANATION");
const reviewSheetAnswer = record({ originalAnswer: { type: "string" }, explanation: { type: "string" } });
const reviewSheetBlock = record({
  id: text, type: enumeration("DEFINITION", "FORMULA", "PERSONAL_UNDERSTANDING", "NOTE", "MISTAKE"), nodeId: text,
  body: { type: "string" }, assetId: text, revision: rev, title: text, linkedNodeIds: list(text),
  personalReason: { type: "string" }, answer: ref("ReviewSheetAnswer"), questionNumber: rev,
}, ["id", "type", "nodeId", "body"]);
const reviewSheetWarning = record({ code: ref("ReviewSheetWarningCode"), message: text, nodeId: text, assetId: text }, ["code", "message"]);
const reviewSheetRequestProperties = {
  title: { type: "string", maxLength: 180 }, subjectId: text, nodeIds: { ...list(text, 1), maxItems: 32, uniqueItems: true },
  assets: record({ noteIds: { ...list(text), maxItems: 200, uniqueItems: true }, mistakeIds: { ...list(text), maxItems: 200, uniqueItems: true } }),
  contentTypes: { ...list(ref("ReviewSheetContentType"), 1), uniqueItems: true }, answerPlacement: ref("ReviewSheetAnswerPlacement"),
  handwritingSpace: { type: "boolean" }, sourceDigest: { type: "string", pattern: "^[a-f0-9]{64}$" },
};
const reviewSheetSchemas = {
  ReviewSheetContentType: reviewSheetContentTypes,
  ReviewSheetAnswerPlacement: enumeration("AFTER_EACH_QUESTION", "AT_END"),
  ReviewSheetWarningCode: reviewSheetWarningCodes,
  ReviewSheetAnswer: reviewSheetAnswer,
  ReviewSheetBlock: reviewSheetBlock,
  ReviewSheetWarning: reviewSheetWarning,
  ReviewSheetAnswerAppendixEntry: record({ ...reviewSheetAnswer.properties, questionNumber: rev, assetId: text, nodeId: text }),
  ReviewSheetSection: record({ nodeId: text, title: text, blocks: list(ref("ReviewSheetBlock")) }),
  ReviewSheetRequest: { ...record(reviewSheetRequestProperties, ["subjectId", "nodeIds", "contentTypes"]), description: "Owner comes only from the session. nodeIds are distinct published W4 node IDs (1..32); output and sourceDigest use canonical catalog DFS order, not request array order. Personal assets are never implicit: selecting NOTES requires explicit non-empty assets.noteIds and selecting MISTAKES requires explicit non-empty assets.mistakeIds. Omit assets only when neither personal content type is selected; IDs must belong to the caller and be linked to at least one selected node. Unselected linked assets never enter the sheet, and selecting fewer than all linked assets is allowed. contentTypes output order is canonicalized by the server. answerPlacement defaults to AFTER_EACH_QUESTION and handwritingSpace defaults to false. Missing personal content produces warnings, not fabricated content. Ordinary W3 mistakes do not supply guessed answers." },
  ReviewSheetPdfRequest: { ...record(reviewSheetRequestProperties, ["subjectId", "nodeIds", "contentTypes", "sourceDigest"]), description: "Same selection as the latest preview plus its required sourceDigest. Refuses a stale or forged digest with 409 REVIEW_SHEET_STALE. No persistent job is created." },
  ReviewSheetPreview: record({
    title: text, subjectId: text, catalogVersionId: text, catalogVersion: rev,
    answerPlacement: ref("ReviewSheetAnswerPlacement"), handwritingSpace: { type: "boolean" },
    sections: list(ref("ReviewSheetSection")), answerAppendix: list(ref("ReviewSheetAnswerAppendixEntry")), warnings: list(ref("ReviewSheetWarning")),
    sourceDigest: { type: "string", pattern: "^[a-f0-9]{64}$" },
  }, ["title", "subjectId", "catalogVersionId", "catalogVersion", "answerPlacement", "handwritingSpace", "sections", "answerAppendix", "warnings", "sourceDigest"]),
};
for (const [action, operationId, input, output, status, description] of [
  ["preview", "previewKnowledgeReviewSheet", "ReviewSheetRequest", "ReviewSheetPreview", 200, "Structured preview and sourceDigest; no database writes or generated file."],
  ["pdf", "generateKnowledgeReviewSheetPdf", "ReviewSheetPdfRequest", "PDF", 200, "Recompiles the current canonical sources, verifies sourceDigest, and returns a downloadable PDF."],
]) {
  const responses = Object.fromEntries([400, 401, 404, 408, 409, 413, 422, 503].map(code => [code, { description: "Error envelope", content: media(ref("Error")) }]));
  responses[status] = { description, ...(output === "PDF"
    ? { headers: { "Content-Disposition": { schema: text } }, content: { "application/pdf": { schema: { type: "string", format: "binary" } } } }
    : { content: media(ref(output)) }) };
  paths[`/api/v1/review-sheets/${action}`] = { post: { operationId, tags: ["review-sheets"], summary: description, requestBody: { required: true, content: media(ref(input)) }, responses } };
}

writeFileSync(new URL("openapi.json", import.meta.url), JSON.stringify({
  openapi: "3.1.0", info: { title: "KnowFlow W5 shared practice, material intake and RC2 review sheets", version: "0.5.0-rc2-candidate" },
  security: [{ bearer: [] }], paths, components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, schemas: { ...schemas, ...materialSchemas, ...reviewSheetSchemas } },
}, null, 2) + "\n");
