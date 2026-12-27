import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { createPracticeHandler } from "./http-handler.mjs";
import { openAuthority, openPracticeDatabase } from "./sqlite-candidate.mjs";

export function createCandidate({ file, w3, w4, authenticate, render, select, resolveAttachment, onRenderError = () => {} }) {
  if (typeof authenticate !== "function" || typeof render !== "function") {
    throw new Error("Candidate requires explicit authentication and PDF renderer");
  }
  const storage = openPracticeDatabase(file);
  let authority;
  try {
    if (!select) authority = openAuthority(w3, w4, file);
  } catch (error) { storage.db.close(); throw error; }
  const { db, stores, transaction } = storage;
  const attachment = resolveAttachment ?? authority?.resolveAttachment ?? (() => null);
  const queued = db.prepare(`SELECT job.owner_id, job.item_key FROM practice_document job
    LEFT JOIN practice_export_lease lease ON lease.owner_id = job.owner_id AND lease.job_id = job.item_key
    WHERE collection = 'exports' AND (json_extract(payload, '$.status') = 'QUEUED'
      OR (json_extract(payload, '$.status') = 'RUNNING' AND lease.expires_at <= ?))
    ORDER BY job.rowid LIMIT 1`);
  const acquire = db.prepare(`INSERT INTO practice_export_lease VALUES (?, ?, ?, ?)
    ON CONFLICT(owner_id, job_id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at`);
  const release = db.prepare("DELETE FROM practice_export_lease WHERE owner_id = ? AND job_id = ? AND token = ? AND expires_at > ?");
  const handler = createPracticeHandler({ ...storage, authenticate, select: select ?? authority.select,
    resolveAttachment: attachment });
  const server = createServer((req, res) => handler(req, res).catch(() => {
    res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "private, no-store" });
    res.end(JSON.stringify({ error: { code: "SERVICE_UNAVAILABLE", message: "Service unavailable", requestId: randomUUID() } }));
  }));
  return {
    server, storage,
    async processExport() {
      const claim = transaction(() => {
        const now = Date.now();
        const row = queued.get(now);
        if (!row) return null;
        const key = JSON.stringify([row.owner_id, row.item_key]);
        const job = stores.exports.get(key);
        const token = randomUUID();
        acquire.run(row.owner_id, row.item_key, token, now + 60000);
        stores.exports.set(key, { ...job, status: "RUNNING" });
        return { key, job, token, owner: row.owner_id, input: stores.exportInputs.get(key) };
      });
      if (!claim) return false;
      const { key, job, token, owner, input } = claim;
      try {
        const bytes = await render(owner, input, attachment);
        transaction(() => {
          if (!release.run(owner, job.id, token, Date.now()).changes) return;
          storage.savePdf(owner, job.id, bytes);
          stores.exports.set(key, { ...job, status: "READY" });
        });
      } catch (error) {
        transaction(() => {
          if (release.run(owner, job.id, token, Date.now()).changes) stores.exports.set(key, { ...job, status: "FAILED" });
        });
        onRenderError(error);
      }
      return true;
    },
    close() {
      try { authority?.close(); } finally { db.close(); }
    },
  };
}
