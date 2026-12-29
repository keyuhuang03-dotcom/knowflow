import {Worker} from 'node:worker_threads';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ensureLiveSchema,initializeLiveBudget,budgetView} from '../src/lib/w3-ai/live-store.mjs';
import {reconcileVerifiedCharge,recordCacheUsage} from '../src/lib/w3-ai/ledger-extension.mjs';

test('late verified charge releases once while leaving authorization consumed',async()=>{
  const file=join(mkdtempSync(join(tmpdir(),'ai-b-ledger-')),'ledger.sqlite');
  const db=new DatabaseSync(file);
  const reopened=new DatabaseSync(file);
  try {
    // Synthetic minimal parent tables, used solely by the ledger fixture.
    db.exec('CREATE TABLE User(id TEXT PRIMARY KEY); CREATE TABLE Attachment(userId TEXT,id TEXT,PRIMARY KEY(userId,id)); PRAGMA foreign_keys=ON');
    ensureLiveSchema(db);
    initializeLiveBudget(db,100);
    db.exec("INSERT INTO User VALUES('A'); INSERT INTO Attachment VALUES('A','image'); INSERT INTO AiLiveJob(id,owner,operation,attachment,digest,status) VALUES('job','A','op','image','" + 'a'.repeat(64) + "','FAILED')");
    db.exec("INSERT INTO AiLiveSpend(id,owner,job,attempt,authorizationId,state,reservedMicros,provider,model,createdAt) VALUES('s','A','job','lease','ticket','RESERVED',100,'deepseek','deepseek-flash',1); UPDATE AiLiveBudget SET spentMicros=100");
    const receipt={spendId:'s',receiptId:'receipt-1',currency:'CNY',billedMicros:12};
    assert.throws(()=>reconcileVerifiedCharge(db,receipt),/NOT_READY/);
    db.exec("UPDATE AiLiveSpend SET state='UNRECONCILED',failure='AI_TIMEOUT'");
    assert.throws(()=>reconcileVerifiedCharge(db,{...receipt,billedMicros:101}),/OVER_CAP/);
    assert.equal(budgetView(db).spentMicros,100);
    const code=`
      import {parentPort,workerData} from 'node:worker_threads';
      import {DatabaseSync} from 'node:sqlite';
      const {reconcileVerifiedCharge}=await import(workerData.module);
      const db=new DatabaseSync(workerData.file);
      try{db.exec('PRAGMA busy_timeout=5000');parentPort.postMessage(reconcileVerifiedCharge(db,workerData.receipt));}
      finally{db.close();}
    `;
    const competing=()=>new Promise((ok,bad)=>{
      const worker=new Worker(new URL('data:text/javascript,'+encodeURIComponent(code)),{workerData:{
        module:new URL('../src/lib/w3-ai/ledger-extension.mjs',import.meta.url).href,file,receipt}});
      worker.once('message',ok);worker.once('error',bad);
    });
    const attempts=await Promise.all([competing(),competing()]);
    assert.equal(attempts.filter(x=>!x.replayed).length,1);
    assert.ok(attempts.every(x=>x.releasedMicros===88));
    assert.deepEqual(reconcileVerifiedCharge(reopened,receipt),{releasedMicros:88,replayed:true});
    assert.throws(()=>reconcileVerifiedCharge(reopened,{...receipt,billedMicros:13}),/CONFLICT/);
    assert.equal(budgetView(reopened).spentMicros,12);
    assert.throws(()=>db.exec("DELETE FROM AiLiveSpend WHERE id='s'"),/CONSUMPTION_IMMUTABLE/);
    assert.throws(()=>db.exec("INSERT INTO AiLiveSpend SELECT 's2',owner,job,'lease2',authorizationId,state,reservedMicros,provider,model,usageInput,usageOutput,usageTotal,responseSha256,failure,createdAt,settledAt FROM AiLiveSpend WHERE id='s'"),/UNIQUE/);
    recordCacheUsage(db,'s',{prompt_tokens:50,prompt_cache_hit_tokens:0});
    const row=db.prepare('SELECT cacheHit,cacheMiss FROM AiLiveCacheUsage').get();
    assert.deepEqual({...row},{cacheHit:0,cacheMiss:null});
  }finally{db.close();reopened.close();}
});
