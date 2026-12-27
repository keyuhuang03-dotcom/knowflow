import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    prepare(sql: string): {
      run(...params: unknown[]): { changes: number | bigint };
      get(...params: unknown[]): Record<string, unknown> | undefined;
      all(...params: unknown[]): Record<string, unknown>[];
    };
    close(): void;
  };
};

const BASE = "https://web.example.test";
const APP_ORIGIN = "https://web.example.test";
const PASSWORD = " fixture Long  e\u0301 Password ";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const NODES = [
  {
    id: "limits.function",
    externalKey: "limits:function",
    title: "函数极限",
    definition: "函数在一点附近的变化趋势",
    formula: "\\lim_{x\\to a} f(x)",
    parentId: null,
    order: 0,
  },
  {
    id: "limits.sides",
    externalKey: "limits:sides",
    title: "左右极限",
    definition: "从左右两侧趋近时的极限",
    formula: "f(x^-), f(x^+)",
    parentId: "limits.function",
    order: 10,
  },
  {
    id: "limits.rules",
    externalKey: "limits:rules",
    title: "极限运算法则",
    definition: "四则运算下的极限性质",
    formula: "\\lim (f+g)",
    parentId: "limits.function",
    order: 20,
  },
];

const EDGES = [{ id: "edge-small-rules", sourceId: "limits.sides", targetId: "limits.rules", kind: "related" }];

function make(method: string, path: string, headers: HeadersInit = {}, body?: unknown) {
  const requestHeaders = new Headers(headers);
  if (body !== undefined) requestHeaders.set("content-type", "application/json");
  return new Request(BASE + path, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function bearer(token: string, extra: HeadersInit = {}): Record<string, string> {
  return { authorization: "Bearer " + token, ...(extra as Record<string, string>) };
}

function writeHeaders(userId: string, token: string, extra: HeadersInit = {}): Record<string, string> {
  return {
    authorization: "Bearer " + token,
    "x-expected-user-id": userId,
    ...(extra as Record<string, string>),
  };
}

async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const body = (await response.json()) as Json;
  assert.equal(body.error?.code, code);
  assert.match(String(body.error?.requestId), /^[a-f0-9-]{36}$/);
  return body;
}

test("W4 knowledge HTTP uses shared auth, isolated SQLite, and preserves W4 contracts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "knowflow-w4-http-"));
  const w2Path = join(dir, "w2.sqlite");
  const w4Path = join(dir, "w4-knowledge.sqlite");
  process.env.DATABASE_URL = "file:" + w2Path.replaceAll("\\", "/");
  process.env.W2_AUTH_PROFILE = "integration";
  process.env.AUTH_TRUST_PROXY_IP = "true";
  process.env.APP_ORIGIN = APP_ORIGIN;
  delete process.env.W4_KNOWLEDGE_ADMIN_IDS;
  delete process.env.W4_KNOWLEDGE_READONLY_IDS;
  delete process.env.W4_KNOWLEDGE_DB_PATH;

  const { prisma } = await import("../src/lib/prisma");
  const { POST: register } = await import("../src/app/api/v1/auth/register/route");
  const { POST: loginWeb } = await import("../src/app/api/v1/auth/session/route");
  const knowledgeRoute = await import("../src/app/api/v1/knowledge/[[...path]]/route");
  const { closeKnowledgeRuntime, getKnowledgeRuntime } = await import("../src/lib/w4/runtime");
  const ctx = { params: Promise.resolve({ path: [] as string[] }) };
  const call = (request: Request) => knowledgeRoute.GET(request, ctx);

  try {
    const migrations = (await readdir(new URL("../prisma/migrations/", import.meta.url), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const fixture = new DatabaseSync(w2Path);
    try {
      for (const name of migrations) {
        const sql = await readFile(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8");
        fixture.exec(sql);
      }
    } finally {
      fixture.close();
    }

    async function signup(username: string) {
      const response = await register(make("POST", "/api/v1/auth/register", {}, { username, password: PASSWORD }));
      assert.equal(response.status, 201);
      const body = (await response.json()) as Json;
      return { token: body.data.accessToken as string, id: body.data.user.id as string };
    }

    const admin = await signup("w4-admin");
    const user1 = await signup("w4-user-one");
    const user2 = await signup("w4-user-two");
    const readonly = await signup("w4-readonly");

    process.env.W4_KNOWLEDGE_ADMIN_IDS = admin.id;
    process.env.W4_KNOWLEDGE_READONLY_IDS = readonly.id;

    // 未认证及错误凭据：共享守卫返回 401 SESSION_INVALID / WWW-Authenticate。
    await expectError(await call(make("GET", "/api/v1/knowledge")), 401, "SESSION_INVALID");
    const invalid = await call(make("GET", "/api/v1/knowledge", { authorization: "Bearer x" }));
    assert.equal(invalid.status, 401);
    assert.equal(invalid.headers.get("www-authenticate"), "Bearer");

    // 未配置 W4 数据库或与 W2 库相同：拒绝服务，不落到生产/Prisma 库。
    await expectError(await call(make("GET", "/api/v1/knowledge", bearer(admin.token))), 503, "SERVICE_UNAVAILABLE");
    process.env.W4_KNOWLEDGE_DB_PATH = w2Path;
    await expectError(await call(make("GET", "/api/v1/knowledge", bearer(admin.token))), 503, "SERVICE_UNAVAILABLE");
    process.env.W4_KNOWLEDGE_DB_PATH = "relative-w4.sqlite";
    await expectError(await call(make("GET", "/api/v1/knowledge", bearer(admin.token))), 503, "SERVICE_UNAVAILABLE");
    process.env.W4_KNOWLEDGE_DB_PATH = w4Path;

    // 有效会话但尚无体系：服务层返回 w3 错误信封。
    await expectError(await call(make("GET", "/api/v1/knowledge", bearer(admin.token))), 404, "RESOURCE_NOT_FOUND");

    const importBody = {
      mode: "replace",
      publish: true,
      source: { kind: "fixture", ref: "w4-http-test-v1" },
      system: { key: "math-limits", subjectId: "math-limits", name: "高等数学·极限单元" },
      nodes: NODES,
      edges: EDGES,
    };
    const key = "w4-http-import-0001";
    const importCall = (headers: HeadersInit, body: unknown = importBody) =>
      knowledgeRoute.POST(
        make("POST", "/api/v1/knowledge/imports", headers, body),
        ctx,
      );

    // Bearer 写入：缺少 X-Expected-User-Id 被共享守卫拒绝；非管理员被服务层拒绝。
    const missingExpected = await importCall(bearer(admin.token, { "idempotency-key": key }));
    assert.equal(missingExpected.status, 401);
    const noAdmin = await importCall(writeHeaders(user1.id, user1.token, { "idempotency-key": key }));
    await expectError(noAdmin, 403, "FORBIDDEN");

    const created = await importCall(writeHeaders(admin.id, admin.token, { "idempotency-key": key }));
    assert.equal(created.status, 201);
    assert.equal(created.headers.get("cache-control"), "private, no-store");
    const createdBody = (await created.json()) as Json;
    const systemId = createdBody.data.systemId as string;
    const v1Id = createdBody.data.version.id as string;
    assert.equal(createdBody.data.version.status, "PUBLISHED");
    assert.equal(createdBody.data.replayed, false);

    const replay = await importCall(writeHeaders(admin.id, admin.token, { "idempotency-key": key }));
    assert.equal(replay.status, 200);
    const replayBody = (await replay.json()) as Json;
    assert.equal(replayBody.data.replayed, true);
    assert.equal(replayBody.data.version.id, v1Id);

    const conflict = await importCall(
      writeHeaders(admin.id, admin.token, { "idempotency-key": key }),
      { ...importBody, source: { kind: "fixture", ref: "w4-http-test-v1-different" } },
    );
    await expectError(conflict, 409, "IDEMPOTENCY_CONFLICT");

    // 读取：真实 User.id 映射到 W4 app_user；双账号读同一标准体系、个人统计隔离。
    const graph1 = await call(make("GET", "/api/v1/knowledge", bearer(user1.token)));
    assert.equal(graph1.status, 200);
    const g1 = (await graph1.json()) as Json;
    assert.equal(g1.data.systemId, systemId);
    assert.equal(g1.data.subjectId, "math-limits");
    assert.equal(g1.data.versionId, v1Id);
    assert.equal(g1.data.version, 1);
    assert.equal(g1.data.nodes.length, 3);
    assert.equal(g1.data.nodes[0].id, "limits.function");
    assert.equal(g1.data.edges.length, 1);
    assert.deepEqual(g1.data.totals, { mistakes: 0, notes: 0, nodes: 3, litNodes: 0 });

    const graph2 = await call(make("GET", "/api/v1/knowledge", bearer(user2.token)));
    assert.equal(graph2.status, 200);
    const readonlyGraph = await call(make("GET", "/api/v1/knowledge", bearer(readonly.token)));
    assert.equal(readonlyGraph.status, 200);
    assert.equal(readonlyGraph.headers.get("cache-control"), "private, no-store");

    const node = await call(make("GET", "/api/v1/knowledge/limits.sides", bearer(user1.token)));
    assert.equal(node.status, 200);
    assert.equal(((await node.json()) as Json).data.id, "limits.sides");
    await expectError(await call(make("GET", "/api/v1/knowledge/limits.missing", bearer(user1.token))), 404, "RESOURCE_NOT_FOUND");

    // Cookie 双认证：GET 可读；写请求必须匹配 Origin 与 X-Expected-User-Id。
    const cookieLogin = await loginWeb(
      make("POST", "/api/v1/auth/session", { origin: APP_ORIGIN }, { username: "w4-user-one", password: PASSWORD }),
    );
    assert.equal(cookieLogin.status, 200);
    const cookie = (cookieLogin.headers.get("set-cookie") ?? "").split(";")[0];
    assert.match(cookie, /^knowflow_v1_session=/);
    const cookieGraph = await call(make("GET", "/api/v1/knowledge", { cookie }));
    assert.equal(cookieGraph.status, 200);

    // 学科映射：W3 Subject.id 经 subject_ref 归一为本地 key，返回 subjectRef。
    const direct = new DatabaseSync(w4Path);
    try {
      direct.exec("PRAGMA foreign_keys = ON;");
      direct.prepare("INSERT INTO app_user(id, role) VALUES (?, ?) ON CONFLICT(id) DO NOTHING").run(user1.id, "user");
      direct.prepare("INSERT INTO app_user(id, role) VALUES (?, ?) ON CONFLICT(id) DO NOTHING").run(user2.id, "user");
      const w3SubjectId = "5a6ad9a4-2f01-4a0a-9d58-6d4d8b6e8b11";
      direct.prepare(
        "INSERT INTO subject_ref(subject_key, w3_subject_id, display_name, unit, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run("math-limits", w3SubjectId, "高等数学", "极限单元", new Date().toISOString());
      const now = new Date().toISOString();
      direct.prepare(
        "INSERT INTO asset(user_id, kind, id, subject_id, saved, archived, revision, created_at) VALUES (?, 'mistake', ?, ?, 1, 0, 1, ?)",
      ).run(user1.id, "m-1", "math-limits", now);
      direct.prepare(
        "INSERT INTO asset(user_id, kind, id, subject_id, saved, archived, revision, created_at) VALUES (?, 'note', ?, ?, 1, 0, 1, ?)",
      ).run(user1.id, "n-1", "math-limits", now);
      direct.prepare(
        "INSERT INTO asset_node(user_id, kind, asset_id, node_id, created_at) VALUES (?, 'mistake', ?, ?, ?)",
      ).run(user1.id, "m-1", "limits.function", now);
      direct.prepare(
        "INSERT INTO asset_node(user_id, kind, asset_id, node_id, created_at) VALUES (?, 'note', ?, ?, ?)",
      ).run(user1.id, "n-1", "limits.function", now);
      direct.prepare(
        "INSERT INTO personal_understanding(id, user_id, node_id, body, saved, revision) VALUES (?, ?, ?, ?, 1, 1)",
      ).run("pu-1", user1.id, "limits.function", "我的理解");

      const mapped = await call(make("GET", `/api/v1/knowledge?subjectId=${w3SubjectId}`, bearer(user1.token)));
      assert.equal(mapped.status, 200);
      const mappedBody = (await mapped.json()) as Json;
      assert.equal(mappedBody.data.subjectId, "math-limits");
      assert.equal(mappedBody.data.subjectRef.w3SubjectId, w3SubjectId);
      const personal = mappedBody.data.nodes.find((item: Json) => item.id === "limits.function");
      assert.equal(personal.mistakeCount, 1);
      assert.equal(personal.noteCount, 2);
      assert.equal(personal.hasUnderstanding, true);
      assert.equal(personal.lit, true);
      assert.deepEqual(mappedBody.data.totals, { mistakes: 1, notes: 2, nodes: 3, litNodes: 1 });

      const subjectList = await call(make("GET", "/api/v1/knowledge/subjects", bearer(user1.token)));
      assert.equal(subjectList.status, 200);
      assert.deepEqual(((await subjectList.json()) as Json).data.subjects, [
        { subjectId: "math-limits", displayName: "高等数学", unit: "极限单元" },
      ]);

      // 只读个人资产投影：同一会话、按真实 userId 隔离，仅返回已保存且未归档的关联。
      const projected = await call(make("GET", "/api/v1/knowledge/personal-assets?subjectId=math-limits", bearer(user1.token)));
      assert.equal(projected.status, 200);
      const projectedBody = (await projected.json()) as Json;
      assert.equal(projectedBody.data.subjectId, "math-limits");
      assert.deepEqual(
        projectedBody.data.assets.map((item: Json) => [item.id, item.kind, item.status, item.nodeIds, item.text]),
        [
          ["m-1", "mistake", "saved", ["limits.function"], undefined],
          ["n-1", "note", "saved", ["limits.function"], undefined],
          ["pu-1", "understanding", "saved", ["limits.function"], "我的理解"],
        ],
      );
      const projectedOther = await call(make("GET", "/api/v1/knowledge/personal-assets?subjectId=math-limits", bearer(user2.token)));
      assert.equal(projectedOther.status, 200);
      assert.deepEqual(((await projectedOther.json()) as Json).data.assets, []);
      await expectError(await call(make("GET", "/api/v1/knowledge/personal-assets?subjectId=../other", bearer(user1.token))), 400, "INVALID_REQUEST");
      await expectError(await call(make("GET", "/api/v1/knowledge/personal-assets?subjectId=math-limits")), 401, "SESSION_INVALID");

      const other = await call(make("GET", "/api/v1/knowledge", bearer(user2.token)));
      const otherBody = (await other.json()) as Json;
      assert.deepEqual(otherBody.data.totals, { mistakes: 0, notes: 0, nodes: 3, litNodes: 0 });
      assert.equal(otherBody.data.nodes.find((item: Json) => item.id === "limits.function").lit, false);

      assert.equal(
        (direct.prepare("SELECT COUNT(*) AS count FROM app_user WHERE id IN (?, ?)").get(user1.id, user2.id) as { count: number }).count,
        2,
      );
    } finally {
      direct.close();
    }

    // 版本发布、不可变与历史旧引用：发布 v2 后 v1 归档且仍可按版本读取，资产统计沿用旧引用口径。
    const draftBody = {
      ...importBody,
      publish: false,
      source: { kind: "fixture", ref: "w4-http-test-v2" },
      nodes: NODES.map((node) =>
        node.id === "limits.function" ? { ...node, title: "函数极限（修订）" } : node,
      ),
    };
    const draftResponse = await importCall(
      writeHeaders(admin.id, admin.token, { "idempotency-key": "w4-http-import-0002" }),
      draftBody,
    );
    assert.equal(draftResponse.status, 201);
    const draftData = ((await draftResponse.json()) as Json).data;
    const draftId = draftData.version.id as string;
    assert.equal(draftData.version.status, "DRAFT");
    // D06: an ordinary user stays on the current published version and cannot read a draft by number.
    const ordinaryDefault = await call(make("GET", "/api/v1/knowledge", bearer(user1.token)));
    assert.equal(((await ordinaryDefault.json()) as Json).data.versionId, v1Id);
    await expectError(await call(make("GET", "/api/v1/knowledge?version=2", bearer(user1.token))), 404, "RESOURCE_NOT_FOUND");

    const immutability = await knowledgeRoute.POST(
      make(
        "POST",
        `/api/v1/knowledge/versions/${v1Id}/catalog-operations`,
        writeHeaders(admin.id, admin.token),
        { expectedRevision: 1, operations: [{ nodeId: "limits.function", title: "不应允许" }] },
      ),
      ctx,
    );
    await expectError(immutability, 409, "VERSION_IMMUTABLE");

    const cookieNoOrigin = await knowledgeRoute.POST(
      make(
        "POST",
        `/api/v1/knowledge/versions/${draftId}/catalog-operations`,
        { cookie, "x-expected-user-id": user1.id },
        { expectedRevision: 1, operations: [{ nodeId: "limits.function", title: "不应允许" }] },
      ),
      ctx,
    );
    await expectError(cookieNoOrigin, 403, "ORIGIN_NOT_ALLOWED");

    const catalog = await knowledgeRoute.POST(
      make(
        "POST",
        `/api/v1/knowledge/versions/${draftId}/catalog-operations`,
        writeHeaders(admin.id, admin.token),
        { expectedRevision: 1, operations: [{ nodeId: "limits.function", title: "函数极限（修订）" }] },
      ),
      ctx,
    );
    assert.equal(catalog.status, 200);
    assert.equal(((await catalog.json()) as Json).data.version.revision, 2);

    const stalePublish = await knowledgeRoute.POST(
      make("POST", `/api/v1/knowledge/versions/${draftId}/publish`, writeHeaders(admin.id, admin.token), {
        expectedRevision: 1,
      }),
      ctx,
    );
    await expectError(stalePublish, 409, "VERSION_CONFLICT");

    const [publishA, publishB] = await Promise.all([
      knowledgeRoute.POST(
        make("POST", `/api/v1/knowledge/versions/${draftId}/publish`, writeHeaders(admin.id, admin.token), {
          expectedRevision: 2,
        }),
        ctx,
      ),
      knowledgeRoute.POST(
        make("POST", `/api/v1/knowledge/versions/${draftId}/publish`, writeHeaders(admin.id, admin.token), {
          expectedRevision: 2,
        }),
        ctx,
      ),
    ]);
    assert.deepEqual([publishA.status, publishB.status].sort(), [200, 409]);

    const current = await call(make("GET", "/api/v1/knowledge", bearer(user1.token)));
    const currentBody = (await current.json()) as Json;
    assert.equal(currentBody.data.versionId, draftId);
    assert.equal(currentBody.data.version, 2);
    assert.equal(currentBody.data.nodes[0].title, "函数极限（修订）");

    const history = await call(make("GET", "/api/v1/knowledge?version=1", bearer(user1.token)));
    assert.equal(history.status, 200);
    const historyBody = (await history.json()) as Json;
    assert.equal(historyBody.data.versionId, v1Id);
    assert.equal(historyBody.data.version, 1);
    assert.equal(historyBody.data.nodes[0].title, "函数极限");

    const versions = await call(make("GET", `/api/v1/knowledge/versions?systemId=${systemId}`, bearer(user1.token)));
    assert.equal(versions.status, 200);
    const versionBody = (await versions.json()) as Json;
    assert.equal(versionBody.data.currentVersionId, draftId);
    assert.deepEqual(bodyIds(versionBody.data.versions), [draftId, v1Id]);

    // 回滚为候选服务内部能力（HTTP 未签核），恢复旧快照为 DRAFT 后再经 HTTP 发布。
    const runtime = getKnowledgeRuntime();
    const restored = runtime.service.restoreVersionAsDraft(
      { userId: admin.id, role: "admin" },
      { versionId: v1Id, idempotencyKey: "w4-http-rollback-0001" },
    ) as Json;
    const rollbackDraft = restored.version as Json;
    assert.equal(rollbackDraft.status, "DRAFT");
    const publishRollback = await knowledgeRoute.POST(
      make("POST", `/api/v1/knowledge/versions/${rollbackDraft.id}/publish`, writeHeaders(admin.id, admin.token), {
        expectedRevision: rollbackDraft.revision,
      }),
      ctx,
    );
    assert.equal(publishRollback.status, 200);
    const afterRollback = await call(make("GET", "/api/v1/knowledge", bearer(user2.token)));
    const afterRollbackBody = (await afterRollback.json()) as Json;
    assert.equal(afterRollbackBody.data.nodes[0].title, "函数极限");
    assert.equal(afterRollbackBody.data.versionId, rollbackDraft.id);

    // 撤销环境管理员白名单：历史 app_user.role=admin 不得延续权限，实际 HTTP 管理写接口立即 403。
    const beforeRevoke = getKnowledgeRuntime().db.prepare("SELECT role FROM app_user WHERE id = ?")
      .get(admin.id) as { role: string } | undefined;
    assert.equal(beforeRevoke?.role, "admin");
    delete process.env.W4_KNOWLEDGE_ADMIN_IDS;
    const revokedImport = await importCall(
      writeHeaders(admin.id, admin.token, { "idempotency-key": key }),
    );
    await expectError(revokedImport, 403, "FORBIDDEN");
    const afterRevoke = getKnowledgeRuntime().db.prepare("SELECT role FROM app_user WHERE id = ?")
      .get(admin.id) as { role: string } | undefined;
    assert.equal(afterRevoke?.role, "user");
    process.env.W4_KNOWLEDGE_ADMIN_IDS = admin.id;
    assert.equal((await importCall(
      writeHeaders(admin.id, admin.token, { "idempotency-key": key }),
    )).status, 200);
  } finally {
    closeKnowledgeRuntime();
    await prisma.$disconnect().catch(() => undefined);
    // A Windows file lock during failure cleanup must not replace the real
    // assertion error. Successful runs still remove the isolated directory.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
  }
});

function bodyIds(versions: unknown) {
  assert.ok(Array.isArray(versions));
  return versions.map((item) => (item as Json).id);
}
