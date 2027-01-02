import { DatabaseSync } from "node:sqlite";
import { realpathSync } from "node:fs";
import { relative, isAbsolute, join } from "node:path";

const [rootArg] = process.argv.slice(2);
if (!rootArg || process.argv.length !== 3) throw new Error("Usage: node d01-rename-isolated.mjs <isolated-fixture-directory>");
const root = realpathSync(rootArg);
const file = realpathSync(join(root, "d01-isolated.sqlite"));
const rel = relative(root, file);
if (isAbsolute(rel) || rel !== "d01-isolated.sqlite") throw new Error("Expected a local isolated fixture file");
const id = "ks_f9e5d0e27e224249aad3689a";
const expectedVersion = "kv_02454820c91d4925b0a16e4e";
const previous = "高等数学 · 极限单元（合成验收夹具）";
const title = "高等数学 · 函数、极限与连续";
const db = new DatabaseSync(file, { enableForeignKeyConstraints: true });
try {
  db.exec("BEGIN IMMEDIATE");
  const row = db.prepare("SELECT name, current_version_id FROM knowledge_system WHERE id=? AND subject_id='math'").get(id);
  if (!row || row.current_version_id !== expectedVersion || ![previous, title].includes(row.name)) {
    throw new Error("D01 system or expected publication changed");
  }
  if (row.name === previous) {
    const result = db.prepare("UPDATE knowledge_system SET name=? WHERE id=? AND name=? AND current_version_id=?")
      .run(title, id, previous, expectedVersion);
    if (result.changes !== 1) throw new Error("D01 title CAS failed");
  }
  db.exec("COMMIT");
  console.log(JSON.stringify({ id, versionId: expectedVersion, previousTitle: previous, title, updated: row.name !== title }));
} catch (error) {
  if (db.isTransaction) db.exec("ROLLBACK");
  throw error;
} finally {
  db.close();
}
