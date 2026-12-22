import { randomUUID } from 'node:crypto';
import { open } from '../w2/intake-store.mjs';
import { candidateSql } from './candidate-schema.mjs';

// The 13-table W3 candidate is still a review candidate. It lives in its own
// isolated SQLite database next to the frozen W2 database, never in it.
const candidateTables = [
  'PdfAsset', 'PdfJob', 'PdfOperation', 'PdfSet', 'PdfAttempt',
  'AiReplayJob', 'AiReplayVersion', 'PdfDraftImage', 'PdfSetImage',
  'PdfAttemptImage', 'PdfSetVersion', 'PdfReferenceRevision', 'PdfGradingHistory',
];

function tableNames(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
}

// W2 owns User and Attachment. The isolated candidate database mirrors only
// the identity columns needed for the W3 foreign keys. The tables are created
// before the candidate DDL because it references them; no W2 table is altered.
function ensureAccountMirror(db) {
  db.exec([
    'CREATE TABLE IF NOT EXISTS "User" ("id" TEXT NOT NULL PRIMARY KEY)',
    'CREATE TABLE IF NOT EXISTS "Attachment" ("id" TEXT NOT NULL PRIMARY KEY, "userId" TEXT NOT NULL, "createdAt" TEXT, UNIQUE("userId","id"))',
  ].join(';'));
}

export function openCandidateDatabase(path) {
  const db = open(path);
  ensureAccountMirror(db);
  const names = tableNames(db);
  const present = candidateTables.filter(name => names.has(name));
  if (present.length === 0) {
    // Executing the candidate DDL is a local isolated setup step, not a
    // production migration. The source SQL contains no BEGIN/COMMIT.
    db.exec(candidateSql);
  } else if (present.length !== candidateTables.length) {
    db.close();
    throw new Error('W3_CANDIDATE_SCHEMA_PARTIAL');
  }
  return db;
}

export function ensureCandidateUser(db, userId) {
  if (typeof userId !== 'string' || !userId) throw new Error('W3_CANDIDATE_USER_REQUIRED');
  db.prepare('INSERT OR IGNORE INTO "User"("id") VALUES (?)').run(userId);
}

export function ensureCandidateAttachment(db, userId, attachmentId) {
  ensureCandidateUser(db, userId);
  if (typeof attachmentId !== 'string' || !attachmentId) throw new Error('W3_CANDIDATE_ATTACHMENT_REQUIRED');
  db.prepare('INSERT OR IGNORE INTO "Attachment"("id","userId","createdAt") VALUES (?,?,?)')
    .run(attachmentId, userId, new Date().toISOString());
}

// Helpers used only when a test or route explicitly creates a new candidate
// attempt. They keep the legacy HTTP shape while satisfying the candidate's
// current-version and full-snapshot invariants.
export function currentSetVersion(db, owner, setId) {
  return db.prepare('SELECT * FROM PdfSetVersion WHERE owner=? AND setId=? ORDER BY version DESC LIMIT 1')
    .get(owner, setId);
}

export function insertCandidateAttempt(db, owner, setId, responses = '[]') {
  const version = currentSetVersion(db, owner, setId);
  if (!version) throw new Error('PDF_SET_NOT_FOUND');
  const id = randomUUID();
  db.prepare(`INSERT INTO PdfAttempt(id,owner,setId,setVersion,snapshot,responses,revision)
    VALUES (?,?,?,?,?,'[]',1)`).run(id, owner, setId, version.version, version.content);
  if (responses !== '[]') {
    db.prepare('UPDATE PdfAttempt SET responses=?,revision=2 WHERE id=? AND owner=?').run(responses, id, owner);
  }
  return { id, snapshot: version.content, setVersion: version.version };
}
