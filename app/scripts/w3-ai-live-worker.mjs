// Opt-in, single-call-at-a-time live DeepSeek Worker. It performs no network
// I/O unless an operator supplies all explicit authorization values below.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openLiveAiStore, initializeLiveBudget, runLiveOne, recoverExpiredLive } from '../src/lib/w3-ai/live-store.mjs';
import { identifier } from '../src/lib/w3-ai/store.mjs';

const once = process.argv.includes('--once');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function config() {
  if (process.env.W3_AI_LIVE_ENABLED !== 'true') throw Error('LIVE_AI_DISABLED');
  const authorizationId = process.env.W3_AI_LIVE_AUTHORIZATION_ID;
  const jobId = process.env.W3_AI_LIVE_AUTHORIZED_JOB_ID;
  const expiresAt = Number(process.env.W3_AI_LIVE_AUTHORIZATION_EXPIRES_AT);
  const callCapMicros = Number(process.env.W3_AI_LIVE_CALL_CAP_MICROS);
  const budgetMicros = Number(process.env.W3_AI_LIVE_BUDGET_MICROS);
  const timeoutMs = Number(process.env.W3_AI_LIVE_TIMEOUT_MS ?? '15000');
  const taskType = process.env.W3_AI_LIVE_TASK_TYPE || undefined;
  if (taskType !== undefined && taskType !== "THREE_QUESTION_EXTRACTION") throw Error("LIVE_AI_CONFIG_INVALID");
  if (taskType && (!once || callCapMicros < 2105344)) throw Error("LIVE_AI_CONFIG_INVALID");
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!identifier(authorizationId) || !identifier(jobId) || !Number.isInteger(expiresAt) ||
      !Number.isSafeInteger(callCapMicros) || callCapMicros <= 0 || !Number.isSafeInteger(budgetMicros) ||
      budgetMicros < callCapMicros || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 20000 ||
      typeof apiKey !== 'string' || !apiKey.trim()) throw Error('LIVE_AI_CONFIG_INVALID');
  return { authorizationId, jobId, expiresAt, callCapMicros, budgetMicros, timeoutMs, apiKey, taskType };
}

let cfg;
let db;
let mainDb;
try {
  cfg = config();
  db = openLiveAiStore();
  initializeLiveBudget(db, cfg.budgetMicros);
  const database = (process.env.DATABASE_URL ?? '').replace(/^file:/, '').split('?')[0];
  const root = process.env.W2_PRIVATE_ATTACHMENT_ROOT;
  if (!database || !path.isAbsolute(database) || !root || !path.isAbsolute(root)) throw Error('LIVE_AI_ATTACHMENT_CONFIG_INVALID');
  mainDb = new DatabaseSync(database, { readOnly: true });
  mainDb.exec('PRAGMA busy_timeout=5000');
} catch (error) {
  // Only allowlisted error codes are emitted; never print env or upstream data.
  process.stderr.write((/^(LIVE_AI_|ISOLATED_STORE|W3_CANDIDATE_)[A-Z_]+$/.test(error.message) ? error.message : 'LIVE_AI_STARTUP_FAILED') + '\n');
  process.exit(2);
}

const readAttachment = (row) => {
  const attachment = mainDb.prepare(`SELECT id,userId,storageKey,mimeType,byteSize,sha256 FROM Attachment
    WHERE id=? AND userId=? AND state='READY' LIMIT 1`).get(row.attachment, row.owner);
  if (!attachment || !/^[A-Za-z0-9_-]{1,128}$/.test(attachment.storageKey) ||
      !['image/png','image/jpeg','image/webp'].includes(attachment.mimeType) ||
      attachment.sha256 !== row.digest) throw Error('AI_INPUT_INVALID');
  const bytes = readFileSync(path.join(process.env.W2_PRIVATE_ATTACHMENT_ROOT, attachment.storageKey));
  if (bytes.length !== attachment.byteSize) throw Error('AI_INPUT_INVALID');
  return { bytes, mimeType: attachment.mimeType };
};

const authorize = (row) => {
  const now = Date.now();
  if (row.id !== cfg.jobId || now >= cfg.expiresAt) return null;
  // Exactly one live ticket can match. It expires and is never persisted in
  // an environment template. Operators must request a new ticket for a retry.
  return { expiresAt: cfg.expiresAt, authorizationId: cfg.authorizationId, callCapMicros: cfg.callCapMicros, taskType: cfg.taskType };
};

const transport = (url, init) => fetch(url, init);
let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });
// stdout is captured separately from stderr by the operator. The callback
// payload is a closed, sanitized diagnostic produced by the worker pipeline.
const reportDiagnostic = (diagnostic) => {
  process.stdout.write('LIVE_AI_DIAGNOSTIC ' + JSON.stringify(diagnostic) + '\n');
};
try {
  do {
    let worked = false;
    try {
      worked = await runLiveOne(db, { readAttachment, transport, apiKey: cfg.apiKey, authorize,
        timeoutMs: cfg.timeoutMs, onDiagnostic: reportDiagnostic });
      if (worked) process.stdout.write('LIVE_AI_JOB_FINALIZED\n');
      else if (once && Date.now() >= cfg.expiresAt) {
        process.stdout.write('LIVE_AI_AUTHORIZATION_EXPIRED\n');
        break;
      }
      recoverExpiredLive(db);
    } catch (error) {
      const safe = /^(AI_|LIVE_AI_)[A-Z_]+$/.test(error.message) ? error.message : 'LIVE_AI_RUN_FAILED';
      process.stderr.write(safe + '\n');
      if (once) process.exitCode = 1;
    }
    if (once) break;
    if (!worked) await sleep(500);
  } while (!stopping);
} finally {
  mainDb?.close();
  db?.close();
}
