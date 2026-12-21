import { mkdirSync } from "node:fs";
import path from "node:path";
import { createKnowledgeService, type KnowledgeService } from "./graph-service.mjs";
import { KNOWLEDGE_SCHEMA_SQL } from "./schema";

interface KnowledgeStatement {
  run(...params: unknown[]): { changes: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface KnowledgeDatabase {
  exec(sql: string): void;
  prepare(sql: string): KnowledgeStatement;
  close(): void;
}

type DatabaseSyncConstructor = new (
  path: string,
  options?: { open?: boolean; readOnly?: boolean },
) => KnowledgeDatabase;

function loadDatabaseSync(): DatabaseSyncConstructor {
  const holder = process as typeof process & {
    getBuiltinModule?: (id: string) => unknown;
  };
  if (typeof holder.getBuiltinModule !== "function") {
    throw new KnowledgeConfigurationError("The current Node.js runtime cannot load node:sqlite");
  }
  const sqlite = holder.getBuiltinModule("node:sqlite") as {
    DatabaseSync?: DatabaseSyncConstructor;
  };
  if (!sqlite?.DatabaseSync) {
    throw new KnowledgeConfigurationError("The current Node.js runtime cannot load node:sqlite");
  }
  return sqlite.DatabaseSync;
}

export class KnowledgeConfigurationError extends Error {
  readonly code = "SERVICE_UNAVAILABLE";

  constructor(message: string) {
    super(message);
    this.name = "KnowledgeConfigurationError";
  }
}

interface KnowledgeRuntime {
  db: KnowledgeDatabase;
  service: KnowledgeService;
  dbPath: string;
}

interface RuntimeHolder {
  __knowflowW4Knowledge?: Map<string, KnowledgeRuntime>;
}

const authenticatedRequests = new WeakMap<Request, string>();

export function bindAuthenticatedUser(request: Request, userId: string) {
  authenticatedRequests.set(request, userId);
}

function runtimeMap(): Map<string, KnowledgeRuntime> {
  const holder = globalThis as typeof globalThis & RuntimeHolder;
  holder.__knowflowW4Knowledge ??= new Map();
  return holder.__knowflowW4Knowledge;
}

function configuredDbPath() {
  const raw = process.env.W4_KNOWLEDGE_DB_PATH?.trim();
  if (!raw) throw new KnowledgeConfigurationError("W4_KNOWLEDGE_DB_PATH is not configured");
  if (raw === ":memory:" || raw.startsWith("file:") || !path.isAbsolute(raw)) {
    throw new KnowledgeConfigurationError(
      "W4_KNOWLEDGE_DB_PATH must be an absolute filesystem path for an isolated SQLite database",
    );
  }
  const resolved = path.resolve(raw);
  const w2Url = process.env.DATABASE_URL?.trim();
  if (w2Url?.startsWith("file:")) {
    const w2 = path.resolve(decodeURIComponent(w2Url.slice("file:".length)));
    if (w2.toLowerCase() === resolved.toLowerCase()) {
      throw new KnowledgeConfigurationError(
        "W4_KNOWLEDGE_DB_PATH must not point at the W2/W3 Prisma database",
      );
    }
  }
  return resolved;
}

function envIdSet(name: string) {
  return new Set(
    (process.env[name] ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  );
}

function resolveRole(db: KnowledgeDatabase, userId: string) {
  const admin = envIdSet("W4_KNOWLEDGE_ADMIN_IDS").has(userId);
  const readonly = envIdSet("W4_KNOWLEDGE_READONLY_IDS").has(userId);
  let role: string = admin ? "admin" : readonly ? "readonly" : "user";
  if (!admin && !readonly) {
    const row = db.prepare("SELECT role FROM app_user WHERE id = ?").get(userId);
    if (row && (row.role === "user" || row.role === "admin" || row.role === "readonly")) {
      role = row.role;
    }
  }
  // W4 仅保存 W2 User.id 的影子行以承载个人资产外键；身份始终来自共享会话守卫。
  db.prepare("INSERT OR IGNORE INTO app_user(id, role) VALUES (?, ?)").run(userId, role);
  return role;
}

function openRuntime(dbPath: string): KnowledgeRuntime {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const DatabaseSync = loadDatabaseSync();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(KNOWLEDGE_SCHEMA_SQL);
  } catch (error) {
    db.close();
    throw error;
  }
  const service = createKnowledgeService(db, {
    authenticate: async (request: Request) => authenticatedRequests.get(request) ?? null,
    roleResolver: (userId: string) => resolveRole(db, userId),
    errorEnvelope: "w3",
  });
  return { db, service, dbPath };
}

export function getKnowledgeRuntime(): KnowledgeRuntime {
  const dbPath = configuredDbPath();
  const map = runtimeMap();
  const existing = map.get(dbPath);
  if (existing) return existing;
  const opened = openRuntime(dbPath);
  map.set(dbPath, opened);
  return opened;
}

export function closeKnowledgeRuntime() {
  const map = runtimeMap();
  for (const runtime of map.values()) {
    try { runtime.db.close(); } catch { /* ignore close errors */ }
  }
  map.clear();
}
