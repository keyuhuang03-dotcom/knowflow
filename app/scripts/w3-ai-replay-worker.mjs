import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openAiStore, runAiOne } from '../src/lib/w3-ai/store.mjs';

const location = process.env.W3_AI_REPLAY_MANIFEST;
if (!location || !path.isAbsolute(location)) throw Error('REPLAY_MANIFEST_REQUIRED');
const db = openAiStore();
const once = process.argv.includes('--once');
let active = true;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { active = false; });
async function load(attachmentHash) {
  const manifest = JSON.parse(await readFile(location, 'utf8'));
  const fixture = manifest[attachmentHash];
  if (!fixture || !/^[A-Za-z0-9_-]+-raw\.txt$/.test(fixture.file) ||
      !/^[a-f0-9]{64}$/.test(fixture.sha256)) throw Error('UNKNOWN_ARCHIVE');
  const bytes = await readFile(path.join(path.dirname(location), fixture.file));
  if (createHash('sha256').update(bytes).digest('hex') !== fixture.sha256) throw Error('ARCHIVE_HASH_MISMATCH');
  return JSON.parse(bytes);
}
try {
  do {
    const worked = await runAiOne(db, load);
    if (!once && !worked) await delay(200);
  } while (!once && active);
} finally { db.close(); }
