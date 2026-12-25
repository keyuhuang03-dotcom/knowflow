import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { digest } from "../src/lib/w2/intake-store.mjs";
import { pdfStore, runPdfJob } from "../src/lib/w3/pdf-product.mjs";

const resultScript = (label: string, native: boolean) => [
  "const fs=require('node:fs'),path=require('node:path'),out=process.argv[3];",
  "fs.mkdirSync(out);fs.writeFileSync(path.join(out,'page.png'),Buffer.from([137,80,78,71]));",
  "fs.writeFileSync(path.join(out,'result.json')," + JSON.stringify(JSON.stringify({
    ...(native ? {extractor:"native-text-v1"} : {}),
    pages:[{render:"page.png"}],layout:{questions:[{pages:[1],blocks:[{text:label}],
      formulaRegions:[],imageCandidates:[],sourceAnswers:[],units:[]}]}
  })) + ");"
].join("\n");

for (const mode of ["native", "native-failure", "invalid-result", "native-timeout", "legacy"] as const) {
  test("PDF hybrid: " + mode, async () => {
    const root = mkdtempSync(join(tmpdir(),"w3-pdf-hybrid-"));
    const db = pdfStore(root);
    try {
      const bytes = Buffer.from("%PDF-fixture");
      writeFileSync(join(root,"source"),bytes);
      db.prepare('INSERT INTO "User"("id") VALUES (?)').run("owner");
      db.prepare("INSERT INTO PdfAsset VALUES (?,?,?,?,?,?)").run("source","owner","source","application/pdf","source",digest(bytes));
      db.prepare("INSERT INTO PdfJob(id,owner,source,status) VALUES (?,?,?,'QUEUED')").run("job","owner","source");
      const native = join(root,"native.cjs"), ocr = join(root,"ocr.cjs");
      const prefix = "require('node:fs').writeFileSync(" + JSON.stringify(join(root,"native-called")) + ",'1');\n";
      writeFileSync(native,prefix + (mode === "native-failure" ?
        "require('node:fs').mkdirSync(process.argv[3]);process.exit(1);" :
        mode === "native-timeout" ? "setInterval(()=>{},1000);" :
        resultScript("native text",mode !== "invalid-result")));
      writeFileSync(ocr,"require('node:fs').writeFileSync(" + JSON.stringify(join(root,"ocr-called")) + ",'1');\n" + resultScript("ocr text",false));
      assert.equal(await runPdfJob(db,root,process.execPath,ocr,undefined,3000,mode === "legacy" ? undefined : native),true);
      const row = db.prepare("SELECT * FROM PdfJob WHERE id='job'").get();
      assert.equal(row.status,"PARTIAL",row.failure);
      assert.equal(JSON.parse(row.draft).questions[0].stem[0].text,mode === "native" ? "native text" : "ocr text");
      assert.equal(existsSync(join(root,"native-called")),mode !== "legacy");
      assert.equal(existsSync(join(root,"ocr-called")),mode !== "native");
      assert.equal(db.prepare("SELECT count(*) AS c FROM PdfAsset").get().c,2);
    } finally {
      db.close();
      rmSync(root,{recursive:true,force:true});
    }
  });
}

test("PDF hybrid: explicit live OCR adapter is opt-in and runs inside the existing job deadline", async () => {
  const root = mkdtempSync(join(tmpdir(),"w3-pdf-ocr-adapter-"));
  const db = pdfStore(root);
  try {
    const bytes = Buffer.from("%PDF-live-ocr-fixture");
    writeFileSync(join(root,"source"),bytes);
    db.prepare('INSERT INTO "User"("id") VALUES (?)').run("owner");
    db.prepare("INSERT INTO PdfAsset VALUES (?,?,?,?,?,?)").run("source","owner","source","application/pdf","source",digest(bytes));
    db.prepare("INSERT INTO PdfJob(id,owner,source,status) VALUES (?,?,?,'QUEUED')").run("job","owner","source");
    const ocr = join(root,"ocr.cjs"), adapter = join(root,"ocr-adapter.py");
    writeFileSync(adapter,"# fixture adapter; process is intentionally never executed\n");
    writeFileSync(ocr,
      "require('node:fs').writeFileSync(" + JSON.stringify(join(root,"ocr-args.json")) + ",JSON.stringify(process.argv.slice(2)));\n" +
      resultScript("real ocr candidate",false));
    assert.equal(await runPdfJob(db,root,process.execPath,ocr,undefined,3000,undefined,adapter),true);
    const row = db.prepare("SELECT * FROM PdfJob WHERE id='job'").get();
    assert.equal(row.status,"PARTIAL",row.failure);
    assert.equal(JSON.parse(row.draft).questions[0].stem[0].text,"real ocr candidate");
    assert.deepEqual(JSON.parse((await import("node:fs")).readFileSync(join(root,"ocr-args.json"),"utf8")).slice(-2),
      ["--ocr-adapter",adapter]);
  } finally {
    db.close();
    rmSync(root,{recursive:true,force:true});
  }
});
