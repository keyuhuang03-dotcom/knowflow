import path from "node:path";
import { withAccountAccess } from "@/lib/auth-v1";
import { readBounded } from "@/lib/request-guard";
import { routes } from "@/lib/w2/intake-service.mjs";
import { open } from "@/lib/w2/intake-store.mjs";
import { pdfRoutes, pdfStore } from "@/lib/w3/pdf-product.mjs";
export const runtime = "nodejs";
let handle: ReturnType<typeof routes> | undefined;
let pdf: ReturnType<typeof pdfRoutes> | undefined;
async function dispatch(request: Request) {
  if (/^\/api\/v1\/pdf-(sources|extractions|assets|sets|attempts)(\/|$)/.test(new URL(request.url).pathname)) {
    const privateRoot = process.env.W3_PDF_PRIVATE_ROOT;
    if (!privateRoot || !path.isAbsolute(privateRoot)) {
      return Response.json({ error: { code: "SERVICE_UNAVAILABLE" } }, { status: 503 });
    }
    pdf ??= pdfRoutes(pdfStore(privateRoot), privateRoot, withAccountAccess, readBounded);
    return pdf(request);
  }
  const url = process.env.DATABASE_URL;
  const root = process.env.W2_PRIVATE_ATTACHMENT_ROOT;
  if (!url?.startsWith("file:") || !path.isAbsolute(url.slice(5)) || !root || !path.isAbsolute(root)) {
    return Response.json({ error: { code: "SERVICE_UNAVAILABLE" } }, { status: 503 });
  }
  handle ??= routes(open(url.slice(5)), root, withAccountAccess);
  return handle(request);
}
export { dispatch as GET, dispatch as POST, dispatch as PATCH };
