import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pdfRoutes, pdfStore, runPdfJob } from "../src/lib/w3/pdf-product.mjs";

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test("candidate PDF runtime keeps versions, image refs, and attempts consistent", async () => {
  const root = mkdtempSync(join(tmpdir(), "w3-candidate-pdf-"));
  const db = pdfStore(root);
  try {
    const source = Buffer.from("%PDF-1.4 candidate fixture");
    writeFileSync(join(root, "source.pdf"), source);
    db.prepare('INSERT INTO "User"("id") VALUES (?)').run("owner");
    db.prepare("INSERT INTO PdfAsset VALUES (?,?,?,?,?,?)").run(
      "source", "owner", "source", "application/pdf", "source.pdf", digest(source));
    db.prepare("INSERT INTO PdfJob(id,owner,source,status) VALUES (?,?,?,'QUEUED')").run("job", "owner", "source");
    const extractor = join(root, "extractor.cjs");
    writeFileSync(extractor, [
      "const fs=require('node:fs');const path=require('node:path');",
      "const out=process.argv[3];fs.mkdirSync(out,{recursive:true});",
      "fs.writeFileSync(path.join(out,'page1.png'),Buffer.from([137,80,78,71,1]));",
      "const block={page:1,box:[0,0,1,1],text:'Find x'};",
      "const result={layout:{questions:[{pages:[1],formulaRegions:[],imageCandidates:[],blocks:[block],sourceSolution:null,sourceAnswers:[{text:'fixture reference answer'}],units:[{page:1,box:[0,0,1,1],number:'1'}],figureStatus:'OK'}]},pages:[{render:'page1.png'}]};",
      "fs.writeFileSync(path.join(out,'result.json'),JSON.stringify(result));",
    ].join("\n"));
    assert.equal(await runPdfJob(db, root, process.execPath, extractor, undefined), true);
    const job = db.prepare("SELECT * FROM PdfJob WHERE id='job'").get();
    assert.equal(job.status, "PARTIAL");
    assert.equal(job.revision, 1);
    const draft = JSON.parse(job.draft);
    assert.equal(draft.questions.length, 1);
    assert.equal(db.prepare("SELECT count(*) AS c FROM PdfDraftImage").get().c, 2);
    const questionId = draft.questions[0].questionId;
    type Owned = (req: Request, userId: string) => Promise<Response>;
    const access = async (_invalid: unknown, owned: Owned) => (req: Request) => owned(req, "owner");
    const route = await pdfRoutes(db, root, access, async (req: Request) => new Uint8Array(await req.arrayBuffer()));
    const headers = { authorization: "Bearer synthetic", "x-expected-user-id": "owner", "content-type": "application/json" };
    const confirmed = await route(new Request("https://app.example/api/v1/pdf-extractions/job/confirm", {
      method: "POST", headers: { ...headers, "idempotency-key": "confirm-1" },
      body: JSON.stringify({ selectedQuestionIds: [questionId], acceptPartial: true, revision: job.revision }),
    }));
    const confirmedText = await confirmed.clone().text();
    assert.equal(confirmed.status, 201, confirmedText);
    const { questionSetId } = (await confirmed.json()).data;
    const version = db.prepare("SELECT * FROM PdfSetVersion WHERE owner='owner' AND setId=?").get(questionSetId);
    assert.equal(version.version, 1);
    assert.equal(version.changeKind, "INITIAL");
    assert.equal(db.prepare("SELECT count(*) AS c FROM PdfSetImage WHERE setId=?").get(questionSetId).c, 2);
    const attemptResponse = await route(new Request(`https://app.example/api/v1/pdf-sets/${questionSetId}/attempts`, {
      method: "POST", headers: { ...headers, "idempotency-key": "attempt-1" }, body: "{}",
    }));
    assert.equal(attemptResponse.status, 201);
    const initial = (await attemptResponse.json()).data;
    const attempt = db.prepare("SELECT * FROM PdfAttempt WHERE id=?").get(initial.attemptId);
    const attemptUrl = `https://app.example/api/v1/pdf-attempts/${initial.attemptId}`;
    const restored = await route(new Request(attemptUrl, { headers }));
    assert.equal(restored.status, 200);
    assert.deepEqual((await restored.json()).data, initial,
      "reopening an attempt must return the same public question DTO as creating it");
    assert.equal(JSON.stringify(initial.questions).includes("fixture reference answer"), false);
    const body = { revision: 1, responses: [
      { questionId, unitId: null, answer: "my response" },
      { questionId, unitId: initial.questions[0].answerUnits[0].unitId, answer: "unit response" },
    ] };
    const save = (key: string) => route(new Request(attemptUrl, {
      method: "PATCH", headers: { ...headers, "idempotency-key": key }, body: JSON.stringify(body),
    }));
    const saved = await save("save-1");
    assert.equal(saved.status, 200);
    const savedView = (await saved.json()).data;
    assert.deepEqual(savedView.questions, initial.questions);
    assert.equal(savedView.revision, 2);
    assert.deepEqual(savedView.responses, body.responses);
    const stored = db.prepare("SELECT snapshot,responses FROM PdfAttempt WHERE id=?").get(initial.attemptId);
    assert.equal(stored.snapshot, version.content);
    assert.equal(Object.hasOwn(JSON.parse(stored.responses)[0], "unitId"), false);
    // A prior-version idempotency record can contain the raw stored snapshot.
    // Replaying after upgrading must not expose the reference answer either.
    db.prepare("UPDATE PdfOperation SET result=? WHERE owner=? AND key=?")
      .run(JSON.stringify({ ...savedView, questions: JSON.parse(attempt.snapshot) }), "owner", "save-1");
    const replay = await save("save-1");
    assert.equal(replay.status, 200);
    assert.deepEqual((await replay.json()).data, savedView);
    assert.equal((await save("save-stale")).status, 409);
    const otherAccess = async (_invalid: unknown, owned: Owned) => (req: Request) => owned(req, "other");
    const otherRoute = await pdfRoutes(db, root, otherAccess, async (req: Request) => new Uint8Array(await req.arrayBuffer()));
    const other = await otherRoute(new Request(attemptUrl, { headers: { ...headers, "x-expected-user-id": "other" } }));
    assert.equal(other.status, 404);
    const finalView = await route(new Request(attemptUrl, { headers }));
    assert.deepEqual((await finalView.json()).data, savedView);
    const reopenedDb = pdfStore(root);
    try {
      const reopenedRoute = await pdfRoutes(reopenedDb, root, access, async (req: Request) => new Uint8Array(await req.arrayBuffer()));
      const reopened = await reopenedRoute(new Request(attemptUrl, { headers }));
      assert.equal(reopened.status, 200);
      assert.deepEqual((await reopened.json()).data, savedView);
    } finally {
      reopenedDb.close();
    }
    assert.equal(attempt.setVersion, 1);
    assert.equal(attempt.snapshot, version.content);
    assert.equal(attempt.responses, "[]");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
