import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { routes } from "../src/lib/w2/intake-service.mjs";
import { open } from "../src/lib/w2/intake-store.mjs";

async function fixture(t: TestContext) {
  const db = open(":memory:");
  const root = mkdtempSync(join(tmpdir(), "w2-replay-"));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (const dir of readdirSync("prisma/migrations", { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()) {
    db.exec(readFileSync(join("prisma/migrations", dir, "migration.sql"), "utf8"));
  }
  db.exec("INSERT INTO User(id,name) VALUES ('a','A'),('b','B')");
  const uploadKey = randomUUID(), batchKey = randomUUID();
  const serve = (user: string) => routes(db, root, (_: unknown, owned: (req: Request, user: string) => Promise<Response>) =>
    (req: Request) => owned(req, user));
  async function send(user: string, path: string, key: string, body: FormData | string, status: number, code?: string) {
    const headers = new Headers({ "Idempotency-Key": key });
    if (typeof body === "string") headers.set("Content-Type", "application/json");
    const res = await serve(user)(new Request("https://localhost/api/v1/" + path, { method: "POST", headers, body }));
    assert.equal(res.status, status);
    const result = await res.json();
    if (code) assert.equal(result.error.code, code);
    return result.data;
  }
  function upload(user: string, status: number, code?: string, extra = "") {
    const form = new FormData();
    form.append("file", new Blob([Buffer.from("89504e470d0a1a0a" + extra, "hex")], { type: "image/png" }), "test.png");
    return send(user, "attachments", uploadKey, form, status, code);
  }
  const batch = (user: string, id: string, status: number, code?: string) =>
    send(user, "intake-batches", batchKey, JSON.stringify({ attachmentIds: [id] }), status, code);
  const { attachmentId } = await upload("a", 201);
  const { jobId } = await batch("a", attachmentId, 202);
  const snapshot = () => ({
    changes: db.prepare("SELECT total_changes() AS n").get().n,
    objects: readdirSync(root).sort(),
  });
  return { db, upload, batch, attachmentId, jobId, snapshot };
}

test("valid replays return original IDs without writes", async t => {
  const f = await fixture(t);
  const before = f.snapshot();
  assert.equal((await f.upload("a", 200)).attachmentId, f.attachmentId);
  assert.equal((await f.batch("a", f.attachmentId, 200)).jobId, f.jobId);
  assert.deepEqual(f.snapshot(), before);
});

test("discarded batch replay is not found without writes", async t => {
  const f = await fixture(t);
  f.db.exec("UPDATE IntakeBatch SET discardedAt=CURRENT_TIMESTAMP");
  const before = f.snapshot();
  await f.batch("a", f.attachmentId, 404, "JOB_NOT_FOUND");
  assert.deepEqual(f.snapshot(), before);
});

test("non-READY attachment replay is not found without writes", async t => {
  const f = await fixture(t);
  f.db.exec("UPDATE Attachment SET state='STAGING'");
  const before = f.snapshot();
  await f.upload("a", 404, "ATTACHMENT_NOT_FOUND");
  assert.deepEqual(f.snapshot(), before);
});

test("missing job replay never recreates the job", async t => {
  const f = await fixture(t);
  f.db.exec("DELETE FROM IntakeJob");
  const before = f.snapshot();
  await f.batch("a", f.attachmentId, 404, "JOB_NOT_FOUND");
  assert.deepEqual(f.snapshot(), before);
});

test("different payload conflicts even after invalidation", async t => {
  const f = await fixture(t);
  f.db.exec("UPDATE Attachment SET state='STAGING'; UPDATE IntakeBatch SET discardedAt=CURRENT_TIMESTAMP");
  const before = f.snapshot();
  await f.upload("a", 409, "IDEMPOTENCY_CONFLICT", "ff");
  await f.batch("a", randomUUID(), 409, "IDEMPOTENCY_CONFLICT");
  assert.deepEqual(f.snapshot(), before);
});

test("same keys are scoped to User.id", async t => {
  const f = await fixture(t);
  await f.batch("b", f.attachmentId, 404, "ATTACHMENT_NOT_FOUND");
  const b = await f.upload("b", 201);
  assert.notEqual(b.attachmentId, f.attachmentId);
  const job = await f.batch("b", b.attachmentId, 202);
  assert.notEqual(job.jobId, f.jobId);
  assert.equal((await f.batch("b", b.attachmentId, 200)).jobId, job.jobId);
  assert.equal((await f.batch("a", f.attachmentId, 200)).jobId, f.jobId);
});
