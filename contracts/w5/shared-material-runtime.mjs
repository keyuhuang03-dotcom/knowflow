import { createServer } from "node:http";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createArchiveReplayExtractor } from "./material-fixtures.mjs";
import { createMaterialHandler } from "./material-http-handler.mjs";
import { createMaterialService } from "./material-service.mjs";

const materialSchema = readFileSync(new URL("002-material-intake.sql", import.meta.url), "utf8");
const requiredTables = ["User", "Account", "AccountSession", "Attachment", "IntakeJob"];

/**
 * Isolated candidate only: mount the W5 material tables on an existing migrated W2/W3/W5
 * authority database. This does not set the dedicated-W5 application id/user_version and is
 * intentionally separate from `openPracticeDatabase` (the legacy dedicated W5/A4 candidate).
 */
/** @param {string} file */
export function openSharedMaterialDatabase(file) {
  if (typeof file !== "string" || !isAbsolute(file) || !file.toLowerCase().endsWith(".sqlite")) {
    throw new Error("Shared W5 material candidate requires an absolute existing *.sqlite authority path");
  }
  const absolute = resolve(file);
  if (!existsSync(absolute)) throw new Error("Shared W5 material authority database does not exist");
  const stat = lstatSync(absolute);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Shared W5 material candidate requires a regular unlinked SQLite file");
  const db = new DatabaseSync(absolute);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
    for (const table of requiredTables) {
      if (!names.has(table)) throw new Error(`Shared W5 material authority is missing W2/W3 table ${table}`);
    }
    // All objects are additive and prefixed w5_*. Existing W2/W3 tables are never rewritten.
    db.exec(materialSchema);
  } catch (error) { db.close(); throw error; }
  const transaction = fn => {
    db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); db.exec("COMMIT"); return result; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  };
  return { db, transaction, file: absolute };
}

/**
 * Shared authority candidate. Authentication is deliberately injected: production callers must
 * use the real W2/AccountSession adapter (`createW2BearerAuthenticate`) instead of synthetic tokens.
 * The HTTP layer remains the already accepted W5 material handler.
 */
/**
 * @param {{file: string, authenticate: (req: import("node:http").IncomingMessage) => unknown, extractor?: {extract: (input: any) => Promise<any>}, maxImageBytes?: number, leaseMs?: number, clock?: () => number}} options
 */
export function createSharedMaterialRuntime({ file, authenticate, extractor = createArchiveReplayExtractor(), maxImageBytes, leaseMs, clock } = {}) {
  if (typeof authenticate !== "function") throw new Error("Shared material runtime requires explicit W2 authentication adapter");
  const storage = openSharedMaterialDatabase(file);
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
    /** @param {{pollMs?: number, maxPerTick?: number, onError?: (error: unknown) => void}} [options] */
    startWorker({ pollMs = 200, maxPerTick = 10, onError = () => {} } = {}) {
      if (!Number.isSafeInteger(pollMs) || pollMs < 10 || !Number.isSafeInteger(maxPerTick) || maxPerTick < 1) throw new Error("Invalid worker scheduler settings");
      let stopped = false;
      let timer;
      const tick = async () => {
        if (stopped) return;
        try { await service.drain(maxPerTick); } catch (error) { onError(error); }
        if (!stopped) timer = setTimeout(tick, pollMs);
      };
      timer = setTimeout(tick, pollMs);
      return { stop() { stopped = true; if (timer) clearTimeout(timer); } };
    },
    close() {
      return new Promise(resolveClose => {
        const cleanup = () => { try { storage.db.close(); } finally { resolveClose(); } };
        if (!server.listening) cleanup(); else server.close(cleanup);
      });
    },
  };
}
