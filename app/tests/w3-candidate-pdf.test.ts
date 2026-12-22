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
      "const result={layout:{questions:[{pages:[1],formulaRegions:[],imageCandidates:[],blocks:[block],sourceSolution:null,sourceAnswers:[],units:[{page:1,box:[0,0,1,1],number:'1'}],figureStatus:'OK'}]},pages:[{render:'page1.png'}]};",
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
    const attempt = db.prepare("SELECT * FROM PdfAttempt WHERE id=?").get((await attemptResponse.json()).data.attemptId);
    assert.equal(attempt.setVersion, 1);
    assert.equal(attempt.snapshot, version.content);
    assert.equal(attempt.responses, "[]");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
