import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { digest } from "../src/lib/w2/intake-store.mjs";
import { pdfRoutes, pdfStore, runPdfJob } from "../src/lib/w3/pdf-product.mjs";

type Handler = (req: Request) => Promise<Response>;
type Owned = (req: Request, userId: string) => Promise<Response>;
type DataResponse<T> = { data: T };
type UploadData = { sourceId: string };
type StartData = { jobId: string; status: string };
type JobStatusData = { jobId: string; status: string; detectedQuestionCount: number };
type Question = {
  questionId: string;
  sourcePageNumbers: number[];
  stem: { text: string }[];
  derivation: { text: string }[];
};
type DraftData = {
  preview: { revision: number; candidate: { questions: Question[] } };
  answers: { pdfAnswer: string }[];
  issues: { code: string }[];
};
type ConfirmData = { questionSetId: string };
type SetData = { questions: Question[]; answers: { pdfAnswer: string }[] };
const endpoint = "https://app.example/api/v1/";
const owner = "owner";
const auth = { authorization: "Bearer synthetic", "x-expected-user-id": owner };
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const expectedAnswer = "合成 T07 公网验收：故意填写错误文本，等待人工判为 INCORRECT。";
const expectedExplanation = "合成 T07 公网验收第一轮：人工核对后判错。";
const expectedStem = [
  "如图，在直角三角形 ABC 中，∠C=90°，AC=3，BC=4，求斜边 AB 的长。",
  "A. 3", "B. 4", "C. 5", "D. 7",
  "[原题插图：66c1afa6-0c65-447a-8102-926de3fe3fe9]",
].join("\n");

async function openApp() {
  const root = mkdtempSync(join(tmpdir(), "rc2-t02-review-"));
  const db = pdfStore(root);
  const guard = async (_invalid: unknown, owned: Owned) => (req: Request) =>
    owned(req, req.headers.get("x-expected-user-id") ?? owner);
  const handler = await pdfRoutes(db, root, guard,
    async (req: Request) => new Uint8Array(await req.arrayBuffer())) as Handler;
  return { root, db, handler, close() { db.close(); rmSync(root, { recursive: true, force: true }); } };
}

async function upload(handler: Handler, bytes: Buffer, key: string, name: string) {
  const form = new FormData();
  form.append("file", new File([new Uint8Array(bytes)], name, { type: "application/pdf" }));
  return handler(new Request(endpoint + "pdf-sources", {
    method: "POST", headers: { ...auth, "idempotency-key": key }, body: form,
  }));
}

async function jsonPost(handler: Handler, path: string, body: unknown, key: string) {
  return handler(new Request(endpoint + path, {
    method: "POST",
    headers: { ...auth, "idempotency-key": key, "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
}

async function get(handler: Handler, path: string) {
  return handler(new Request(endpoint + path, { headers: auth }));
}

async function expectOk<T>(response: Response, status: number) {
  assert.equal(response.status, status, await response.clone().text());
  return response.json() as Promise<DataResponse<T>>;
}

function fakeNative(root: string, fixtureName: string) {
  const source = fixture(fixtureName);
  const path = join(root, "native.cjs");
  writeFileSync(path, [
    "const fs=require('node:fs'),path=require('node:path');",
    `const source=${JSON.stringify(source)};`,
    "const out=process.argv[3];",
    "if(process.argv[4]!=='--strict-native') process.exit(2);",
    "const fixture=JSON.parse(fs.readFileSync(source,'utf8'));",
    "fs.mkdirSync(out,{recursive:true});",
    "for(const page of fixture.pages) fs.writeFileSync(path.join(out,page.render),Buffer.from([137,80,78,71]));",
    "fs.writeFileSync(path.join(out,'result.json'),JSON.stringify(fixture));",
  ].join("\n"));
  return path;
}

for (const mode of ["follow", "at-end"] as const) {
  test(`RC2-T02 re-uploads and extracts the real B05 review sheet (${mode})`, async () => {
    const app = await openApp();
    try {
      const bytes = readFileSync(fixture(`review-sheet-${mode}.pdf`));
      const first = await expectOk<UploadData>(await upload(app.handler, bytes, `upload-${mode}-1`, "sheet.pdf"), 201);
      const sourceId = first.data.sourceId as string;
      const firstJob = await expectOk<StartData>(await jsonPost(app.handler, "pdf-extractions",
        { sourceId }, `start-${mode}-1`), 202);
      assert.equal(firstJob.data.status, "QUEUED");
      const jobId = firstJob.data.jobId as string;

      const ocr = join(app.root, "ocr.cjs");
      writeFileSync(ocr, `require('node:fs').writeFileSync(${JSON.stringify(join(app.root, "ocr-called"))},'1');process.exit(1);`);
      const native = fakeNative(app.root, `review-sheet-${mode}.native.json`);
      assert.equal(await runPdfJob(app.db, app.root, process.execPath, ocr, undefined, 5000, native), true);
      assert.equal(existsSync(join(app.root, "ocr-called")), false);

      const status = await expectOk<JobStatusData>(await get(app.handler, `pdf-extractions/${jobId}`), 200);
      assert.equal(status.data.status, "PARTIAL");
      assert.equal(status.data.detectedQuestionCount, 1);
      const draft = (await expectOk<DraftData>(await get(app.handler, `pdf-extractions/${jobId}/draft`), 200)).data;
      assert.equal(draft.preview.revision, 1);
      const question = draft.preview.candidate.questions[0];
      const questionId = question.questionId as string;
      assert.equal(question.sourcePageNumbers.join(","), mode === "follow" ? "1" : "1,2");
      assert.equal(question.stem.map((block) => block.text).join("\n"), expectedStem);
      assert.equal(question.derivation.some((block) => block.text === "解析：" + expectedExplanation), true);
      assert.equal(draft.answers[0].pdfAnswer, expectedAnswer);
      assert.equal(draft.issues.some((issue) => issue.code === "REQUIRED_IMAGE_MISSING"), true);
      assert.equal(draft.issues.some((issue) => issue.code === "FORMULA_REVIEW"), true);

      // The original figure is only referenced, not embedded in the exported
      // sheet. Supplying a verified replacement image is the existing way to
      // make this partial candidate confirmable without inventing a new API.
      const imageId = "replacement-image";
      const imageObject = "replacement.png";
      const imageBytes = Buffer.from([137, 80, 78, 71]);
      writeFileSync(join(app.root, imageObject), imageBytes);
      app.db.prepare("INSERT INTO PdfAsset VALUES (?,?,?,?,?,?)")
        .run(imageId, owner, sourceId, "image/png", imageObject, digest(imageBytes));
      const patched = await app.handler(new Request(endpoint + `pdf-extractions/${jobId}/draft`, {
        method: "PATCH",
        headers: { ...auth, "idempotency-key": `replace-figure-${mode}`, "content-type": "application/json" },
        body: JSON.stringify({ revision: 1, edits: [{ questionId, replacementImageIds: [imageId] }] }),
      }));
      const patchData = (await expectOk<DraftData>(patched, 200)).data;
      assert.equal(patchData.preview.revision, 2);
      assert.equal(patchData.issues.some((issue) => issue.code === "REQUIRED_IMAGE_MISSING"), false);

      const confirmed = await expectOk<ConfirmData>(await jsonPost(app.handler, `pdf-extractions/${jobId}/confirm`,
        { revision: 2, selectedQuestionIds: [questionId], acceptPartial: true }, `confirm-${mode}`), 201);
      const set = (await expectOk<SetData>(await get(app.handler, `pdf-sets/${confirmed.data.questionSetId}`), 200)).data;
      assert.equal(set.questions.length, 1);
      assert.equal(set.questions[0].questionId, questionId);
      assert.equal(set.questions[0].stem.map((block) => block.text).join("\n"), expectedStem);
      assert.equal(set.questions[0].derivation.some((block) => block.text === "解析：" + expectedExplanation), true);
      assert.equal(set.answers[0].pdfAnswer, expectedAnswer);
      assert.equal(app.db.prepare("SELECT status FROM PdfJob WHERE id=?").get(jobId).status, "SAVED");

      // Re-uploading the same exported sheet is a new source (new idempotency
      // key) and must be extractable again; it reuses no stale job state.
      const second = await expectOk<UploadData>(await upload(app.handler, bytes, `upload-${mode}-2`, "sheet-reupload.pdf"), 201);
      assert.notEqual(second.data.sourceId, sourceId);
      const secondJob = await expectOk<StartData>(await jsonPost(app.handler, "pdf-extractions",
        { sourceId: second.data.sourceId }, `start-${mode}-2`), 202);
      assert.equal(await runPdfJob(app.db, app.root, process.execPath, ocr, undefined, 5000, native), true);
      const secondStatus = await expectOk<JobStatusData>(await get(app.handler, `pdf-extractions/${secondJob.data.jobId}`), 200);
      assert.equal(secondStatus.data.status, "PARTIAL");
      assert.notEqual(secondStatus.data.jobId, jobId);
      assert.equal(app.db.prepare("SELECT count(*) AS n FROM PdfAsset WHERE owner=? AND mime='application/pdf'").get(owner).n, 2);
    } finally {
      app.close();
    }
  });
}
