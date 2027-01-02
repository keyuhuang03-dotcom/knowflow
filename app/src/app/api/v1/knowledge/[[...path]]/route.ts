import { randomUUID } from "node:crypto";
import { withAccountAccess } from "@/lib/auth-v1";
import { prisma } from "@/lib/prisma";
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
    const response = await runtime.service.handleRequest(request);
    if (!response.ok || request.method !== "GET" || new URL(request.url).pathname !== "/api/v1/knowledge") {
      return response;
    }
    const payload: { data: { subjectId: string; subjectRef: { w3SubjectId: string } | null; nodes: { id: string }[] } } =
      await response.json();
    const { data } = payload;
    const nodes = await prisma.knowledgeNode.findMany({
      where: {
        id: { in: data.nodes.map(({ id }) => id) },
        subjectId: data.subjectRef?.w3SubjectId ?? data.subjectId,
      },
      select: { id: true, bindingClass: true, catalogArchived: true },
    });
    const byId = new Map(nodes.map(node => [node.id, node]));
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return Response.json({
      ...payload,
      data: {
        ...data,
        nodes: data.nodes.map((node) => {
          const canonical = byId.get(node.id);
          const directory = canonical?.bindingClass === "DIRECTORY";
          const bindable = !!canonical && !canonical.catalogArchived && !directory;
          return {
            ...node,
            nodeClass: canonical?.bindingClass ?? null,
            bindable,
            bindingBlockReason: bindable ? null : directory ? "DIRECTORY_NODE" : "CANONICAL_NODE_UNAVAILABLE",
          };
        }),
      },
    }, { status: response.status, headers });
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
