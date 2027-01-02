import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { createKnowledgeService, type KnowledgeService } from "./graph-service.mjs";
import { KNOWLEDGE_SCHEMA_SQL } from "./schema";
import { collectActivePracticeProtection } from "../w5/practice-access";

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

function comparablePath(value: string) {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

// 解析到最近一个已存在祖先的真实位置：数据库文件尚未创建时也能发现父目录 junction/符号链接别名。
function canonicalPath(value: string) {
  const resolved = path.resolve(value);
  let existing = resolved;
  const missing: string[] = [];
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    missing.unshift(path.basename(existing));
    existing = parent;
  }
  let real = existing;
  try {
    real = realpathSync.native(existing);
  } catch {
    // 路径不可解析时仍用规范化后的绝对路径比较，随后由 SQLite 打开失败关闭。
  }
  return comparablePath(path.join(real, ...missing));
}

function sameFileIdentity(left: string, right: string) {
  try {
    // realpath 无法消除硬链接别名；同一文件身份（dev + inode）必须一并拒绝。
    const a = statSync(left, { bigint: true });
    const b = statSync(right, { bigint: true });
    return a.dev === b.dev && a.ino === b.ino && a.ino !== BigInt(0);
  } catch {
    return false;
  }
}

function sqliteUrlPath(raw: string): string | null {
  if (!/^file:/i.test(raw)) return null;
  const rest = raw.slice("file:".length);
  try {
    if (rest.startsWith("/") || rest.startsWith("//") || /^[A-Za-z]:[\\/]/.test(rest)) {
      const url = new URL(
        /^[A-Za-z]:[\\/]/.test(rest) ? "file:///" + rest.replaceAll("\\", "/") : raw,
      );
      let pathname = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:/.test(pathname)) pathname = pathname.slice(1);
      return pathname || null;
    }
    const end = rest.search(/[?#]/);
    return decodeURIComponent(end === -1 ? rest : rest.slice(0, end));
  } catch {
    return null;
  }
}

function w2DatabasePaths() {
  const raw = process.env.DATABASE_URL?.trim();
  if (!raw) return [];
  const parsed = sqliteUrlPath(raw);
  if (!parsed) return [];
  if (path.isAbsolute(parsed)) return [path.resolve(parsed)];
  // Prisma 相对 SQLite URL 以 schema 所在目录为基准；同时覆盖以进程工作目录为基准的部署写法。
  return [
    path.resolve(process.cwd(), parsed),
    path.resolve(process.cwd(), "prisma", parsed),
  ];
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
  const canonical = canonicalPath(resolved);
  for (const w2 of w2DatabasePaths()) {
    if (
      canonicalPath(w2) === canonical ||
      sameFileIdentity(resolved, w2)
    ) {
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
  // 角色只来自服务端环境白名单；app_user 仅是角色投影和资产外键影子行，绝不回退为权限来源。
  // 每次请求覆盖历史角色，白名单移除后旧 admin/readonly 授权立即失效。
  const role: string = admin ? "admin" : readonly ? "readonly" : "user";
  db.prepare(`INSERT INTO app_user(id, role) VALUES (?, ?)
    ON CONFLICT(id) DO UPDATE SET role = excluded.role`).run(userId, role);
  return role;
}

// 联合候选的唯一个人资产权威源：W3 Prisma 的学习资产表。W4 只读投影，
// 不写回，也不把本地隔离夹具与权威资产拼接。仅在显式启用时打开。
function readCanonicalAssetsFromW3(userId: string, subjectId: string) {
  const raw = process.env.DATABASE_URL?.trim();
  if (!raw || !/^file:/i.test(raw)) throw new Error("canonical W3 database is not configured");
  const file = sqliteUrlPath(raw);
  if (!file || file === ":memory:") throw new Error("canonical W3 database is not available");
  let dbPath: string;
  if (path.isAbsolute(file)) {
    dbPath = path.resolve(file);
  } else {
    const fromSchemaDirectory = path.resolve(process.cwd(), "prisma", file);
    dbPath = existsSync(fromSchemaDirectory) ? fromSchemaDirectory : path.resolve(process.cwd(), file);
  }
  if (!existsSync(dbPath)) throw new Error("canonical W3 database does not exist");
  const DatabaseSync = loadDatabaseSync();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    if (!db.prepare("SELECT 1 AS present FROM Subject WHERE id = ?").get(subjectId)) {
      throw new Error("canonical W3 subject does not exist");
    }
    const assets: Array<{
      id: string; kind: "mistake" | "note" | "understanding"; nodeIds: string[];
      text?: string; title?: string | null; attachmentIds?: string[];
    }> = [];
    const protectedMistakeIds = collectActivePracticeProtection(userId).mistakeIds;
    const mistakes = db.prepare(`SELECT id FROM AccountMistake
      WHERE userId = ? AND subjectId = ? AND deletedAt IS NULL ORDER BY createdAt, id`).all(userId, subjectId);
    for (const row of mistakes) {
      if (protectedMistakeIds.has(String(row.id))) continue;
      const nodeIds = db.prepare(`SELECT nodeId FROM AccountMistakeNode
        WHERE mistakeId = ? ORDER BY nodeId`).all(row.id).map((link) => String(link.nodeId));
      assets.push({ id: String(row.id), kind: "mistake", nodeIds });
    }
    const notes = db.prepare(`SELECT id, title, body FROM AccountNote
      WHERE userId = ? AND subjectId = ? AND deletedAt IS NULL ORDER BY createdAt, id`).all(userId, subjectId);
    for (const row of notes) {
      const attachmentIds = db.prepare(`SELECT attachmentId FROM AccountNoteAttachment
        WHERE noteId = ? AND userId = ? ORDER BY position`).all(row.id, userId).map(link => String(link.attachmentId));
      if (typeof row.body !== "string" || (!row.body.trim() && !attachmentIds.length)) continue;
      const nodeIds = db.prepare(`SELECT nodeId FROM AccountNoteNode
        WHERE noteId = ? ORDER BY nodeId`).all(row.id).map((link) => String(link.nodeId));
      assets.push({
        id: String(row.id), kind: "note", nodeIds, text: row.body, attachmentIds,
        title: typeof row.title === "string" ? row.title : null,
      });
    }
    const understandings = db.prepare(`SELECT id, nodeId, body FROM AccountUnderstanding
      WHERE userId = ? AND subjectId = ? AND deletedAt IS NULL ORDER BY createdAt, id`).all(userId, subjectId);
    const understandingLinks = db.prepare("SELECT nodeId FROM AccountUnderstandingNode WHERE understandingId=? ORDER BY nodeId");
    for (const row of understandings) {
      if (typeof row.body !== "string" || !row.body.trim()) continue;
      assets.push({ id: String(row.id), kind: "understanding", nodeIds: understandingLinks.all(row.id).map(link => String(link.nodeId)), text: row.body });
    }
    return assets;
  } finally {
    db.close();
  }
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
    canonicalMistakeReader: process.env.W4_KNOWLEDGE_ASSET_SOURCE === "w3"
      ? readCanonicalAssetsFromW3
      : undefined,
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
