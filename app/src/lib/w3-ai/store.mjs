import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
export const validQuestions = questions => Array.isArray(questions) && questions.length <= 100 &&
  new Set(questions.map(q => q?.id)).size === questions.length && questions.every(q =>
    q && Object.keys(q).length === 2 && Number.isSafeInteger(q.id) && q.id > 0 &&
    Array.isArray(q.units) && q.units.length > 0 && q.units.length <= 100 && q.units.every(u =>
      u && Object.keys(u).length === 4 && ['prompt','latex','answer','reasoning'].every(k =>
        typeof u[k] === 'string' && u[k].length <= 12000)));

export function parseReplay(raw) {
  const choice = raw?.choices?.[0];
  const call = choice?.message?.tool_calls?.[0];
  if (choice?.finish_reason !== 'tool_calls' || choice.message.tool_calls.length !== 1 ||
    call?.type !== 'function' || call.function?.name !== 'submit_math_result') throw Error('INVALID_RESPONSE');
  const result = JSON.parse(call.function.arguments);
  if (typeof result?.uncertainty !== 'string' || result.uncertainty.length > 12000 ||
      !validQuestions(result.questions) || result.questions.some(q => q.units.some(u =>
        Object.values(u).some(v => /[\u0000-\u001f]/.test(v))))) throw Error('INVALID_RESPONSE');
  return { questions: result.questions, uncertainty: result.uncertainty };
}

export function openAiStore() {
  const filename = process.env.W3_AI_ISOLATED_STORE;
  if (process.env.W3_AI_MODE !== 'archive-replay' || !filename || !path.isAbsolute(filename) ||
      path.basename(filename) !== 'w3-ai-replay.sqlite' ||
      path.resolve(filename) === path.resolve((process.env.DATABASE_URL ?? '').replace(/^file:/, ''))) {
    throw Error('ISOLATED_STORE_REQUIRED');
  }
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS AiReplayJob (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, operation TEXT NOT NULL, attachment TEXT NOT NULL,
      digest TEXT NOT NULL, status TEXT NOT NULL, lease TEXT, leaseUntil INTEGER, failure TEXT,
      version INTEGER NOT NULL DEFAULT 0, UNIQUE(owner, operation));
    CREATE TABLE IF NOT EXISTS AiReplayVersion (
      job TEXT NOT NULL REFERENCES AiReplayJob(id), version INTEGER NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(job, version));`);
  return db;
}

export function createJob(db, owner, operation, attachment, digest) {
  const id = randomUUID();
  const created = db.prepare(`INSERT OR IGNORE INTO AiReplayJob
    (id,owner,operation,attachment,digest,status) VALUES (?,?,?,?,?,'QUEUED')`)
    .run(id, owner, operation, attachment, digest).changes === 1;
  const row = db.prepare('SELECT * FROM AiReplayJob WHERE owner=? AND operation=?').get(owner, operation);
  return row.attachment === attachment && row.digest === digest ? { id: row.id, created } : null;
}

export function jobView(db, owner, id, version) {
  const row = db.prepare('SELECT * FROM AiReplayJob WHERE owner=? AND id=?').get(owner, id);
  if (!row) return null;
  const selected = version ?? row.version;
  const entry = db.prepare('SELECT payload FROM AiReplayVersion WHERE job=? AND version=?').get(id, selected);
  if (version !== undefined && !entry) return null;
  const data = entry ? JSON.parse(entry.payload) : null;
  return { jobId: id, status: row.status, version: selected, questions: data?.questions ?? null,
    uncertainty: data?.uncertainty ?? null, failure: row.failure };
}

export function jobHistory(db, owner, id) {
  const rows = db.prepare(`SELECT j.version AS currentVersion, v.version FROM AiReplayJob j
    LEFT JOIN AiReplayVersion v ON v.job=j.id WHERE j.owner=? AND j.id=? ORDER BY v.version DESC`)
    .all(owner, id);
  if (!rows.length) return null;
  return { jobId: id, currentVersion: rows[0].currentVersion,
    versions: rows.filter(row => row.version !== null).map(({ version }) => ({
      version, origin: version === 1 ? 'AI' : 'REVIEW',
    })) };
}

function updateVersion(db, id, row, payload) {
  const version = row.version + 1;
  db.prepare('INSERT INTO AiReplayVersion VALUES (?,?,?)').run(id, version, JSON.stringify(payload));
  db.prepare("UPDATE AiReplayJob SET status='READY', version=?, lease=NULL, leaseUntil=NULL, failure=NULL WHERE id=?").run(version, id);
}

export function reviewJob(db, owner, id, version, questions) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = jobView(db, owner, id);
    if (!row || row.status !== 'READY' || row.version !== version) {
      db.exec('ROLLBACK');
      return row ? 'CONFLICT' : 'NOT_FOUND';
    }
    updateVersion(db, id, row, { questions, uncertainty: row.uncertainty });
    db.exec('COMMIT');
    return jobView(db, owner, id);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function retryJob(db, owner, id) {
  return db.prepare("UPDATE AiReplayJob SET status='QUEUED',failure=NULL WHERE owner=? AND id=? AND status='FAILED'")
    .run(owner,id).changes === 1;
}

export async function runAiOne(db, load) {
  db.prepare(`UPDATE AiReplayJob SET status='FAILED',failure='WORKER_INTERRUPTED',lease=NULL,leaseUntil=NULL
    WHERE status='RUNNING' AND leaseUntil<=?`).run(Date.now());
  const lease = randomUUID();
  const row = db.prepare(`UPDATE AiReplayJob SET status='RUNNING',lease=?,leaseUntil=? WHERE id=(
    SELECT id FROM AiReplayJob WHERE status='QUEUED' ORDER BY rowid LIMIT 1) RETURNING *`)
    .get(lease, Date.now() + 30_000);
  if (!row) return false;
  let payload;
  let failure = 'ARCHIVE_UNAVAILABLE';
  try {
    const raw = await load(row.digest);
    failure = 'INVALID_RESPONSE';
    payload = parseReplay(raw);
  } catch {
    // Report bounded codes; preserve the input job for explicit retry.
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const owned = db.prepare("SELECT id FROM AiReplayJob WHERE id=? AND status='RUNNING' AND lease=? AND leaseUntil>?")
      .get(row.id, lease, Date.now());
    if (owned && payload) updateVersion(db, row.id, row, payload);
    if (owned && !payload) db.prepare("UPDATE AiReplayJob SET status='FAILED',failure=?,lease=NULL,leaseUntil=NULL WHERE id=?")
      .run(failure, row.id);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return true;
}
