import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const spec = JSON.parse(readFileSync(new URL("openapi.json", import.meta.url)));
const routes = Object.entries(spec.paths).flatMap(([path, methods]) =>
  Object.entries(methods).map(([method, operation]) => ({
    method: method.toUpperCase(), operation, pattern: new RegExp("^" + path.replace("{id}", "([\\w-]+)") + "$"),
  })));
const owners = new Map([["mock-alice", "alice"], ["mock-bob", "bob"]]);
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

export function createMock() {
  const sets = new Map(), attempts = new Map(), exports = new Map(), grades = new Map(), operations = new Map();
  const scope = (owner, id) => JSON.stringify([owner, id]);
  const fixture = JSON.parse(readFileSync(new URL("fixtures.json", import.meta.url)));
  return createServer(async (req, res) => {
    const send = ([status, body]) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "private, no-store" });
      res.end(JSON.stringify(body));
    };
    const owner = owners.get(req.headers.authorization?.replace(/^Bearer /, ""));
    if (!owner || !req.headers.authorization.startsWith("Bearer ")) return send(failure(401, "SESSION_INVALID"));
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
      const existing = operations.get(key);
      if (existing) return send(existing.fingerprint === fingerprint ? existing.reply : failure(409, "IDEMPOTENCY_CONFLICT"));
    }
    const set = sets.get(scope(owner, id));
    const attempt = attempts.get(scope(owner, id));
    const exportJob = exports.get(scope(owner, id));
    let reply;
    switch (op) {
      case "composePracticeSet": {
        if (input.subjectId !== fixture.subjectId || input.catalogVersion !== fixture.catalogVersion) {
          reply = failure(503, "ASSET_RULES_UNAVAILABLE"); break;
        }
        const items = fixture.questions.filter(q => q.owner === owner && q.confirmed &&
          (!input.nodeIds.length || q.nodes.some(node => input.nodeIds.includes(node))))
          .slice(0, input.limit).map(({ item }) => structuredClone(item));
        if (!items.length) { reply = failure(409, "NO_ELIGIBLE_QUESTIONS"); break; }
        const created = { id: randomUUID(), revision: 1, title: "合成练习", items };
        sets.set(scope(owner, created.id), created);
        reply = success(201, created); break;
      }
      case "getPracticeSet": reply = set ? success(200, set) : missing(); break;
      case "startPracticeAttempt": {
        const source = sets.get(scope(owner, input.setId));
        if (!source) { reply = missing(); break; }
        if (source.revision !== input.setRevision) { reply = failure(409, "REVISION_CONFLICT"); break; }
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
          input.answers.some(x => !attempt.items.some(item => item.id === x.itemId) || x.attachmentIds.length))) { reply = invalid(); break; }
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
        if ((history.at(-1)?.revision ?? 0) !== input.expectedRevision || item.referenceRevision !== input.referenceRevision) {
          reply = failure(409, "REVISION_CONFLICT"); break;
        }
        const grade = { id: randomUUID(), attemptId: id, submissionRevision: attempt.revision, revision: (history.at(-1)?.revision ?? 0) + 1,
          answer: attempt.answers.find(x => x.itemId === item.id) ?? { itemId: item.id, text: "", attachmentIds: [] },
          referenceRevision: input.referenceRevision, outcome: input.outcome, rationale: input.rationale };
        grades.set(historyKey, [...history, grade]); reply = success(201, grade); break;
      }
      case "requestA4Export": {
        if (input.scope.subjectId !== fixture.subjectId || input.scope.catalogVersion !== fixture.catalogVersion) { reply = failure(503, "ASSET_RULES_UNAVAILABLE"); break; }
        const created = { id: randomUUID(), status: "QUEUED", layout: input.layout, pageFormat: "A4_PORTRAIT" };
        exports.set(scope(owner, created.id), created); reply = success(202, created); break;
      }
      case "getA4Export": reply = exportJob ? success(200, exportJob) : missing(); break;
      case "downloadA4Export": reply = exportJob ? failure(503, "EXPORT_UNAVAILABLE") : missing(); break;
    }
    if (key && reply[0] < 300) operations.set(key, { fingerprint, reply });
    send(reply);
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createMock().listen(Number(process.env.W5_MOCK_PORT ?? 8875), "127.0.0.1", () => console.log("W5 mock on loopback"));
}
