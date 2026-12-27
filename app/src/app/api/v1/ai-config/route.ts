import { randomUUID } from "node:crypto";
import { withAccountAccess } from "@/lib/auth-v1";
import { BodyReadTimedOut, BodyTooLarge, readBounded } from "@/lib/request-guard";
import {
  getAiConfigView, normalizePutInput, openAiConfigStore, putAiConfig,
} from "@/lib/w3-ai/config-store.mjs";

export const runtime = "nodejs";

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const OWNERSHIP_PARAMS = ["userId", "ownerId", "accountId"];
const BODY_LIMIT = 16 * 1024;
const headers = { "Cache-Control": "private, no-store" };

const failure = (status: number, code: string, extra?: Record<string, string>) => {
  const resultHeaders = new Headers(headers);
  if (code === "SESSION_INVALID") resultHeaders.set("WWW-Authenticate", "Bearer");
  for (const [name, value] of Object.entries(extra ?? {})) resultHeaders.set(name, value);
  return Response.json({ error: { code, message: code, requestId: randomUUID() } },
    { status, headers: resultHeaders });
};
const success = (data: unknown, status = 200, replayed = false) => {
  const resultHeaders = new Headers(headers);
  if (replayed) resultHeaders.set("Idempotency-Replayed", "true");
  return Response.json({ data }, { status, headers: resultHeaders });
};
const invalid = () => failure(400, "INVALID_REQUEST");
const unauthorized = async () => failure(401, "SESSION_INVALID");

const owned = withAccountAccess<[]>(unauthorized, async (request, userId) => {
  const url = new URL(request.url);
  // Ownership is derived only from the server-side session. Client-supplied
  // ownership identifiers are rejected instead of silently ignored.
  if (OWNERSHIP_PARAMS.some(name => url.searchParams.has(name))) return invalid();

  if (request.method === "GET") {
    let db: ReturnType<typeof openAiConfigStore>;
    try { db = openAiConfigStore(); }
    catch { return failure(503, "SERVICE_UNAVAILABLE"); }
    try { return success(getAiConfigView(db, userId)); }
    catch { return failure(500, "INTERNAL_ERROR"); }
    finally { db.close(); }
  }

  if (request.method === "PUT") {
    const mediaType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (mediaType !== "application/json") return failure(415, "UNSUPPORTED_MEDIA_TYPE");
    const idempotencyKey = request.headers.get("idempotency-key");
    if (!idempotencyKey || !UUID.test(idempotencyKey)) return invalid();

    let bytes: Buffer;
    try { bytes = await readBounded(request, BODY_LIMIT); }
    catch (error) {
      if (error instanceof BodyTooLarge) return failure(413, "REQUEST_TOO_LARGE");
      if (error instanceof BodyReadTimedOut) return failure(408, "BODY_READ_TIMEOUT");
      return failure(500, "INTERNAL_ERROR");
    }
    let input: unknown;
    try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { return invalid(); }
    if (!normalizePutInput(input)) return invalid();

    let db: ReturnType<typeof openAiConfigStore>;
    try { db = openAiConfigStore(); }
    catch { return failure(503, "SERVICE_UNAVAILABLE"); }
    try {
      const channel = request.headers.has("authorization") ? "bearer" : "cookie";
      const result = putAiConfig(db, {
        userId, channel, idempotencyKey, input,
        method: "PUT", path: "/api/v1/ai-config", requestId: randomUUID(), now: new Date(),
      });
      return result.ok
        ? success(result.data, result.status, result.replayed)
        : failure(result.status, result.code);
    } catch { return failure(500, "INTERNAL_ERROR"); }
    finally { db.close(); }
  }

  return failure(405, "METHOD_NOT_ALLOWED", { Allow: "GET, PUT" });
});

function dispatch(request: Request) {
  return owned(request);
}

const methodNotAllowed = () => failure(405, "METHOD_NOT_ALLOWED", { Allow: "GET, PUT" });

export { dispatch as GET, dispatch as PUT };
export const POST = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
export const OPTIONS = methodNotAllowed;
export const HEAD = methodNotAllowed;
