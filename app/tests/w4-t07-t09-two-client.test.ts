import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    close(): void;
  };
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
type Auth = { token: string; id: string };
type RouteContext = { params: Promise<{ path?: string[] }> };
const BASE = "https://web.example.test";
const PASSWORD = " Round4 T07 T09 Fixture Pass 2026! ";
const NODE_A = "t07-node-a";
const NODE_B = "t07-node-b";

function make(method: string, path: string, headers: HeadersInit = {}, body?: unknown) {
  const requestHeaders = new Headers(headers);
  if (body !== undefined) requestHeaders.set("content-type", "application/json");
  return new Request(BASE + path, {
    method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const writeHeaders = (auth: Auth) => ({ authorization: `Bearer ${auth.token}`, "x-expected-user-id": auth.id });

test("T07/T09: two clients on one asset keep the winner and its history; loser resubmits after reload; unlinked assets remain owned", async () => {
  const dir = await mkdtemp(join(tmpdir(), "knowflow-w4-t07-"));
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
    for (const name of migrations) fixture.exec(await readFile(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8"));
  } finally { fixture.close(); }

  const { prisma } = await import("../src/lib/prisma");
  const { POST: register } = await import("../src/app/api/v1/auth/register/route");
  const assetsRoute = await import("../src/app/api/v1/assets/[[...path]]/route");
  const mistakeRoute = await import("../src/app/api/mistakes/route");
  const { closeKnowledgeRuntime } = await import("../src/lib/w4/runtime");

  async function signup(username: string): Promise<Auth> {
    const response = await register(make("POST", "/api/v1/auth/register", {}, { username, password: PASSWORD }));
    assert.equal(response.status, 201);
    const data = ((await response.json()) as Json).data;
    return { token: data.accessToken as string, id: data.user.id as string };
  }
  async function assetCall(method: string, pathAndQuery: string, auth: Auth, body?: unknown) {
    const [rawPath, query = ""] = pathAndQuery.split("?");
    const segments = rawPath.split("/").filter(Boolean);
    const url = `/api/v1/assets${rawPath ? "/" + rawPath : ""}${query ? "?" + query : ""}`;
    const request = make(method, url, writeHeaders(auth), body);
    const context: RouteContext = { params: Promise.resolve({ path: segments }) };
    const handler = assetsRoute[method as keyof typeof assetsRoute] as
      (request: Request, context: RouteContext) => Promise<Response>;
    const response = await handler(request, context);
    return { status: response.status, json: await response.json() as Json };
  }

  try {
    const owner = await signup("t07-owner");
    const other = await signup("t07-other");
    const subject = await prisma.subject.create({ data: { id: "t07-subject-001", name: "高等数学·T07" } });
    const chapter = await prisma.chapter.create({ data: { subjectId: subject.id, name: "极限" } });
    for (const [index, id] of [NODE_A, NODE_B].entries()) {
      await prisma.knowledgeNode.create({ data: { id, subjectId: subject.id, chapterId: chapter.id, name: `稳定节点 ${index + 1}` } });
    }

    const created = await assetCall("POST", "notes", owner, { subjectId: subject.id, title: "共享笔记", body: "原始正文", nodeIds: [NODE_A] });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const note = created.json.data as Json;
    assert.equal(note.revision, 1);

    // 客户端 A（客户端 B 仍持有 revision 1 与未提交草稿“B 的修订”）。
    const winner = await assetCall("PATCH", `notes/${note.id}`, owner, {
      expectedRevision: 1, title: "A 的标题", body: "A 保存正文",
    });
    assert.equal(winner.status, 200, JSON.stringify(winner.json));
    assert.equal(winner.json.replayed, false);
    assert.equal(winner.json.data.revision, 2);
    assert.equal(winner.json.data.text, "A 保存正文");

    // 同账号的第二个客户端用旧 revision 提交：拒绝、不静默覆盖 A。
    const loser = await assetCall("PATCH", `notes/${note.id}`, owner, {
      expectedRevision: 1, title: "B 的标题", body: "B 的修订",
    });
    assert.equal(loser.status, 409);
    assert.equal(loser.json.error.code, "REVISION_CONFLICT");
    assert.match(loser.json.error.message, /keep both drafts/i);
    const afterLoser = await assetCall("GET", `notes/${note.id}`, owner);
    assert.equal(afterLoser.json.data.revision, 2);
    assert.equal(afterLoser.json.data.text, "A 保存正文");
    assert.equal(afterLoser.json.data.title, "A 的标题");

    // 服务端保留胜者的完整历史，不保存失败方的“服务器草稿”。
    const history1 = await assetCall("GET", `notes/${note.id}/history`, owner);
    assert.deepEqual(history1.json.data.history.map((entry: Json) => [entry.revision, entry.event]), [[1, "created"], [2, "updated"]]);
    assert.deepEqual(history1.json.data.history.map((entry: Json) => entry.snapshot.body), ["原始正文", "A 保存正文"]);
    assert.equal(history1.json.data.history.some((entry: Json) => entry.snapshot.body === "B 的修订"), false);

    // B 保留本地草稿；重新读取到 revision 2 后以 2 为基础再提交成功。
    // 本次用“保留 B 的正文、吸收 A 的关联/标题”的显式输入表示复核后的提交。
    const reloaded = await assetCall("GET", `notes/${note.id}`, owner);
    assert.equal(reloaded.json.data.revision, 2);
    const retry = await assetCall("PATCH", `notes/${note.id}`, owner, {
      expectedRevision: reloaded.json.data.revision, title: "A 的标题 + B 的草稿", body: "B 的修订", nodeIds: [NODE_B],
    });
    assert.equal(retry.status, 200, JSON.stringify(retry.json));
    assert.equal(retry.json.data.revision, 3);
    assert.equal(retry.json.data.text, "B 的修订");
    assert.deepEqual(retry.json.data.nodeIds, [NODE_B]);

    // 第三个仍拿着旧 revision 1 的保存请求再次被拒绝，不能回退成 revision 2 的内容。
    const third = await assetCall("PATCH", `notes/${note.id}`, owner, { expectedRevision: 1, body: "第三方的旧草稿" });
    assert.equal(third.status, 409);
    assert.equal(third.json.error.code, "REVISION_CONFLICT");
    assert.equal((await assetCall("GET", `notes/${note.id}`, owner)).json.data.text, "B 的修订");
    const history2 = await assetCall("GET", `notes/${note.id}/history`, owner);
    assert.deepEqual(history2.json.data.history.map((entry: Json) => entry.revision), [1, 2, 3]);
    assert.deepEqual(history2.json.data.history.map((entry: Json) => entry.snapshot.body), ["原始正文", "A 保存正文", "B 的修订"]);

    // T09：笔记可零关联正式保存；错题先有真实关联，再解除最后关联仍保留正文和归属。
    const pendingNote = await assetCall("POST", "notes", owner, { subjectId: subject.id, body: "待关联笔记正文" });
    assert.equal(pendingNote.status, 201, JSON.stringify(pendingNote.json));
    assert.deepEqual(pendingNote.json.data.nodeIds, []);
    assert.equal(pendingNote.json.data.graphState, "unlinked");

    const confirmed = await mistakeRoute.POST(make("POST", "/api/mistakes", writeHeaders(owner), {
      title: "T09 错题", content: "已确认错题正文", source: "proofread", confirmed: true,
      subjectId: subject.id, nodeIds: [NODE_A], clientActionId: "t07-t09-mistake-1",
    }));
    assert.equal(confirmed.status, 201);
    const mistake = (await confirmed.json()) as Json;
    const unlinked = await assetCall("PUT", `mistakes/${mistake.id}/nodes`, owner, { expectedRevision: 1, nodeIds: [] });
    assert.equal(unlinked.status, 200, JSON.stringify(unlinked.json));
    assert.deepEqual(unlinked.json.data.nodeIds, []);
    assert.equal(unlinked.json.data.graphState, "unlinked");
    assert.equal(unlinked.json.data.revision, 2);
    const listed = await assetCall("GET", `?subjectId=${subject.id}`, owner);
    const projected = listed.json.data.assets.filter((item: Json) => item.id === mistake.id);
    assert.equal(projected.length, 1);
    assert.deepEqual(projected[0].nodeIds, []);
    assert.equal(projected[0].graphState, "unlinked");
    const recent = await assetCall("GET", `/recent?subjectId=${subject.id}&limit=20`, owner);
    assert.equal(recent.json.data.activities.some((item: Json) => item.assetId === mistake.id), true);
    assert.equal((await assetCall("GET", `?subjectId=${subject.id}`, other)).json.data.assets.length, 0);
    const relinked = await assetCall("PUT", `mistakes/${mistake.id}/nodes`, owner, { expectedRevision: 2, nodeIds: [NODE_B] });
    assert.equal(relinked.status, 200, JSON.stringify(relinked.json));
    assert.equal(relinked.json.data.revision, 3);
    assert.deepEqual(relinked.json.data.nodeIds, [NODE_B]);

    // 首次确认零节点仍被既有确认契约拒绝；此差异保留给产品签核，不擅自放开。
    const zeroFirst = await mistakeRoute.POST(make("POST", "/api/mistakes", writeHeaders(owner), {
      title: "T09 首次零节点", content: "不应创建", source: "proofread", confirmed: true,
      subjectId: subject.id, nodeIds: [], clientActionId: "t07-t09-mistake-zero",
    }));
    assert.notEqual(zeroFirst.status, 201);
    assert.equal(await prisma.accountMistake.count({ where: { userId: owner.id } }), 1);
  } finally {
    closeKnowledgeRuntime();
    await prisma.$disconnect();
    await rm(dir, { recursive: true, force: true });
  }
});
