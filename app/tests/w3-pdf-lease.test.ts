import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { digest } from "../src/lib/w2/intake-store.mjs";
import { pdfStore, runPdfJob } from "../src/lib/w3/pdf-product.mjs";

test("an expired PDF worker cannot publish a late extraction error", async () => {
  const directory = mkdtempSync(join(tmpdir(), "w3-pdf-lease-"));
  const db = pdfStore(directory);
  try {
    const source = Buffer.from("%PDF-fixture");
    writeFileSync(join(directory, "fixture.pdf"), source);
    db.prepare('INSERT INTO "User"("id") VALUES (?)').run("owner");
    db.prepare("INSERT INTO PdfAsset VALUES (?,?,?,?,?,?)")
      .run("source", "owner", "source", "application/pdf", "fixture.pdf", digest(source));
    db.prepare("INSERT INTO PdfJob(id,owner,source,status) VALUES (?,?,?,'QUEUED')")
      .run("job", "owner", "source");
    const extractor = join(directory, "missing-extractor.js");
    const running = runPdfJob(db, directory, process.execPath, extractor, undefined);
    const read = () => db.prepare("SELECT status,failure FROM PdfJob WHERE id='job'").get();
    assert.equal(read().status, "RUNNING");
    db.exec("UPDATE PdfJob SET deadline=0 WHERE id='job'");
    assert.equal(await running, true);
    assert.equal(read().status, "RUNNING");
    assert.equal(read().failure, null);
    assert.equal(await runPdfJob(db, directory, process.execPath, extractor, undefined), false);
    assert.equal(read().status, "TIMED_OUT");
    assert.equal(read().failure, "EXTRACTION_TIMEOUT");
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("PDF process deadline kills a hung extractor and a retry completes", async () => {
  const root = mkdtempSync(join(tmpdir(), "w3-pdf-timeout-"));
  const db = pdfStore(root);
  try {
    const source = Buffer.from("%PDF-fixture");
    writeFileSync(join(root, "fixture.pdf"), source);
    db.prepare('INSERT INTO "User"("id") VALUES (?)').run("owner");
    db.prepare("INSERT INTO PdfAsset VALUES (?,?,?,?,?,?)")
      .run("source", "owner", "source", "application/pdf", "fixture.pdf", digest(source));
    db.prepare("INSERT INTO PdfJob(id,owner,source,status) VALUES (?,?,?,'QUEUED')")
      .run("job", "owner", "source");
    const extractor = join(root, "hung.cjs");
    writeFileSync(extractor, "process.on('SIGTERM',()=>{});setInterval(()=>{},1000);");
    const started = Date.now();
    assert.equal(await runPdfJob(db, root, process.execPath, extractor, undefined, 300), true);
    assert.ok(Date.now() - started < 8000, "extractor must not block worker indefinitely");
    const expired = db.prepare("SELECT * FROM PdfJob WHERE id='job'").get();
    assert.equal(expired.status, "TIMED_OUT");
    assert.equal(expired.failure, "EXTRACTION_TIMEOUT");
    assert.equal(expired.lease, null);
    const { pdfRoutes } = await import("../src/lib/w3/pdf-product.mjs");
    const route = await pdfRoutes(db, root,
      async (_: unknown, owned: (r: Request, u: string) => Promise<Response>) =>
        (r: Request) => owned(r, "owner"),
      async (r: Request) => new Uint8Array(await r.arrayBuffer()));
    const retry = () => route(new Request("https://example.invalid/api/v1/pdf-extractions/job/retry", {
      method: "POST", headers: { authorization: "Bearer fixture", "x-expected-user-id": "owner",
        "idempotency-key": "retry-1", "content-type": "application/json" }, body: "{}",
    }));
    const response = await retry();
    assert.equal(response.status, 202);
    const { data } = await response.json();
    assert.equal(data.status, "QUEUED");
    assert.deepEqual((await (await retry()).json()).data, data);
    assert.equal(db.prepare("SELECT count(*) AS c FROM PdfJob").get().c, 2);
    writeFileSync(extractor, [
      "const fs=require('node:fs'), path=require('node:path'), out=process.argv[3];",
      "fs.mkdirSync(out);fs.writeFileSync(path.join(out,'page.png'),Buffer.from([137,80,78,71]));",
      "fs.writeFileSync(path.join(out,'result.json'),JSON.stringify({extractor:'native-text-v1',pages:[{render:'page.png'}],layout:{questions:[{pages:[1],blocks:[{text:'Find x² and a₁₀'}],formulaRegions:[],imageCandidates:[],sourceAnswers:[],units:[]}]}}));"
    ].join("\n"));
    assert.equal(await runPdfJob(db, root, process.execPath, extractor, undefined, 5000), true);
    const recovered = db.prepare("SELECT * FROM PdfJob WHERE id=?").get(data.jobId);
    assert.equal(recovered.status, "PARTIAL");
    assert.equal(db.prepare("SELECT status FROM PdfJob WHERE id='job'").get().status, "TIMED_OUT");
    assert.deepEqual(JSON.parse(recovered.draft).questions[0].stem.filter((b: {type:string})=>b.type==="math"),
      [{type:"math",latex:"x^{2}"},{type:"math",latex:"a_{10}"}]);
  } finally {
    db.close();
    rmSync(root, {recursive:true,force:true});
  }
});

test("a late successful extraction cannot publish images or alter a timed-out job", async () => {
  const root = mkdtempSync(join(tmpdir(), "w3-pdf-late-success-"));
  const db = pdfStore(root);
  try {
    const source = Buffer.from("%PDF-fixture");
    writeFileSync(join(root, "fixture.pdf"), source);
    db.prepare('INSERT INTO "User"("id") VALUES (?)').run("owner");
    db.prepare("INSERT INTO PdfAsset VALUES (?,?,?,?,?,?)")
      .run("source", "owner", "source", "application/pdf", "fixture.pdf", digest(source));
    db.prepare("INSERT INTO PdfJob(id,owner,source,status) VALUES (?,?,?,'QUEUED')")
      .run("job", "owner", "source");
    const extractor = join(root, "late.cjs");
    writeFileSync(extractor, [
      "const fs=require('node:fs'), path=require('node:path'), out=process.argv[3];",
      "setTimeout(()=>{fs.mkdirSync(out);fs.writeFileSync(path.join(out,'page.png'),Buffer.from([137,80,78,71]));",
      "fs.writeFileSync(path.join(out,'result.json'),JSON.stringify({pages:[{render:'page.png'}],layout:{questions:[{pages:[1],blocks:[{text:'late'}],formulaRegions:[],imageCandidates:[],units:[]}]}}));},250);"
    ].join("\n"));
    const pending = runPdfJob(db, root, process.execPath, extractor, undefined);
    const lease = db.prepare("SELECT lease FROM PdfJob WHERE id='job'").get().lease;
    db.exec("UPDATE PdfJob SET deadline=0 WHERE id='job'");
    assert.equal(await runPdfJob(db, root, process.execPath, extractor, undefined), false);
    assert.equal(await pending, true);
    const expired = db.prepare("SELECT * FROM PdfJob WHERE id='job'").get();
    assert.equal(expired.status, "TIMED_OUT");
    assert.equal(expired.draft, null);
    assert.equal(db.prepare("SELECT count(*) AS c FROM PdfAsset").get().c, 1);
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(join(root, lease)), false);
  } finally {
    db.close();
    rmSync(root, {recursive:true,force:true});
  }
});
