import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const spec = JSON.parse(readFileSync(new URL("openapi.json", import.meta.url)));
const routes = Object.entries(spec.paths).flatMap(([path, methods]) =>
  Object.entries(methods).map(([method, operation]) => ({
    method: method.toUpperCase(), operation, pattern: new RegExp("^" + path.replace("{id}", "([\\w-]+)") + "$"),
  })));
const canonical = value => Array.isArray(value) ? value.map(canonical) :
  value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
function valid(value, schema) {
  if (schema.$ref) return valid(value, spec.components.schemas[schema.$ref.split("/").at(-1)]);
  if (schema.enum) return schema.enum.includes(value);
  if (schema.type === "string") return typeof value === "string" && value.length >= (schema.minLength ?? 0) && value.length <= (schema.maxLength ?? Infinity);
  if (schema.type === "integer") return Number.isSafeInteger(value) && value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
  if (schema.type === "array") return Array.isArray(value) && value.length >= schema.minItems && value.every(x => valid(x, schema.items));
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    schema.required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => Object.hasOwn(schema.properties, key) && valid(value[key], schema.properties[key]));
}
const failure = (status, code) => [status, { error: { code, message: code, requestId: randomUUID() } }];
const success = (status, data) => [status, { data }];
const missing = () => failure(404, "RESOURCE_NOT_FOUND");

export function createPracticeHandler({
  stores,
  authenticate,
  select,
  resolveAttachment = () => false,
  transaction = action => action(),
  download,
} = {}) {
  const { sets, setHeads, attempts, exports, grades, operations, exportInputs, references } = stores;
  const scope = (owner, id) => JSON.stringify([owner, id]);
  const getSet = (owner, id, revision) => sets.get(scope(owner, id + ":" + revision));
  function putSet(owner, set) {
    sets.set(scope(owner, set.id + ":" + set.revision), set);
    setHeads.set(scope(owner, set.id), set.revision);
  }
  return async (req, res) => {
    const send = ([status, body]) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "private, no-store" });
      res.end(JSON.stringify(body));
    };
    const owner = await authenticate(req);
    if (!owner) return send(failure(401, "SESSION_INVALID"));
    const url = new URL(req.url, "http://localhost");
    const route = routes.find(x => x.method === req.method && x.pattern.test(url.pathname));
    if (!route) return send(missing());
    const id = route.pattern.exec(url.pathname)[1];
    const op = route.operation.operationId;
    const invalid = () => failure(400, "INVALID_REQUEST");
    let input, key, fingerprint;
    if (route.operation.requestBody) {
      const keyHeader = req.headers["idempotency-key"];
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(keyHeader ?? "")) return send(invalid());
      try {
        const parts = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 65536) { res.writeHead(400); res.end(JSON.stringify(invalid()[1])); return; }
          parts.push(chunk);
        }
        input = JSON.parse(Buffer.concat(parts).toString());
      } catch { return send(invalid()); }
      if (!valid(input, route.operation.requestBody.content["application/json"].schema)) return send(invalid());
      key = scope(owner, keyHeader.toLowerCase());
      fingerprint = JSON.stringify([op, id, canonical(input)]);
    }
    try {
      const response = transaction(() => {
        const existing = key && operations.get(key);
        if (existing) return existing.fingerprint === fingerprint ? existing.reply : failure(409, "IDEMPOTENCY_CONFLICT");
        const set = getSet(owner, id, setHeads.get(scope(owner, id)));
        const attempt = attempts.get(scope(owner, id));
        const exportJob = exports.get(scope(owner, id));
        let reply;
        switch (op) {
          case "composePracticeSet": {
            const items = select(owner, input);
            if (!items) { reply = failure(503, "ASSET_RULES_UNAVAILABLE"); break; }
            if (!items.length) { reply = failure(409, "NO_ELIGIBLE_QUESTIONS"); break; }
            const created = { id: randomUUID(), revision: 1, title: "合成练习", items };
            putSet(owner, created);
            reply = success(201, created); break;
          }
          case "getPracticeSet": reply = set ? success(200, set) : missing(); break;
          case "revisePracticeSet": {
            if (!set) { reply = missing(); break; }
            if (set.revision !== input.expectedRevision) { reply = failure(409, "REVISION_CONFLICT"); break; }
            const items = new Map(set.items.map(item => [item.id, item]));
            if (new Set(input.itemIds).size !== input.itemIds.length || input.itemIds.some(id => !items.has(id))) {
              reply = invalid(); break;
            }
            const next = { ...set, revision: set.revision + 1, title: input.title,
              items: input.itemIds.map(id => items.get(id)) };
            putSet(owner, next); reply = success(200, next); break;
          }
          case "startPracticeAttempt": {
            if (!setHeads.get(scope(owner, input.setId))) { reply = missing(); break; }
            const source = getSet(owner, input.setId, input.setRevision);
            if (!source) { reply = failure(409, "REVISION_CONFLICT"); break; }
            const created = { id: randomUUID(), ...input, revision: 1, status: "IN_PROGRESS", items: structuredClone(source.items), answers: [] };
            attempts.set(scope(owner, created.id), created);
            reply = success(201, created); break;
          }
          case "getPracticeAttempt": reply = attempt ? success(200, attempt) : missing(); break;
          case "savePracticeAnswers":
          case "submitPracticeAttempt": {
            if (!attempt) { reply = missing(); break; }
            if (attempt.revision !== input.expectedRevision) { reply = failure(409, "REVISION_CONFLICT"); break; }
            if (attempt.status !== "IN_PROGRESS") { reply = failure(409, "INVALID_STATE"); break; }
            if (input.answers && (new Set(input.answers.map(x => x.itemId)).size !== input.answers.length ||
              input.answers.some(x => !attempt.items.some(item => item.id === x.itemId) ||
                x.attachmentIds.some(attachment => !resolveAttachment(owner, attachment))))) { reply = invalid(); break; }
            const next = { ...attempt, revision: attempt.revision + 1,
              ...(input.answers ? { answers: input.answers } : { status: "SUBMITTED" }) };
            attempts.set(scope(owner, id), next); reply = success(200, next); break;
          }
          case "recordManualJudgment": {
            if (!attempt) { reply = missing(); break; }
            if (attempt.status !== "SUBMITTED") { reply = failure(409, "INVALID_STATE"); break; }
            const item = attempt.items.find(x => x.id === input.itemId);
            if (!item) { reply = invalid(); break; }
            const historyKey = scope(owner, id + ":" + input.itemId);
            const history = grades.get(historyKey) ?? [];
            const revisions = references.get(historyKey) ?? [];
            if ((history.at(-1)?.revision ?? 0) !== input.expectedRevision ||
              (revisions.at(-1)?.revision ?? item.referenceRevision) !== input.referenceRevision) {
              reply = failure(409, "REVISION_CONFLICT"); break;
            }
            const grade = { id: randomUUID(), attemptId: id, submissionRevision: attempt.revision, revision: (history.at(-1)?.revision ?? 0) + 1,
              answer: attempt.answers.find(x => x.itemId === item.id) ?? { itemId: item.id, text: "", attachmentIds: [] },
              referenceRevision: input.referenceRevision, outcome: input.outcome, rationale: input.rationale };
            grades.set(historyKey, [...history, grade]); reply = success(201, grade); break;
          }
          case "getAttemptHistory": {
            if (!attempt) { reply = missing(); break; }
            const history = (store) => attempt.items.flatMap(item => store.get(scope(owner, id + ":" + item.id)) ?? []);
            reply = success(200, { attempt, grades: history(grades), references: history(references) }); break;
          }
          case "reviseReference": {
            if (!attempt) { reply = missing(); break; }
            if (attempt.status !== "SUBMITTED") { reply = failure(409, "INVALID_STATE"); break; }
            const item = attempt.items.find(x => x.id === input.itemId);
            if (!item) { reply = invalid(); break; }
            const refKey = scope(owner, id + ":" + input.itemId);
            const history = references.get(refKey) ?? [];
            const revision = history.at(-1)?.revision ?? item.referenceRevision;
            if (revision !== input.expectedRevision) { reply = failure(409, "REVISION_CONFLICT"); break; }
            const changed = { itemId: item.id, revision: revision + 1, text: input.text };
            references.set(refKey, [...history, changed]); reply = success(201, changed); break;
          }
          case "previewA4Export":
          case "requestA4Export": {
            if (Boolean(input.setId) !== Boolean(input.setRevision)) { reply = invalid(); break; }
            if (input.setId && !setHeads.get(scope(owner, input.setId))) { reply = missing(); break; }
            const source = input.setId && getSet(owner, input.setId, input.setRevision);
            if (input.setId && !source) { reply = failure(409, "REVISION_CONFLICT"); break; }
            const submission = input.attemptId && attempts.get(scope(owner, input.attemptId));
            if (input.attemptId && !submission) { reply = missing(); break; }
            if (submission && (!source || submission.setId !== source.id || submission.setRevision !== source.revision ||
              submission.status !== "SUBMITTED")) { reply = failure(409, "INVALID_STATE"); break; }
            const items = source ? source.items : select(owner, input.scope);
            if (!items) { reply = failure(503, "ASSET_RULES_UNAVAILABLE"); break; }
            if (!items.length) { reply = failure(409, "NO_ELIGIBLE_QUESTIONS"); break; }
            const exportReferences = submission && input.sections.includes("answer") ? items.flatMap(item => {
              const current = references.get(scope(owner, submission.id + ":" + item.id))?.at(-1);
              return current ? [current] : [];
            }) : [];
            if (op === "previewA4Export") { reply = success(200, { title: input.title, layout: input.layout, items, references: exportReferences }); break; }
            const created = { id: randomUUID(), status: "QUEUED", layout: input.layout, pageFormat: "A4_PORTRAIT" };
            exportInputs.set(scope(owner, created.id), { ...input, items, references: exportReferences });
            exports.set(scope(owner, created.id), created); reply = success(202, created); break;
          }
          case "getA4Export": reply = exportJob ? success(200, exportJob) : missing(); break;
          case "retryA4Export": {
            if (!exportJob) { reply = missing(); break; }
            if (exportJob.status !== "FAILED") { reply = failure(409, "INVALID_STATE"); break; }
            if ((exportJob.revision ?? 1) !== input.expectedRevision) { reply = failure(409, "REVISION_CONFLICT"); break; }
            const next = { ...exportJob, status: "QUEUED", revision: input.expectedRevision + 1 };
            exports.set(scope(owner, id), next); reply = success(202, next); break;
          }
          case "downloadA4Export": {
            if (!exportJob) { reply = missing(); break; }
            const pdf = exportJob.status === "READY" && download?.(owner, id);
            reply = pdf ? [200, pdf] : failure(503, "EXPORT_UNAVAILABLE"); break;
          }
        }
        if (key && reply[0] < 300) operations.set(key, { fingerprint, reply });
        return reply;
      });
      if (Buffer.isBuffer(response[1])) {
        res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": response[1].length,
          "Cache-Control": "private, no-store", "Content-Disposition": 'attachment; filename="practice.pdf"' });
        res.end(response[1]);
      } else send(response);
    } catch {
      send(failure(503, "SERVICE_UNAVAILABLE"));
    }
  };
}
