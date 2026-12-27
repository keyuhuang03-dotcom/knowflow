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
      all(...params: unknown[]): Record<string, unknown>[];
      run(...params: unknown[]): unknown;
    };
    close(): void;
  };
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const BASE = "https://web.example.test";
const PASSWORD = " Joint Canonical Fixture Pass 2026! ";
const NODE_A = "limits-function";
const NODE_B = "limits-sides";
const NODE_C = "limits-rules";
const SUBJECT_KEY = "math-canonical-local";

function make(method: string, path: string, headers: HeadersInit = {}, body?: unknown) {
  const requestHeaders = new Headers(headers);
  if (body !== undefined) requestHeaders.set("content-type", "application/json");
  return new Request(BASE + path, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const writeHeaders = (auth: { token: string; id: string }) => ({
  authorization: `Bearer ${auth.token}`,
  "x-expected-user-id": auth.id,
});

test("W3 confirmed mistakes are the single W4 mistake source, with owner isolation and version-safe links", async () => {
  const dir = await mkdtemp(join(tmpdir(), "knowflow-w3-w4-chain-"));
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
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const fixture = new DatabaseSync(w3Path);
  try {
    for (const name of migrations) {
      const sql = await readFile(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8");
      fixture.exec(sql);
    }
  } finally {
    fixture.close();
  }

  const { prisma } = await import("../src/lib/prisma");
  const { POST: register } = await import("../src/app/api/v1/auth/register/route");
  const knowledgeRoute = await import("../src/app/api/v1/knowledge/[[...path]]/route");
  const mistakeRoute = await import("../src/app/api/mistakes/route");
  const { createOwned } = await import("../src/lib/account-mistakes");
  const { closeKnowledgeRuntime } = await import("../src/lib/w4/runtime");
  const ctx = { params: Promise.resolve({ path: [] as string[] }) };

  async function signup(username: string) {
    const response = await register(make("POST", "/api/v1/auth/register", {}, { username, password: PASSWORD }));
    assert.equal(response.status, 201);
    const data = ((await response.json()) as Json).data;
    return { token: data.accessToken as string, id: data.user.id as string };
  }
  const graph = (auth: { token: string }, query = "") => knowledgeRoute.GET(
    make("GET", `/api/v1/knowledge${query}`, bearer(auth.token)), ctx,
  );
  const assets = (auth: { token: string }, subjectId: string) => knowledgeRoute.GET(
    make("GET", `/api/v1/knowledge/personal-assets?subjectId=${subjectId}`, bearer(auth.token)), ctx,
  );
  const mistakes = (auth: { token: string }) => mistakeRoute.GET(
    make("GET", "/api/mistakes", bearer(auth.token)),
  );
  const create = (auth: { token: string; id: string }, body: unknown) => mistakeRoute.POST(
    make("POST", "/api/mistakes", writeHeaders(auth), body),
  );
  const confirmed = (subjectId: string, actionId: string, nodeIds: string[], title: string, content: string) => ({
    title, content, userNote: `note:${title}`, source: "proofread",
    confirmed: true, subjectId, nodeIds, clientActionId: actionId,
  });
  const counts = async () => ({
    mistakes: Number((await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM AccountMistake`)[0].n),
    links: Number((await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM AccountMistakeNode`)[0].n),
    confirmations: Number((await prisma.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM AccountMistakeConfirmation`)[0].n),
  });

  try {
    const admin = await signup("chain-admin");
    const owner = await signup("chain-owner");
    const other = await signup("chain-other");
    process.env.W4_KNOWLEDGE_ADMIN_IDS = admin.id;

    const subject = await prisma.subject.create({ data: { id: "w3-subject-canonical-001", name: "高等数学·极限" } });
    const chapter = await prisma.chapter.create({ data: { subjectId: subject.id, name: "极限" } });
    for (const [index, id] of [NODE_A, NODE_B, NODE_C].entries()) {
      await prisma.knowledgeNode.create({
        data: { id, subjectId: subject.id, chapterId: chapter.id, name: `知识点 ${index + 1}` },
      });
    }

    const nodes = [
      { id: NODE_A, externalKey: "limits:function", title: "函数极限", definition: "函数变化趋势", formula: "lim f(x)", parentId: null, order: 0 },
      { id: NODE_B, externalKey: "limits:sides", title: "左右极限", definition: "左右趋近", formula: "f(x+)", parentId: NODE_A, order: 10 },
      { id: NODE_C, externalKey: "limits:rules", title: "运算法则", definition: "四则运算", formula: "lim(f+g)", parentId: NODE_A, order: 20 },
    ];
    const importBody = (publish: boolean, ref: string) => ({
      mode: "replace", publish,
      source: { kind: "fixture", ref },
      system: { key: "math-canonical", subjectId: SUBJECT_KEY, name: "高等数学·联合候选" },
      nodes: publish ? nodes : nodes.map((node) => node.id === NODE_A ? { ...node, title: "函数极限（修订）" } : node),
      edges: [{ id: "edge-related", sourceId: NODE_B, targetId: NODE_C, kind: "related" }],
    });
    const importKnowledge = (key: string, body: unknown) => knowledgeRoute.POST(
      make("POST", "/api/v1/knowledge/imports", { ...writeHeaders(admin), "idempotency-key": key }, body), ctx,
    );

    const v1Response = await importKnowledge("canonical-import-v1", importBody(true, "canonical-fixture-v1"));
    assert.equal(v1Response.status, 201);
    const v1 = ((await v1Response.json()) as Json).data;
    const v1Id = v1.version.id as string;
    const graphPath = `?subjectId=${subject.id}`;
    // 登记已签核接口之外的诊断映射（不新增管理 HTTP 接口）；联合候选测试显式验证两种键的解析。
    const mappingDb = new DatabaseSync(w4Path);
    try {
      mappingDb.prepare(`INSERT INTO subject_ref(subject_key, w3_subject_id, display_name, unit, created_at)
        VALUES (?, ?, ?, NULL, ?)`).run(SUBJECT_KEY, subject.id, "高等数学·联合候选", new Date().toISOString());
    } finally {
      mappingDb.close();
    }

    const before = await graph(owner, graphPath);
    assert.equal(before.status, 200);
    const beforeBody = ((await before.json()) as Json).data;
    // 显式 subject_ref 把 W4 本地 key 映射到真实 W3 Subject.id；稳定节点 ID 直接一致。
    assert.equal(beforeBody.subjectId, SUBJECT_KEY);
    assert.equal(beforeBody.subjectRef.subjectKey, SUBJECT_KEY);
    assert.equal(beforeBody.subjectRef.w3SubjectId, subject.id);
    assert.deepEqual(beforeBody.nodes.map((node: Json) => node.id), [NODE_A, NODE_B, NODE_C]);
    assert.deepEqual(beforeBody.totals, { mistakes: 0, notes: 0, nodes: 3, litNodes: 0 });
    const emptyAssets = await assets(owner, subject.id);
    assert.equal(emptyAssets.status, 200);
    assert.deepEqual(((await emptyAssets.json()) as Json).data.assets, []);

    // 同一账号的重复确认回放同一错题；正文只写 W3 权威表，节点关系一次保存两个节点。
    const first = await create(owner, confirmed(subject.id, "chain-action-0001", [NODE_A, NODE_B], "第一次错题", "第一次错题正文"));
    assert.equal(first.status, 201);
    const firstRow = (await first.json()) as Json;
    assert.equal(firstRow.knowledgeNodeIds.includes(NODE_A), true);
    assert.equal(firstRow.knowledgeNodeIds.includes(NODE_B), true);
    assert.equal(firstRow.linksConfirmed, true);
    assert.equal(firstRow.idempotencyReplay, false);
    const replay = await create(owner, confirmed(subject.id, "chain-action-0001", [NODE_A, NODE_B], "第一次错题", "第一次错题正文"));
    assert.equal(replay.status, 200);
    const replayRow = (await replay.json()) as Json;
    assert.equal(replayRow.id, firstRow.id);
    assert.equal(replayRow.idempotencyReplay, true);
    assert.deepEqual(await counts(), { mistakes: 1, links: 2, confirmations: 1 });

    const conflict = await create(owner, confirmed(subject.id, "chain-action-0001", [NODE_A, NODE_B], "不同题面", "不同内容"));
    assert.equal(conflict.status, 409);
    assert.equal(((await conflict.json()) as Json).error.code, "IDEMPOTENCY_CONFLICT");
    const duplicateNode = await create(owner, confirmed(subject.id, "chain-action-dupe", [NODE_A, NODE_A], "重复节点", "应拒绝"));
    assert.equal(duplicateNode.status, 400);
    assert.deepEqual(await counts(), { mistakes: 1, links: 2, confirmations: 1 });

    // 第二道错题只关联 NODE_A。首页 mistakes=2（按错题 ID 去重），
    // 节点统计合计 3 个关联；两者不是同一口径。
    const second = await create(owner, confirmed(subject.id, "chain-action-0002", [NODE_A], "第二次错题", "第二次错题正文"));
    assert.equal(second.status, 201);
    const secondRow = (await second.json()) as Json;
    const after = await graph(owner, graphPath);
    assert.equal(after.status, 200);
    const afterBody = ((await after.json()) as Json).data;
    const stats = Object.fromEntries(afterBody.nodes.map((node: Json) => [
      node.id, { mistakeCount: node.mistakeCount, noteCount: node.noteCount, hasUnderstanding: node.hasUnderstanding, lit: node.lit },
    ]));
    assert.deepEqual(stats, {
      [NODE_A]: { mistakeCount: 2, noteCount: 0, hasUnderstanding: false, lit: true },
      [NODE_B]: { mistakeCount: 1, noteCount: 0, hasUnderstanding: false, lit: true },
      [NODE_C]: { mistakeCount: 0, noteCount: 0, hasUnderstanding: false, lit: false },
    });
    assert.deepEqual(afterBody.totals, { mistakes: 2, notes: 0, nodes: 3, litNodes: 2 });
    const list = (await (await mistakes(owner)).json()) as Json[];
    assert.equal(list.length, 2);
    assert.deepEqual(new Set(list.map((item) => item.id)), new Set([firstRow.id, secondRow.id]));

    const projected = await assets(owner, subject.id);
    assert.equal(projected.status, 200);
    const projectedBody = ((await projected.json()) as Json).data;
    assert.equal(projectedBody.subjectId, SUBJECT_KEY);
    // 与 Android KnowledgeAssetDto 对齐：W4 只投影元数据与当前图谱归属，不把错题正文塞入 text。
    assert.equal(projectedBody.assets.every((item: Json) => Object.keys(item).sort().join(",")
      === "graphState,id,kind,nodeIds,offCurrentGraph,status"), true);
    assert.equal(projectedBody.assets.every((item: Json) => item.graphState === "linked" && !item.offCurrentGraph), true);
    const localKeyProjected = await assets(owner, SUBJECT_KEY);
    assert.equal(localKeyProjected.status, 200);
    assert.deepEqual(((await localKeyProjected.json()) as Json).data.assets, projectedBody.assets);
    projectedBody.assets.sort((left: Json, right: Json) => JSON.stringify([left.kind, left.status, left.nodeIds])
      .localeCompare(JSON.stringify([right.kind, right.status, right.nodeIds])));
    assert.deepEqual(
      projectedBody.assets.map((item: Json) => [item.kind, item.status, item.nodeIds]),
      [["mistake", "saved", [NODE_A]], ["mistake", "saved", [NODE_A, NODE_B]]]
        .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    );
    // 别名查询仍归一为同一 local subjectId 和同一批权威记录。
    const mappedRead = await graph(owner, `?subjectId=${subject.id}`);
    assert.equal(mappedRead.status, 200);
    assert.deepEqual(((await mappedRead.json()) as Json).data.totals, afterBody.totals);

    // 真实 User.id 隔离：另一账号看到空资产/零统计；即使复用同一 clientActionId 也只写自己的记录。
    const otherGraph = await graph(other, graphPath);
    assert.equal(otherGraph.status, 200);
    assert.deepEqual(((await otherGraph.json()) as Json).data.totals, { mistakes: 0, notes: 0, nodes: 3, litNodes: 0 });
    assert.deepEqual(((await (await assets(other, subject.id)).json()) as Json).data.assets, []);
    assert.deepEqual(await (await mistakes(other)).json(), []);
    const otherSave = await create(other, confirmed(subject.id, "chain-action-0001", [NODE_B, NODE_C], "其他账号错题", "其他账号正文"));
    assert.equal(otherSave.status, 201);
    const otherRow = (await otherSave.json()) as Json;
    assert.notEqual(otherRow.id, firstRow.id);
    assert.deepEqual(((await (await mistakes(other)).json()) as Json[]).map((item) => item.id), [otherRow.id]);
    assert.deepEqual(
      ((await (await assets(other, subject.id)).json()) as Json).data.assets.map((item: Json) => item.nodeIds),
      [[NODE_B, NODE_C].sort()],
    );
    assert.deepEqual(((await (await graph(other, graphPath)).json()) as Json).data.totals, { mistakes: 1, notes: 0, nodes: 3, litNodes: 2 });
    const ownerStill = ((await (await graph(owner, graphPath)).json()) as Json).data;
    assert.equal(ownerStill.totals.mistakes, 2);
    assert.deepEqual(ownerStill.nodes.map((node: Json) => node.mistakeCount), [2, 1, 0]);

    // 事务最后一步（确认记录）故障：此前插入的错题正文与全部节点关系一并回滚。
    const beforeFault = await counts();
    const faultBody = confirmed(subject.id, "chain-action-fault", [NODE_A, NODE_C], "事务失败错题", "不得留下半成品");
    await prisma.$executeRawUnsafe(`CREATE TRIGGER canonical_confirmation_fault
      BEFORE INSERT ON AccountMistakeConfirmation WHEN NEW.actionId = 'chain-action-fault'
      BEGIN SELECT RAISE(ABORT, 'synthetic confirmation write fault'); END`);
    try {
      await assert.rejects(() => createOwned(
        make("POST", "/api/mistakes", writeHeaders(owner), faultBody), owner.id,
      ));
    } finally {
      await prisma.$executeRawUnsafe("DROP TRIGGER canonical_confirmation_fault");
    }
    assert.deepEqual(await counts(), beforeFault);
    const faultRows = await prisma.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM AccountMistake WHERE title = '事务失败错题'`;
    assert.equal(Number(faultRows[0].n), 0);
    const ownerAfterFault = ((await (await graph(owner, graphPath)).json()) as Json).data;
    assert.deepEqual(ownerAfterFault.totals, ownerStill.totals);
    assert.equal((await graph(owner, graphPath)).status, 200);
    const retryAfterFault = await create(owner, faultBody);
    assert.equal(retryAfterFault.status, 201);
    assert.equal(((await retryAfterFault.json()) as Json).linksConfirmed, true);
    assert.deepEqual(await counts(), { mistakes: beforeFault.mistakes + 1, links: beforeFault.links + 2, confirmations: beforeFault.confirmations + 1 });

    // 新 W4 目录版本只改标题、保留节点稳定 ID；已发布 v1 不可变，历史版本与当前版本读取同一 W3 关系。
    const v2Draft = await importKnowledge("canonical-import-v2", importBody(false, "canonical-fixture-v2"));
    assert.equal(v2Draft.status, 201);
    const v2Id = ((await v2Draft.json()) as Json).data.version.id as string;
    assert.notEqual(v2Id, v1Id);
    const immutable = await knowledgeRoute.POST(
      make("POST", `/api/v1/knowledge/versions/${v1Id}/catalog-operations`, writeHeaders(admin),
        { expectedRevision: 1, operations: [{ nodeId: NODE_A, title: "不应改写历史" }] }), ctx,
    );
    assert.equal(immutable.status, 409);
    assert.equal(((await immutable.json()) as Json).error.code, "VERSION_IMMUTABLE");
    const publish = await knowledgeRoute.POST(
      make("POST", `/api/v1/knowledge/versions/${v2Id}/publish`, writeHeaders(admin), { expectedRevision: 1 }), ctx,
    );
    assert.equal(publish.status, 200);
    const historical = ((await (await graph(owner, `${graphPath}&version=1`)).json()) as Json).data;
    assert.equal(historical.versionId, v1Id);
    assert.equal(historical.nodes.find((node: Json) => node.id === NODE_A).title, "函数极限");
    assert.equal(historical.totals.mistakes, 3);
    assert.deepEqual(historical.nodes.map((node: Json) => node.mistakeCount), [3, 1, 1]);
    const current = ((await (await graph(owner, graphPath)).json()) as Json).data;
    assert.equal(current.versionId, v2Id);
    assert.equal(current.nodes.find((node: Json) => node.id === NODE_A).title, "函数极限（修订）");
    assert.deepEqual(current.nodes.map((node: Json) => node.id), [NODE_A, NODE_B, NODE_C]);
    assert.equal(current.totals.mistakes, 3);
    assert.deepEqual(current.nodes.map((node: Json) => node.mistakeCount), [3, 1, 1]);
    const allLinks = await prisma.$queryRaw<Array<{ mistakeId: string; nodeId: string; title: string }>>`
      SELECT l.mistakeId, l.nodeId, m.title FROM AccountMistakeNode l
      JOIN AccountMistake m ON m.id = l.mistakeId WHERE m.userId = ${owner.id} ORDER BY m.title, l.nodeId`;
    assert.equal(allLinks.length, 5);
    assert.equal(allLinks.every((link) => [NODE_A, NODE_B, NODE_C].includes(link.nodeId)), true);
    assert.equal(allLinks.some((link) => link.title === "事务失败错题" && link.nodeId === NODE_C), true);

    // Adapter retry/join duplicates are still one home mistake per stable ID.
    // Node statistics count that asset once on each distinct linked node.
    const { createKnowledgeService } = await import("../src/lib/w4/graph-service.mjs");
    const probeDb = new DatabaseSync(w4Path);
    try {
      const probe = createKnowledgeService(probeDb as unknown as Parameters<typeof createKnowledgeService>[0], {
        authenticate: async () => null,
        canonicalMistakeReader: () => [
          { id: "duplicate-projection-one", nodeIds: [NODE_A, NODE_B] },
          { id: "duplicate-projection-one", nodeIds: [NODE_A, NODE_B, NODE_C] },
          { id: "duplicate-projection-one", nodeIds: [NODE_B, NODE_B] },
        ],
      });
      const identity = { userId: owner.id, role: "user" as const };
      const deduped = probe.readGraph(identity, { subjectId: SUBJECT_KEY }) as Json;
      assert.equal(deduped.totals.mistakes, 1);
      assert.equal(deduped.totals.nodes, 3);
      assert.equal(deduped.totals.litNodes, 3);
      assert.deepEqual(deduped.nodes.map((node: Json) => [node.id, node.mistakeCount]), [
        [NODE_A, 1], [NODE_B, 1], [NODE_C, 1],
      ]);
      const personal = probe.readPersonalAssets(identity, { subjectId: SUBJECT_KEY }) as Json;
      assert.equal(personal.assets.length, 1);
      assert.deepEqual(personal.assets[0].nodeIds, [NODE_A, NODE_B, NODE_C]);
    } finally {
      probeDb.close();
    }

    // AC-035 positive candidate: deletion is logical, every edit is append-only,
    // and an old grading basis still reads the original answer after deletion.
    const mistakeItemRoute = await import("../src/app/api/mistakes/[id]/route");
    const historyRoute = await import("../src/app/api/mistakes/[id]/history/route");
    const lifecycleHeaders = writeHeaders(owner);
    const lifecycle = await create(owner, {
      ...confirmed(subject.id, "lifecycle-action-0001", [NODE_A, NODE_B], "历史留痕错题", "作答原始题干"),
      userWork: "原作答：使用夹逼准则得 1",
    });
    assert.equal(lifecycle.status, 201, JSON.stringify(await lifecycle.clone().json()));
    const lifecycleRow = (await lifecycle.json()) as Json;
    const lifecycleId = lifecycleRow.id as string;
    assert.equal(lifecycleRow.revision, 1);
    const storedLifecycle = await prisma.$queryRaw<Array<{ userId: string; deletedAt: Date | null }>>`
      SELECT userId,deletedAt FROM AccountMistake WHERE id = ${lifecycleId}`;
    assert.equal(storedLifecycle.length, 1);
    assert.equal(storedLifecycle[0].userId, owner.id);
    assert.equal(storedLifecycle[0].deletedAt, null);
    const itemCtx = { params: Promise.resolve({ id: lifecycleId }) };
    const patched = await mistakeItemRoute.PATCH(
      make("PATCH", `/api/mistakes/${lifecycleId}`, lifecycleHeaders,
        { userWork: "修订作答：补充定义域检查", userNote: "订正说明", reviewStatus: "reviewing" }),
      itemCtx,
    );
    assert.equal(patched.status, 200, JSON.stringify(await patched.clone().json()));
    const patchedRow = (await patched.json()) as Json;
    assert.equal(patchedRow.revision, 2);
    assert.equal(patchedRow.userWork, "修订作答：补充定义域检查");
    assert.equal(patchedRow.linksConfirmed, true);
    assert.deepEqual(patchedRow.knowledgeNodeIds, [NODE_A, NODE_B]);
    const live = await mistakeItemRoute.GET(
      make("GET", `/api/mistakes/${lifecycleId}`, bearer(owner.token)), itemCtx,
    );
    assert.equal(live.status, 200);
    const liveRow = (await live.json()) as Json;
    assert.equal(liveRow.linksConfirmed, true);
    assert.deepEqual(liveRow.knowledgeNodeIds, [NODE_A, NODE_B]);
    const listedLive = ((await (await mistakes(owner)).json()) as Json[]).find(row => row.id === lifecycleId);
    assert.equal(listedLive?.linksConfirmed, true);
    assert.deepEqual(listedLive?.knowledgeNodeIds, [NODE_A, NODE_B]);
    const otherDelete = await mistakeItemRoute.DELETE(
      make("DELETE", `/api/mistakes/${lifecycleId}`, writeHeaders(admin)), itemCtx,
    );
    assert.equal(otherDelete.status, 404, JSON.stringify(await otherDelete.clone().json()));
    const deleted = await mistakeItemRoute.DELETE(
      make("DELETE", `/api/mistakes/${lifecycleId}`, lifecycleHeaders), itemCtx,
    );
    assert.equal(deleted.status, 200, JSON.stringify(await deleted.clone().json()));
    const deletedBody = (await deleted.json()) as Json;
    assert.equal(deletedBody.deleted, true);
    assert.equal(deletedBody.revision, 3);
    const liveAfterDelete = await mistakeItemRoute.GET(
      make("GET", `/api/mistakes/${lifecycleId}`, bearer(owner.token)), itemCtx,
    );
    assert.equal(liveAfterDelete.status, 404);
    const afterDelete = ((await (await graph(owner, graphPath)).json()) as Json).data;
    assert.equal(afterDelete.totals.mistakes, 3);
    assert.equal(afterDelete.nodes.find((node: Json) => node.id === NODE_A).mistakeCount, 3);
    const listed = (await (await mistakes(owner)).json()) as Json[];
    assert.equal(listed.some((row) => row.id === lifecycleId), false);
    const retained = await prisma.$queryRaw<Array<{ deletedAt: Date | null; revision: number; links: bigint; confirmations: bigint }>>`
      SELECT m.deletedAt, m.revision,
        (SELECT count(*) FROM AccountMistakeNode l WHERE l.mistakeId = m.id) AS links,
        (SELECT count(*) FROM AccountMistakeConfirmation c WHERE c.mistakeId = m.id) AS confirmations
      FROM AccountMistake m WHERE m.id = ${lifecycleId} AND m.userId = ${owner.id}`;
    assert.ok(retained[0].deletedAt);
    assert.equal(retained[0].revision, 3);
    assert.equal(Number(retained[0].links), 2);
    assert.equal(Number(retained[0].confirmations), 1);
    const historyCtx = { params: Promise.resolve({ id: lifecycleId }) };
    const historyResponse = await historyRoute.GET(
      make("GET", `/api/mistakes/${lifecycleId}/history`, bearer(owner.token)), historyCtx,
    );
    assert.equal(historyResponse.status, 200);
    const history = ((await historyResponse.json()) as Json).history as Json[];
    assert.deepEqual(history.map((entry) => entry.event), ["confirmed_created", "updated", "deleted"]);
    assert.equal(history[0].snapshot.userWork, "原作答：使用夹逼准则得 1");
    assert.deepEqual(history[0].snapshot.knowledgeNodeIds, [NODE_A, NODE_B]);
    assert.equal(history[1].snapshot.userWork, "修订作答：补充定义域检查");
    assert.equal(history[1].snapshot.userNote, "订正说明");
    assert.ok(history[2].snapshot.deletedAt);
    assert.equal(history[2].snapshot.content, "作答原始题干");
    const otherHistory = await historyRoute.GET(
      make("GET", `/api/mistakes/${lifecycleId}/history`, bearer(admin.token)), historyCtx,
    );
    assert.equal(otherHistory.status, 404);
    const replayAfterDelete = await create(owner, {
      ...confirmed(subject.id, "lifecycle-action-0001", [NODE_A, NODE_B], "历史留痕错题", "作答原始题干"),
      userWork: "原作答：使用夹逼准则得 1",
    });
    assert.equal(replayAfterDelete.status, 409);
    assert.equal(((await replayAfterDelete.json()) as Json).error.code, "CONFIRMATION_HISTORY_RETAINED");
    const replayCount = await prisma.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM AccountMistake WHERE title = '历史留痕错题'`;
    assert.equal(Number(replayCount[0].n), 1);

    // T07 creates exactly one canonical row; exercise the existing real W4
    // graph route (including mapped subject key), W3 list and history adapters.
    const { returnPracticeMistake } = await import("../src/lib/w5/mistake-return");
    const returned = returnPracticeMistake(w3Path, w4Path, {
      owner: owner.id, requestKey: "t07-canonical-graph-fixture", fingerprint: "t07-canonical-fixture",
      scope: { subjectId: subject.id, catalogVersion: v2Id, nodeIds: [NODE_A] },
      attemptId: "t07-attempt", attemptRevision: 3, setId: "t07-set", setRevision: 2,
      item: { id: "t07-material-question", blocks: [{ kind: "text", value: "T07 合成题" }], source: { kind: "question-set", id: "material-set", revision: 1 }, referenceRevision: 1 },
      grade: { id: "t07-judgment", revision: 1, referenceRevision: 1, outcome: "INCORRECT", rationale: "人工判错", answer: { itemId: "t07-material-question", text: "B", attachmentIds: [] } },
    });
    assert.ok(returned.ok, JSON.stringify(returned));
    assert.equal(returned.data.created, true);
    const liveT07 = ((await (await mistakes(owner)).json()) as Json[]).find(row => row.id === returned.data.mistakeId);
    assert.ok(liveT07); assert.equal(liveT07.linksConfirmed, true);
    const t07Graph = ((await (await graph(owner, graphPath)).json()) as Json).data;
    assert.equal(t07Graph.totals.mistakes, afterDelete.totals.mistakes + 1);
    assert.equal(t07Graph.nodes.find((node: Json) => node.id === NODE_A).mistakeCount, afterDelete.nodes.find((node: Json) => node.id === NODE_A).mistakeCount + 1);
    const t07Other = ((await (await graph(other, graphPath)).json()) as Json).data;
    assert.equal(t07Other.totals.mistakes, 1);
    const t07History = await historyRoute.GET(make("GET", `/api/mistakes/${returned.data.mistakeId}/history`, bearer(owner.token)), { params: Promise.resolve({ id: returned.data.mistakeId }) });
    assert.equal(t07History.status, 200);
    assert.deepEqual(((await t07History.json()) as Json).history[0].snapshot.w5Provenance, returned.data.provenance);
    const fixtures = await Promise.all([owner.id, owner.id, other.id].map(userId => prisma.attachment.create({
      data: { userId, storageKey: crypto.randomUUID(), mimeType: "image/png", byteSize: 1, sha256: "a".repeat(64), state: "READY" },
    })));
    const attachmentIds = [fixtures[1].id, fixtures[0].id];
    const imageInput = { ...confirmed(subject.id, "chain-image-confirm", [NODE_A], "原图错题", "有序图片"), attachmentIds };
    const saved = await create(owner, imageInput);
    assert.equal(saved.status, 201);
    const imageMistake = await saved.json() as Json;
    assert.deepEqual(imageMistake.attachmentIds, attachmentIds);
    assert.equal((await create(owner, imageInput)).status, 200);
    assert.equal((await create(owner, { ...imageInput, attachmentIds: [...attachmentIds].reverse() })).status, 409);
    assert.equal((await create(owner, { ...imageInput, clientActionId: "chain-image-foreign", attachmentIds: [fixtures[2].id] })).status, 404);
    const persisted = (await (await mistakes(owner)).json() as Json[]).find(row => row.id === imageMistake.id);
    assert.deepEqual(persisted?.attachmentIds, attachmentIds);
    const imageHistory = await historyRoute.GET(make("GET", "/api/mistakes/history", bearer(owner.token)), { params: Promise.resolve({ id: imageMistake.id }) });
    assert.deepEqual(((await imageHistory.json()) as Json).history[0].snapshot.attachmentIds, attachmentIds);

  } finally {
    closeKnowledgeRuntime();
    await prisma.$disconnect();
    await rm(dir, { recursive: true, force: true });
  }
});
