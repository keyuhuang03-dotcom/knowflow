import { randomUUID } from "node:crypto";
import { withAccountAccess } from "@/lib/auth-v1";
import {
  bindAuthenticatedUser,
  getKnowledgeRuntime,
  KnowledgeConfigurationError,
} from "@/lib/w4/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ path?: string[] }> };

function errorResponse(status: number, code: string, message: string, headers: Record<string, string> = {}) {
  return Response.json(
    { error: { code, message, requestId: randomUUID() } },
    {
      status,
      headers: {
        "Cache-Control": "private, no-store",
        ...headers,
      },
    },
  );
}

async function handleKnowledge(request: Request, userId: string) {
  try {
    const runtime = getKnowledgeRuntime();
    bindAuthenticatedUser(request, userId);
    return await runtime.service.handleRequest(request);
  } catch (error) {
    if (error instanceof KnowledgeConfigurationError) {
      return errorResponse(503, error.code, "知识图谱存储尚未配置。");
    }
    console.error("[w4-knowledge]", error instanceof Error ? error.message : "unknown error");
    return errorResponse(500, "INTERNAL_ERROR", "请求未完成，请按错误码处理。");
  }
}

async function invalidSession() {
  return errorResponse(401, "SESSION_INVALID", "请先登录后再继续。", {
    "WWW-Authenticate": "Bearer",
  });
}

async function owned(request: Request, userId: string) {
  return handleKnowledge(request, userId);
}

const handler = withAccountAccess<[RouteContext]>(invalidSession, owned);

export {
  handler as DELETE,
  handler as GET,
  handler as PATCH,
  handler as POST,
  handler as PUT,
};
