import type { IncomingMessage } from "node:http";
import { withAccountAccess } from "@/lib/auth-v1";

/**
 * Isolated W5 candidate adapter: verify a real W2 bearer session in the shared authority
 * database. The Node W5 handler receives the same credential the Next intake routes accept.
 * Cookie/CSRF and legacy channels remain owned by their existing routes; this adapter accepts
 * only a bearer credential and enforces x-expected-user-id on writes just like withAccountAccess.
 */
export function createW2BearerAuthenticate() {
  const verify = withAccountAccess(
    async () => Response.json({ error: { code: "SESSION_INVALID" } }, { status: 401 }),
    async (_request: Request, userId: string) => new Response(userId, { status: 200 }),
  );
  return async (req: IncomingMessage): Promise<string | null> => {
    const authorization = req.headers.authorization;
    if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return null;
    const headers = new Headers();
    headers.set("authorization", authorization);
    if (typeof req.headers["x-expected-user-id"] === "string") headers.set("x-expected-user-id", req.headers["x-expected-user-id"]);
    if (typeof req.headers.cookie === "string") headers.set("cookie", req.headers.cookie);
    // Verify the supplied W2 credential using a read probe. The W5 handler enforces the
    // write-only x-expected-user-id rule below so it can return its own error envelope.
    const response = await verify(new Request("https://shared-material.invalid/api/v1/practice/material-jobs", { method: "GET", headers }));
    if (response.status !== 200) return null;
    const userId = await response.text();
    if (!["GET", "HEAD"].includes((req.method ?? "GET").toUpperCase()) && req.headers["x-expected-user-id"] !== userId) return null;
    return userId || null;
  };
}
