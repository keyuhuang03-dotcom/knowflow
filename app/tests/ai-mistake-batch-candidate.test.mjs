import {Worker} from 'node:worker_threads';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ensureLiveSchema} from '../src/lib/w3-ai/live-store.mjs';
import {saveMistakeBatch} from '../src/lib/w3-ai/mistake-batch.mjs';

test('canonical three-question batch rolls back, replays, and preserves immutable provenance',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'ai-asset-'));
 const [mainPath,catPath,aiPath]=['main.sqlite','catalog.sqlite','ai.sqlite'].map(n=>join(dir,n));
 const main=new DatabaseSync(mainPath),cat=new DatabaseSync(catPath),ai=new DatabaseSync(aiPath);
 try{
 for(const name of readdirSync('prisma/migrations',{withFileTypes:true}).filter(e=>e.isDirectory()).map(e=>e.name).sort()){
   main.exec(readFileSync(join('prisma/migrations',name,'migration.sql'),'utf8'));
 }
 main.exec(readFileSync('src/lib/w3-ai/mistake-batch-candidate.sql','utf8'));
 main.exec("INSERT INTO User(id,name,examDate) VALUES('a','A',CURRENT_TIMESTAMP),('b','B',CURRENT_TIMESTAMP); INSERT INTO Subject(id,name) VALUES('math','Math'); INSERT INTO KnowledgeNode(id,subjectId,name) VALUES('node','math','Node')");
 const digest=createHash('sha256').update('synthetic').digest('hex');
 main.prepare("INSERT INTO Attachment(id,userId,storageKey,mimeType,byteSize,sha256,state,updatedAt) VALUES('photo','a','photo','image/png',9,?,'READY',CURRENT_TIMESTAMP)").run(digest);
 cat.exec("CREATE TABLE knowledge_system(subject_id,current_version_id,is_active); INSERT INTO knowledge_system VALUES('math','cat',1); CREATE TABLE knowledge_version_node(version_id,node_id); INSERT INTO knowledge_version_node VALUES('cat','node')");
 ai.exec("CREATE TABLE User(id TEXT PRIMARY KEY); CREATE TABLE Attachment(userId TEXT,id TEXT,PRIMARY KEY(userId,id)); INSERT INTO User VALUES('a'); INSERT INTO Attachment VALUES('a','photo')");
 ensureLiveSchema(ai);
 ai.prepare("INSERT INTO AiLiveJob(id,owner,operation,attachment,digest,status,version) VALUES('job','a','op','photo',?,'READY',1)").run(digest);
 const questions=[1,2,3].map(id=>({id,units:[{prompt:'Question '+id,latex:'x=1',answer:'1',reasoning:'Given'}]}));
 const payload=JSON.stringify({questions,uncertainty:''});
 ai.prepare("INSERT INTO AiLiveVersion(owner,job,version,origin,payload) VALUES('a','job',1,'LIVE_DEEPSEEK',?)").run(payload);
 ai.prepare("INSERT INTO AiLiveVersion(owner,job,version,origin,payload) VALUES('a','job',2,'MANUAL_REVIEW',?)").run(payload);
 const input={version:2,subjectId:'math',catalogVersion:'cat',items:[1,2,3].map(questionId=>({questionId,nodeIds:['node']}))};
 const key=randomUUID(), protection={attachmentIds:new Set(),mistakeIds:new Set()};
 const save=(body=input,k=key,owner='a')=>saveMistakeBatch(ai,mainPath,catPath,owner,'job',k,body,protection);
 assert.equal(save(input,key,'b').status,404);
 assert.equal(save({...input,version:1}).error,'REVISION_CONFLICT');
 main.exec("CREATE TRIGGER synthetic_fail BEFORE INSERT ON AccountMistake WHEN NEW.title='Question 2' BEGIN SELECT RAISE(ABORT,'injected'); END");
 assert.throws(()=>save(),/injected/);
 for(const name of ['AccountMistake','AiMistakeBatch','AiMistakeBatchItem','AccountMistakeHistory','AccountMistakeConfirmation','AccountMistakeAttachment']){
   assert.equal(main.prepare('SELECT count(*) AS n FROM '+name).get().n,0);
 }
 main.exec('DROP TRIGGER synthetic_fail');
 const code=`
  import {parentPort,workerData} from 'node:worker_threads';
  import {DatabaseSync} from 'node:sqlite';
  const {saveMistakeBatch}=await import(workerData.module);
  const ai=new DatabaseSync(workerData.ai);
  try{
   parentPort.postMessage(saveMistakeBatch(ai,workerData.main,workerData.catalog,'a','job',workerData.key,workerData.input,{attachmentIds:new Set(),mistakeIds:new Set()}));
  } finally{ai.close();}
 `;
 const concurrent=()=>new Promise((ok,bad)=>{
   const worker=new Worker(new URL('data:text/javascript,'+encodeURIComponent(code)),{workerData:{
     module:new URL('../src/lib/w3-ai/mistake-batch.mjs',import.meta.url).href,
     ai:aiPath,main:mainPath,catalog:catPath,key,input}});
   worker.once('message',ok);worker.once('error',bad);
 });
 const claims=await Promise.all([concurrent(),concurrent()]);
 assert.deepEqual(claims.map(x=>x.status).sort(),[200,201]);
 assert.deepEqual(claims[0].data,claims[1].data);
 const saved=claims.find(x=>x.status===201);
 assert.equal(saved.status,201);
 assert.deepEqual(save().data,saved.data);
 assert.equal(save().status,200);
 assert.equal(save({...input,catalogVersion:'mismatch'}).error,'IDEMPOTENCY_CONFLICT');
 assert.equal(save(input,randomUUID()).error,'SOURCE_ALREADY_CONFIRMED');
 assert.equal(main.prepare('SELECT count(*) AS n FROM AccountMistake').get().n,3);
 const history=main.prepare('SELECT snapshot FROM AccountMistakeHistory ORDER BY json_extract(snapshot,\'$.aiProvenance.questionId\')').all();
 assert.deepEqual(history.map(r=>JSON.parse(r.snapshot).aiProvenance.questionId),[1,2,3]);
 assert.throws(()=>main.exec('DELETE FROM AiMistakeBatchItem'),/IMMUTABLE/);
 ai.prepare("INSERT INTO AiLiveVersion(owner,job,version,origin,payload) VALUES('a','job',3,'MANUAL_REVIEW',?)").run(payload);
 assert.deepEqual(save().data,saved.data);
 assert.equal(save(input,randomUUID()).error,'REVISION_CONFLICT');
 assert.equal(ai.prepare('SELECT payload FROM AiLiveVersion WHERE version=1').get().payload,payload);
 assert.deepEqual(main.prepare('PRAGMA foreign_key_check').all(),[]);
 }finally{ai.close();main.close();cat.close();}
});
