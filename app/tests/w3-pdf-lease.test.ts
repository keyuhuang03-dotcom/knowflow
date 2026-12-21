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
