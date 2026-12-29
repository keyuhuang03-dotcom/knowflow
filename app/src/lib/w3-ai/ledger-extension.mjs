const schema = `
CREATE TABLE IF NOT EXISTS AiLiveCacheUsage (
  spendId TEXT PRIMARY KEY REFERENCES AiLiveSpend(id) ON DELETE RESTRICT,
  cacheHit INTEGER CHECK(cacheHit >= 0),
  cacheMiss INTEGER CHECK(cacheMiss >= 0)
) STRICT;
CREATE TABLE IF NOT EXISTS AiLiveReconciliation (
  spendId TEXT PRIMARY KEY REFERENCES AiLiveSpend(id) ON DELETE RESTRICT,
  receiptId TEXT NOT NULL UNIQUE,
  currency TEXT NOT NULL CHECK(currency='CNY'),
  billedMicros INTEGER NOT NULL CHECK(billedMicros >= 0),
  releasedMicros INTEGER NOT NULL CHECK(releasedMicros >= 0)
) STRICT;
CREATE TRIGGER IF NOT EXISTS AiLiveSpend_no_delete BEFORE DELETE ON AiLiveSpend
BEGIN SELECT RAISE(ABORT,'LIVE_AI_CONSUMPTION_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS AiLiveSpend_binding_immutable
BEFORE UPDATE OF authorizationId, owner, job, attempt, reservedMicros ON AiLiveSpend
BEGIN SELECT RAISE(ABORT,'LIVE_AI_CONSUMPTION_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS AiLiveReconciliation_no_delete BEFORE DELETE ON AiLiveReconciliation
BEGIN SELECT RAISE(ABORT,'LIVE_AI_RECONCILIATION_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS AiLiveReconciliation_no_update BEFORE UPDATE ON AiLiveReconciliation
BEGIN SELECT RAISE(ABORT,'LIVE_AI_RECONCILIATION_IMMUTABLE'); END;
`;

export function ensureLedgerExtension(db) {
  db.exec(schema);
}

export function recordCacheUsage(db, spendId, usage) {
  const count = value => Number.isSafeInteger(value) && value >= 0 && value <= usage.prompt_tokens ? value : null;
  let hit = count(usage.prompt_cache_hit_tokens), miss = count(usage.prompt_cache_miss_tokens);
  if (hit !== null && miss !== null && hit + miss !== usage.prompt_tokens) {
    hit = null;
    miss = null;
  }
  db.prepare('INSERT INTO AiLiveCacheUsage VALUES (?,?,?)').run(spendId,hit,miss);
}

// Operator-only entry point. The caller must independently verify the provider
// receipt and bind it to this execution. Never pass an estimate here.
export function reconcileVerifiedCharge(db, {spendId,receiptId,currency,billedMicros}) {
  if (typeof spendId !== 'string' || typeof receiptId !== 'string' || !/^[\w.:-]{1,160}$/.test(receiptId) ||
      currency !== 'CNY' || !Number.isSafeInteger(billedMicros) || billedMicros < 0) throw Error('INVALID_RECONCILIATION');
  db.exec('BEGIN IMMEDIATE');
  try {
    const prior=db.prepare('SELECT * FROM AiLiveReconciliation WHERE spendId=? OR receiptId=?').all(spendId,receiptId);
    if (prior.length) {
      const [row]=prior;
      if(prior.length!==1||row.spendId!==spendId||row.receiptId!==receiptId||row.billedMicros!==billedMicros) throw Error('RECONCILIATION_CONFLICT');
      db.exec('COMMIT');
      return {releasedMicros:row.releasedMicros,replayed:true};
    }
    const spend=db.prepare('SELECT state,reservedMicros FROM AiLiveSpend WHERE id=?').get(spendId);
    if(!spend||!['SETTLED','UNRECONCILED'].includes(spend.state)) throw Error('RECONCILIATION_NOT_READY');
    if(billedMicros>spend.reservedMicros) throw Error('RECONCILIATION_OVER_CAP');
    const releasedMicros=spend.reservedMicros-billedMicros;
    const update=db.prepare('UPDATE AiLiveBudget SET spentMicros=spentMicros-? WHERE id=1 AND spentMicros>=?').run(releasedMicros,releasedMicros);
    if(update.changes!==1) throw Error('RECONCILIATION_BUDGET_MISSING');
    db.prepare('INSERT INTO AiLiveReconciliation VALUES (?,?,?,?,?)').run(spendId,receiptId,currency,billedMicros,releasedMicros);
    db.exec('COMMIT');
    return {releasedMicros,replayed:false};
  }catch(error){db.exec('ROLLBACK');throw error;}
}
