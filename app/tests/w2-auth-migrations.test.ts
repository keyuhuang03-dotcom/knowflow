import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { createRequire } from "node:module";

type FixtureRow = Record<string, unknown>;
interface FixtureDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    all(): FixtureRow[];
    get(): FixtureRow | undefined;
    run(...params: string[]): unknown;
  };
  close(): void;
}

// The project uses Node 22 at runtime and still carries Node 20 type declarations.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => FixtureDatabase;
};

const owner = "20261208120000_w2_seven_tables";
const r1 = "20261210000000_w2_r1_batch_attachment_v2";
const limiter = "20261211120000_w2_auth_attempt_window";
const root = new URL("../prisma/migrations/", import.meta.url);

async function migrationChain() {
  const directories = (await readdir(root, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && /^\d+_/.test(entry.name)).map(entry => entry.name).sort();
  return Promise.all(directories.map(async name => {
    const bytes = await readFile(new URL(name + "/migration.sql", root));
    return { name, hash: createHash("sha256").update(bytes).digest("hex"), sql: bytes.toString("utf8") };
  }));
}

type Migration = Awaited<ReturnType<typeof migrationChain>>[number];

function apply(db: FixtureDatabase, chain: Migration[]) {
  db.exec("CREATE TABLE IF NOT EXISTS FixtureMigrationLedger (name TEXT PRIMARY KEY, hash TEXT NOT NULL)");
  const history = db.prepare("SELECT name, hash FROM FixtureMigrationLedger ORDER BY name").all();
  assert.ok(history.length <= chain.length);
  for (const [index, applied] of history.entries()) {
    assert.equal(applied.name, chain[index].name);
    assert.equal(applied.hash, chain[index].hash);
  }
  for (const migration of chain.slice(history.length)) {
    db.exec(migration.sql);
    db.prepare("INSERT INTO FixtureMigrationLedger VALUES (?, ?)").run(migration.name, migration.hash);
  }
  return chain.length - history.length;
}

function inspect(db: FixtureDatabase) {
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  assert.equal(db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type='table' AND name IN ('Account','AccountSession','AuthAttemptWindow')").get()?.count, 3);
  return db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name").all();
}

test("new, W1-upgrade, and already-applied R1 histories converge on one fixed account migration", async () => {
  const chain = await migrationChain();
  assert.equal(chain.find(row => row.name === owner)?.hash, "f0277335ca0e86b839b660223a59e387fbf63ca261b60181d06006704f466ccf");
  assert.equal(chain.find(row => row.name === r1)?.hash, "e5e6056a72a8f987449f70bd3f2d20708ca35493c3ccb202dc0c5f3fc6d98508");
  for (const table of ["Account", "AccountSession", "AuthAttemptWindow"]) {
    const pattern = new RegExp('CREATE TABLE "' + table + '"', "i");
    assert.deepEqual(chain.filter(row => pattern.test(row.sql)).map(row => row.name),
      [table === "AuthAttemptWindow" ? limiter : owner]);
  }

  const w1 = chain.slice(0, chain.findIndex(row => row.name === owner));
  const adoptedR1 = chain.slice(0, chain.findIndex(row => row.name === limiter));
  const fresh = new DatabaseSync(":memory:");
  const upgraded = new DatabaseSync(":memory:");
  const priorR1 = new DatabaseSync(":memory:");
  const retiredDraft = new DatabaseSync(":memory:");
  try {
    assert.equal(apply(fresh, chain), chain.length);
    assert.equal(apply(upgraded, w1), 10);
    upgraded.exec("INSERT INTO User (id,name) VALUES ('w1-user','W1 fixture')");
    assert.equal(apply(upgraded, chain), chain.length - w1.length);
    assert.equal(upgraded.prepare("SELECT name FROM User WHERE id='w1-user'").get()?.name, "W1 fixture");

    assert.equal(apply(priorR1, adoptedR1), 12);
    priorR1.exec(`
      INSERT INTO User (id,name) VALUES ('r1-user','R1 fixture');
      INSERT INTO Account (id,userId,loginName,passwordHash) VALUES ('r1-account','r1-user','fixture','synthetic');
      INSERT INTO AccountSession (id,accountId,tokenHash,expiresAt,revokedAt)
        VALUES ('r1-session','r1-account','fixture-token-hash',2030000000000,1790000000000);
    `);
    assert.equal(apply(priorR1, chain), chain.length - adoptedR1.length);
    assert.equal(priorR1.prepare("SELECT userId FROM Account WHERE id='r1-account'").get()?.userId, "r1-user");
    assert.equal(priorR1.prepare("SELECT revokedAt FROM AccountSession WHERE id='r1-session'").get()?.revokedAt, 1790000000000);

    apply(retiredDraft, w1);
    retiredDraft.prepare("INSERT INTO FixtureMigrationLedger VALUES (?, ?)").run("20261211090000_w2_auth", "retired-draft");
    assert.throws(() => apply(retiredDraft, chain), /20261211090000_w2_auth/);

    for (const db of [fresh, upgraded, priorR1]) {
      assert.equal(apply(db, chain), 0);
      assert.deepEqual(inspect(db), inspect(fresh));
    }
  } finally {
    for (const db of [fresh, upgraded, priorR1, retiredDraft]) db.close();
  }
});


test("RC2 note attachments upgrade retains historical notes, six existing files' metadata and ownership", async () => {
  const chain = await migrationChain();
  const migration = "20261227090000_account_note_attachments";
  const beforeAttachmentsIndex = chain.findIndex(row => row.name === migration);
  assert.ok(beforeAttachmentsIndex >= 0);
  assert.equal(chain[beforeAttachmentsIndex + 1]?.name, "20261227100000_account_mistake_attachments");
  const db = new DatabaseSync(":memory:");
  try {
    apply(db, chain.slice(0, beforeAttachmentsIndex));
    db.exec(`
      PRAGMA foreign_keys=ON;
      INSERT INTO User(id,name) VALUES ('a','fixture owner'),('b','fixture other');
      INSERT INTO Subject(id,name) VALUES ('math','fixture subject');
      INSERT INTO AccountNote(id,userId,subjectId,body,updatedAt)
        VALUES ('existing-note','a','math','preexisting text',CURRENT_TIMESTAMP);
    `);
    for (let i=0; i<6; i++) {
      db.prepare(`INSERT INTO Attachment(id,userId,storageKey,mimeType,byteSize,sha256,state,updatedAt)
        VALUES (?,'a',?,'image/png',67,?,'READY',CURRENT_TIMESTAMP)`).run("old-page-"+i, "old-page-"+i, "0".repeat(64));
    }
    const beforeNotes = db.prepare("SELECT * FROM AccountNote ORDER BY id").all();
    const beforeAttachments = db.prepare("SELECT * FROM Attachment ORDER BY id").all();
    assert.equal(apply(db, chain), chain.length - beforeAttachmentsIndex);
    assert.deepEqual(db.prepare("SELECT * FROM AccountNote ORDER BY id").all(), beforeNotes);
    assert.deepEqual(db.prepare("SELECT * FROM Attachment ORDER BY id").all(), beforeAttachments);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM AccountNoteAttachment").get()?.n, 0);
    db.exec("INSERT INTO AccountNoteAttachment VALUES ('existing-note','a','old-page-0',0)");
    assert.throws(() => db.exec("INSERT INTO AccountNoteAttachment VALUES ('existing-note','b','old-page-1',1)"), /FOREIGN KEY/);
    assert.throws(() => db.exec("INSERT INTO AccountNoteAttachment VALUES ('existing-note','a','old-page-1',0)"), /UNIQUE/);
    assert.equal(apply(db, chain), 0);
    inspect(db);
  } finally { db.close(); }
});
