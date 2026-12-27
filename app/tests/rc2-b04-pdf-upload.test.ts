import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  PDF_SOURCE_MAX_BYTES,
  PDF_SOURCE_MAX_REQUEST_BYTES,
  pdfRoutes,
  pdfStore,
} from "../src/lib/w3/pdf-product.mjs";

type Handler = (req: Request) => Promise<Response>;
type Owned = (req: Request, userId: string) => Promise<Response>;
type UploadOptions = { name?: string; field?: string; type?: string; bytes?: Buffer };
const endpoint = "https://app.example/api/v1/";
const PDF_BYTES = Buffer.from("%PDF-1.7\n% RC2-B04 synthetic upload fixture\n");
const auth = (owner = "owner") => ({ authorization: "Bearer synthetic", "x-expected-user-id": owner });

async function openApp() {
  const root = mkdtempSync(join(tmpdir(), "rc2-b04-pdf-"));
  const db = pdfStore(root);
  try {
    // Synthetic account guard: the authenticated user is the expected user id
    // header, while pdfRoutes must still enforce that header and ownership.
    const guard = async (_invalid: unknown, owned: Owned) => (req: Request) =>
      owned(req, req.headers.get("x-expected-user-id") ?? "owner");
    const handler = await pdfRoutes(db, root, guard,
      async (req: Request) => new Uint8Array(await req.arrayBuffer())) as Handler;
    return { root, db, handler, close() { db.close(); rmSync(root, { recursive: true, force: true }); } };
  } catch (error) {
    db.close();
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

// DataOutputStream.writeBytes keeps only the low byte of each UTF-16 char. This
// reproduces the part bytes written by Capacitor's Android formData encoder.
function low8(text: string) {
  const bytes = Buffer.alloc(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
  return bytes;
}
function multipart({ name = "paper.pdf", field = "file", type = "application/pdf", bytes = PDF_BYTES }: UploadOptions = {}) {
  const boundary = "1234-uuid";
  const text = (value: string) => Buffer.from(value, "latin1");
  const body = Buffer.concat([
    text(`--${boundary}\r\n`),
    text(`Content-Disposition: form-data; name="${field}"; filename="`), low8(name), text('"\r\n'),
    text(`Content-Type: ${type}\r\n`),
    text("Content-Transfer-Encoding: binary\r\n\r\n"),
    bytes,
    text(`\r\n--${boundary}--\r\n`),
  ]);
  return { contentType: `multipart/form-data; boundary=${boundary}`, body };
}
function post(handler: Handler, path: string, body: BodyInit, contentType: string, key: string, owner = "owner") {
  return handler(new Request(endpoint + path, {
    method: "POST",
    headers: { ...auth(owner), "idempotency-key": key, "content-type": contentType },
    body,
  }));
}
function upload(handler: Handler, key: string, options: UploadOptions = {}, owner = "owner") {
  const { contentType, body } = multipart(options);
  return post(handler, "pdf-sources", body, contentType, key, owner);
}
function get(handler: Handler, path: string, owner = "owner") {
  return handler(new Request(endpoint + path, { headers: auth(owner) }));
}
function start(handler: Handler, sourceId: string, key: string) {
  return post(handler, "pdf-extractions", JSON.stringify({ sourceId }), "application/json", key);
}
async function errorCode(response: Response, status: number, code: string) {
  assert.equal(response.status, status, await response.clone().text());
  const body = await response.json() as { error: { code: string; requestId: string } };
  assert.equal(body.error.code, code);
  assert.equal(typeof body.error.requestId, "string");
}
function storedFiles(root: string) {
  return readdirSync(root).filter(name => !name.startsWith("pdf-candidate.sqlite"));
}
function assetCount(db: { prepare(sql: string): { get(): { n: number } } }) {
  return db.prepare("SELECT count(*) AS n FROM PdfAsset").get().n;
}

test("RC2-B04 accepts valid PDF bytes from the Android multipart encoder with pdf, octet-stream and empty MIME", async () => {
  const app = await openApp();
  try {
    const variants: Array<{ key: string; options: UploadOptions }> = [
      { key: "mime-pdf", options: {} },
      { key: "mime-octet", options: { type: "application/octet-stream" } },
      { key: "mime-empty", options: { type: "" } },
      { key: "mime-empty-cn", options: { type: "", name: "高三数学试卷.pdf" } },
      { key: "mime-pdf-cn", options: { type: "application/pdf", name: "高三数学试卷.pdf" } },
    ];
    const ids = new Set<string>();
    for (const { key, options } of variants) {
      const response = await upload(app.handler, key, options);
      assert.equal(response.status, 201, await response.clone().text());
      const { data } = await response.json() as
        { data: { sourceId: string; state: string; mediaType: string; byteSize: number } };
      assert.equal(data.state, "READY");
      assert.equal(data.mediaType, "application/pdf");
      assert.equal(data.byteSize, PDF_BYTES.length);
      ids.add(data.sourceId);
      assert.equal(app.db.prepare("SELECT mime FROM PdfAsset WHERE id=?").get(data.sourceId).mime,
        "application/pdf", "the stored asset must use the canonical PDF MIME");
      const asset = await get(app.handler, "pdf-assets/" + data.sourceId);
      assert.equal(asset.status, 200);
      assert.equal(asset.headers.get("content-type"), "application/pdf");
      assert.deepEqual(Buffer.from(await asset.arrayBuffer()), PDF_BYTES);
      const extraction = await start(app.handler, data.sourceId, "start-" + key);
      assert.equal(extraction.status, 202, await extraction.clone().text());
      const job = (await extraction.json() as
        { data: { sourceId: string; status: string; failure: unknown } }).data;
      assert.equal(job.sourceId, data.sourceId);
      assert.equal(job.status, "QUEUED");
      assert.equal(job.failure, null);
    }
    assert.equal(ids.size, variants.length);
    assert.equal(assetCount(app.db), variants.length);
    assert.equal(storedFiles(app.root).length, variants.length);
  } finally { app.close(); }
});

test("RC2-B04 still rejects declared non-PDF types even when the bytes carry a PDF signature", async () => {
  const app = await openApp();
  try {
    for (const type of ["text/plain", "image/png", "application/json"]) {
      const response = await upload(app.handler, "badtype-" + type.replace(/\W/g, "-"), { type });
      await errorCode(response, 415, "UNSUPPORTED_MEDIA_TYPE");
    }
    assert.equal(assetCount(app.db), 0);
    assert.equal(storedFiles(app.root).length, 0);
  } finally { app.close(); }
});

test("RC2-B04 requires the PDF signature for every accepted declared type", async () => {
  const app = await openApp();
  try {
    const cases: Array<{ key: string; options: UploadOptions }> = [
      { key: "magic-pdf", options: { type: "application/pdf", bytes: Buffer.from("not a pdf") } },
      { key: "magic-octet", options: { type: "application/octet-stream", bytes: Buffer.from("%PDFX-1.7 no signature") } },
      { key: "magic-empty", options: { type: "", bytes: Buffer.alloc(0) } },
      { key: "magic-short", options: { type: "", bytes: Buffer.from("%PDF") } },
    ];
    for (const { key, options } of cases) {
      await errorCode(await upload(app.handler, key, options), 400, "INVALID_REQUEST");
    }
    assert.equal(assetCount(app.db), 0);
    assert.equal(storedFiles(app.root).length, 0);
    assert.equal(app.db.prepare("SELECT count(*) AS n FROM PdfJob").get().n, 0);
  } finally { app.close(); }
});

test("RC2-B04 reports malformed multipart and missing file parts as INVALID_REQUEST, not a MIME refusal", async () => {
  const app = await openApp();
  try {
    const valid = multipart();
    await errorCode(await post(app.handler, "pdf-sources", valid.body, "multipart/form-data", "no-boundary"),
      400, "INVALID_REQUEST");
    await errorCode(await post(app.handler, "pdf-sources", valid.body.subarray(0, valid.body.length - 12),
      valid.contentType, "truncated"), 400, "INVALID_REQUEST");
    await errorCode(await upload(app.handler, "wrong-field", { field: "other" }), 400, "INVALID_REQUEST");
    const boundary = "plain-field";
    const stringField = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"\r\n\r\n%PDF-1.7\r\n--${boundary}--\r\n`, "latin1");
    await errorCode(await post(app.handler, "pdf-sources", stringField,
      `multipart/form-data; boundary=${boundary}`, "string-field"), 400, "INVALID_REQUEST");
    await errorCode(await post(app.handler, "pdf-sources", JSON.stringify({ file: "%PDF-1.7" }),
      "application/json", "json-body"), 400, "INVALID_REQUEST");
    // The Android encoder does not escape quotes in filenames; that breaks the
    // multipart framing itself, so it must not be reported as an unsupported MIME.
    await errorCode(await upload(app.handler, "quoted-filename", { name: 'a"b.pdf' }), 400, "INVALID_REQUEST");
    assert.equal(assetCount(app.db), 0);
    assert.equal(storedFiles(app.root).length, 0);
  } finally { app.close(); }
});

test("RC2-B04 accepts exactly 20 MiB of file bytes and rejects larger files or multipart requests", async () => {
  assert.equal(PDF_SOURCE_MAX_BYTES, 20 * 1024 * 1024);
  assert.equal(PDF_SOURCE_MAX_REQUEST_BYTES, PDF_SOURCE_MAX_BYTES + 32 * 1024);
  const app = await openApp();
  try {
    const exact = Buffer.alloc(PDF_SOURCE_MAX_BYTES, 0x20);
    exact.write("%PDF-1.7\n", 0, "ascii");
    const accepted = await upload(app.handler, "size-exact", { type: "application/octet-stream", bytes: exact });
    assert.equal(accepted.status, 201, await accepted.clone().text());
    const { data } = await accepted.json() as { data: { sourceId: string; byteSize: number } };
    assert.equal(data.byteSize, PDF_SOURCE_MAX_BYTES);
    const asset = await get(app.handler, "pdf-assets/" + data.sourceId);
    assert.equal(asset.status, 200);
    assert.equal((await asset.arrayBuffer()).byteLength, PDF_SOURCE_MAX_BYTES);

    const oneOver = Buffer.alloc(PDF_SOURCE_MAX_BYTES + 1, 0x20);
    oneOver.write("%PDF-1.7\n", 0, "ascii");
    await errorCode(await upload(app.handler, "size-one-over", { bytes: oneOver }), 413, "FILE_TOO_LARGE");

    const overRequest = Buffer.alloc(PDF_SOURCE_MAX_REQUEST_BYTES + 1, 0x20);
    overRequest.write("%PDF-1.7\n", 0, "ascii");
    await errorCode(await upload(app.handler, "size-request-over", { bytes: overRequest }),
      413, "FILE_TOO_LARGE");

    assert.equal(assetCount(app.db), 1);
    assert.equal(storedFiles(app.root).length, 1);
  } finally { app.close(); }
});

test("RC2-B04 keeps idempotent replay, conflict and owner isolation for Android MIME uploads", async () => {
  const app = await openApp();
  try {
    const first = await upload(app.handler, "same-key", { type: "application/octet-stream" });
    assert.equal(first.status, 201);
    const firstData = (await first.json() as { data: { sourceId: string } }).data;
    const replay = await upload(app.handler, "same-key", { type: "application/pdf" });
    assert.equal(replay.status, 201);
    assert.deepEqual((await replay.json() as { data: unknown }).data, firstData);

    const changedBytes = Buffer.from("%PDF-1.7\n% different valid upload\n");
    await errorCode(await upload(app.handler, "same-key", { bytes: changedBytes, type: "" }),
      409, "IDEMPOTENCY_CONFLICT");
    assert.equal(assetCount(app.db), 1);
    assert.equal(storedFiles(app.root).length, 1);

    const second = await upload(app.handler, "other-key", { type: "", bytes: changedBytes });
    assert.equal(second.status, 201);
    const secondData = (await second.json() as { data: { sourceId: string } }).data;
    assert.notEqual(secondData.sourceId, firstData.sourceId);
    assert.equal(assetCount(app.db), 2);

    await errorCode(await get(app.handler, "pdf-assets/" + firstData.sourceId, "other"),
      404, "RESOURCE_NOT_FOUND");
    const other = await upload(app.handler, "same-key", { name: "other.pdf" }, "other");
    assert.equal(other.status, 201);
    const otherData = (await other.json() as { data: { sourceId: string } }).data;
    assert.notEqual(otherData.sourceId, firstData.sourceId);
    assert.equal(app.db.prepare("SELECT owner FROM PdfAsset WHERE id=?").get(otherData.sourceId).owner, "other");
    const original = await get(app.handler, "pdf-assets/" + firstData.sourceId);
    assert.equal(original.status, 200);
    assert.deepEqual(Buffer.from(await original.arrayBuffer()), PDF_BYTES);

    const valid = multipart();
    const unowned = await app.handler(new Request(endpoint + "pdf-sources", {
      method: "POST",
      headers: { authorization: "Bearer synthetic", "idempotency-key": "unowned", "content-type": valid.contentType },
      body: valid.body,
    }));
    await errorCode(unowned, 401, "SESSION_INVALID");
    assert.equal(assetCount(app.db), 3);
  } finally { app.close(); }
});
