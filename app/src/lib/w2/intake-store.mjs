import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkPages } from './file-check.mjs';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const now = () => new Date().toISOString();
export function open(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
  return db;
}
export function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function runOne(db, objects) {
  const claim = transaction(db, () => {
    const timestamp = now();
    db.prepare(`UPDATE IntakeJob SET status=CASE WHEN attempts>=maxAttempts THEN 'FAILED' ELSE 'QUEUED' END,
      errorCode=CASE WHEN attempts>=maxAttempts THEN 'WORKER_INTERRUPTED' ELSE NULL END,
      completedAt=NULL,
      updatedAt=?, stateVersion=stateVersion+1, leaseToken=NULL, leaseUntil=NULL
      WHERE status='RUNNING' AND leaseUntil<=?`).run(timestamp,timestamp);
    const job = db.prepare(`SELECT j.* FROM IntakeJob j JOIN IntakeBatch b ON b.id=j.batchId
      WHERE b.discardedAt IS NULL AND j.status='QUEUED' AND j.attempts<j.maxAttempts
        AND julianday(j.availableAt)<=julianday(?) ORDER BY j.createdAt, j.id LIMIT 1`).get(timestamp);
    if (!job) return;
    const token = randomUUID();
    const lease = new Date(Date.now() + 30_000).toISOString();
    db.prepare("UPDATE IntakeJob SET status='RUNNING', attempts=attempts+1, stateVersion=stateVersion+1, leaseToken=?, leaseUntil=?, updatedAt=? WHERE id=?").run(token, lease, now(), job.id);
    return { ...job, lease, token };
  });
  if (!claim) return false;
  const pages = db.prepare(`SELECT a.* FROM BatchAttachmentV2 l LEFT JOIN Attachment a
    ON l.userId=a.userId AND l.attachmentId=a.id WHERE l.batchId=? ORDER BY l.position`).all(claim.batchId);
  let result = null;
  let errorCode = null;
  try {
    if (claim.inputVersion !== 1 || pages.some(page => page.state !== 'READY' || !/^[A-Za-z0-9_-]{1,128}$/.test(page.storageKey ?? ''))) {
      throw Error('FILE_INTEGRITY_FAILED');
    }
    result = await checkPages(pages.map(a => ({
      mediaType: a.mimeType, byteSize: a.byteSize, sha256: a.sha256,
      openStream: () => createReadStream(join(objects, a.storageKey)),
    })));
  } catch (error) {
    errorCode = error.message === 'FILE_INTEGRITY_FAILED' ? error.message : 'WORKER_INTERRUPTED';
  }
  const timestamp = now();
  // Fence the write atomically, checking expiry after any wait for the SQLite writer.
  db.prepare(`UPDATE IntakeJob SET status=?, resultJson=?, errorCode=?, completedAt=?,
    updatedAt=?, stateVersion=stateVersion+1, leaseToken=NULL, leaseUntil=NULL
    WHERE id=? AND status='RUNNING' AND inputVersion=? AND stateVersion=? AND leaseToken=?
      AND julianday(leaseUntil)>julianday('now')
      AND EXISTS (SELECT 1 FROM IntakeBatch WHERE id=IntakeJob.batchId AND discardedAt IS NULL)`)
    .run(result ? 'READY' : 'FAILED', result && JSON.stringify(result), errorCode, result ? timestamp : null, timestamp,
      claim.id, claim.inputVersion, claim.stateVersion+1, claim.token);
  // Zero rows means ownership was lost. We consumed work, so poll again without sleeping.
  return true;
}
