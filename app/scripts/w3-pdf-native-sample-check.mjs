/** Local isolated real PDF/Worker regression. Does not contact cloud or AI. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { digest } from '../src/lib/w2/intake-store.mjs';
import { pdfStore, runPdfJob } from '../src/lib/w3/pdf-product.mjs';

const [python, sourceSample, deviceSample] = process.argv.slice(2);
assert.ok(python && sourceSample && deviceSample, 'Supply absolute Python path and both authorized samples');
const root = mkdtempSync(join(tmpdir(), 'w3-native-real-'));
const db = pdfStore(root);
try {
  db.prepare('INSERT INTO "User"("id") VALUES (?)').run('owner');
  for (const [id,path] of [['source',sourceSample],['device',deviceSample]]) {
    const bytes = readFileSync(path);
    writeFileSync(join(root,id),bytes);
    db.prepare('INSERT INTO PdfAsset VALUES (?,?,?,?,?,?)').run(id,'owner',id,'application/pdf',id,digest(bytes));
    db.prepare("INSERT INTO PdfJob(id,owner,source,status) VALUES (?,?,?,'QUEUED')").run(id,'owner',id);
    assert.equal(await runPdfJob(db,root,python,resolve('scripts/w3-pdf-native-extractor.py')),true);
    const row = db.prepare('SELECT * FROM PdfJob WHERE id=?').get(id);
    assert.equal(row.status,'PARTIAL',row.failure);
    const questions = JSON.parse(row.draft).questions;
    assert.equal(questions.length,3);
    assert.ok(questions.every(q=>q.reviewStatus==='HUMAN_REVIEW_REQUIRED'));
    assert.ok(questions.every(q=>q.sourcePageNumbers.length>0 && q.sourceImageRefs.length>0));
    assert.ok(questions.flatMap(q=>q.stem).filter(b=>b.type==='math').length>=2);
    if (id==='source') {
      assert.ok(questions.every(q=>q.sourcePageNumbers.every(p=>p===2)));
      assert.ok(questions.every(q=>q.pdfAnswer===null));
      assert.match(JSON.stringify(questions[2].derivation),/证明/);
      assert.doesNotMatch(JSON.stringify(questions),/中文与标点|长文段落|答案汇总|备注/);
    } else {
      assert.ok(questions.every(q=>q.pdfAnswer));
      assert.match(questions[0].pdfAnswer,/顶点为/);
      assert.match(questions[1].pdfAnswer,/约去/);
      assert.match(questions[2].pdfAnswer,/155/);
      assert.ok(questions.every(q=>!JSON.stringify(q.stem).includes('答案：')));
    }
    console.log(JSON.stringify({fixture:id,sha256:digest(bytes),status:row.status,
      questions:questions.length,answers:questions.filter(q=>q.pdfAnswer).length,
      mathBlocks:questions.flatMap(q=>q.stem).filter(b=>b.type==='math').length}));
  }
  console.log('W3_NATIVE_REAL_PDF_PASS');
} finally {
  db.close();
  rmSync(root,{recursive:true,force:true});
}
