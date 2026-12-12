import path from "node:path";
import { withAccountAccess } from "@/lib/auth-v1";
import { routes } from "@/lib/w2/intake-service.mjs";
import { open } from "@/lib/w2/intake-store.mjs";
export const runtime = "nodejs";
let handle: ReturnType<typeof routes> | undefined;
async function dispatch(request: Request) {
  const url = process.env.DATABASE_URL;
  const root = process.env.W2_PRIVATE_ATTACHMENT_ROOT;
  if (!url?.startsWith("file:") || !path.isAbsolute(url.slice(5)) || !root || !path.isAbsolute(root)) {
    return Response.json({ error: { code: "SERVICE_UNAVAILABLE" } }, { status: 503 });
  }
  handle ??= routes(open(url.slice(5)), root, withAccountAccess);
  return handle(request);
}
export { dispatch as GET, dispatch as POST };
