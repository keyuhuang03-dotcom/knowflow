import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createCandidate } from "./server.mjs";
import { authorizedExportImages, renderPdf } from "./pdf-renderer.mjs";

test("SQLite authoritative practice and real A4 HTTP", async () => {
  const root = await mkdtemp(join(tmpdir(), "knowflow-w5-"));
  const file = join(root, "practice.w5.sqlite");
  const w3 = join(root, "w3.sqlite");
  const w4 = join(root, "w4.sqlite");
  const database = new DatabaseSync(w3);
  database.exec(`
    CREATE TABLE AccountMistake(id, userId, subjectId, title, content, revision, deletedAt, createdAt);
    CREATE TABLE AccountMistakeNode(mistakeId, nodeId);
    CREATE TABLE AccountMistakeConfirmation(mistakeId, userId);
    CREATE TABLE Attachment(id, userId, storageKey, mimeType, byteSize, sha256, state);
    INSERT INTO AccountMistake VALUES
      ('q', 'alice', 'math', '原题', '极限计算', 3, NULL, 1),
      ('pending', 'alice', 'math', '待确认', '草稿', 1, NULL, 2),
      ('other', 'bob', 'math', '私有题', '乙账户', 1, NULL, 3),
      ('outside', 'alice', 'math', '图外', '图外资产', 1, NULL, 4);
    INSERT INTO AccountMistakeNode VALUES ('q','node'), ('pending','node'), ('other','node'), ('outside','old');
    INSERT INTO AccountMistakeConfirmation VALUES ('q','alice'), ('other','bob'), ('outside','alice');
  `);
  const layoutFixture = JSON.parse(await readFile(new URL("export-fixture.json", import.meta.url)));
  const imageId = "synthetic-diagram";
  const objects = join(root, "objects");
  await mkdir(objects);
  const imageBytes = Buffer.from(layoutFixture.images[imageId].base64, "base64");
  await writeFile(join(objects, imageId), imageBytes);
  database.prepare("INSERT INTO Attachment VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    imageId, "alice", imageId, "image/png", imageBytes.length,
    createHash("sha256").update(imageBytes).digest("hex"), "READY");
  database.close();
  const graph = new DatabaseSync(w4);
  graph.exec(`
    CREATE TABLE knowledge_system(subject_id, is_active, current_version_id);
    CREATE TABLE knowledge_version_node(version_id, node_id);
    INSERT INTO knowledge_system VALUES ('math', 1, 'v1');
    INSERT INTO knowledge_version_node VALUES ('v1','node');
  `);
  graph.close();
  const latex = process.env.W5_KATEX_MODULE && (await import(process.env.W5_KATEX_MODULE)).default;
  let failRender = true;
  const options = { file, w3, w4,
    onRenderError: error => console.log(error.message),
    authenticate: req => new Map([["Bearer alice", "alice"], ["Bearer bob", "bob"]]).get(req.headers.authorization),
    render: async (owner, input, resolveAttachment) => {
      assert.equal(owner, "alice");
      if (failRender) { failRender = false; throw new Error("Injected renderer failure"); }
      const [sample] = layoutFixture.assets;
      const items = input.items.map(item => ({ ...item, blocks: [...item.blocks, ...sample.blocks,
        { kind: "text", value: "长内容分页测试。\n".repeat(layoutFixture.expectations.repeatParagraphCountForPagination) }] }));
      assert.equal(authorizedExportImages("bob", resolveAttachment, objects)(imageId), null);
      return renderPdf({ ...input, items }, {
        browser: process.env.W5_BROWSER, tempRoot: root, latex: latex.renderToString,
        image: authorizedExportImages(owner, resolveAttachment, objects),
      });
    },
  };
  let service;
  let base;
  async function start() {
    service = createCandidate(options);
    service.server.listen(0, "127.0.0.1");
    await once(service.server, "listening");
    base = "http://127.0.0.1:" + service.server.address().port + "/api/v1/practice";
  }
  async function stop() {
    await new Promise(resolve => service.server.close(resolve));
    service.close();
    service = undefined;
  }
  async function call(path, status, { method = "GET", owner = "alice", input, key = randomUUID() } = {}) {
    const response = await fetch(base + path, {
      method, headers: { Authorization: "Bearer " + owner, ...(input && { "Content-Type": "application/json", "Idempotency-Key": key }) },
      body: input && JSON.stringify(input),
    });
    if (response.headers.get("Content-Type") === "application/pdf") {
      assert.equal(response.status, status);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.length, Number(response.headers.get("Content-Length")));
      return bytes;
    }
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body.data ?? body.error.code;
  }
  const post = (path, status, input, key) => call(path, status, { method: "POST", input, key });
  try {
    await start();
    const scope = { subjectId: "math", catalogVersion: "v1", nodeIds: ["node"], limit: 20 };
    await call("/sets/unknown", 401, { owner: "invalid" });
    await post("/sets", 503, { ...scope, nodeIds: ["old"] });
    service.storage.db.exec(`CREATE TRIGGER reject_test_operation BEFORE INSERT ON practice_document
      WHEN NEW.collection = 'operations' BEGIN SELECT RAISE(ABORT, 'test rollback'); END;`);
    await post("/sets", 503, scope);
    assert.equal(service.storage.db.prepare("SELECT count(*) n FROM practice_document").get().n, 0);
    service.storage.db.exec("DROP TRIGGER reject_test_operation");
    const set = await post("/sets", 201, scope);
    assert.deepEqual(set.items.map(item => [item.id, item.source.revision]), [["q", 3]]);
    await call("/sets/" + set.id, 404, { owner: "bob" });
    const attempt = await post("/attempts", 201, { setId: set.id, setRevision: 1 });
    const path = "/attempts/" + attempt.id;
    const revised = await call("/sets/" + set.id, 200, { method: "PUT", input: { title: "第二版", expectedRevision: 1, itemIds: ["q"] } });
    assert.equal(revised.revision, 2);
    await call("/sets/" + set.id, 409, { method: "PUT", input: { title: "冲突", expectedRevision: 1, itemIds: ["q"] } });
    const answers = [{ itemId: "q", text: "答案是零", attachmentIds: [] }];
    await call(path + "/answers", 200, { method: "PUT", input: { expectedRevision: 1, answers } });
    await stop();
    const source = new DatabaseSync(w3);
    source.exec("UPDATE AccountMistake SET content = '已删除', deletedAt = 1 WHERE id = 'q'");
    source.close();
    await start();
    const recovered = await call(path, 200);
    assert.equal(recovered.setRevision, 1);
    assert.deepEqual(recovered.answers, answers);
    assert.equal(recovered.items[0].blocks[0].value, "极限计算");
    const submissionKey = randomUUID();
    const submitted = await post(path + "/submission", 200, { expectedRevision: 2 }, submissionKey);
    assert.deepEqual(await post(path + "/submission", 200, { expectedRevision: 2 }, submissionKey), submitted);
    await post(path + "/submission", 409, { expectedRevision: 2 });
    const reference = await post(path + "/references", 201, { itemId: "q", expectedRevision: 1, text: "参考答案为零" });
    await post(path + "/judgments", 201, { itemId: "q", expectedRevision: 0, referenceRevision: reference.revision, outcome: "CORRECT", rationale: "独立审核" });
    assert.deepEqual((await call(path + "/history", 200)).grades[0].answer, answers[0]);
    await call(path + "/history", 404, { owner: "bob" });
    for (const layout of ["FOLLOW_QUESTION", "AT_END"]) {
      const input = { title: "知序练习导出", scope, sections: ["mistake", "answer"], layout, setId: set.id, setRevision: 1, attemptId: attempt.id };
      const preview = await post("/export-preview", 200, input);
      assert.equal(preview.references[0].text, "参考答案为零");
      const key = randomUUID();
      const job = await post("/exports", 202, input, key);
      assert.deepEqual(await post("/exports", 202, input, key), job);
      await call("/exports/" + job.id + "/content", 404, { owner: "bob" });
      await service.processExport();
      if (layout === "FOLLOW_QUESTION") {
        assert.equal((await call("/exports/" + job.id, 200)).status, "FAILED");
        await post("/exports/" + job.id + "/retry", 202, { expectedRevision: 1 });
        if (process.env.W5_BROWSER && latex) await service.processExport();
      }
      if (!process.env.W5_BROWSER || !latex) break;
      assert.equal((await call("/exports/" + job.id, 200)).status, "READY");
      const downloadPath = "/exports/" + job.id + "/content";
      const bytes = await call(downloadPath, 200);
      assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
      assert.deepEqual(await call(downloadPath, 200), bytes);
      const evidence = process.env.W5_EVIDENCE;
      if (evidence) {
        await mkdir(evidence, { recursive: true });
        await writeFile(join(evidence, layout + ".pdf"), bytes);
      }
      console.log(layout, bytes.length, createHash("sha256").update(bytes).digest("hex"));
    }
    assert.ok((await readdir(root)).every(name => !name.startsWith("w5-pdf-")));
  } finally {
    if (service) await stop();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
