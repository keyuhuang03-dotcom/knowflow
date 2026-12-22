import { writeFileSync } from "node:fs";
const text = { type: "string", minLength: 1 };
const rev = { type: "integer", minimum: 1 };
const enumeration = (...values) => ({ type: "string", enum: values });
const ref = name => ({ $ref: "#/components/schemas/" + name });
const list = (items, minItems = 0) => ({ type: "array", items, minItems });
const record = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const schemas = {
  Error: record({ error: record({ code: enumeration("INVALID_REQUEST", "SESSION_INVALID", "RESOURCE_NOT_FOUND", "NO_ELIGIBLE_QUESTIONS", "ASSET_RULES_UNAVAILABLE", "REVISION_CONFLICT", "IDEMPOTENCY_CONFLICT", "INVALID_STATE", "EXPORT_UNAVAILABLE", "SERVICE_UNAVAILABLE"), message: text, requestId: text }) }),
  Block: record({ kind: enumeration("text", "latex", "image"), value: text }),
  AssetRef: record({ kind: enumeration("mistake", "question-set", "understanding", "note"), id: text, revision: rev }),
  Selection: record({ subjectId: text, catalogVersion: text, nodeIds: list(text), limit: { type: "integer", minimum: 1, maximum: 50 } }),
  Item: record({ id: text, blocks: list(ref("Block"), 1), source: ref("AssetRef"), referenceRevision: rev }),
  Set: record({ id: text, revision: rev, title: text, items: list(ref("Item"), 1) }),
  Attempt: record({ id: text, revision: rev, status: enumeration("IN_PROGRESS", "SUBMITTED"), setId: text, setRevision: rev, items: list(ref("Item"), 1), answers: list(ref("Answer")) }),
  Start: record({ setId: text, setRevision: rev }),
  EditSet: record({ expectedRevision: rev, title: text, itemIds: list(text, 1) }),
  Answer: record({ itemId: text, text: { type: "string", maxLength: 12000 }, attachmentIds: list(text) }),
  Save: record({ expectedRevision: rev, answers: list(ref("Answer")) }),
  Transition: record({ expectedRevision: rev }),
  Judgment: record({ expectedRevision: { type: "integer", minimum: 0 }, itemId: text, outcome: enumeration("CORRECT", "INCORRECT", "UNDETERMINED"), rationale: text, referenceRevision: rev }),
  Grade: record({ id: text, attemptId: text, submissionRevision: rev, revision: rev, answer: ref("Answer"), referenceRevision: rev, outcome: enumeration("CORRECT", "INCORRECT", "UNDETERMINED"), rationale: text }),
  Export: record({ title: text, scope: ref("Selection"), sections: list(enumeration("definition", "formula", "understanding", "note", "mistake", "cause", "answer"), 1), layout: enumeration("FOLLOW_QUESTION", "AT_END"), setId: text, setRevision: rev, attemptId: text }, ["title", "scope", "sections", "layout"]),
  Preview: record({ title: text, layout: enumeration("FOLLOW_QUESTION", "AT_END"), items: list(ref("Item"), 1), references: list(ref("Reference")) }),
  RefEdit: record({ itemId: text, expectedRevision: rev, text }),
  Reference: record({ itemId: text, revision: rev, text }),
  History: record({ attempt: ref("Attempt"), grades: list(ref("Grade")), references: list(ref("Reference")) }),
  ExportJob: record({ id: text, status: enumeration("QUEUED", "RUNNING", "READY", "FAILED"), layout: enumeration("FOLLOW_QUESTION", "AT_END"), pageFormat: enumeration("A4_PORTRAIT"), revision: rev }, ["id", "status", "layout", "pageFormat"]),
};
const endpoints = [
  ["/sets", "post", "composePracticeSet", "Selection", "Set", 201],
  ["/sets/{id}", "get", "getPracticeSet", null, "Set", 200],
  ["/sets/{id}", "put", "revisePracticeSet", "EditSet", "Set", 200],
  ["/attempts", "post", "startPracticeAttempt", "Start", "Attempt", 201],
  ["/attempts/{id}", "get", "getPracticeAttempt", null, "Attempt", 200],
  ["/attempts/{id}/answers", "put", "savePracticeAnswers", "Save", "Attempt", 200],
  ["/attempts/{id}/submission", "post", "submitPracticeAttempt", "Transition", "Attempt", 200],
  ["/attempts/{id}/judgments", "post", "recordManualJudgment", "Judgment", "Grade", 201],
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
writeFileSync(new URL("openapi.json", import.meta.url), JSON.stringify({
  openapi: "3.1.0", info: { title: "KnowFlow W5 shared practice", version: "0.2.0-candidate" },
  security: [{ bearer: [] }], paths, components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, schemas },
}, null, 2) + "\n");
