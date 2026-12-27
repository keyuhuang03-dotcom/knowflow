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
const W3_MATH_SUBJECT_ID = "7b7a3c1e-2f6a-4d8e-9b11-0a4f5c6d7e8f";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

type Account = { token: string; id: string };

const BUILTIN_ROWS = [
  ["math", "数学"],
  ["english", "英语"],
  ["politics", "政治"],
  ["cs", "计算机学科专业基础（408）"],
] as const;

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

function catalogFixture(input: {
  subjectId: string;
  systemKey: string;
  systemName: string;
  nodeId: string;
  title: string;
  sourceRef: string;
  publish: boolean;
}) {
  return {
    mode: "replace",
    publish: input.publish,
    source: { kind: "fixture", ref: input.sourceRef },
    system: { key: input.systemKey, subjectId: input.subjectId, name: input.systemName },
    nodes: [
      {
        id: input.nodeId,
        externalKey: `rc2b02:${input.subjectId}:root`,
        title: input.title,
        definition: "RC2-B02 隔离测试夹具节点，不是官方大纲或标准内容。",
        formula: "",
        parentId: null,
        order: 0,
      },
    ],
    edges: [],
  };
}

test("RC2-B02 personal subject list: builtin placeholders, add/switch, explicit unpublished catalog, isolation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "knowflow-w4-subjects-"));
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
  const knowledgeRoute = await import("../src/app/api/v1/knowledge/[[...path]]/route");
  const { closeKnowledgeRuntime, getKnowledgeRuntime } = await import("../src/lib/w4/runtime");
  const ctx = { params: Promise.resolve({ path: [] as string[] }) };
  const graphGet = (request: Request) => knowledgeRoute.GET(request, ctx);
  const addSubject = (headers: HeadersInit, body: unknown) =>
    knowledgeRoute.POST(make("POST", "/api/v1/knowledge/my-subjects", headers, body), ctx);
  const putCurrent = (headers: HeadersInit, body: unknown) =>
    knowledgeRoute.PUT(make("PUT", "/api/v1/knowledge/my-subjects/current", headers, body), ctx);

  try {
    const migrations = (await readdir(new URL("../prisma/migrations/", import.meta.url), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const migrationDb = new DatabaseSync(w2Path);
    try {
      for (const name of migrations) {
        const sql = await readFile(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8");
        migrationDb.exec(sql);
      }
    } finally {
      migrationDb.close();
    }

    async function signup(username: string): Promise<Account> {
      const response = await register(make("POST", "/api/v1/auth/register", {}, { username, password: PASSWORD }));
      assert.equal(response.status, 201);
      const body = (await response.json()) as Json;
      return { token: body.data.accessToken as string, id: body.data.user.id as string };
    }

    const admin = await signup("rc2b02-admin");
    const user1 = await signup("rc2b02-user-one");
    const user2 = await signup("rc2b02-user-two");
    const readonly = await signup("rc2b02-readonly");
    process.env.W4_KNOWLEDGE_ADMIN_IDS = admin.id;
    process.env.W4_KNOWLEDGE_READONLY_IDS = readonly.id;

    // 先以“上一版 schema”（不含 user_subject）建好已有 W4 库并放入既有 app_user 行；
    // runtime 打开时应以幂等 DDL 增补新表且保留旧数据，而不是要求删库重建。
    const schemaSql = await readFile(new URL("../src/lib/w4/schema.sql", import.meta.url), "utf8");
    const markerStart = schemaSql.indexOf("-- RC2-B02 个人学科清单");
    const markerEndToken = "ON user_subject(user_id) WHERE is_selected = 1;";
    const markerEnd = schemaSql.indexOf(markerEndToken);
    assert.ok(markerStart > 0 && markerEnd > markerStart, "RC2-B02 schema block must exist");
    const previousSchemaSql = schemaSql.slice(0, markerStart) + schemaSql.slice(markerEnd + markerEndToken.length);
    const previousDb = new DatabaseSync(w4Path);
    try {
      previousDb.exec(previousSchemaSql);
      assert.equal(
        (previousDb.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'user_subject'")
          .get() as { count: number }).count,
        0,
      );
      previousDb.prepare("INSERT INTO app_user(id, role) VALUES (?, ?)").run(user1.id, "user");
    } finally {
      previousDb.close();
    }
    process.env.W4_KNOWLEDGE_DB_PATH = w4Path;

    const w3Counts = () => {
      const probe = new DatabaseSync(w2Path);
      try {
        return {
          subject: Number((probe.prepare('SELECT COUNT(*) AS count FROM "Subject"').get() as { count: number }).count),
          knowledgeNode: Number((probe.prepare('SELECT COUNT(*) AS count FROM "KnowledgeNode"').get() as { count: number }).count),
        };
      } finally {
        probe.close();
      }
    };
    const baselineW3 = w3Counts();
    assert.deepEqual(baselineW3, { subject: 0, knowledgeNode: 0 });

    async function readMine(account: Account): Promise<Json> {
      const response = await graphGet(make("GET", "/api/v1/knowledge/my-subjects", bearer(account.token)));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      return ((await response.json()) as Json).data as Json;
    }
    function subjectEntry(data: Json, subjectId: string): Json {
      const found = (data.subjects as Json[]).find((item) => item.subjectId === subjectId);
      assert.ok(found, `subject ${subjectId} should be listed`);
      return found;
    }

    // 未认证：三个入口都拒绝。
    await expectError(await graphGet(make("GET", "/api/v1/knowledge/my-subjects")), 401, "SESSION_INVALID");
    await expectError(await addSubject({}, { subjectId: "english" }), 401, "SESSION_INVALID");
    await expectError(await putCurrent({}, { subjectId: "english" }), 401, "SESSION_INVALID");

    // 首次访问：旧库已增补 user_subject，旧 app_user 行仍在；清单只有四个内置学科，全部未添加/未选中/未发布。
    const initial = await readMine(user1);
    assert.equal(initial.current, null);
    assert.deepEqual(initial.subjects, BUILTIN_ROWS.map(([subjectId, displayName]) => ({
      subjectId,
      displayName,
      builtin: true,
      added: false,
      selected: false,
      catalogStatus: "unpublished",
      systemId: null,
      versionId: null,
      version: null,
    })));

    const runtime = getKnowledgeRuntime();
    const w4 = runtime.db;
    const w4Count = (sql: string, ...params: unknown[]) =>
      Number((w4.prepare(sql).get(...params) as { count: number }).count);
    assert.equal(
      w4Count("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'user_subject'"),
      1,
    );
    assert.equal((w4.prepare("SELECT role FROM app_user WHERE id = ?").get(user1.id) as { role: string }).role, "user");
    assert.equal(w4Count("SELECT COUNT(*) AS count FROM user_subject"), 0);
    for (const table of ["knowledge_system", "knowledge_version", "standard_node"]) {
      assert.equal(w4Count(`SELECT COUNT(*) AS count FROM ${table}`), 0, `${table} must stay empty`);
    }
    const legacyBefore = await graphGet(make("GET", "/api/v1/knowledge/subjects", bearer(user1.token)));
    assert.equal(legacyBefore.status, 200);
    assert.deepEqual(((await legacyBefore.json()) as Json).data.subjects, []);

    // 输入校验与未知学科：显式 400/404，不泄露也不默认创建任何目录。
    await expectError(await addSubject(writeHeaders(user1.id, user1.token), {}), 400, "INVALID_REQUEST");
    await expectError(await addSubject(writeHeaders(user1.id, user1.token), { subjectId: 123 }), 400, "INVALID_REQUEST");
    await expectError(await addSubject(writeHeaders(user1.id, user1.token), { subjectId: "../admin" }), 400, "INVALID_REQUEST");
    await expectError(await addSubject(writeHeaders(user1.id, user1.token), { subjectId: "not-a-subject" }), 404, "SUBJECT_NOT_FOUND");
    assert.equal((await addSubject(bearer(user1.token), { subjectId: "english" })).status, 401);
    assert.equal((await addSubject(writeHeaders(user2.id, user1.token), { subjectId: "english" })).status, 401);

    // 普通用户添加内置学科：幂等 201/200；不自动选中；不影响另一个用户。
    const addEnglish = await addSubject(writeHeaders(user1.id, user1.token), { subjectId: "english" });
    assert.equal(addEnglish.status, 201);
    assert.equal(addEnglish.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(((await addEnglish.json()) as Json).data, { subjectId: "english", added: true, created: true });
    const addEnglishAgain = await addSubject(writeHeaders(user1.id, user1.token), { subjectId: "english" });
    assert.equal(addEnglishAgain.status, 200);
    assert.deepEqual(((await addEnglishAgain.json()) as Json).data, { subjectId: "english", added: true, created: false });
    const u1AfterAdd = await readMine(user1);
    assert.equal(u1AfterAdd.current, null);
    assert.equal(subjectEntry(u1AfterAdd, "english").added, true);
    assert.equal(subjectEntry(u1AfterAdd, "english").selected, false);
    assert.equal(subjectEntry(u1AfterAdd, "math").added, false);
    const u2Initial = await readMine(user2);
    assert.equal(u2Initial.current, null);
    assert.deepEqual((u2Initial.subjects as Json[]).filter((item) => item.added).map((item) => item.subjectId), []);

    // 请求体里的 userId/selected 等字段不能跨账号或直接篡改选中态。
    const injected = await addSubject(writeHeaders(user2.id, user2.token), {
      subjectId: "cs",
      userId: user1.id,
      selected: true,
      added: true,
      isSelected: 1,
    });
    assert.equal(injected.status, 201);
    assert.deepEqual(((await injected.json()) as Json).data, { subjectId: "cs", added: true, created: true });
    const u2AfterInject = await readMine(user2);
    assert.equal(subjectEntry(u2AfterInject, "cs").selected, false);
    assert.equal(subjectEntry(u2AfterInject, "cs").added, true);
    const u1AfterInject = await readMine(user1);
    assert.equal(subjectEntry(u1AfterInject, "cs").added, false);
    assert.equal(subjectEntry(u1AfterInject, "english").selected, false);

    // 只读角色也可拥有个人学科清单；角色投影不被提升，管理员目录入口仍不开放。
    assert.equal(
      (await addSubject(writeHeaders(readonly.id, readonly.token), { subjectId: "politics" })).status,
      201,
    );
    const readonlySelect = await putCurrent(writeHeaders(readonly.id, readonly.token), { subjectId: "politics" });
    assert.equal(readonlySelect.status, 200);
    assert.deepEqual(((await readonlySelect.json()) as Json).data, { current: "politics" });
    assert.equal((w4.prepare("SELECT role FROM app_user WHERE id = ?").get(readonly.id) as { role: string }).role, "readonly");
    assert.equal((w4.prepare("SELECT role FROM app_user WHERE id = ?").get(user1.id) as { role: string }).role, "user");
    assert.equal(w4Count("SELECT COUNT(*) AS count FROM user_subject"), 3);
    for (const table of ["knowledge_system", "knowledge_version", "standard_node"]) {
      assert.equal(w4Count(`SELECT COUNT(*) AS count FROM ${table}`), 0, `${table} must stay empty after personal add`);
    }

    // 选中：只能选自己清单内已添加的学科；每次切换只保留一个 selected。
    await expectError(await putCurrent(writeHeaders(user1.id, user1.token), { subjectId: "math" }), 409, "SUBJECT_NOT_ADDED");
    await expectError(await putCurrent(writeHeaders(user1.id, user1.token), {}), 400, "INVALID_REQUEST");
    await expectError(await putCurrent(writeHeaders(user1.id, user1.token), { subjectId: "not-a-subject" }), 404, "SUBJECT_NOT_FOUND");
    assert.equal((await putCurrent(bearer(user1.token), { subjectId: "english" })).status, 401);
    assert.equal((await putCurrent(writeHeaders(user2.id, user1.token), { subjectId: "english" })).status, 401);
    assert.equal((await addSubject(writeHeaders(user1.id, user1.token), { subjectId: "math" })).status, 201);
    const mathSelected = await putCurrent(writeHeaders(user1.id, user1.token), { subjectId: "math" });
    assert.equal(mathSelected.status, 200);
    assert.deepEqual(((await mathSelected.json()) as Json).data, { current: "math" });
    let mine = await readMine(user1);
    assert.equal(mine.current, "math");
    assert.deepEqual((mine.subjects as Json[]).filter((item) => item.selected).map((item) => item.subjectId), ["math"]);
    const englishSelected = await putCurrent(writeHeaders(user1.id, user1.token), { subjectId: "english" });
    assert.equal(englishSelected.status, 200);
    assert.deepEqual(((await englishSelected.json()) as Json).data, { current: "english" });
    assert.equal((await putCurrent(writeHeaders(user1.id, user1.token), { subjectId: "english" })).status, 200);
    mine = await readMine(user1);
    assert.equal(mine.current, "english");
    assert.deepEqual(
      (mine.subjects as Json[]).filter((item) => item.selected).map((item) => item.subjectId),
      ["english"],
    );
    assert.equal(subjectEntry(mine, "math").added, true);
    assert.equal(subjectEntry(mine, "math").selected, false);

    // 数据库级兜底：同一用户不可能同时选中两个学科。
    const indexProbe = new DatabaseSync(w4Path);
    try {
      indexProbe.exec("PRAGMA foreign_keys = ON;");
      assert.throws(
        () => indexProbe.prepare("UPDATE user_subject SET is_selected = 1 WHERE user_id = ?").run(user1.id),
        /UNIQUE/i,
      );
      assert.deepEqual(
        indexProbe.prepare("SELECT subject_key FROM user_subject WHERE user_id = ? AND is_selected = 1").all(user1.id)
          .map((row) => row.subject_key),
        ["english"],
      );
    } finally {
      indexProbe.close();
    }

    // 跨账号隔离：user2 未添加 english，选中被拒绝；自己的 cs 可正常选中。
    await expectError(await putCurrent(writeHeaders(user2.id, user2.token), { subjectId: "english" }), 409, "SUBJECT_NOT_ADDED");
    assert.equal((await putCurrent(writeHeaders(user2.id, user2.token), { subjectId: "cs" })).status, 200);
    assert.equal((await readMine(user2)).current, "cs");
    assert.equal((await readMine(user1)).current, "english");
    assert.equal(subjectEntry(await readMine(user1), "cs").added, false);

    // 无任何目录正文：内置/已添加的学科返回显式 409 CATALOG_NOT_PUBLISHED（w3 错误信封），
    // 未知学科与旧的默认 slug 保持 404，绝不伪造官方标准内容。
    for (const subject of ["english", "math", "cs", "politics"]) {
      await expectError(
        await graphGet(make("GET", `/api/v1/knowledge?subjectId=${subject}`, bearer(user1.token))),
        409,
        "CATALOG_NOT_PUBLISHED",
      );
    }
    await expectError(
      await graphGet(make("GET", "/api/v1/knowledge/math.fixture.root?subjectId=math", bearer(user1.token))),
      409,
      "CATALOG_NOT_PUBLISHED",
    );
    await expectError(
      await graphGet(make("GET", "/api/v1/knowledge?subjectId=english", bearer(readonly.token))),
      409,
      "CATALOG_NOT_PUBLISHED",
    );
    await expectError(await graphGet(make("GET", "/api/v1/knowledge", bearer(user1.token))), 404, "RESOURCE_NOT_FOUND");
    await expectError(
      await graphGet(make("GET", "/api/v1/knowledge?subjectId=not-a-subject", bearer(user1.token))),
      404,
      "RESOURCE_NOT_FOUND",
    );

    // 普通用户即使已添加/切换学科，也不能导入目录或改目录版本。
    const politicsDraftBody = catalogFixture({
      subjectId: "politics",
      systemKey: "politics-fixture",
      systemName: "政治·测试夹具（非官方）",
      nodeId: "politics.fixture.root",
      title: "政治测试夹具节点（非官方）",
      sourceRef: "rc2-b02-fixture-politics-draft",
      publish: false,
    });
    const ordinaryImport = () => knowledgeRoute.POST(
      make(
        "POST",
        "/api/v1/knowledge/imports",
        writeHeaders(user1.id, user1.token, { "idempotency-key": "rc2b02-user-denied-0001" }),
        politicsDraftBody,
      ),
      ctx,
    );
    await expectError(await ordinaryImport(), 403, "FORBIDDEN");
    assert.equal(w4Count("SELECT COUNT(*) AS count FROM knowledge_system"), 0);

    // 管理员导入 DRAFT：对普通用户仍是显式未发布；只读用户可继续添加/查看自己的清单。
    const draftImport = await knowledgeRoute.POST(
      make(
        "POST",
        "/api/v1/knowledge/imports",
        writeHeaders(admin.id, admin.token, { "idempotency-key": "rc2b02-politics-draft-0001" }),
        politicsDraftBody,
      ),
      ctx,
    );
    assert.equal(draftImport.status, 201);
    const draftData = ((await draftImport.json()) as Json).data;
    const politicsSystemId = draftData.systemId as string;
    const politicsDraftId = draftData.version.id as string;
    assert.equal(draftData.version.status, "DRAFT");
    assert.equal((w4.prepare("SELECT role FROM app_user WHERE id = ?").get(admin.id) as { role: string }).role, "admin");

    const readonlyDuringDraft = await readMine(readonly);
    const politicsDuringDraft = subjectEntry(readonlyDuringDraft, "politics");
    assert.equal(politicsDuringDraft.catalogStatus, "unpublished");
    assert.equal(politicsDuringDraft.systemId, null);
    assert.equal(politicsDuringDraft.versionId, null);
    assert.equal(politicsDuringDraft.version, null);
    await expectError(
      await graphGet(make("GET", "/api/v1/knowledge?subjectId=politics", bearer(readonly.token))),
      409,
      "CATALOG_NOT_PUBLISHED",
    );
    const legacyDuringDraft = await graphGet(make("GET", "/api/v1/knowledge/subjects", bearer(user1.token)));
    assert.equal(legacyDuringDraft.status, 200);
    assert.deepEqual(((await legacyDuringDraft.json()) as Json).data.subjects, []);

    // 普通用户对目录写操作 403，且目录版本保持 DRAFT/revision 1。
    await expectError(
      await knowledgeRoute.POST(
        make(
          "POST",
          `/api/v1/knowledge/versions/${politicsDraftId}/catalog-operations`,
          writeHeaders(user1.id, user1.token),
          { expectedRevision: 1, operations: [{ nodeId: "politics.fixture.root", title: "不应允许" }] },
        ),
        ctx,
      ),
      403,
      "FORBIDDEN",
    );
    await expectError(
      await knowledgeRoute.POST(
        make(
          "POST",
          `/api/v1/knowledge/versions/${politicsDraftId}/publish`,
          writeHeaders(user1.id, user1.token),
          { expectedRevision: 1 },
        ),
        ctx,
      ),
      403,
      "FORBIDDEN",
    );
    const draftRow = w4.prepare("SELECT status, revision FROM knowledge_version WHERE id = ?")
      .get(politicsDraftId) as { status: string; revision: number };
    assert.equal(draftRow.status, "DRAFT");
    assert.equal(Number(draftRow.revision), 1);

    // 管理员发布真实来源夹具目录后：只读用户看到 published 及稳定 system/version id，并可按内置 key 读到夹具节点。
    const publish = await knowledgeRoute.POST(
      make(
        "POST",
        `/api/v1/knowledge/versions/${politicsDraftId}/publish`,
        writeHeaders(admin.id, admin.token),
        { expectedRevision: 1 },
      ),
      ctx,
    );
    assert.equal(publish.status, 200);
    const readonlyAfterPublish = await readMine(readonly);
    assert.deepEqual(subjectEntry(readonlyAfterPublish, "politics"), {
      subjectId: "politics",
      displayName: "政治",
      builtin: true,
      added: true,
      selected: true,
      catalogStatus: "published",
      systemId: politicsSystemId,
      versionId: politicsDraftId,
      version: 1,
    });
    const politicsGraph = await graphGet(make("GET", "/api/v1/knowledge?subjectId=politics", bearer(readonly.token)));
    assert.equal(politicsGraph.status, 200);
    const politicsGraphData = ((await politicsGraph.json()) as Json).data;
    assert.equal(politicsGraphData.subjectId, "politics");
    assert.equal(politicsGraphData.systemId, politicsSystemId);
    assert.equal(politicsGraphData.versionId, politicsDraftId);
    assert.equal(politicsGraphData.nodes[0].id, "politics.fixture.root");
    assert.equal(politicsGraphData.nodes[0].title, "政治测试夹具节点（非官方）");
    const politicsGraphForUser1 = await graphGet(make("GET", "/api/v1/knowledge?subjectId=politics", bearer(user1.token)));
    assert.equal(politicsGraphForUser1.status, 200);
    assert.equal(w4Count("SELECT COUNT(*) AS count FROM knowledge_system"), 1);
    assert.equal(w4Count("SELECT COUNT(*) AS count FROM standard_node"), 1);

    // 管理员也可使用自己的个人清单；其 app_user.role 仍是 admin，但普通用户角色不变。
    assert.equal((await addSubject(writeHeaders(admin.id, admin.token), { subjectId: "math" })).status, 201);
    const adminMine = await readMine(admin);
    assert.equal(subjectEntry(adminMine, "math").added, true);
    assert.equal((w4.prepare("SELECT role FROM app_user WHERE id = ?").get(admin.id) as { role: string }).role, "admin");
    assert.equal((w4.prepare("SELECT role FROM app_user WHERE id = ?").get(user1.id) as { role: string }).role, "user");

    // 稳定学科映射：内置 key math ↔ W3 Subject UUID；别名登记冲突被拒绝；映射后按 W3 id 添加/切换会归一为本地 math。
    const adminIdentity = { userId: admin.id, role: "admin" as const };
    assert.throws(
      () => runtime.service.registerSubjectRef(adminIdentity, { subjectKey: "english-fixture", w3SubjectId: "english" }),
      (error: unknown) => (error as { code?: string }).code === "SUBJECT_MAPPING_CONFLICT",
    );
    assert.deepEqual(
      runtime.service.registerSubjectRef(adminIdentity, {
        subjectKey: "math",
        w3SubjectId: W3_MATH_SUBJECT_ID,
        displayName: "数学（测试映射）",
        unit: "考研数学",
      }),
      { subjectKey: "math", w3SubjectId: W3_MATH_SUBJECT_ID, displayName: "数学（测试映射）", unit: "考研数学" },
    );
    assert.equal(w4Count("SELECT COUNT(*) AS count FROM subject_ref WHERE subject_key = 'math' AND w3_subject_id = ?", W3_MATH_SUBJECT_ID), 1);

    // 管理员发布测试夹具数学目录；内置展示名仍是固定的“数学”，不冒充官方大纲。
    const mathFixtureBody = catalogFixture({
      subjectId: "math",
      systemKey: "math-fixture",
      systemName: "考研数学·测试夹具（非官方）",
      nodeId: "math.fixture.root",
      title: "数学测试夹具节点（非官方）",
      sourceRef: "rc2-b02-fixture-math-v1",
      publish: true,
    });
    const mathImport = await knowledgeRoute.POST(
      make(
        "POST",
        "/api/v1/knowledge/imports",
        writeHeaders(admin.id, admin.token, { "idempotency-key": "rc2b02-math-publish-0001" }),
        mathFixtureBody,
      ),
      ctx,
    );
    assert.equal(mathImport.status, 201);
    const mathData = ((await mathImport.json()) as Json).data;
    const mathSystemId = mathData.systemId as string;
    const mathVersionId = mathData.version.id as string;
    assert.equal(mathData.version.status, "PUBLISHED");

    const u1AfterMathPublish = await readMine(user1);
    const mathEntry = subjectEntry(u1AfterMathPublish, "math");
    assert.equal(mathEntry.catalogStatus, "published");
    assert.equal(mathEntry.displayName, "数学");
    assert.equal(mathEntry.systemId, mathSystemId);
    assert.equal(mathEntry.versionId, mathVersionId);
    assert.equal(mathEntry.version, 1);
    assert.equal(mathEntry.added, true);
    assert.equal(mathEntry.selected, false);
    assert.equal(subjectEntry(u1AfterMathPublish, "english").catalogStatus, "unpublished");
    await expectError(
      await graphGet(make("GET", "/api/v1/knowledge?subjectId=english", bearer(user1.token))),
      409,
      "CATALOG_NOT_PUBLISHED",
    );

    const mappedGraph = await graphGet(
      make("GET", `/api/v1/knowledge?subjectId=${W3_MATH_SUBJECT_ID}`, bearer(user1.token)),
    );
    assert.equal(mappedGraph.status, 200);
    const mappedData = ((await mappedGraph.json()) as Json).data;
    assert.equal(mappedData.subjectId, "math");
    assert.equal(mappedData.systemId, mathSystemId);
    assert.equal(mappedData.versionId, mathVersionId);
    assert.equal(mappedData.subjectRef.w3SubjectId, W3_MATH_SUBJECT_ID);
    assert.equal(mappedData.nodes[0].id, "math.fixture.root");

    // user2 之前未添加 math；用 W3 UUID 别名添加并切换，存储仍归一为本地稳定 key。
    const aliasAdd = await addSubject(writeHeaders(user2.id, user2.token), { subjectId: W3_MATH_SUBJECT_ID });
    assert.equal(aliasAdd.status, 201);
    assert.deepEqual(((await aliasAdd.json()) as Json).data, { subjectId: "math", added: true, created: true });
    assert.equal((await addSubject(writeHeaders(user2.id, user2.token), { subjectId: W3_MATH_SUBJECT_ID })).status, 200);
    const aliasSelect = await putCurrent(writeHeaders(user2.id, user2.token), { subjectId: W3_MATH_SUBJECT_ID });
    assert.equal(aliasSelect.status, 200);
    assert.deepEqual(((await aliasSelect.json()) as Json).data, { current: "math" });
    const u2Mine = await readMine(user2);
    assert.equal(u2Mine.current, "math");
    assert.equal(subjectEntry(u2Mine, "math").displayName, "数学");
    assert.equal(subjectEntry(u2Mine, "math").selected, true);
    assert.equal(subjectEntry(u2Mine, "cs").selected, false);
    assert.deepEqual(
      (u2Mine.subjects as Json[]).map((item) => item.subjectId),
      ["math", "english", "politics", "cs"],
    );
    assert.deepEqual(
      w4.prepare("SELECT subject_key FROM user_subject WHERE user_id = ? ORDER BY subject_key").all(user2.id)
        .map((row) => row.subject_key),
      ["cs", "math"],
    );
    assert.equal(w4Count("SELECT COUNT(*) AS count FROM subject_ref"), 1);
    assert.equal(w4Count("SELECT COUNT(*) AS count FROM user_subject WHERE subject_key = ?", W3_MATH_SUBJECT_ID), 0);
    const u1Still = await readMine(user1);
    assert.equal(u1Still.current, "english");
    assert.equal(subjectEntry(u1Still, "math").selected, false);

    // 旧只读目录入口行为保持不变：只列已发布目录（且仍读 subject_ref 的展示名/单位）。
    const legacyAfter = await graphGet(make("GET", "/api/v1/knowledge/subjects", bearer(user1.token)));
    assert.equal(legacyAfter.status, 200);
    assert.deepEqual(((await legacyAfter.json()) as Json).data.subjects, [
      { subjectId: "math", displayName: "数学（测试映射）", unit: "考研数学" },
      { subjectId: "politics", displayName: "政治·测试夹具（非官方）", unit: "" },
    ]);

    // 全部个人操作与映射登记之后，W3 的全局 Subject/KnowledgeNode 仍未被创建或改写。
    assert.deepEqual(w3Counts(), baselineW3);
  } finally {
    closeKnowledgeRuntime();
    await prisma.$disconnect().catch(() => undefined);
    // A Windows file lock during failure cleanup must not replace the real assertion error.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
  }
});
