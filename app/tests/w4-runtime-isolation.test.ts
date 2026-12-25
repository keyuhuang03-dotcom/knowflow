import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  bindAuthenticatedUser,
  closeKnowledgeRuntime,
  getKnowledgeRuntime,
  KnowledgeConfigurationError,
} from "../src/lib/w4/runtime";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    prepare(sql: string): {
      run(...params: unknown[]): { changes: number | bigint };
      get(...params: unknown[]): Record<string, unknown> | undefined;
    };
    close(): void;
  };
};

const ENV_KEYS = [
  "DATABASE_URL",
  "W4_KNOWLEDGE_DB_PATH",
  "W4_KNOWLEDGE_ADMIN_IDS",
  "W4_KNOWLEDGE_READONLY_IDS",
] as const;

function captureEnv() {
  return new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(previous: Map<(typeof ENV_KEYS)[number], string | undefined>) {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function sqlite(path: string, sql: string) {
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

test("W4 knowledge DB rejects Prisma URL aliases, hard links, junctions, and schema-relative W2 paths", async () => {
  const previousEnv = captureEnv();
  const previousCwd = process.cwd();
  const dir = await mkdtemp(join(tmpdir(), "knowflow-w4-isolation-"));
  try {
    delete process.env.W4_KNOWLEDGE_ADMIN_IDS;
    delete process.env.W4_KNOWLEDGE_READONLY_IDS;
    delete process.env.W4_KNOWLEDGE_DB_PATH;

    // 模拟正式 W2 库：真实存在且含自身表；任何别名都被拒绝，字节必须保持不变。
    const officialDir = join(dir, "official db");
    await mkdir(officialDir);
    const official = join(officialDir, "knowflow.sqlite");
    sqlite(official, "CREATE TABLE Account (id TEXT PRIMARY KEY); INSERT INTO Account VALUES ('existing');");
    const before = await readFile(official);
    process.env.DATABASE_URL =
      `file:${official.replaceAll("\\", "/")}?connection_limit=1&socket_timeout=10`;

    const aliasDir = join(dir, "w2-dir-alias");
    await symlink(officialDir, aliasDir, process.platform === "win32" ? "junction" : "dir");
    const hardLink = join(dir, "w2-hardlink.sqlite");
    await link(official, hardLink);

    const equivalentPaths = [
      official,
      join(officialDir, ".", "knowflow.sqlite"),
      join(aliasDir, "knowflow.sqlite"),
      hardLink,
    ];
    if (process.platform === "win32") equivalentPaths.push(official.toUpperCase());
    for (const candidate of equivalentPaths) {
      process.env.W4_KNOWLEDGE_DB_PATH = candidate;
      assert.throws(() => getKnowledgeRuntime(), KnowledgeConfigurationError, candidate);
      assert.equal(digest(await readFile(official)), digest(before), candidate);
    }

    // Prisma 的 file:./x 相对 schema 目录（prisma/）解析；不能只比较进程 cwd 下的同名路径。
    const relativeRoot = join(dir, "relative-root");
    await mkdir(join(relativeRoot, "prisma"), { recursive: true });
    const relativeOfficial = join(relativeRoot, "prisma", "knowflow.sqlite");
    sqlite(relativeOfficial, "CREATE TABLE Account (id TEXT PRIMARY KEY); INSERT INTO Account VALUES ('relative');");
    const relativeBefore = await readFile(relativeOfficial);
    process.chdir(relativeRoot);
    process.env.DATABASE_URL = "file:./knowflow.sqlite";
    process.env.W4_KNOWLEDGE_DB_PATH = relativeOfficial;
    assert.throws(() => getKnowledgeRuntime(), KnowledgeConfigurationError);
    assert.equal(digest(await readFile(relativeOfficial)), digest(relativeBefore));

    // 对照：不同的隔离文件仍可正常打开。
    const isolated = join(dir, "isolated-w4.sqlite");
    process.env.W4_KNOWLEDGE_DB_PATH = isolated;
    const runtime = getKnowledgeRuntime();
    const tables = runtime.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'asset'")
      .get() as { name: string } | undefined;
    assert.equal(tables?.name, "asset");
  } finally {
    closeKnowledgeRuntime();
    process.chdir(previousCwd);
    restoreEnv(previousEnv);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("W4 roles come only from server env whitelists and revoking admin demotes the historical app_user row", async () => {
  const previousEnv = captureEnv();
  const dir = await mkdtemp(join(tmpdir(), "knowflow-w4-role-"));
  const userId = "w4-role-revocation-user";
  const dryRunBody = {
    mode: "replace",
    publish: false,
    dryRun: true,
    source: { kind: "fixture", ref: "w4-role-revocation-probe" },
    system: { key: "math-limits", subjectId: "math-limits", name: "高等数学·极限单元" },
    nodes: [{
      id: "limits.function",
      externalKey: "limits:function",
      title: "函数极限",
      definition: "函数极限的定义",
      formula: "\\lim_{x\\to a} f(x)",
      parentId: null,
      order: 0,
    }],
    edges: [],
  };
  try {
    const w2 = join(dir, "w2.sqlite");
    sqlite(w2, "CREATE TABLE Account (id TEXT PRIMARY KEY);");
    process.env.DATABASE_URL = `file:${w2.replaceAll("\\", "/")}`;
    process.env.W4_KNOWLEDGE_DB_PATH = join(dir, "w4.sqlite");
    process.env.W4_KNOWLEDGE_ADMIN_IDS = "";
    process.env.W4_KNOWLEDGE_READONLY_IDS = "";

    const runtime = getKnowledgeRuntime();
    // 历史残留：原型阶段已把该用户写成 admin。
    runtime.db.prepare("INSERT INTO app_user(id, role) VALUES (?, 'admin')").run(userId);
    const role = () => (runtime.db.prepare("SELECT role FROM app_user WHERE id = ?").get(userId) as { role: string }).role;
    let sequence = 0;
    async function importDryRun() {
      sequence += 1;
      const request = new Request("https://web.example.test/api/v1/knowledge/imports", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": `w4-role-probe-${sequence}`,
        },
        body: JSON.stringify(dryRunBody),
      });
      bindAuthenticatedUser(request, userId);
      return runtime.service.handleRequest(request);
    }
    async function errorCode(response: Response) {
      return ((await response.json()) as { error: { code: string } }).error.code;
    }

    // 未获环境白名单：即使历史行是 admin，也必须降为 user 并拒绝管理写接口。
    assert.equal(role(), "admin");
    let response = await importDryRun();
    assert.equal(response.status, 403);
    assert.equal(await errorCode(response), "FORBIDDEN");
    assert.equal(role(), "user");

    // 明确加入环境白名单才获得权限。
    process.env.W4_KNOWLEDGE_ADMIN_IDS = `other-user, ${userId}`;
    response = await importDryRun();
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { data: { dryRun: boolean } }).data.dryRun, true);
    assert.equal(role(), "admin");

    // 从白名单移除（变量仍配置、只移除该 ID）：立即失去管理员权限并回写影子角色。
    process.env.W4_KNOWLEDGE_ADMIN_IDS = "other-user";
    response = await importDryRun();
    assert.equal(response.status, 403);
    assert.equal(await errorCode(response), "FORBIDDEN");
    assert.equal(role(), "user");

    // 重新授予后可管理；整个环境白名单删除后仍不得沿用历史角色。
    process.env.W4_KNOWLEDGE_ADMIN_IDS = userId;
    assert.equal((await importDryRun()).status, 200);
    delete process.env.W4_KNOWLEDGE_ADMIN_IDS;
    response = await importDryRun();
    assert.equal(response.status, 403);
    assert.equal(await errorCode(response), "FORBIDDEN");
    assert.equal(role(), "user");

    // readonly 也只来自环境白名单，且同样不能执行管理写接口。
    process.env.W4_KNOWLEDGE_READONLY_IDS = userId;
    response = await importDryRun();
    assert.equal(response.status, 403);
    assert.equal(role(), "readonly");
    delete process.env.W4_KNOWLEDGE_READONLY_IDS;
    response = await importDryRun();
    assert.equal(response.status, 403);
    assert.equal(role(), "user");
  } finally {
    closeKnowledgeRuntime();
    restoreEnv(previousEnv);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
