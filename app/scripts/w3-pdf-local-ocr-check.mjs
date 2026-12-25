/** Real local PDF/Worker regression; uses only generated synthetic material. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { digest } from '../src/lib/w2/intake-store.mjs';
import { pdfRoutes, pdfStore, runPdfJob } from '../src/lib/w3/pdf-product.mjs';

const python = process.argv[2];
assert.ok(python, 'Supply the Python executable with PyMuPDF and Pillow installed');
const root = mkdtempSync(join(tmpdir(), 'w3-local-ocr-real-'));
const language = process.env.W3_OCR_LANG ?? 'eng';
const previousLanguage = process.env.W3_OCR_LANG;
const chinese = process.env.W3_OCR_CHECK_ZH === '1';
const db = pdfStore(root);
const native = resolve('scripts/w3-pdf-native-extractor.py');
const adapter = resolve('scripts/w3-pdf-tesseract-adapter.py');
const local = resolve('scripts/w3-pdf-local-ocr-extractor.py');
// This intentionally cannot execute successfully: local OCR must not rely on
// the deployment-only external extractor for ordinary uploads.
const external = join(root, 'unavailable-external.py');

const fixtureSource = String.raw`
import fitz, os, sys
from pathlib import Path
root = Path(sys.argv[1])
chinese = sys.argv[2] == "zh"
def page(doc, number):
    p = doc.new_page(width=595, height=842)
    if chinese:
        font = os.environ.get("W3_OCR_CHECK_ZH_FONT")
        name = "china-s"
        if font:
            name = "zhfont"
            p.insert_font(fontname=name, fontfile=font)
        p.insert_text((55, 70), f"第 {number} 题 求未知数的值。", fontname=name, fontsize=24)
        p.insert_text((55, 120), f"x + {number} = 7", fontsize=24)
        p.insert_text((55, 170), f"答案：{7-number}", fontname=name, fontsize=24)
    else:
        p.insert_text((55, 70), f"{number}. Calculate the value of x?", fontsize=24)
        p.insert_text((55, 120), f"x + {number} = 7", fontsize=24)
        p.insert_text((55, 170), f"Answer: {7-number}", fontsize=24)
    return p
def scan(doc, number):
    with fitz.open() as source:
        p = page(source, number)
        pix = p.get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False)
        target = doc.new_page(width=595, height=842)
        target.insert_image(target.rect, pixmap=pix)
for mode in ("native", "scan", "mixed", "unreadable"):
    with fitz.open() as doc:
        if mode in ("native", "mixed"): page(doc, 1)
        if mode in ("scan", "mixed"): scan(doc, 2)
        if mode == "unreadable": doc.new_page()
        doc.subset_fonts()
        doc.save(root / (mode + ".pdf"), garbage=4, deflate=True)
`;

try {
  process.env.W3_OCR_LANG = language;
  execFileSync(python, ['-c', fixtureSource, root, chinese ? 'zh' : 'en']);
  const makeRoute = (owner) => pdfRoutes(db, root,
    (_invalid, owned) => req => owned(req, owner),
    async req => new Uint8Array(await req.arrayBuffer()));
  const route = makeRoute('owner');
  const otherRoute = makeRoute('other');
  const request = (handler, owner, path, method = 'GET', body, key) => {
    const headers = { authorization: 'Bearer synthetic', 'x-expected-user-id': owner };
    if (key) headers['idempotency-key'] = key;
    if (body && !(body instanceof FormData)) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(body);
    }
    return handler(new Request('https://test.invalid/api/v1/' + path, {method, headers, body}));
  };
  const own = (...args) => request(route, 'owner', ...args);
  const run = () => runPdfJob(db, root, python, external, undefined, 120000, native, adapter, local);
  const data = async (res, status) => {
    assert.equal(res.status, status, await res.clone().text());
    return (await res.json()).data;
  };
  async function upload(mode) {
    const bytes = readFileSync(join(root, mode + '.pdf'));
    const form = new FormData();
    form.set('file', new Blob([bytes], {type:'application/pdf'}), mode + '.pdf');
    const {sourceId} = await data(await own('pdf-sources', 'POST', form, 'upload-' + mode), 201);
    return await data(await own('pdf-extractions', 'POST', {sourceId}, 'extract-' + mode), 202);
  }
  for (const mode of ['native','scan','mixed']) {
    const {jobId} = await upload(mode);
    assert.equal(await run(), true);
    const status = await data(await own('pdf-extractions/' + jobId), 200);
    assert.equal(status.status, 'PARTIAL', JSON.stringify(status.failure));
    const draft = await data(await own('pdf-extractions/' + jobId + '/draft'), 200);
    const questions = draft.preview.candidate.questions;
    const count = mode === 'mixed' ? 2 : 1;
    assert.equal(questions.length, count);
    assert.ok(questions.every(q => q.reviewStatus === 'HUMAN_REVIEW_REQUIRED'));
    assert.deepEqual(draft.answers.map(answer=>answer.pdfAnswer), mode === 'mixed' ? ['6','5'] : [mode === 'native' ? '6' : '5']);
    assert.deepEqual(questions.flatMap(q=>q.sourcePageNumbers), mode === 'mixed' ? [1,2] : [1]);
    assert.ok(questions.every(q=>q.sourceImageRefs.length && q.stem.length));
    if (chinese) assert.ok(questions.every(q=>JSON.stringify(q.stem).includes('未知数')));
    assert.equal((await request(otherRoute,'other','pdf-extractions/' + jobId + '/draft')).status,404);
    for (const question of questions) {
      assert.doesNotMatch(JSON.stringify(question.stem), /Answer:|答案[：:]/);
      for (const {attachmentId} of question.sourceImageRefs) {
        const image = await own('pdf-assets/' + attachmentId);
        assert.equal(image.status,200);
        const bytes = Buffer.from(await image.arrayBuffer());
        assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
        assert.equal(digest(bytes),db.prepare('SELECT hash FROM PdfAsset WHERE id=?').get(attachmentId).hash);
        assert.equal((await request(otherRoute,'other','pdf-assets/' + attachmentId)).status,404);
      }
    }
    assert.equal(db.prepare('SELECT count(*) AS c FROM PdfSet WHERE job=?').get(jobId).c,0);
    const revision = draft.preview.revision;
    const q = questions[0];
    const edited = await data(await own('pdf-extractions/' + jobId + '/draft','PATCH',
      {revision,edits:[{questionId:q.questionId,manualAnswer:'reviewed'}]},'edit-'+mode),200);
    const body = {revision:edited.preview.revision,acceptPartial:true,selectedQuestionIds:questions.map(q=>q.questionId)};
    const saved = await data(await own('pdf-extractions/' + jobId + '/confirm','POST',body,'save-'+mode),201);
    assert.deepEqual(await data(await own('pdf-extractions/' + jobId + '/confirm','POST',body,'save-'+mode),201),saved);
    assert.equal(db.prepare('SELECT count(*) AS c FROM PdfSet WHERE job=?').get(jobId).c,1);
    console.log(JSON.stringify({mode,questions:count,manualSave:true,ownerIsolation:true,sourceEvidence:true}));
  }
  const unreadable = await upload('unreadable');
  assert.equal(await run(), true);
  assert.equal((await data(await own('pdf-extractions/' + unreadable.jobId),200)).status,'FAILED');
  // Tesseract can otherwise silently load only a subset of requested languages.
  // A missing configured language must fail, never yield a partial-language result.
  const bytes = readFileSync(join(root,'scan.pdf'));
  const form = new FormData();
  form.set('file',new Blob([bytes],{type:'application/pdf'}),'retry.pdf');
  const {sourceId} = await data(await own('pdf-sources','POST',form,'upload-retry'),201);
  const first = await data(await own('pdf-extractions','POST',{sourceId},'extract-retry'),202);
  process.env.W3_OCR_LANG = language + '+w3_nonexistent_language';
  assert.equal(await run(), true);
  assert.equal((await data(await own('pdf-extractions/' + first.jobId),200)).status,'FAILED');
  assert.equal(db.prepare('SELECT count(*) AS c FROM PdfAsset WHERE source=?').get(sourceId).c,1);
  process.env.W3_OCR_LANG = language;
  const retry = await data(await own('pdf-extractions/' + first.jobId + '/retry','POST',{},'retry'),202);
  assert.equal(await run(),true);
  assert.equal((await data(await own('pdf-extractions/' + retry.jobId),200)).status,'PARTIAL');
  console.log('W3_REAL_LOCAL_OCR_PASS native/scan/mixed/unreadable/missing-language/retry');
} finally {
  if (previousLanguage === undefined) delete process.env.W3_OCR_LANG;
  else process.env.W3_OCR_LANG = previousLanguage;
  db.close();
  rmSync(root,{recursive:true,force:true});
}
