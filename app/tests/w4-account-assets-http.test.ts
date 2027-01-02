import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    prepare(sql: string): {
      get(...params: unknown[]): Record<string, unknown>;
      run(...params: unknown[]): unknown;
    };
    close(): void;
  };
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
type Auth = { token: string; id: string };
type RouteContext = { params: Promise<{ path?: string[] }> };
const BASE = "https://web.example.test";
const PASSWORD = " Assets V1.1 Fixture Pass 2026! ";
const NODE_A = "asset-node-a";
const NODE_B = "asset-node-b";
const NODE_C = "asset-node-c";
const SUBJECT_KEY = "assets-local-subject";

function make(method: string, path: string, headers: HeadersInit = {}, body?: unknown) {
  const requestHeaders = new Headers(headers);
  if (body !== undefined) requestHeaders.set("content-type", "application/json");
  return new Request(BASE + path, {
    method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const bearer = (auth: { token: string }) => ({ authorization: `Bearer ${auth.token}` });
const writeHeaders = (auth: Auth) => ({ authorization: `Bearer ${auth.token}`, "x-expected-user-id": auth.id });

test("V1.1 account-owned notes and understandings share the W3 truth with CAS edits, rollback, and history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "knowflow-w4-assets-"));
  const w3Path = join(dir, "w3.sqlite");
  const w4Path = join(dir, "w4.sqlite");
  process.env.DATABASE_URL = "file:" + w3Path.replaceAll("\\", "/");
  process.env.W2_AUTH_PROFILE = "integration";
  process.env.AUTH_TRUST_PROXY_IP = "true";
  process.env.APP_ORIGIN = BASE;
  process.env.W4_KNOWLEDGE_DB_PATH = w4Path;
  process.env.W4_KNOWLEDGE_ASSET_SOURCE = "w3";
  delete process.env.W4_KNOWLEDGE_ADMIN_IDS;
  delete process.env.W4_KNOWLEDGE_READONLY_IDS;

  const migrations = (await readdir(new URL("../prisma/migrations/", import.meta.url), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const fixture = new DatabaseSync(w3Path);
  try {
    for (const name of migrations) {
      fixture.exec(await readFile(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8"));
    }
  } finally { fixture.close(); }

  const { prisma } = await import("../src/lib/prisma");
  const { POST: register } = await import("../src/app/api/v1/auth/register/route");
  const knowledgeRoute = await import("../src/app/api/v1/knowledge/[[...path]]/route");
  const assetsRoute = await import("../src/app/api/v1/assets/[[...path]]/route");
  const mistakeRoute = await import("../src/app/api/mistakes/route");
  const { closeKnowledgeRuntime } = await import("../src/lib/w4/runtime");

  async function signup(username: string): Promise<Auth> {
    const response = await register(make("POST", "/api/v1/auth/register", {}, { username, password: PASSWORD }));
    assert.equal(response.status, 201);
    const data = ((await response.json()) as Json).data;
    return { token: data.accessToken as string, id: data.user.id as string };
  }
  async function assetCall(method: string, pathAndQuery: string, auth: Auth | null, body?: unknown, key?: string) {
    const [rawPath, query = ""] = pathAndQuery.split("?");
    const segments = rawPath.split("/").filter(Boolean);
    const url = `/api/v1/assets${rawPath ? "/" + rawPath : ""}${query ? "?" + query : ""}`;
    const headers = { ...(auth ? writeHeaders(auth) : {}), ...(key ? { "idempotency-key": key } : {}) };
    const request = make(method, url, headers, body);
    const context: RouteContext = { params: Promise.resolve({ path: segments }) };
    const handler = assetsRoute[method as keyof typeof assetsRoute] as
      (request: Request, context: RouteContext) => Promise<Response>;
    const response = await handler(request, context);
    const json = await response.json() as Json;
    return { status: response.status, json };
  }

  try {
    const admin = await signup("asset-admin");
    const owner = await signup("asset-owner");
    const other = await signup("asset-other");
    process.env.W4_KNOWLEDGE_ADMIN_IDS = admin.id;
    const subject = await prisma.subject.create({ data: { id: "w3-assets-subject-001", name: "高等数学·个人资产" } });
    const otherSubject = await prisma.subject.create({ data: { id: "w3-assets-subject-002", name: "线性代数·隔离验证" } });
    const chapter = await prisma.chapter.create({ data: { subjectId: subject.id, name: "极限" } });
    const otherChapter = await prisma.chapter.create({ data: { subjectId: otherSubject.id, name: "矩阵" } });
    for (const [index, id] of [NODE_A, NODE_B, NODE_C].entries()) {
      await prisma.knowledgeNode.create({
        data: { id, subjectId: subject.id, chapterId: chapter.id, name: `稳定知识点 ${index + 1}` },
      });
    }
    await prisma.knowledgeNode.create({
      data: { id: "asset-node-other", subjectId: otherSubject.id, chapterId: otherChapter.id, name: "不属于本学科" },
    });

    const nodes = [
      { id: NODE_A, externalKey: "assets:a", title: "函数极限", definition: "定义", formula: "", parentId: null, order: 0 },
      { id: NODE_B, externalKey: "assets:b", title: "左右极限", definition: "定义", formula: "", parentId: NODE_A, order: 10 },
      { id: NODE_C, externalKey: "assets:c", title: "极限法则", definition: "定义", formula: "", parentId: NODE_A, order: 20 },
    ];
    const knowledgeContext = { params: Promise.resolve({ path: [] as string[] }) };
    const imported = await knowledgeRoute.POST(make("POST", "/api/v1/knowledge/imports", {
      ...writeHeaders(admin), "idempotency-key": "assets-v11-import-1",
    }, {
      mode: "replace", publish: true, source: { kind: "fixture", ref: "assets-v11" },
      system: { key: "assets-system", subjectId: SUBJECT_KEY, name: "高等数学·联合候选" },
      nodes, edges: [{ id: "asset-related", sourceId: NODE_B, targetId: NODE_C, kind: "related" }],
    }), knowledgeContext);
    assert.equal(imported.status, 201, JSON.stringify(await imported.clone().json()));
    const mappingDb = new DatabaseSync(w4Path);
    try {
      mappingDb.prepare(`INSERT INTO subject_ref(subject_key,w3_subject_id,display_name,unit,created_at)
        VALUES (?,?,?,NULL,?)`).run(SUBJECT_KEY, subject.id, "高等数学·个人资产", new Date().toISOString());
    } finally { mappingDb.close(); }
    const graphCall = async (auth: Auth) => {
      const response = await knowledgeRoute.GET(make("GET", `/api/v1/knowledge?subjectId=${SUBJECT_KEY}`, bearer(auth)), knowledgeContext);
      assert.equal(response.status, 200);
      return ((await response.json()) as Json).data as Json;
    };
    const nodeStats = (graph: Json) => graph.nodes.map((node: Json) => ({
      id: node.id, mistakeCount: node.mistakeCount, noteCount: node.noteCount,
      hasUnderstanding: node.hasUnderstanding, lit: node.lit,
    }));

    // 真实会话守卫：无凭证、错误账号绑定、跨账号资源访问均不会读写他人资产。
    assert.equal((await assetCall("GET", "?subjectId=" + subject.id, null)).status, 401);
    assert.equal((await assetCall("GET", "", owner)).json.error.code, "INVALID_SUBJECT");
    assert.equal((await assetCall("POST", "notes", null, { subjectId: subject.id, body: "未登录" })).json.error.code, "SESSION_INVALID");
    const wrongBinding = await assetsRoute.POST(make("POST", "/api/v1/assets/notes", {
      authorization: `Bearer ${owner.token}`, "x-expected-user-id": other.id, "content-type": "application/json",
    }, { subjectId: subject.id, body: "不能写入" }), { params: Promise.resolve({ path: ["notes"] }) });
    assert.equal(wrongBinding.status, 401);
    assert.equal(((await wrongBinding.json()) as Json).error.code, "SESSION_INVALID");

    // 只有真实 Subject.id + 同 Subject 的活跃稳定节点可以写入；缺省学科不会被猜测。
    assert.equal((await assetCall("POST", "notes", owner, { body: "无学科" })).json.error.code, "INVALID_SUBJECT");
    assert.equal((await assetCall("POST", "notes", owner, {
      subjectId: subject.id, body: "跨学科节点", nodeIds: ["asset-node-other"],
    })).json.error.code, "INVALID_KNOWLEDGE_NODE");
    assert.equal(await prisma.accountNote.count(), 0);
    assert.equal(await prisma.accountNoteNode.count(), 0);

    // 错题仍由 W3 已确认接口写入；历史 W4 SQLite 没有任何镜像个人资产。
    const confirmed = await mistakeRoute.POST(make("POST", "/api/mistakes", writeHeaders(owner), {
      title: "统一资产错题", content: "权威错题正文", source: "proofread", confirmed: true,
      subjectId: subject.id, nodeIds: [NODE_A, NODE_B], clientActionId: "asset-v11-mistake-1",
    }));
    assert.equal(confirmed.status, 201);
    const mistake = (await confirmed.json()) as Json;
    const storedMistake = await prisma.accountMistake.findUniqueOrThrow({ where: { id: mistake.id } });
    assert.equal(storedMistake.userId, owner.id);
    assert.equal(storedMistake.subjectId, subject.id);
    const replayMistake = await mistakeRoute.POST(make("POST", "/api/mistakes", writeHeaders(owner), {
      title: "统一资产错题", content: "权威错题正文", source: "proofread", confirmed: true,
      subjectId: subject.id, nodeIds: [NODE_A, NODE_B], clientActionId: "asset-v11-mistake-1",
    }));
    assert.equal(replayMistake.status, 200);
    assert.equal(await prisma.accountMistake.count({ where: { userId: owner.id } }), 1);

    const createdNote = await assetCall("POST", "notes", owner, {
      subjectId: subject.id, title: "极限笔记", body: "原始笔记正文", nodeIds: [NODE_B, NODE_A],
    });
    assert.equal(createdNote.status, 201, JSON.stringify(createdNote.json));
    const note = createdNote.json.data as Json;
    assert.equal(note.kind, "note");
    assert.equal(note.userId, undefined);
    assert.equal(note.title, "极限笔记");
    assert.equal(note.text, "原始笔记正文");
    assert.deepEqual(note.nodeIds, [NODE_A, NODE_B]);
    assert.equal(note.revision, 1);
    const createdUnderstanding = await assetCall("POST", "understandings", owner, {
      subjectId: subject.id, nodeId: NODE_A, body: "原始理解正文",
    });
    assert.equal(createdUnderstanding.status, 201, JSON.stringify(createdUnderstanding.json));
    const understanding = createdUnderstanding.json.data as Json;
    assert.equal(understanding.kind, "understanding");
    assert.equal(understanding.text, "原始理解正文");
    assert.deepEqual(understanding.nodeIds, [NODE_A]);
    assert.equal(understanding.revision, 1);
    assert.equal((await assetCall("POST", "understandings", owner, {
      subjectId: subject.id, nodeId: NODE_A, body: "同一节点不第二份",
    })).json.error.code, "ASSET_ALREADY_EXISTS");

    const listed = await assetCall("GET", "?subjectId=" + subject.id, owner);
    assert.equal(listed.status, 200);
    assert.deepEqual(new Set(listed.json.data.assets.map((item: Json) => item.kind)), new Set(["mistake", "note", "understanding"]));
    const projectedUnderstanding = listed.json.data.assets.find((item: Json) => item.kind === "understanding");
    assert.deepEqual(projectedUnderstanding.nodeIds, [NODE_A]);
    assert.equal(projectedUnderstanding.text, "原始理解正文");
    const projectedNote = listed.json.data.assets.find((item: Json) => item.kind === "note");
    assert.equal(projectedNote.text, "原始笔记正文");
    const projectedMistake = listed.json.data.assets.find((item: Json) => item.kind === "mistake");
    assert.equal("text" in projectedMistake, false);
    assert.equal(projectedMistake.graphState, "linked");
    assert.equal(projectedMistake.offCurrentGraph, false);
    const recent = await assetCall("GET", "/recent?subjectId=" + subject.id + "&limit=10", owner);
    assert.equal(recent.status, 200);
    assert.equal(recent.json.data.activities.length, 3);
    assert.equal(recent.json.data.activities.some((item: Json) => item.assetId === note.id && item.kind === "note"), true);
    assert.equal((await assetCall("GET", "/recent?subjectId=nope", owner)).status, 200);

    // 首页按错题/笔记/理解文档去重；节点统计只计当前快照的可见稳定节点关联。
    const graphWithAll = await graphCall(owner);
    assert.deepEqual(graphWithAll.totals, { mistakes: 1, notes: 2, nodes: 3, litNodes: 2 });
    assert.deepEqual(nodeStats(graphWithAll), [
      { id: NODE_A, mistakeCount: 1, noteCount: 2, hasUnderstanding: true, lit: true },
      { id: NODE_B, mistakeCount: 1, noteCount: 1, hasUnderstanding: false, lit: true },
      { id: NODE_C, mistakeCount: 0, noteCount: 0, hasUnderstanding: false, lit: false },
    ]);
    // 另一真实 User.id 即使共享学科/节点，也看不到任何以上记录或计数。
    const otherList = await assetCall("GET", "?subjectId=" + subject.id, other);
    assert.deepEqual(otherList.json.data.assets, []);
    assert.deepEqual((await graphCall(other)).totals, { mistakes: 0, notes: 0, nodes: 3, litNodes: 0 });
    for (const [method, path, body] of [
      ["GET", `notes/${note.id}`, undefined],
      ["PATCH", `notes/${note.id}`, { expectedRevision: 1, title: "越权改写" }],
      ["DELETE", `notes/${note.id}`, { expectedRevision: 1 }],
      ["GET", `understandings/${understanding.id}`, undefined],
      ["PATCH", `understandings/${understanding.id}`, { expectedRevision: 1, body: "越权理解" }],
      ["DELETE", `understandings/${understanding.id}`, { expectedRevision: 1 }],
      ["PUT", `mistakes/${mistake.id}/nodes`, { expectedRevision: 1, nodeIds: [NODE_C] }],
      ["GET", `notes/${note.id}/history`, undefined],
      ["GET", `mistakes/${mistake.id}/history`, undefined],
    ] as Array<[string, string, unknown]>) {
      const denied = await assetCall(method, path, other, body);
      assert.equal(denied.status, 404, `${method} ${path}`);
    }

    // 笔记 CAS：过期版本不覆盖新稿，no-op 不虚增修订，关联变化原子替换。
    assert.equal((await assetCall("PATCH", `notes/${note.id}`, owner, { title: "缺版本" })).json.error.code, "INVALID_REQUEST");
    assert.equal((await assetCall("PATCH", `notes/${note.id}`, owner, {
      expectedRevision: 1, nodeIds: [NODE_A, "asset-node-other"],
    })).json.error.code, "INVALID_KNOWLEDGE_NODE");
    const patchedNote = await assetCall("PATCH", `notes/${note.id}`, owner, {
      expectedRevision: 1, title: "极限笔记（修订）", body: "修订后的笔记正文", nodeIds: [NODE_C, NODE_A],
    });
    assert.equal(patchedNote.status, 200, JSON.stringify(patchedNote.json));
    assert.equal(patchedNote.json.replayed, false);
    assert.equal(patchedNote.json.data.revision, 2);
    assert.equal(patchedNote.json.data.text, "修订后的笔记正文");
    assert.deepEqual(patchedNote.json.data.nodeIds, [NODE_A, NODE_C]);
    const staleNote = await assetCall("PATCH", `notes/${note.id}`, owner, { expectedRevision: 1, title: "旧客户端覆盖" });
    assert.equal(staleNote.status, 409);
    assert.equal(staleNote.json.error.code, "REVISION_CONFLICT");
    const replayNote = await assetCall("PATCH", `notes/${note.id}`, owner, {
      expectedRevision: 2, title: "极限笔记（修订）", body: "修订后的笔记正文", nodeIds: [NODE_A, NODE_C],
    });
    assert.equal(replayNote.json.replayed, true);
    assert.equal(replayNote.json.data.revision, 2);
    assert.equal((await assetCall("GET", `notes/${note.id}`, owner)).json.data.title, "极限笔记（修订）");
    const noteHistory = await assetCall("GET", `notes/${note.id}/history`, owner);
    assert.deepEqual(noteHistory.json.data.history.map((entry: Json) => [entry.revision, entry.event]), [
      [1, "created"], [2, "updated_with_links"],
    ]);
    assert.equal(noteHistory.json.data.history[0].snapshot.title, "极限笔记");
    assert.equal(noteHistory.json.data.history[0].snapshot.body, "原始笔记正文");
    assert.deepEqual(noteHistory.json.data.history[0].snapshot.knowledgeNodeIds, [NODE_A, NODE_B]);
    assert.deepEqual(noteHistory.json.data.history[1].snapshot.knowledgeNodeIds, [NODE_A, NODE_C]);

    // 个人理解同样 CAS；历史版本保留首次与原修订后的正文，不抹去旧版本。
    assert.equal((await assetCall("PATCH", `understandings/${understanding.id}`, owner, {
      expectedRevision: 1, body: " ",
    })).json.error.code, "INVALID_REQUEST");
    const patchedUnderstanding = await assetCall("PATCH", `understandings/${understanding.id}`, owner, {
      expectedRevision: 1, body: "修订后的理解正文",
    });
    assert.equal(patchedUnderstanding.status, 200);
    assert.equal(patchedUnderstanding.json.data.revision, 2);
    assert.equal(patchedUnderstanding.json.data.text, "修订后的理解正文");
    const staleUnderstanding = await assetCall("PATCH", `understandings/${understanding.id}`, owner, {
      expectedRevision: 1, body: "过期理解",
    });
    assert.equal(staleUnderstanding.status, 409);
    assert.equal(staleUnderstanding.json.error.code, "REVISION_CONFLICT");
    const replayUnderstanding = await assetCall("PATCH", `understandings/${understanding.id}`, owner, {
      expectedRevision: 2, body: "修订后的理解正文",
    });
    assert.equal(replayUnderstanding.json.replayed, true);
    assert.equal(replayUnderstanding.json.data.revision, 2);
    const understandingHistory = await assetCall("GET", `understandings/${understanding.id}/history`, owner);
    assert.deepEqual(understandingHistory.json.data.history.map((entry: Json) => entry.snapshot.body), [
      "原始理解正文", "修订后的理解正文",
    ]);

    // 错题关联修正使用 W3 权威关系表 + CAS；同一错题仍只有一条，首页不按节点重复计。
    const relinkStale = await assetCall("PUT", `mistakes/${mistake.id}/nodes`, owner, {
      expectedRevision: 1, nodeIds: [NODE_C],
    });
    assert.equal(relinkStale.status, 200, JSON.stringify(relinkStale.json));
    assert.equal(relinkStale.json.replayed, false);
    assert.equal(relinkStale.json.data.revision, 2);
    assert.deepEqual(relinkStale.json.data.nodeIds, [NODE_C]);
    const relinkReplay = await assetCall("PUT", `mistakes/${mistake.id}/nodes`, owner, {
      expectedRevision: 2, nodeIds: [NODE_C],
    });
    assert.equal(relinkReplay.json.replayed, true);
    assert.equal(relinkReplay.json.data.revision, 2);
    assert.equal((await assetCall("PUT", `mistakes/${mistake.id}/nodes`, owner, {
      expectedRevision: 1, nodeIds: [NODE_B],
    })).json.error.code, "REVISION_CONFLICT");
    assert.deepEqual(
      (await prisma.accountMistakeNode.findMany({ where: { mistakeId: mistake.id }, select: { nodeId: true } })).map((row) => row.nodeId),
      [NODE_C],
    );
    const graphAfterRelink = await graphCall(owner);
    assert.deepEqual(graphAfterRelink.totals, { mistakes: 1, notes: 2, nodes: 3, litNodes: 2 });
    assert.deepEqual(nodeStats(graphAfterRelink), [
      { id: NODE_A, mistakeCount: 0, noteCount: 2, hasUnderstanding: true, lit: true },
      { id: NODE_B, mistakeCount: 0, noteCount: 0, hasUnderstanding: false, lit: false },
      { id: NODE_C, mistakeCount: 1, noteCount: 1, hasUnderstanding: false, lit: true },
    ]);
    const mistakeHistory = await assetCall("GET", `mistakes/${mistake.id}/history`, owner);
    const relinkHistory = mistakeHistory.json.data.history.filter((entry: Json) => entry.event === "nodes_updated");
    assert.equal(relinkHistory.length, 1);
    assert.deepEqual(relinkHistory[0].snapshot.knowledgeNodeIds, [NODE_C]);
    assert.equal(mistakeHistory.json.data.history.some((entry: Json) => entry.event === "confirmed_created"
      && entry.snapshot.knowledgeNodeIds.includes(NODE_B)), true);

    // 故障注入在关系/正文写入后的历史追加步骤；整个事务必须回滚，无半成品。
    const beforeFault = {
      notes: await prisma.accountNote.count(), noteLinks: await prisma.accountNoteNode.count(),
      noteHistory: await prisma.accountNoteHistory.count(),
    };
    await prisma.$executeRawUnsafe(`CREATE TRIGGER asset_v11_note_rollback
      BEFORE INSERT ON AccountNoteHistory WHEN JSON_EXTRACT(NEW.snapshot, '$.title') = '事务回滚笔记'
      BEGIN SELECT RAISE(ABORT, 'synthetic asset history write fault'); END`);
    let failedCreate;
    try {
      failedCreate = await assetCall("POST", "notes", owner, {
        subjectId: subject.id, title: "事务回滚笔记", body: "不得留下半成品", nodeIds: [NODE_A, NODE_B, NODE_C],
      });
    } finally { await prisma.$executeRawUnsafe("DROP TRIGGER IF EXISTS asset_v11_note_rollback"); }
    assert.equal(failedCreate.status, 500);
    assert.equal(failedCreate.json.error.code, "INTERNAL_ERROR");
    assert.deepEqual({
      notes: await prisma.accountNote.count(), noteLinks: await prisma.accountNoteNode.count(),
      noteHistory: await prisma.accountNoteHistory.count(),
    }, beforeFault);
    assert.equal(await prisma.accountNote.count({ where: { title: "事务回滚笔记" } }), 0);
    assert.deepEqual(await graphCall(owner), graphAfterRelink);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER asset_v11_relink_rollback
      BEFORE INSERT ON AccountMistakeHistory WHEN NEW.event = 'nodes_updated'
      BEGIN SELECT RAISE(ABORT, 'synthetic relink history fault'); END`);
    let failedRelink;
    try {
      failedRelink = await assetCall("PUT", `mistakes/${mistake.id}/nodes`, owner, {
        expectedRevision: 2, nodeIds: [NODE_B],
      });
    } finally { await prisma.$executeRawUnsafe("DROP TRIGGER IF EXISTS asset_v11_relink_rollback"); }
    assert.equal(failedRelink.status, 500);
    assert.deepEqual(
      (await prisma.accountMistakeNode.findMany({ where: { mistakeId: mistake.id }, select: { nodeId: true } })).map((row) => row.nodeId),
      [NODE_C],
    );
    assert.equal((await prisma.accountMistake.findUniqueOrThrow({ where: { id: mistake.id } })).revision, 2);
    const afterFaultGraph = await graphCall(owner);
    assert.deepEqual(afterFaultGraph, graphAfterRelink);

    // 删除是保留历史的软删除；历史仍可由本人读取，另一账号与已删除资料均不泄露。
    assert.equal((await assetCall("DELETE", `notes/${note.id}`, owner, { expectedRevision: 1 })).json.error.code, "REVISION_CONFLICT");
    const deletedNote = await assetCall("DELETE", `notes/${note.id}`, owner, { expectedRevision: 2 });
    assert.equal(deletedNote.status, 200, JSON.stringify(deletedNote.json));
    assert.equal(deletedNote.json.data.deleted, true);
    assert.equal(deletedNote.json.data.revision, 3);
    assert.equal((await assetCall("GET", `notes/${note.id}`, owner)).status, 404);
    assert.equal((await assetCall("PATCH", `notes/${note.id}`, owner, { expectedRevision: 3, title: "复活" })).status, 404);
    const retainedNote = await assetCall("GET", `notes/${note.id}/history`, owner);
    assert.equal(retainedNote.status, 200);
    assert.deepEqual(retainedNote.json.data.history.map((entry: Json) => entry.event), ["created", "updated_with_links", "deleted"]);
    assert.equal(retainedNote.json.data.history[0].snapshot.body, "原始笔记正文");
    assert.equal(retainedNote.json.data.history[1].snapshot.body, "修订后的笔记正文");
    assert.ok(retainedNote.json.data.history[2].snapshot.deletedAt);
    assert.equal((await assetCall("GET", `notes/${note.id}/history`, other)).status, 404);
    const storedNote = await prisma.accountNote.findUniqueOrThrow({ where: { id: note.id } });
    assert.ok(storedNote.deletedAt);
    assert.equal(storedNote.revision, 3);
    assert.equal(await prisma.accountNoteNode.count({ where: { noteId: note.id } }), 2);
    assert.equal((await assetCall("GET", `notes/${note.id}`, owner)).json.error.code, "RESOURCE_NOT_FOUND");
    const deletedUnderstanding = await assetCall("DELETE", `understandings/${understanding.id}`, owner, { expectedRevision: 2 });
    assert.equal(deletedUnderstanding.status, 200);
    assert.equal(deletedUnderstanding.json.data.revision, 3);
    assert.equal((await assetCall("POST", "understandings", owner, {
      subjectId: subject.id, nodeId: NODE_A, body: "不得覆盖历史版本",
    })).json.error.code, "HISTORY_RETAINED");
    const retainedUnderstanding = await assetCall("GET", `understandings/${understanding.id}/history`, owner);
    assert.deepEqual(retainedUnderstanding.json.data.history.map((entry: Json) => entry.event), ["created", "updated", "deleted"]);
    assert.equal(retainedUnderstanding.json.data.history[0].snapshot.body, "原始理解正文");
    assert.equal(retainedUnderstanding.json.data.history[1].snapshot.body, "修订后的理解正文");
    const graphAfterDeletes = await graphCall(owner);
    assert.deepEqual(graphAfterDeletes.totals, { mistakes: 1, notes: 0, nodes: 3, litNodes: 1 });
    assert.deepEqual(nodeStats(graphAfterDeletes), [
      { id: NODE_A, mistakeCount: 0, noteCount: 0, hasUnderstanding: false, lit: false },
      { id: NODE_B, mistakeCount: 0, noteCount: 0, hasUnderstanding: false, lit: false },
      { id: NODE_C, mistakeCount: 1, noteCount: 0, hasUnderstanding: false, lit: true },
    ]);
    const finalList = await assetCall("GET", "?subjectId=" + subject.id, owner);
    assert.deepEqual(finalList.json.data.assets.map((item: Json) => item.kind), ["mistake"]);
    const w4Mirror = new DatabaseSync(w4Path);
    try {
      assert.equal(Number(w4Mirror.prepare("SELECT COUNT(*) AS count FROM asset").get().count), 0);
      assert.equal(Number(w4Mirror.prepare("SELECT COUNT(*) AS count FROM personal_understanding").get().count), 0);
    } finally { w4Mirror.close(); }
    assert.equal(await prisma.accountNote.count({ where: { userId: other.id } }), 0);
    assert.equal(await prisma.accountUnderstanding.count({ where: { userId: other.id } }), 0);

    // RC2: use actual W2 upload + FILE_CHECK; retain all existing pages.
    const attachmentRoot = join(dir, "attachments");
    await mkdir(attachmentRoot);
    process.env.W2_PRIVATE_ATTACHMENT_ROOT = attachmentRoot;
    process.env.W3_AI_MODE = "archive-replay";
    process.env.W3_AI_ISOLATED_STORE = join(dir, "w3-ai-replay.sqlite");
    const intake = await import("../src/app/api/v1/[...intake]/route");
    const ai = await import("../src/app/api/v1/ai-intake/[[...action]]/route");
    const fileRoute = await import("../src/app/api/v1/attachments/[attachmentId]/content/route");
    const intakeStore = await import("../src/lib/w2/intake-store.mjs");
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF5sAAAAASUVORK5CYII=", "base64");
    async function upload(auth: Auth) {
      const form = new FormData();
      form.append("file", new File([png], "fixture.png", { type: "image/png" }));
      const res = await intake.POST(new Request(BASE + "/api/v1/attachments", { method: "POST",
        headers: { ...writeHeaders(auth), "idempotency-key": randomUUID() }, body: form }));
      assert.equal(res.status, 201);
      return (await res.json() as Json).data.attachmentId as string;
    }
    const pageIds: string[] = [];
    for (let i = 0; i < 6; i++) pageIds.push(await upload(owner));
    const foreign = await upload(other);
    const batch = await intake.POST(make("POST", "/api/v1/intake-batches", {
      ...writeHeaders(owner), "idempotency-key": randomUUID(),
    }, { attachmentIds: pageIds }));
    assert.equal(batch.status, 202);
    const jobId = (await batch.json() as Json).data.jobId;
    const w2db = intakeStore.open(w3Path);
    try { assert.equal(await intakeStore.runOne(w2db, attachmentRoot), true); }
    finally { w2db.close(); }
    const done = await intake.GET(make("GET", "/api/v1/intake-jobs/" + jobId, bearer(owner)));
    const completed = (await done.json() as Json).data;
    assert.equal(completed.executionMode, "FILE_CHECK");
    assert.equal(completed.status, "READY");
    assert.deepEqual(completed.attachmentIds, pageIds);
    const aiKey = randomUUID();
    async function startAi(auth: Auth, id: string, key = aiKey) {
      return ai.POST(make("POST", "/api/v1/ai-intake", { ...writeHeaders(auth), "idempotency-key": key },
        { attachmentId: id }), { params: Promise.resolve({ action: [] }) });
    }
    const accepted = await startAi(owner, pageIds[0]);
    assert.equal(accepted.status, 202);
    const aiJob = (await accepted.json() as Json).data;
    assert.equal(aiJob.status, "QUEUED");
    assert.deepEqual([aiJob.attachmentId, aiJob.executionMode, aiJob.origin, aiJob.liveAiUsed],
      [pageIds[0], "archive-replay", null, false]);
    const aiReplay = await startAi(owner, pageIds[0]);
    assert.equal(aiReplay.status, 200);
    assert.deepEqual((await aiReplay.json() as Json).data, aiJob);
    assert.equal((await startAi(other, pageIds[0])).status, 404);
    for (const id of pageIds.slice(1)) {
      const response = await startAi(owner, id, randomUUID());
      assert.equal(response.status, 202);
      assert.equal((await response.json() as Json).data.status, "QUEUED");
    }
    const ids = [...pageIds].reverse();
    const noteKey = randomUUID();
    const request = { subjectId: subject.id, nodeIds: [NODE_A], attachmentIds: ids };
    assert.equal((await assetCall("POST", "notes", owner, request)).status, 400);
    assert.equal((await assetCall("POST", "notes", owner, { ...request, attachmentIds: [] }, randomUUID())).status, 400);
    assert.equal((await assetCall("POST", "notes", owner, { ...request, attachmentIds: [ids[0], ids[0]] }, randomUUID())).status, 400);
    const retryKey = randomUUID();
    assert.equal((await assetCall("POST", "notes", owner, { ...request, attachmentIds: [foreign] }, retryKey)).status, 404);
    const created = await assetCall("POST", "notes", owner, request, retryKey);
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const imageNote = created.json.data;
    assert.equal(imageNote.body, "");
    assert.deepEqual(imageNote.attachmentIds, ids);
    const retry = await assetCall("POST", "notes", owner, request, retryKey);
    assert.equal(retry.status, 200);
    assert.equal(retry.json.data.id, imageNote.id);
    assert.equal(retry.json.replayed, true);
    assert.equal((await assetCall("POST", "notes", owner, { ...request, attachmentIds: pageIds }, retryKey)).status, 409);
    const parallel = await Promise.all([assetCall("POST", "notes", owner, request, noteKey),
      assetCall("POST", "notes", owner, request, noteKey)]);
    assert.deepEqual(parallel.map(v => v.status).sort(), [200, 201]);
    assert.equal(parallel[0].json.data.id, parallel[1].json.data.id);
    assert.equal((await assetCall("POST", "notes", other, request, retryKey)).status, 404);
    const readback = await assetCall("GET", "notes/" + imageNote.id, owner);
    assert.deepEqual(readback.json.data.attachmentIds, ids);
    assert.equal((await assetCall("GET", "notes/" + imageNote.id, other)).status, 404);
    assert.equal((await graphCall(owner)).totals.notes, 2);
    assert.equal((await graphCall(other)).totals.notes, 0);
    const projected = await knowledgeRoute.GET(make("GET", "/api/v1/knowledge/personal-assets?subjectId=" + SUBJECT_KEY, bearer(owner)), knowledgeContext);
    assert.equal(projected.status, 200);
    assert.deepEqual((await projected.json() as Json).data.assets.find((x: Json) => x.id === imageNote.id).attachmentIds, ids);
    const recovered = await intake.GET(make("GET", "/api/v1/operations/" + retryKey, bearer(owner)));
    assert.equal((await recovered.json() as Json).data.result.path, "/api/v1/assets/notes/" + imageNote.id);
    for (const id of ids) {
      const context = { params: Promise.resolve({ attachmentId: id }) };
      const content = await fileRoute.GET(make("GET", "/api/v1/attachments/" + id + "/content", bearer(owner)), context);
      assert.equal(content.status, 200);
      assert.equal(createHash("sha256").update(Buffer.from(await content.arrayBuffer())).digest("hex"), createHash("sha256").update(png).digest("hex"));
      assert.equal(content.headers.get("cache-control"), "private, no-store");
      assert.equal((await fileRoute.GET(make("GET", "/api/v1/attachments/" + id + "/content", bearer(other)), context)).status, 404);
    }
    const revised = await assetCall("PATCH", "notes/" + imageNote.id, owner, { expectedRevision: 1, attachmentIds: pageIds });
    assert.equal(revised.status, 200);
    assert.deepEqual(revised.json.data.attachmentIds, pageIds);
    assert.equal((await assetCall("PATCH", "notes/" + imageNote.id, owner, { expectedRevision: 1, attachmentIds: ids })).status, 409);
    assert.equal((await assetCall("PATCH", "notes/" + imageNote.id, owner, { expectedRevision: 2, attachmentIds: [] })).status, 400);
    const imageHistory = await assetCall("GET", "notes/" + imageNote.id + "/history", owner);
    assert.equal((await assetCall("POST", "notes", owner, {
      ...request, body: "正文 ![图片](/uploads/new.png)",
    }, randomUUID())).status, 400);
    assert.equal((await assetCall("PATCH", "notes/" + imageNote.id, owner, {
      expectedRevision: 2, body: "<img src=\"/uploads/new.png\">",
    })).status, 400);
    assert.equal((await assetCall("GET", "notes/" + imageNote.id, owner)).json.data.revision, 2);
    assert.deepEqual(imageHistory.json.data.history.map((x: Json) => x.snapshot.attachmentIds), [ids, pageIds]);
    assert.equal(await prisma.attachment.count({ where: { userId: owner.id } }), 6);

    const retainedPath = "understandings/retained?subjectId=" + subject.id + "&nodeId=" + NODE_A;
    const restore = { subjectId: subject.id, nodeId: NODE_A, expectedRevision: 3 };
    assert.equal((await assetCall("GET", retainedPath, other)).status, 404);
    assert.equal((await assetCall("GET", retainedPath, owner)).json.data.revision, 3);
    assert.equal((await assetCall("POST", "understandings/retained", other, restore)).status, 404);
    assert.equal((await assetCall("POST", "understandings/retained", owner, { ...restore, expectedRevision: 2 })).status, 409);
    await prisma.knowledgeNode.update({ where: { id: NODE_A }, data: { bindingClass: "DIRECTORY" } });
    assert.equal((await assetCall("POST", "understandings", owner, {
      subjectId: subject.id, nodeIds: [NODE_A], body: "目录不允许新绑定",
    })).status, 400);
    assert.equal((await assetCall("POST", "understandings/retained", owner, {
      assetId: understanding.id, expectedRevision: 3, nodeIds: [NODE_B],
    })).status, 400);
    const competingRestores = await Promise.all([
      assetCall("POST", "understandings/retained", owner, restore),
      assetCall("POST", "understandings/retained", owner, { assetId: understanding.id, expectedRevision: 3 }),
    ]);
    assert.deepEqual(competingRestores.map(result => result.status).sort(), [200, 404]);
    const restored = competingRestores.find(result => result.status === 200)!;
    assert.equal(restored.status, 200, JSON.stringify(restored.json));
    assert.equal(restored.json.data.id, understanding.id);
    assert.equal(restored.json.data.revision, 4);
    assert.deepEqual(restored.json.data.nodeIds, [NODE_A]);
    await prisma.knowledgeNode.update({ where: { id: NODE_A }, data: { bindingClass: "KNOWLEDGE" } });
    const restorationHistory = (await assetCall("GET", `understandings/${understanding.id}/history`, owner)).json.data.history;
    assert.deepEqual(restorationHistory.map((entry: Json) => entry.event), ["created", "updated", "deleted", "restored"]);
    assert.equal((await assetCall("POST", "understandings/retained", owner, restore)).status, 404);

    const counts = () => Promise.all([
      prisma.accountMistake.count({ where: { userId: owner.id } }),
      prisma.accountNote.count({ where: { userId: owner.id } }),
      prisma.accountUnderstanding.count({ where: { userId: owner.id } }),
    ]);
    const initial = await counts();
    const rounds = [];
    for (let round = 0; round < 10; round++) {
      const key = randomUUID();
      const nodeId = `b05-node-${round}`;
      await prisma.knowledgeNode.create({ data: { id: nodeId, subjectId: subject.id, chapterId: chapter.id, name: nodeId } });
      const noteBody = { subjectId: subject.id, nodeIds: [nodeId], body: `B05 note ${round}` };
      const start = performance.now();
      const timed = async (request: Promise<{ status: number }>) => {
        const result = await request;
        return { status: result.status, finishedMs: Math.round(performance.now() - start) };
      };
      const result = await Promise.all([
        timed(mistakeRoute.POST(make("POST", "/api/mistakes", writeHeaders(owner), {
          title: nodeId, content: "B05 fixture", source: "proofread", confirmed: true,
          subjectId: subject.id, nodeIds: [nodeId], clientActionId: key,
        }))),
        timed(assetCall("POST", "notes", owner, noteBody, key)),
        timed(assetCall("POST", "understandings", owner, { subjectId: subject.id, nodeId, body: "B05 fixture" })),
      ]);
      const final = await counts();
      rounds.push({ round, key, result, final });
      if (result.some(entry => entry.status !== 201)) console.log("B05_FAILURE", JSON.stringify(rounds.at(-1)));
      assert.deepEqual(result.map(entry => entry.status), [201, 201, 201]);
      assert.deepEqual(final, initial.map(count => count + round + 1));
      const replay = await assetCall("POST", "notes", owner, noteBody, key);
      assert.equal(replay.status, 200);
      assert.equal((await assetCall("POST", "notes", owner, { ...noteBody, body: "changed" }, key)).status, 409);
      assert.equal((await assetCall("GET", `notes/${replay.json.data.id}`, other)).status, 404);
      assert.deepEqual(await counts(), final);
    }
    console.log("B05_ROUNDS", JSON.stringify(rounds));

    const lockedNote = { subjectId: subject.id, nodeIds: [NODE_A], body: "B05 SQLite timeout fixture" };
    const lockedKey = randomUUID();
    const beforeLock = await counts();
    const [primary] = await prisma.$queryRaw<Array<{ file: string }>>`PRAGMA database_list`;
    assert.equal(await realpath(primary.file), await realpath(w3Path));
    const locker = spawn(process.execPath, ["-e", `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("BEGIN IMMEDIATE");
      process.send(require("node:fs").realpathSync(db.prepare("PRAGMA database_list").get().file));
      process.once("message", () => { db.exec("ROLLBACK"); db.close(); process.disconnect(); });
    `, w3Path], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
    const exited = once(locker, "exit");
    try {
      const lockPath = await Promise.race([
        once(locker, "message").then(([path]) => String(path)),
        exited.then(() => assert.fail("SQLite writer exited before acquiring its lock")),
      ]);
      const [lockedFile, prismaFile] = await Promise.all([stat(lockPath), stat(primary.file)]);
      assert.deepEqual([lockedFile.dev, lockedFile.ino], [prismaFile.dev, prismaFile.ino]);
      const blocked = await assetCall("POST", "notes", owner, lockedNote, lockedKey);
      assert.equal(blocked.status, 503);
      assert.equal(blocked.json.error.code, "DATABASE_BUSY");
      assert.equal(locker.exitCode, null);
    } finally {
      if (locker.connected) locker.send("release");
      await exited;
    }
    assert.deepEqual(await counts(), beforeLock);
    const recoveredNote = await assetCall("POST", "notes", owner, lockedNote, lockedKey);
    assert.equal(recoveredNote.status, 201);
    const replayedNote = await assetCall("POST", "notes", owner, lockedNote, lockedKey);
    assert.equal(replayedNote.status, 200);
    assert.equal(replayedNote.json.data.id, recoveredNote.json.data.id);
    assert.deepEqual(await counts(), [beforeLock[0], beforeLock[1] + 1, beforeLock[2]]);
  } finally {
    closeKnowledgeRuntime();
    await prisma.$disconnect();
    await rm(dir, { recursive: true, force: true });
  }
});
