import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { createArchiveReplayExtractor } from "./material-fixtures.mjs";
import { createMaterialHandler } from "./material-http-handler.mjs";
import { createMaterialService } from "./material-service.mjs";
import { openPracticeDatabase } from "./sqlite-candidate.mjs";

/**
 * Dedicated T01/T02 isolated candidate server. It shares only the W5 SQLite contract library with
 * the legacy practice/A4 candidate; callers mount both handlers when regression coverage is needed.
 */
export function createMaterialCandidate({ file, authenticate, extractor = createArchiveReplayExtractor(), maxImageBytes, leaseMs, clock } = {}) {
  if (typeof authenticate !== "function") throw new Error("Material candidate requires explicit authentication");
  const storage = openPracticeDatabase(file);
  let service;
  try {
    service = createMaterialService({ db: storage.db, transaction: storage.transaction, extractor, maxImageBytes, leaseMs, clock });
  } catch (error) { storage.db.close(); throw error; }
  const handler = createMaterialHandler({ service, authenticate, maxImageBytes });
  const server = createServer((req, res) => handler(req, res).catch(() => {
    if (!res.writableEnded) {
      res.writeHead(503, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store" });
      res.end(JSON.stringify({ error: { code: "SERVICE_UNAVAILABLE", message: "Service unavailable", requestId: "material-unavailable" } }));
    }
  }));
  return {
    server, storage, service,
    processNextJob: () => service.processNextJob(),
    drain: max => service.drain(max),
    close() {
      return new Promise(resolve => {
        const cleanup = () => { try { storage.db.close(); } finally { resolve(); } };
        if (!server.listening) cleanup(); else server.close(cleanup);
      });
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.env.W5_MATERIAL_DB_PATH;
  const port = Number(process.env.W5_MATERIAL_PORT ?? "8876");
  const tokenMap = JSON.parse(process.env.W5_MATERIAL_SYNTHETIC_TOKENS ?? "{}");
  if (!file || !Number.isSafeInteger(port) || !Object.keys(tokenMap).length) throw new Error("Set W5_MATERIAL_DB_PATH, W5_MATERIAL_PORT and explicit synthetic W5_MATERIAL_SYNTHETIC_TOKENS");
  const candidate = createMaterialCandidate({ file, authenticate(req) {
    const header = req.headers.authorization ?? "";
    return header.startsWith("Bearer ") && Object.hasOwn(tokenMap, header.slice(7)) ? tokenMap[header.slice(7)] : null;
  } });
  const timer = setInterval(() => candidate.drain(10).catch(() => {}), 200);
  candidate.server.listen(port, "127.0.0.1", () => process.stdout.write(`Synthetic W5 material candidate listening on 127.0.0.1:${port}\n`));
  const stop = async () => { clearInterval(timer); await candidate.close(); process.exit(0); };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
}
