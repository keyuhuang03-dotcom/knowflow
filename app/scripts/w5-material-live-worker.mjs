// Opt-in, single-call-at-a-time live DeepSeek Worker for W5 material images.
// It performs no network I/O unless an operator supplies every explicit
// authorization value below. Archive replay never enters this process.
import path from 'node:path';
import { openPracticeDatabase } from '../src/lib/w5/sqlite-candidate.mjs';
import {
  initializeMaterialLiveBudget, runMaterialLiveOne, recoverExpiredMaterialLive,
} from '../src/lib/w5/material-live.mjs';

const once = process.argv.includes('--once');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function config() {
  if (process.env.W5_MATERIAL_LIVE_ENABLED !== 'true') throw Error('LIVE_AI_DISABLED');
  const authorizationId = process.env.W5_MATERIAL_LIVE_AUTHORIZATION_ID;
  const jobId = process.env.W5_MATERIAL_LIVE_AUTHORIZED_JOB_ID;
  const expiresAt = Number(process.env.W5_MATERIAL_LIVE_AUTHORIZATION_EXPIRES_AT);
  const callCapMicros = Number(process.env.W5_MATERIAL_LIVE_CALL_CAP_MICROS);
  const budgetMicros = Number(process.env.W5_MATERIAL_LIVE_BUDGET_MICROS);
  const timeoutMs = Number(process.env.W5_MATERIAL_LIVE_TIMEOUT_MS ?? '15000');
  const apiKey = process.env.DEEPSEEK_API_KEY;
  const dbPath = process.env.W5_MATERIAL_DB_PATH;
  if (typeof authorizationId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(authorizationId) ||
      typeof jobId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(jobId) || !Number.isInteger(expiresAt) ||
      !Number.isSafeInteger(callCapMicros) || callCapMicros <= 0 || !Number.isSafeInteger(budgetMicros) ||
      budgetMicros < callCapMicros || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 20000 ||
      typeof apiKey !== 'string' || !apiKey.trim() || typeof dbPath !== 'string' || !path.isAbsolute(dbPath) ||
      !dbPath.toLowerCase().endsWith('.w5.sqlite')) throw Error('LIVE_AI_CONFIG_INVALID');
  return { authorizationId, jobId, expiresAt, callCapMicros, budgetMicros, timeoutMs, apiKey, dbPath };
}

let cfg;
let storage;
try {
  cfg = config();
  storage = openPracticeDatabase(cfg.dbPath);
  initializeMaterialLiveBudget(storage.db, cfg.budgetMicros);
} catch (error) {
  // Only allowlisted error codes are emitted; never print env or upstream data.
  try { storage?.db?.close(); } catch { /* ignore close failure on startup */ }
  process.stderr.write((/^(LIVE_AI_|W5_)[A-Z_]+$/.test(error.message) ? error.message : 'LIVE_AI_STARTUP_FAILED') + '\n');
  process.exit(2);
}

const authorize = (row) => {
  const now = Date.now();
  if (row.id !== cfg.jobId || now >= cfg.expiresAt) return null;
  // Exactly one live ticket can match. It expires and is never persisted in
  // an environment template. A failed paid job needs a new job, not a retry.
  return { expiresAt: cfg.expiresAt, authorizationId: cfg.authorizationId, callCapMicros: cfg.callCapMicros };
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
      worked = await runMaterialLiveOne(storage.db, { authorize, transport, apiKey: cfg.apiKey,
        timeoutMs: cfg.timeoutMs, onDiagnostic: reportDiagnostic });
      if (worked) process.stdout.write('LIVE_AI_JOB_FINALIZED\n');
      else if (once && Date.now() >= cfg.expiresAt) {
        process.stdout.write('LIVE_AI_AUTHORIZATION_EXPIRED\n');
        break;
      }
      recoverExpiredMaterialLive(storage.db);
    } catch (error) {
      const safe = /^(AI_|LIVE_AI_)[A-Z_]+$/.test(error.message) ? error.message : 'LIVE_AI_RUN_FAILED';
      process.stderr.write(safe + '\n');
      if (once) process.exitCode = 1;
    }
    if (once) break;
    if (!worked) await sleep(500);
  } while (!stopping);
} finally {
  storage?.db?.close();
}
