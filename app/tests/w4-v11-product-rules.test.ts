import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    prepare(sql: string): { get(...params: unknown[]): Record<string, unknown>; run(...params: unknown[]): unknown };
    close(): void;
  };
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
type Auth = { token: string; id: string };
const BASE = "https://web.example.test";
const PASSWORD = " V1.1 Product Rules Fixture Pass 2026! ";
const SUBJECT_KEY = "rules-local-subject";
const A = "rule-node-a";
const B = "rule-node-b";
const C = "rule-node-c";

function make(method: string, path: string, headers: HeadersInit = {}, body?: unknown) {
  const requestHeaders = new Headers(headers);
  if (body !== undefined) requestHeaders.set("content-type", "application/json");
  return new Request(BASE + path, { method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
}
const readHeaders = (auth: Auth) => ({ authorization: `Bearer ${auth.token}` });
const writeHeaders = (auth: Auth) => ({ ...readHeaders(auth), "x-expected-user-id": auth.id });
const ctx = { params: Promise.resolve({ path: [] as string[] }) };

test("V1.1 D03/D04/D05/D07/D08: current personal assets over immutable snapshots; pending and off-graph stay owned", async () => {
  const dir = await mkdtemp(join(tmpdir(), "knowflow-v11-product-rules-"));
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

  const names = (await readdir(new URL("../prisma/migrations/", import.meta.url), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const fixture = new DatabaseSync(w3Path);
  try {
    for (const name of names) fixture.exec(await readFile(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8"));
  } finally { fixture.close(); }

  const { prisma } = await import("../src/lib/prisma");
  const { POST: register } = await import("../src/app/api/v1/auth/register/route");
  const knowledgeRoute = await import("../src/app/api/v1/knowledge/[[...path]]/route");
  const assetsRoute = await import("../src/app/api/v1/assets/[[...path]]/route");
  const mistakesRoute = await import("../src/app/api/mistakes/route");
  const mistakeItemRoute = await import("../src/app/api/mistakes/[id]/route");
  const { closeKnowledgeRuntime } = await import("../src/lib/w4/runtime");

  async function signup(username: string): Promise<Auth> {
    const response = await register(make("POST", "/api/v1/auth/register", {}, { username, password: PASSWORD }));
    assert.equal(response.status, 201);
    const data = ((await response.json()) as Json).data;
    return { token: data.accessToken as string, id: data.user.id as string };
  }
  async function assetCall(method: string, pathAndQuery: string, auth: Auth | null, body?: unknown) {
    const [path, query = ""] = pathAndQuery.split("?");
    const request = make(method, `/api/v1/assets${path ? "/" + path : ""}${query ? "?" + query : ""}`, auth ? writeHeaders(auth) : {}, body);
    const response = await (assetsRoute[method as keyof typeof assetsRoute] as (request: Request, context: typeof ctx) => Promise<Response>)(
      request, { params: Promise.resolve({ path: path.split("/").filter(Boolean) }) },
    );
    return { status: response.status, json: await response.json() as Json };
  }
  const graph = async (auth: Auth, query = `?subjectId=${SUBJECT_KEY}`) => {
    const response = await knowledgeRoute.GET(make("GET", `/api/v1/knowledge${query}`, readHeaders(auth)), ctx);
    return { status: response.status, json: await response.json() as Json };
  };
  const projected = async (auth: Auth) => {
    const response = await knowledgeRoute.GET(make("GET", `/api/v1/knowledge/personal-assets?subjectId=${SUBJECT_KEY}`, readHeaders(auth)), ctx);
    assert.equal(response.status, 200);
    return ((await response.json()) as Json).data.assets as Json[];
  };
  const nodes = (body: Json) => Object.fromEntries(body.nodes.map((node: Json) => [node.id, {
    mistakeCount: node.mistakeCount, noteCount: node.noteCount, hasUnderstanding: node.hasUnderstanding, lit: node.lit,
  }]));

  try {
    const admin = await signup("rules-admin");
    const owner = await signup("rules-owner");
    const other = await signup("rules-other");
    process.env.W4_KNOWLEDGE_ADMIN_IDS = admin.id;
    const subject = await prisma.subject.create({ data: { id: "w3-product-rules-subject", name: "高等数学·产品规则" } });
    const chapter = await prisma.chapter.create({ data: { subjectId: subject.id, name: "极限" } });
    for (const id of [A, B, C]) {
      await prisma.knowledgeNode.create({ data: { id, subjectId: subject.id, chapterId: chapter.id, name: id } });
    }
    // B is a real active W3 node but is not in the current W4 snapshot. A/C are shared stable IDs.
    const imported = await knowledgeRoute.POST(make("POST", "/api/v1/knowledge/imports", {
      ...writeHeaders(admin), "idempotency-key": "v11-product-rules-import-1",
    }, {
      mode: "replace", publish: true, source: { kind: "fixture", ref: "product-rules-v1" },
      system: { key: "product-rules-system", subjectId: SUBJECT_KEY, name: "高等数学·产品规则" },
      nodes: [
        { id: A, externalKey: "rules:a", title: "函数极限", definition: "定义", formula: "", parentId: null, order: 0 },
        { id: C, externalKey: "rules:c", title: "极限法则", definition: "定义", formula: "", parentId: A, order: 10 },
      ],
      edges: [],
    }), ctx);
    assert.equal(imported.status, 201, JSON.stringify(await imported.clone().json()));
    const mapping = new DatabaseSync(w4Path);
    try {
      mapping.prepare(`INSERT INTO subject_ref(subject_key,w3_subject_id,display_name,unit,created_at)
        VALUES (?,?,?,NULL,?)`).run(SUBJECT_KEY, subject.id, "高等数学·产品规则", new Date().toISOString());
    } finally { mapping.close(); }

    const createMistake = (body: Json) => mistakesRoute.POST(make("POST", "/api/mistakes", writeHeaders(owner), {
      source: "proofread", confirmed: true, subjectId: subject.id, ...body,
    }));
    const first = await createMistake({ title: "双节点错题", content: "待关联与重新关联的正文", nodeIds: [A, C], clientActionId: "rules-action-0001" });
    assert.equal(first.status, 201, JSON.stringify(await first.clone().json()));
    const firstId = ((await first.json()) as Json).id as string;
    const offGraph = await createMistake({ title: "当前图外错题", content: "仅关联真实但不在当前快照的节点", nodeIds: [B], clientActionId: "rules-action-0002" });
    assert.equal(offGraph.status, 201, JSON.stringify(await offGraph.clone().json()));
    const offGraphId = ((await offGraph.json()) as Json).id as string;

    const pendingNote = await assetCall("POST", "notes", owner, { subjectId: subject.id, body: "正式保存但暂未关联的笔记" });
    assert.equal(pendingNote.status, 201, JSON.stringify(pendingNote.json));
    assert.deepEqual(pendingNote.json.data.nodeIds, []);
    assert.equal(pendingNote.json.data.graphState, "unlinked");
    const noteId = pendingNote.json.data.id as string;
    const understanding = await assetCall("POST", "understandings", owner, { subjectId: subject.id, nodeId: A, body: "稳定节点 A 的个人理解" });
    assert.equal(understanding.status, 201, JSON.stringify(understanding.json));
    const understandingId = understanding.json.data.id as string;

    const initial = await graph(owner);
    assert.equal(initial.status, 200, JSON.stringify(initial.json));
    assert.deepEqual(initial.json.data.totals, { mistakes: 2, notes: 2, nodes: 2, litNodes: 2 });
    assert.deepEqual(nodes(initial.json.data), {
      [A]: { mistakeCount: 1, noteCount: 1, hasUnderstanding: true, lit: true },
      [C]: { mistakeCount: 1, noteCount: 0, hasUnderstanding: false, lit: true },
    });
    let assets = await projected(owner);
    assert.equal(assets.find((item) => item.id === offGraphId)?.graphState, "off_graph");
    assert.equal(assets.find((item) => item.id === offGraphId)?.offCurrentGraph, true);
    assert.equal(assets.find((item) => item.id === noteId)?.graphState, "unlinked");
    assert.equal(assets.find((item) => item.id === noteId)?.offCurrentGraph, false);
    assert.equal(assets.find((item) => item.id === understandingId)?.graphState, "linked");

    let recent = await assetCall("GET", `/recent?subjectId=${subject.id}&limit=20`, owner);
    assert.equal(recent.status, 200);
    let activityIds = recent.json.data.activities.map((item: Json) => item.assetId);
    for (const id of [firstId, offGraphId, noteId, understandingId]) assert.equal(activityIds.includes(id), true);

    const unlinked = await assetCall("PUT", `mistakes/${firstId}/nodes`, owner, { expectedRevision: 1, nodeIds: [] });
    assert.equal(unlinked.status, 200, JSON.stringify(unlinked.json));
    assert.equal(unlinked.json.data.revision, 2);
    assert.deepEqual(unlinked.json.data.nodeIds, []);
    assert.equal(unlinked.json.data.graphState, "unlinked");
    const pending = await graph(owner);
    assert.deepEqual(pending.json.data.totals, { mistakes: 2, notes: 2, nodes: 2, litNodes: 1 });
    assert.deepEqual(nodes(pending.json.data), {
      [A]: { mistakeCount: 0, noteCount: 1, hasUnderstanding: true, lit: true },
      [C]: { mistakeCount: 0, noteCount: 0, hasUnderstanding: false, lit: false },
    });
    assets = await projected(owner);
    assert.equal(assets.find((item) => item.id === firstId)?.graphState, "unlinked");
    recent = await assetCall("GET", `/recent?subjectId=${subject.id}&limit=20`, owner);
    assert.equal(recent.json.data.activities.some((item: Json) => item.assetId === firstId), true);

    const removed = await mistakeItemRoute.DELETE(make("DELETE", `/api/mistakes/${offGraphId}`, writeHeaders(owner)),
      { params: Promise.resolve({ id: offGraphId }) });
    assert.equal(removed.status, 200, JSON.stringify(await removed.clone().json()));
    const afterDelete = await graph(owner);
    assert.deepEqual(afterDelete.json.data.totals, { mistakes: 1, notes: 2, nodes: 2, litNodes: 1 });
    assets = await projected(owner);
    assert.equal(assets.some((item) => item.id === offGraphId), false);
    assert.equal(assets.some((item) => item.id === firstId), true);
    recent = await assetCall("GET", `/recent?subjectId=${subject.id}&limit=20`, owner);
    activityIds = recent.json.data.activities.map((item: Json) => item.assetId);
    assert.equal(activityIds.includes(offGraphId), false);
    for (const id of [firstId, noteId, understandingId]) assert.equal(activityIds.includes(id), true);
    const mistakeList = await (await mistakesRoute.GET(make("GET", "/api/mistakes", readHeaders(owner)))).json() as Json[];
    assert.deepEqual(mistakeList.map((item) => item.id), [firstId]);

    const relinked = await assetCall("PUT", `mistakes/${firstId}/nodes`, owner, { expectedRevision: 2, nodeIds: [C, A] });
    assert.equal(relinked.status, 200, JSON.stringify(relinked.json));
    assert.equal(relinked.json.data.revision, 3);
    assert.deepEqual(relinked.json.data.nodeIds, [A, C]);
    assert.equal(relinked.json.data.graphState, "linked");
    const afterRelink = await graph(owner);
    assert.deepEqual(afterRelink.json.data.totals, { mistakes: 1, notes: 2, nodes: 2, litNodes: 2 });
    assert.deepEqual(nodes(afterRelink.json.data), {
      [A]: { mistakeCount: 1, noteCount: 1, hasUnderstanding: true, lit: true },
      [C]: { mistakeCount: 1, noteCount: 0, hasUnderstanding: false, lit: true },
    });

    // A different real User.id gets no rows or counts from the owner's subject.
    const otherGraph = await graph(other);
    assert.deepEqual(otherGraph.json.data.totals, { mistakes: 0, notes: 0, nodes: 2, litNodes: 0 });
    assert.deepEqual(await projected(other), []);
    assert.deepEqual((await assetCall("GET", `/recent?subjectId=${subject.id}&limit=20`, other)).json.data.activities, []);

    // D08/D03: publish v2 with only A, removing C from the standard structure. The old
    // published snapshot stays readable, while every version projects current W3 assets.
    const importedV2 = await knowledgeRoute.POST(make("POST", "/api/v1/knowledge/imports", {
      ...writeHeaders(admin), "idempotency-key": "v11-product-rules-import-2",
    }, {
      mode: "replace", publish: true, source: { kind: "fixture", ref: "product-rules-v2" },
      system: { key: "product-rules-system", subjectId: SUBJECT_KEY, name: "高等数学·产品规则" },
      nodes: [{ id: A, externalKey: "rules:a", title: "函数极限（新版）", definition: "新版定义", formula: "", parentId: null, order: 0 }],
      edges: [],
    }), ctx);
    assert.equal(importedV2.status, 201, JSON.stringify(await importedV2.clone().json()));
    const currentV2 = await graph(owner);
    assert.equal(currentV2.json.data.version, 2);
    assert.deepEqual(currentV2.json.data.nodes.map((node: Json) => [node.id, node.title]), [[A, "函数极限（新版）"]]);
    assert.deepEqual(currentV2.json.data.totals, { mistakes: 1, notes: 2, nodes: 1, litNodes: 1 });
    const historicalV1 = await graph(owner, `?subjectId=${SUBJECT_KEY}&version=1`);
    assert.equal(historicalV1.status, 200);
    assert.equal(historicalV1.json.data.version, 1);
    assert.deepEqual(historicalV1.json.data.nodes.map((node: Json) => [node.id, node.title]), [[A, "函数极限"], [C, "极限法则"]]);
    assert.deepEqual(nodes(historicalV1.json.data), {
      [A]: { mistakeCount: 1, noteCount: 1, hasUnderstanding: true, lit: true },
      [C]: { mistakeCount: 1, noteCount: 0, hasUnderstanding: false, lit: true },
    });

    // Link only to real active node C, absent from current v2. It stays owned and in the
    // Home total, but neither current nor historical standard snapshots light from stale links.
    const moved = await assetCall("PUT", `mistakes/${firstId}/nodes`, owner, { expectedRevision: 3, nodeIds: [C] });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assert.equal(moved.json.data.revision, 4);
    assert.equal(moved.json.data.graphState, "off_graph");
    assert.equal(moved.json.data.offCurrentGraph, true);
    const currentAfterMove = await graph(owner);
    assert.deepEqual(currentAfterMove.json.data.totals, { mistakes: 1, notes: 2, nodes: 1, litNodes: 1 });
    assert.deepEqual(nodes(currentAfterMove.json.data), {
      [A]: { mistakeCount: 0, noteCount: 1, hasUnderstanding: true, lit: true },
    });
    const historyAfterMove = await graph(owner, `?subjectId=${SUBJECT_KEY}&version=1`);
    assert.deepEqual(nodes(historyAfterMove.json.data), {
      [A]: { mistakeCount: 0, noteCount: 1, hasUnderstanding: true, lit: true },
      [C]: { mistakeCount: 1, noteCount: 0, hasUnderstanding: false, lit: true },
    });
    assets = await projected(owner);
    assert.equal(assets.find((item) => item.id === firstId)?.graphState, "off_graph");
    assert.equal(assets.find((item) => item.id === noteId)?.graphState, "unlinked");

    // W3 is the only truth in this mode: W4's local asset tables remain empty.
    const local = new DatabaseSync(w4Path);
    try {
      assert.equal(Number(local.prepare("SELECT COUNT(*) AS count FROM asset").get().count), 0);
      assert.equal(Number(local.prepare("SELECT COUNT(*) AS count FROM asset_node").get().count), 0);
      assert.equal(Number(local.prepare("SELECT COUNT(*) AS count FROM personal_understanding").get().count), 0);
    } finally { local.close(); }
  } finally {
    closeKnowledgeRuntime();
    await prisma.$disconnect();
    await rm(dir, { recursive: true, force: true });
  }
});
