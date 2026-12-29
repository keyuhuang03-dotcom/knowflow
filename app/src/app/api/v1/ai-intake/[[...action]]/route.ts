import { randomUUID } from "node:crypto";
import { withAccountAccess } from "@/lib/auth-v1";
import { prisma } from "@/lib/prisma";
import { readBounded } from "@/lib/request-guard";
import { createJob, openAiStore, identifier, jobHistory, jobView, reviewJob, retryJob, validQuestions } from "@/lib/w3-ai/gateway.mjs";
import { collectActivePracticeProtection, getActivePracticeProtection } from "@/lib/w5/practice-access";

import { saveMistakeBatch, validMistakeBatch } from "@/lib/w3-ai/mistake-batch.mjs";
import { getMaterialRuntime } from "@/lib/w5/material-runtime";
import { fileURLToPath } from "node:url";

export const runtime = "nodejs";
type Context = { params: Promise<{ action?: string[] }> };
const headers = { "Cache-Control": "private, no-store" };
const success = (data: unknown, status = 200) => Response.json({ data }, { status, headers });
const failure = (status: number, code: string) => Response.json(
  { error: { code, message: code, requestId: randomUUID() } }, { status, headers });
const missing = () => failure(404, "RESOURCE_NOT_FOUND");
const invalid = () => failure(400, "INVALID_REQUEST");
const unauthorized = async () => failure(401, "SESSION_INVALID");
async function body(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return null;
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBounded(request, 64_000)));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

const owned = withAccountAccess<[Context]>(unauthorized, async (request, userId, context) => {
  if (request.headers.get("x-expected-user-id") !== userId) return unauthorized();
  let db: ReturnType<typeof openAiStore>;
  try { db = openAiStore(); }
  catch { return failure(503, "SERVICE_UNAVAILABLE"); }
  try { return await handleOwned(request, userId, context, db); }
  finally { db.close(); }
});

async function handleOwned(request: Request, userId: string, context: Context, db: ReturnType<typeof openAiStore>) {
  const [id, action, extra] = (await context.params).action ?? [];
  if (extra || (id && !identifier(id))) return missing();
  if (request.method === "POST" && !id) {
    const key = request.headers.get("idempotency-key");
    const input = await body(request);
    if (!key || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(key) || !input ||
      Object.keys(input).length !== 1 || !identifier(input.attachmentId)) return invalid();
    const [attachment] = await prisma.$queryRaw<{ id: string; sha256: string }[]>`
      SELECT id, sha256 FROM Attachment WHERE id=${input.attachmentId} AND userId=${userId}
      AND state='READY' AND mimeType IN ('image/jpeg','image/png','image/webp') LIMIT 1`;
    if (!attachment) return missing();
    if ((await getActivePracticeProtection(userId)).attachmentIds.has(attachment.id)) {
      return failure(409, "PRACTICE_RESOURCE_PROTECTED");
    }
    const result = createJob(db, userId, key, attachment.id, attachment.sha256);
    return result ? success(jobView(db, userId, result.id), result.created ? 202 : 200)
      : failure(409, "IDEMPOTENCY_CONFLICT");
  }
  if (!id) return missing();
  const current = jobView(db, userId, id);
  if (!current) return missing();
  if ((await getActivePracticeProtection(userId)).attachmentIds.has(current.attachmentId) ||
      collectActivePracticeProtection(userId).attachmentIds.has(current.attachmentId)) {
    return failure(409, "PRACTICE_RESOURCE_PROTECTED");
  }
  if (request.method === "GET" && !action) {
    const raw = new URL(request.url).searchParams.get("version");
    if (raw === null) return success(current);
    if (!/^[1-9]\d{0,8}$/.test(raw)) return invalid();
    const historical = jobView(db, userId, id, Number(raw));
    return historical ? success(historical) : missing();
  }
  if (request.method === "GET" && action === "history") {
    const history = jobHistory(db, userId, id);
    return history ? success(history) : missing();
  }
  if (request.method === "POST" && action === "retry") {
    return retryJob(db, userId, id) ? success(jobView(db, userId, id), 202)
      : failure(409, "INVALID_JOB_STATE");
  }
  if (request.method === "POST" && action === "confirmed-mistakes") {
    const mode = process.env.W3_AI_MODE;
    if ((mode !== "live-deepseek" && mode !== "archive-replay") ||
        process.env.W3_AI_MISTAKE_BATCH_CANDIDATE !== "true") return missing();
    const input = await body(request);
    const key = request.headers.get("idempotency-key");
    if (!key || !validMistakeBatch(key, input)) return invalid();
    try {
      const main = fileURLToPath(new URL(process.env.DATABASE_URL ?? ""));
      // Serialize with W5 attempt writes while evaluating source protection.
      const result = getMaterialRuntime().storage.transaction(() =>
        saveMistakeBatch(db, main, process.env.W4_KNOWLEDGE_DB_PATH, userId, id, key, input,
          collectActivePracticeProtection(userId), mode));
      return result.error ? failure(result.status, result.error) : success(result.data, result.status);
    } catch {
      return failure(503, "SERVICE_UNAVAILABLE");
    }
  }
  if (request.method === "POST" && action === "review") {
    const input = await body(request);
    if (!input || Object.keys(input).length !== 2 || !Number.isSafeInteger(input.version) ||
      !validQuestions(input.questions, { allowPersonal: true })) return invalid();
    const reviewed = reviewJob(db, userId, id, input.version, input.questions);
    return reviewed === "NOT_FOUND" ? missing() : reviewed === "CONFLICT"
      ? failure(409, "REVISION_CONFLICT") : success(reviewed);
  }
  return missing();
}

async function dispatch(request: Request, context: Context) {
  if (!request.headers.get("authorization")) return unauthorized();
  return owned(request, context);
}
export { dispatch as GET, dispatch as POST };
