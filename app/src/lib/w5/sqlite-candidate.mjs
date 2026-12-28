import { DatabaseSync } from "node:sqlite";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

const applicationId = 0x4b465735;
const collections = ["sets", "setHeads", "attempts", "exports", "grades", "operations", "exportInputs", "references"];
const schema = readFileSync(resolve(process.cwd(), "src/lib/w5/001-isolated.sql"), "utf8");
const materialSchema = readFileSync(resolve(process.cwd(), "src/lib/w5/002-material-intake.sql"), "utf8");
const liveSchema = readFileSync(resolve(process.cwd(), "src/lib/w5/003-live-ai.sql"), "utf8");

// v2 -> v3 rebuilds w5_material_job (SQLite cannot alter a CHECK or add table
// constraints in place). foreign_keys must be OFF outside the transaction so
// dropping the old table cannot touch immutable attempt/question rows;
// foreign_key_check verifies every reference before the migration commits.
function migrateToV3(db) {
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(liveSchema);
      db.exec("PRAGMA user_version = 3");
      if (db.prepare("PRAGMA foreign_key_check").all().length) throw new Error("W5 material schema upgrade failed");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

export function openPracticeDatabase(file) {
  if (!isAbsolute(file) || !file.toLowerCase().endsWith(".w5.sqlite")) {
    throw new Error("W5 requires an absolute *.w5.sqlite path");
  }
  const fresh = !existsSync(file);
  if (fresh) closeSync(openSync(file, "wx"));
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("W5 requires a dedicated database file");
  const db = new DatabaseSync(file);
  const transaction = (fn) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA foreign_keys = ON");
    if (fresh) transaction(() => db.exec(`PRAGMA application_id = ${applicationId}; ${schema} ${materialSchema} PRAGMA user_version = 2;`));
    const application = db.prepare("PRAGMA application_id").get().application_id;
    let version = db.prepare("PRAGMA user_version").get().user_version;
    if (application !== applicationId || ![1, 2, 3].includes(version)) throw new Error("Unsupported W5 database");
    if (version === 1) {
      transaction(() => db.exec(`${materialSchema} PRAGMA user_version = 2;`));
      version = 2;
    }
    if (version === 2) migrateToV3(db);
    if (db.prepare("PRAGMA user_version").get().user_version !== 3) throw new Error("W5 material schema upgrade failed");
  } catch (error) { db.close(); throw error; }
  const read = db.prepare("SELECT payload FROM practice_document WHERE collection = ? AND owner_id = ? AND item_key = ?");
  const put = db.prepare(`INSERT INTO practice_document VALUES (?, ?, ?, ?)
    ON CONFLICT(collection, owner_id, item_key) DO UPDATE SET payload = excluded.payload`);
  const insertPdf = db.prepare("INSERT INTO practice_pdf VALUES (?, ?, ?)");
  const pdf = db.prepare("SELECT content FROM practice_pdf WHERE owner_id = ? AND job_id = ?");
  return {
    db, transaction, stores: Object.fromEntries(collections.map(collection => [collection, {
      get(key) {
        const row = read.get(collection, ...JSON.parse(key));
        return row && JSON.parse(row.payload);
      },
      set(key, value) { put.run(collection, ...JSON.parse(key), JSON.stringify(value)); },
    }])),
    download(owner, id) {
      const row = pdf.get(owner, id);
      return row && Buffer.from(row.content);
    },
    savePdf(owner, id, bytes) { insertPdf.run(owner, id, bytes); },
  };
}

export function openAuthority(w3Path, w4Path, practicePath) {
  const identities = [practicePath, w3Path, w4Path].map(file => {
    if (!isAbsolute(file)) throw new Error("Authority requires absolute database paths");
    const stat = statSync(file, { bigint: true });
    if (!stat.isFile()) throw new Error("Authority requires database files");
    return { file: resolve(file).toLowerCase(), stat };
  });
  if (identities.some(({ file, stat }, index) => identities.slice(0, index).some(other =>
    other.file === file || (stat.ino !== 0n && other.stat.dev === stat.dev && other.stat.ino === stat.ino)))) {
    throw new Error("W5, W3 and W4 SQLite databases must be distinct");
  }
  const w3 = new DatabaseSync(w3Path, { readOnly: true });
  let w4;
  try {
    w4 = new DatabaseSync(w4Path, { readOnly: true });
    const catalog = w4.prepare(`SELECT n.node_id FROM knowledge_version_node n
      JOIN knowledge_system s ON s.current_version_id = n.version_id
      WHERE s.subject_id = ? AND s.is_active = 1 AND n.version_id = ?`);
    const asset = w3.prepare(`SELECT a.id, a.title, a.content, a.revision, l.nodeId
      FROM AccountMistake a JOIN AccountMistakeNode l ON l.mistakeId = a.id
      WHERE a.userId = ? AND a.subjectId = ? AND a.deletedAt IS NULL
        AND EXISTS (SELECT 1 FROM AccountMistakeConfirmation c WHERE c.mistakeId = a.id AND c.userId = a.userId)
      ORDER BY a.createdAt, a.id, l.nodeId`);
    const attachment = w3.prepare(`SELECT storageKey, mimeType, byteSize, sha256 FROM Attachment
      WHERE userId = ? AND id = ? AND state = 'READY'`);
    const mistakeRevision = w3.prepare(`SELECT revision FROM AccountMistake
      WHERE userId = ? AND id = ? AND deletedAt IS NULL`);
    return {
      selectMistakes(owner, subjectId, catalogVersion, ids) {
        const nodes = new Set(catalog.all(subjectId, catalogVersion).map(row => row.node_id));
        if (!nodes.size) return null;
        const rows = w3.prepare(`SELECT a.id, a.content, a.revision,
          (SELECT json_group_array(nodeId) FROM AccountMistakeNode WHERE mistakeId = a.id) AS nodes
          FROM json_each(?) requested
          JOIN AccountMistake a ON a.id = requested.value
          WHERE a.userId = ? AND a.subjectId = ? AND a.deletedAt IS NULL
            AND EXISTS (SELECT 1 FROM AccountMistakeConfirmation c WHERE c.mistakeId = a.id AND c.userId = a.userId)
          ORDER BY CAST(requested.key AS INTEGER)`).all(JSON.stringify(ids), owner, subjectId);
        return rows.filter(row => row.content.trim() && JSON.parse(row.nodes).some(id => nodes.has(id)))
          .map(row => ({
            id: row.id,
            // Original mistake photos can contain worked answers and have no stem-only classification.
            blocks: [{ kind: "text", value: row.content }],
            source: { kind: "mistake", id: row.id, revision: row.revision }, referenceRevision: 1,
          }));
      },
      select(owner, { subjectId, catalogVersion, nodeIds, limit }) {
        const nodes = new Set(catalog.all(subjectId, catalogVersion).map(row => row.node_id));
        if (!nodes.size || nodeIds.some(id => !nodes.has(id))) return null;
        const selected = new Set(nodeIds.length ? nodeIds : nodes);
        const snapshots = new Map();
        for (const row of asset.iterate(owner, subjectId)) {
          if (!selected.has(row.nodeId) || snapshots.has(row.id)) continue;
          const text = row.content.trim() || row.title.trim();
          if (!text) continue;
          snapshots.set(row.id, {
            id: row.id, blocks: [{ kind: "text", value: text }],
            source: { kind: "mistake", id: row.id, revision: row.revision }, referenceRevision: 1,
          });
          if (snapshots.size === limit) break;
        }
        return [...snapshots.values()];
      },
      resolveAttachment: (owner, id) => attachment.get(owner, id),
      currentMistakeRevision: (owner, id) => mistakeRevision.get(owner, id)?.revision,
      isOriginal: (owner, digest) => Boolean(w3.prepare(
        'SELECT 1 FROM Attachment WHERE userId=? AND sha256=? LIMIT 1'
      ).get(owner, digest)),
      close() { try { w4.close(); } finally { w3.close(); } },
    };
  } catch (error) { try { w4?.close(); } finally { w3.close(); } throw error; }
}
