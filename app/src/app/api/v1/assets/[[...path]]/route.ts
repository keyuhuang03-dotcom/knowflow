import { randomUUID } from "node:crypto";
import { withAccountAccess } from "@/lib/auth-v1";
import { handleAccountAssetRequest } from "@/lib/account-learning-assets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ path?: string[] }> };
async function invalidSession() {
  return Response.json({ error: { code: "SESSION_INVALID", message: "请先登录后再继续。", requestId: randomUUID() } },
    { status: 401, headers: { "WWW-Authenticate": "Bearer", "Cache-Control": "private, no-store" } });
}
async function owned(request: Request, userId: string, context: RouteContext) {
  try {
    const { path = [] } = await context.params;
    return await handleAccountAssetRequest(request, userId, path.map((part) => decodeURIComponent(part)));
  } catch (error) {
    console.error("[account-assets]", error instanceof Error ? error.message : "unknown error");
    return Response.json({ error: { code: "INTERNAL_ERROR", message: "请求未完成，请按错误码处理。" } }, { status: 500 });
  }
}
const handler = withAccountAccess<[RouteContext]>(invalidSession, owned);
export { handler as DELETE, handler as GET, handler as PATCH, handler as POST, handler as PUT };
