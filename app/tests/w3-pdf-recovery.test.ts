import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pdfRoutes, pdfStore, runPdfJob } from "../src/lib/w3/pdf-product.mjs";

type Owned = (req: Request, userId: string) => Promise<Response>;
const endpoint = "https://app.example/api/v1/";
function client(db: ReturnType<typeof pdfStore>, root: string, owner: string) {
  const guard = async (_invalid: unknown, owned: Owned) => (req: Request) => owned(req, owner);
  const route = pdfRoutes(db, root, guard, async (req: Request) => new Uint8Array(await req.arrayBuffer()));
  return async (path: string, method = "GET", body?: unknown, key?: string) => {
    const headers: Record<string,string> = { authorization: "Bearer synthetic", "x-expected-user-id": owner };
    if (key) headers["idempotency-key"] = key;
    if (body !== undefined && !(body instanceof FormData)) headers["content-type"] = "application/json";
    return (await route)(new Request(endpoint + path, { method, headers,
      body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body) }));
  };
}
function uploadForm(text = "%PDF-1.4 synthetic fixture") {
  const form = new FormData();
  form.set("file", new Blob([text], {type:"application/pdf"}), "sample.pdf");
  return form;
}
async function read(response: Response, status: number) {
  assert.equal(response.status, status, await response.clone().text());
  return (await response.json()).data;
}

test("PDF upload rollback removes the object and replay cannot report missing bytes as READY", async () => {
  const root = mkdtempSync(join(tmpdir(), "w3-pdf-upload-"));
  const db = pdfStore(root);
  try {
    const owner = client(db, root, "owner");
    // Inject a failure after the object and row exist, before the idempotency record commits.
    db.exec("CREATE TRIGGER injected_fault BEFORE INSERT ON PdfOperation BEGIN SELECT RAISE(ABORT,'injected'); END");
    await assert.rejects(owner("pdf-sources", "POST", uploadForm(), "upload"), /injected/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM PdfAsset").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM PdfOperation").get().n, 0);
    assert.ok(readdirSync(root).every(name => name.startsWith("pdf-candidate.sqlite")),
      "rollback must not leave an untracked object");
    db.exec("DROP TRIGGER injected_fault");
    const saved = await read(await owner("pdf-sources", "POST", uploadForm(), "upload"), 201);
    assert.deepEqual(await read(await owner("pdf-sources", "POST", uploadForm(), "upload"), 201), saved);
    assert.equal((await owner("pdf-sources", "POST", uploadForm("%PDF-1.4 changed"), "upload")).status, 409);
    assert.equal((await client(db, root, "other")("pdf-assets/" + saved.sourceId)).status, 404);
    rmSync(join(root, saved.sourceId));
    assert.equal((await owner("pdf-sources", "POST", uploadForm(), "upload")).status, 503);
    assert.equal(db.prepare("SELECT count(*) AS n FROM PdfAsset").get().n, 1);
  } finally { db.close(); rmSync(root, { recursive:true, force:true }); }
});

test("PDF failed Worker removes uncommitted output; retry and correction preserve evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "w3-pdf-worker-recovery-"));
  const db = pdfStore(root);
  try {
    const owner = client(db, root, "owner");
    const other = client(db, root, "other");
    const {sourceId} = await read(await owner("pdf-sources", "POST", uploadForm(), "upload"), 201);
    const {jobId} = await read(await owner("pdf-extractions", "POST", {sourceId}, "create"), 202);
    const bad = join(root, "bad.cjs");
    writeFileSync(bad, "const f=require('node:fs');f.mkdirSync(process.argv[3],{recursive:true});f.writeFileSync(process.argv[3]+'/partial.png','incomplete');process.exit(1)");
    const before = readdirSync(root).filter(name => !name.startsWith("pdf-candidate.sqlite")).sort();
    assert.equal(await runPdfJob(db, root, process.execPath, bad, undefined), true);
    assert.equal((await read(await owner("pdf-extractions/"+jobId), 200)).status, "FAILED");
    assert.deepEqual(readdirSync(root).filter(name => !name.startsWith("pdf-candidate.sqlite")).sort(), before,
      "failed extraction output must be removed");
    const retry = await read(await owner("pdf-extractions/"+jobId+"/retry", "POST", {}, "retry"), 202);
    assert.deepEqual(await read(await owner("pdf-extractions/"+jobId+"/retry", "POST", {}, "retry"), 202), retry);
    assert.notEqual(retry.jobId, jobId);
    const extractor = join(root,"good.cjs");
    writeFileSync(extractor, [
      "const f=require('node:fs');const out=process.argv[3];f.mkdirSync(out,{recursive:true});",
      "f.writeFileSync(out+'/page.png',Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==','base64'));",
      "const block={page:1,box:[0,0,1,1],text:'original'};",
      "f.writeFileSync(out+'/result.json',JSON.stringify({layout:{questions:[{pages:[1],formulaRegions:[],imageCandidates:[],blocks:[block],sourceSolution:null,units:[],figureStatus:'MISSING_CANDIDATE'}]},pages:[{render:'page.png'}]}));"
    ].join("\n"));
    assert.equal(await runPdfJob(db, root, process.execPath, extractor, undefined), true);
    const path = "pdf-extractions/"+retry.jobId;
    const draft = await read(await owner(path+"/draft"), 200);
    const q = draft.preview.candidate.questions[0];
    assert.ok(draft.issues.some((issue: {code:string}) => issue.code === "REQUIRED_IMAGE_MISSING"));
    const confirm = {revision:1, selectedQuestionIds:[q.questionId], acceptPartial:true};
    assert.equal((await owner(path+"/confirm", "POST", confirm, "no-figure")).status, 422);
    const image = q.sourceImageRefs[0].attachmentId;
    const edit = {revision:1, edits:[{questionId:q.questionId, unitId:null, replacementImageIds:[image],
      stem:[{type:"text",text:"corrected"}], manualAnswer:"verified"}]};
    assert.equal((await other(path+"/draft", "PATCH", edit, "edit")).status, 404);
    const patched = await read(await owner(path+"/draft", "PATCH", edit, "edit"), 200);
    assert.deepEqual(await read(await owner(path+"/draft", "PATCH", edit, "edit"), 200), patched);
    assert.equal((await owner(path+"/draft", "PATCH", edit, "stale")).status, 409);
    const object = db.prepare("SELECT object FROM PdfAsset WHERE id=?").get(image).object;
    const bytes = await (await owner("pdf-assets/"+image)).arrayBuffer();
    writeFileSync(join(root,object), "corrupted");
    assert.equal((await owner(path+"/confirm", "POST", {...confirm,revision:2}, "confirm")).status, 503);
    assert.equal(db.prepare("SELECT count(*) AS n FROM PdfSet").get().n, 0);
    writeFileSync(join(root,object), Buffer.from(bytes));
    const saved = await read(await owner(path+"/confirm", "POST", {...confirm,revision:2}, "confirm"), 201);
    assert.deepEqual(await read(await owner(path+"/confirm", "POST", {...confirm,revision:2}, "confirm"), 201), saved);
    const detail = await read(await owner("pdf-sets/"+saved.questionSetId), 200);
    assert.equal(detail.questions[0].stem[0].text, "corrected");
    assert.equal(detail.answers[0].manualAnswer, "verified");
    assert.equal((await other("pdf-sets/"+saved.questionSetId)).status, 404);

    // A worker that loses its lease to cancellation may finish successfully,
    // but must neither publish nor retain its uncommitted output directory.
    const canceled = await read(await owner("pdf-extractions", "POST", {sourceId}, "new-job"), 202);
    const assetCount = db.prepare("SELECT count(*) AS n FROM PdfAsset").get().n;
    const filesBefore = readdirSync(root).filter(name => !name.startsWith("pdf-candidate.sqlite")).sort();
    const running = runPdfJob(db, root, process.execPath, extractor, undefined);
    await read(await owner("pdf-extractions/"+canceled.jobId+"/cancel", "POST", {}, "cancel"), 200);
    assert.equal(await running, true);
    assert.equal((await read(await owner("pdf-extractions/"+canceled.jobId), 200)).status, "CANCELED");
    assert.equal(db.prepare("SELECT count(*) AS n FROM PdfAsset").get().n, assetCount);
    assert.deepEqual(readdirSync(root).filter(name => !name.startsWith("pdf-candidate.sqlite")).sort(), filesBefore);
  } finally { db.close(); rmSync(root, { recursive:true,force:true }); }
});
