import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { digest, open, runOne } from "../src/lib/w2/intake-store.mjs";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "w2-lease-"));
  const file = join(root, "jobs.sqlite");
  const db = open(file);
  const peer = open(file);
  t.after(() => {
    peer.close();
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const migrations = "prisma/migrations";
  for (const name of readdirSync(migrations, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()) {
    db.exec(readFileSync(join(migrations, name, "migration.sql"), "utf8"));
  }
  const bytes = Buffer.from("89504e470d0a1a0a", "hex");
  writeFileSync(join(root, "page"), bytes);
  db.exec("INSERT INTO User(id,name) VALUES ('u','test')");
  db.prepare(`INSERT INTO Attachment(id,userId,storageKey,mimeType,byteSize,sha256,state,updatedAt)
    VALUES ('a','u','page','image/png',8,?,'READY',CURRENT_TIMESTAMP)`).run(digest(bytes));
  function add(id: number) {
    const key = String(id);
    db.prepare("INSERT INTO IntakeBatch(id,userId,updatedAt) VALUES (?,'u',CURRENT_TIMESTAMP)").run(key);
    db.prepare("INSERT INTO BatchAttachmentV2(userId,batchId,attachmentId,role,position) VALUES ('u',?,'a','ORIGINAL',0)").run(key);
    db.prepare("INSERT INTO IntakeJob(id,batchId,createdAt,updatedAt) VALUES (?,?,?,CURRENT_TIMESTAMP)").run(key,key,key);
  }
  add(1);
  const row = (id = 1) => db.prepare("SELECT * FROM IntakeJob WHERE id=?").get(String(id));
  return { root, file, db, peer, add, row };
}

test("two workers cannot claim the same live lease", async t => {
  const { db, peer, root, row } = fixture(t);
  const first = runOne(db, root);
  assert.equal(row().status, "RUNNING");
  assert.equal(await runOne(peer, root), false);
  await first;
  assert.equal(row().status, "READY");
  assert.equal(row().attempts, 1);
  assert.equal(row().leaseToken, null);
});

test("expired lease takeover fences the stale worker and preserves the winner", async t => {
  const { db, peer, root, row } = fixture(t);
  // runOne claims synchronously before yielding to the first file stream read.
  const stale = runOne(db, root);
  const token = row().leaseToken;
  peer.exec("UPDATE IntakeJob SET leaseUntil='2000-01-01T00:00:00.000Z'");
  const winner = runOne(peer, root);
  assert.notEqual(row().leaseToken, token);
  assert.equal(row().attempts, 2);
  await Promise.all([stale, winner]);
  assert.equal(row().status, "READY");
  assert.equal(row().stateVersion, 5);
  assert.equal(JSON.parse(row().resultJson).verifiedPages, 1);
  assert.equal(row().leaseToken, null);
});

test("expiry alone prevents publication before any takeover", async t => {
  const { db, peer, root, row } = fixture(t);
  const active = runOne(db, root);
  peer.exec("UPDATE IntakeJob SET leaseUntil='2000-01-01T00:00:00.000Z'");
  const expired = row();
  await active;
  assert.deepEqual(row(), expired);
  assert.equal(row().status, "RUNNING");
  assert.equal(row().attempts, 1);
  assert.equal(row().resultJson, null);
});

test("expired final attempt fails without another claim", async t => {
  const { db, root, row } = fixture(t);
  db.exec("UPDATE IntakeJob SET status='RUNNING',attempts=maxAttempts,leaseToken='old',leaseUntil='2000-01-01T00:00:00.000Z'");
  assert.equal(await runOne(db, root), false);
  assert.equal(row().status, "FAILED");
  assert.equal(row().errorCode, "WORKER_INTERRUPTED");
  assert.equal(row().attempts, row().maxAttempts);
  assert.equal(row().leaseToken, null);
});

test("discarded batches are skipped before claim and fenced during execution", async t => {
  const { db, peer, root, row, add } = fixture(t);
  db.exec("UPDATE IntakeBatch SET discardedAt=CURRENT_TIMESTAMP");
  assert.equal(await runOne(db, root), false);
  assert.equal(row().attempts, 0);
  add(2);
  const active = runOne(db, root);
  peer.exec("UPDATE IntakeBatch SET discardedAt=CURRENT_TIMESTAMP WHERE id='2'");
  const before = row(2);
  await active;
  assert.deepEqual(row(2), before);
  assert.equal(row(2).attempts, 1);
  assert.equal(row(2).resultJson, null);
});

test("resident worker survives lost ownership and processes the next job", async t => {
  const { db, root, file, add, row } = fixture(t);
  add(2);
  // Simulate another owner publishing immediately after the first claim.
  db.exec(`CREATE TRIGGER replace_owner AFTER UPDATE OF status ON IntakeJob
    WHEN NEW.id='1' AND NEW.status='RUNNING' BEGIN
      UPDATE IntakeJob SET status='READY', resultJson='{"winner":true}', attempts=2,
        stateVersion=5, leaseToken=NULL, leaseUntil=NULL, completedAt=CURRENT_TIMESTAMP WHERE id='1';
    END`);
  const child = spawn(process.execPath, ["scripts/w2-intake-worker.mjs"], {
    windowsHide: true,
    env: { ...process.env, DATABASE_URL: "file:" + file, W2_PRIVATE_ATTACHMENT_ROOT: root },
  });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  try {
    for (let i = 0; i < 200 && child.exitCode === null && row(2).status !== "READY"; i++) await delay(50);
    assert.equal(child.exitCode, null, stderr);
    assert.equal(row(1).resultJson, '{"winner":true}');
    assert.equal(row(1).attempts, 2);
    assert.equal(row(2).status, "READY");
    assert.equal(row(2).attempts, 1);
  } finally {
    child.kill();
    await exited;
  }
});
