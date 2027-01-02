import { randomUUID } from "node:crypto";
import { withAccountAccess } from "@/lib/auth-v1";
import { BodyReadTimedOut, BodyTooLarge, readBounded } from "@/lib/request-guard";
import { parseReviewSheetRequest, ReviewSheetFailure, type ReviewSheetSelection } from "@/lib/review-sheets/core";
import { generateReviewSheetPdf, readReviewSheet } from "@/lib/review-sheets/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ action?: string[] }> };
const MAX_REQUEST_BYTES = 64 * 1024;
const envelope = (code: string, message: string, requestId = randomUUID()) => ({ error: { code, message, requestId } });

async function invalidSession() {
  return Response.json(envelope("AUTH_REQUIRED", "请先登录后再生成复习单。"), {
    status: 401, headers: { "WWW-Authenticate": "Bearer", "Cache-Control": "private, no-store" },
  });
}

async function owned(request: Request, userId: string, context: RouteContext) {
  const { action = [] } = await context.params;
  if (action.length !== 1 || !["preview", "pdf"].includes(action[0])) {
    return Response.json(envelope("RESOURCE_NOT_FOUND", "复习单接口不存在。"), { status: 404 });
  }
  const mode = action[0] as "preview" | "pdf";
  let selection: ReviewSheetSelection;
  try {
    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") throw new ReviewSheetFailure(400, "INVALID_REQUEST", "请求体必须为 application/json");
    const bytes = await readBounded(request, MAX_REQUEST_BYTES);
    let input: unknown;
    try { input = JSON.parse(bytes.toString("utf8")); } catch {
      throw new ReviewSheetFailure(400, "INVALID_REQUEST", "请求体不是合法 JSON");
    }
    selection = parseReviewSheetRequest(input, mode);
  } catch (error) {
    if (error instanceof ReviewSheetFailure) {
      return Response.json(envelope(error.code, error.message), { status: error.status });
    }
    if (error instanceof BodyTooLarge) {
      return Response.json(envelope("INVALID_REQUEST", "请求体超过 64 KiB 上限"), { status: 413 });
    }
    if (error instanceof BodyReadTimedOut) {
      return Response.json(envelope("INVALID_REQUEST", "请求体读取超时"), { status: 408 });
    }
    throw error;
  }
  try {
    if (mode === "preview") {
      return Response.json(await readReviewSheet(userId, selection, request), { headers: { "Cache-Control": "private, no-store" } });
    }
    const preview = await readReviewSheet(userId, selection, request);
    if (preview.sourceDigest !== selection.sourceDigest) {
      throw new ReviewSheetFailure(409, "REVIEW_SHEET_STALE", "复习单来源已变化，请重新预览后再生成");
    }
    const pdf = await generateReviewSheetPdf(preview);
    const current = await readReviewSheet(userId, { ...selection, sourceDigest: undefined }, request);
    if (current.sourceDigest !== preview.sourceDigest) {
      throw new ReviewSheetFailure(409, "REVIEW_SHEET_STALE", "复习单来源已变化，请重新预览后再生成");
    }
    const name = `${preview.title.replace(/[\r\n"]/g, " ").slice(0, 180)}.pdf`;
    return new Response(new Uint8Array(pdf), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="review-sheet.pdf"; filename*=UTF-8''${encodeURIComponent(name)}`,
        "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof ReviewSheetFailure) {
      return Response.json(envelope(error.code, error.message), { status: error.status });
    }
    console.error("[review-sheet-route]", error instanceof Error ? error.name : "unknown error");
    return Response.json(envelope("REVIEW_SHEET_SOURCE_UNAVAILABLE", "复习单来源或生成服务暂不可用"), { status: 503 });
  }
}

const handler = withAccountAccess<[RouteContext]>(invalidSession, owned);
export { handler as POST };
