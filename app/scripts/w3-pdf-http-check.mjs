import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';

const workspace = resolve(process.argv[2]);
const python = process.argv[3];
assert.ok(python, 'Provide workspace and Python paths');
const fixture = mkdtempSync(join(tmpdir(),'w3-pdf-http-'));
const archives = join(workspace,'W3-T05-offline','real-baseline-02');
const archiveNames = ['S04-control','S02-control','S02-improved','S05-control','S05-improved','H01-improved'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==','base64');
const archiveManifest = join(fixture,'archive.json');
const manifest = {};
const images = archiveNames.map((name,index) => {
  const bytes = Buffer.concat([png,Buffer.from([index])]);
  const file = name+'-raw.txt';
  copyFileSync(join(archives,file),join(fixture,file));
  manifest[hash(bytes)] = {file,sha256:hash(readFileSync(join(fixture,file)))};
  return bytes;
});
writeFileSync(archiveManifest,JSON.stringify(manifest));
mkdirSync(join(fixture,'attachments'));
const dbPath = join(fixture,'auth.sqlite');
const db = new DatabaseSync(dbPath);
for (const item of readdirSync('prisma/migrations',{withFileTypes:true}).filter(d=>d.isDirectory()).sort((a,b)=>a.name.localeCompare(b.name))) {
  db.exec(readFileSync(join('prisma/migrations',item.name,'migration.sql'),'utf8'));
}
const accounts = ['pdf-test-a','pdf-test-b'].map(name => {
  const id = randomUUID();
  const accountId = randomUUID();
  const accessToken = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO User(id,name,examDate) VALUES(?,?,CURRENT_TIMESTAMP)').run(id,name);
  db.prepare('INSERT INTO Account(id,userId,loginName,passwordHash) VALUES(?,?,?,?)').run(accountId,id,name,'synthetic');
  db.prepare('INSERT INTO AccountSession(id,accountId,tokenHash,expiresAt) VALUES(?,?,?,?)').run(randomUUID(),accountId,
    createHash('sha256').update('bearer\0'+accessToken).digest('hex'),new Date(Date.now()+3600000).toISOString());
  return {user:{id},accessToken};
});
db.close();
const socket = createServer();
await new Promise((ok,error) => socket.listen(0,'127.0.0.1',ok).once('error',error));
const port = socket.address().port;
await new Promise(ok => socket.close(ok));
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(?:path|systemroot|windir|temp|tmp|userprofile|comspec|pathext)$/i.test(name)));
Object.assign(env,{
  DATABASE_URL:'file:'+dbPath.replaceAll('\\','/'), W2_AUTH_PROFILE:'integration',
  W2_PRIVATE_ATTACHMENT_ROOT:join(fixture,'attachments'),
  W3_AI_MODE:'archive-replay', W3_AI_ISOLATED_STORE:join(fixture,'w3-ai-replay.sqlite'),
  W3_AI_REPLAY_MANIFEST:archiveManifest, DEEPSEEK_API_KEY:'', MISTAKE_AI_API_KEY:'', MISTAKE_AI_MODEL:'',
  W3_PDF_PRIVATE_ROOT:join(fixture,'private'), W3_PDF_PYTHON:python,
  W3_PDF_EXTRACTOR:join(workspace,'W3-阶段五-T06','prototype.py'),
  W3_PDF_OCR_EVIDENCE:join(workspace,'W3-T06-offline','stage3-ocr'),
  PYTHONDONTWRITEBYTECODE:'1', NEXT_TELEMETRY_DISABLED:'1',
});
const children = [
  spawn(process.execPath,process.env.W3_TEST_PRODUCTION === '1'
    ? ['scripts/start-web.mjs']
    : ['node_modules/next/dist/bin/next','dev','--webpack','--hostname','127.0.0.1','--port',String(port)],
    {env:{...env,HOSTNAME:'127.0.0.1',PORT:String(port)},stdio:'inherit'}),
  spawn(process.execPath,['scripts/w3-pdf-worker.mjs'],{env,stdio:'inherit'}),
  spawn(process.execPath,['scripts/w3-ai-replay-worker.mjs'],{env,stdio:'inherit'}),
  spawn(process.execPath,['scripts/w2-intake-worker.mjs'],{env,stdio:'inherit'}),
];
const base = 'http://127.0.0.1:'+port+'/api/v1/';
async function call(path,code,{who,method='GET',body,key=randomUUID()}={}) {
  const headers = {};
  if (who) Object.assign(headers,{Authorization:'Bearer '+who.accessToken,'X-Expected-User-Id':who.user.id});
  if (method!=='GET') headers['Idempotency-Key']=key;
  if (body && !(body instanceof FormData)) {
    headers['Content-Type']='application/json';
    body=JSON.stringify(body);
  }
  const response = await fetch(base+path,{headers,method,body,signal:AbortSignal.timeout(60000)});
  assert.equal(response.status,code,path+' '+(response.status===code?'':await response.text()));
  if (path.startsWith('pdf-')) assert.equal(response.headers.get('cache-control'),'private, no-store');
  if (code >= 400) {
    await response.body?.cancel();
    return;
  }
  return response.headers.get('content-type')?.includes('json') ? (await response.json()).data : Buffer.from(await response.arrayBuffer());
}
try {
  for (let n=0;;n++) {
    assert.ok(n<100 && children.every(p=>p.exitCode===null),'Next or Worker unavailable');
    try { await fetch(base+'pdf-sources',{signal:AbortSignal.timeout(2500)}); break; } catch { await delay(300); }
  }
  const [a,b] = accounts;
  const corrupt = new FormData();
  corrupt.set('file',new Blob(['%PDF-1.4 corrupt'],{type:'application/pdf'}),'corrupt.pdf');
  const badSource = await call('pdf-sources',201,{who:a,method:'POST',body:corrupt});
  const failed = await call('pdf-extractions',202,{who:a,method:'POST',body:{sourceId:badSource.sourceId}});
  const failedPath='pdf-extractions/'+failed.jobId;
  for (let n=0;;n++) {
    assert.ok(n<60,'Corrupt PDF did not finish');
    if ((await call(failedPath,200,{who:a})).status==='FAILED') break;
    await delay(350);
  }
  const retryKey=randomUUID();
  await call(failedPath+'/retry',404,{who:b,method:'POST',body:{}});
  const retry=await call(failedPath+'/retry',202,{who:a,method:'POST',body:{},key:retryKey});
  assert.notEqual(retry.jobId,failed.jobId);
  assert.equal((await call(failedPath+'/retry',202,{who:a,method:'POST',body:{},key:retryKey})).jobId,retry.jobId);
  console.log('Corrupt PDF PASS failure, ownership and retry idempotency');
  for (const id of ['S02','S03']) {
    const bytes = readFileSync(join(workspace,'W3-B.T06','samples','PDF-'+id+'.pdf'));
    const upload = new FormData();
    upload.set('file',new Blob([bytes],{type:'application/pdf'}),id+'.pdf');
    const key = randomUUID();
    const {sourceId} = await call('pdf-sources',201,{who:a,method:'POST',body:upload,key});
    assert.equal((await call('pdf-sources',201,{who:a,method:'POST',body:upload,key})).sourceId,sourceId);
    await call('pdf-assets/'+sourceId,404,{who:b});
    assert.deepEqual(await call('pdf-assets/'+sourceId,200,{who:a}),bytes);
    const {jobId} = await call('pdf-extractions',202,{who:a,method:'POST',body:{sourceId}});
    const path = 'pdf-extractions/'+jobId;
    await call(path,404,{who:b});
    for (let n=0;;n++) {
      assert.ok(n<150,'Worker did not finish');
      const current = await call(path,200,{who:a});
      if (['QUEUED','RUNNING'].includes(current.status)) { await delay(350); continue; }
      assert.equal(current.status,'PARTIAL',JSON.stringify(current.failure));
      break;
    }
    const preview = await call(path+'/preview',200,{who:a});
    const q = preview.candidate.questions[0];
    assert.ok(q.sourceImageRefs.length);
    assert.ok(!Object.hasOwn(q,'pdfAnswer'));
    const imageId=q.sourceImageRefs[0].attachmentId;
    await call('pdf-assets/'+imageId,404,{who:b});
    assert.ok((await call('pdf-assets/'+imageId,200,{who:a})).length);
    const draft=await call(path+'/draft',200,{who:a});
    assert.equal(draft.answers.find(answer=>answer.questionId===q.questionId).pdfAnswer,null);
    const edit={revision:draft.preview.revision,edits:[{questionId:q.questionId,unitId:null,
      manualAnswer:'reviewed fixture',stem:[{type:'text',text:'Corrected stem'}],
      derivation:[{type:'text',text:'Corrected derivation'}]}]};
    const patched=await call(path+'/draft',200,{who:a,method:'PATCH',body:edit});
    await call(path+'/draft',409,{who:a,method:'PATCH',body:edit});
    assert.equal(patched.preview.candidate.questions[0].stem[0].text,'Corrected stem');
    assert.equal(patched.preview.candidate.questions[0].derivation[0].text,'Corrected derivation');
    const confirm={revision:patched.preview.revision,selectedQuestionIds:[q.questionId],acceptPartial:true};
    const saveKey=randomUUID();
    const saved=await call(path+'/confirm',201,{who:a,method:'POST',body:confirm,key:saveKey});
    assert.equal((await call(path+'/confirm',201,{who:a,method:'POST',body:confirm,key:saveKey})).questionSetId,saved.questionSetId);
    assert.equal((await call(path,200,{who:a})).status,'SAVED');
    const setPath = 'pdf-sets/'+saved.questionSetId;
    const list = await call('pdf-sets',200,{who:a});
    assert.ok(list.items.some(item=>item.questionSetId===saved.questionSetId));
    assert.equal((await call('pdf-sets',200,{who:b})).items.length,0);
    const detail = await call(setPath,200,{who:a});
    assert.equal(detail.questions[0].stem[0].text,'Corrected stem');
    assert.equal(detail.questions[0].derivation[0].text,'Corrected derivation');
    assert.equal(detail.answers.find(answer=>answer.questionId===q.questionId && answer.unitId===null).manualAnswer,'reviewed fixture');
    assert.deepEqual(detail.questions[0].sourcePageNumbers,q.sourcePageNumbers);
    assert.deepEqual(detail.questions[0].sourceImageRefs,q.sourceImageRefs);
    assert.deepEqual(await call(setPath+'/questions/'+q.questionId,200,{who:a}),detail.questions[0]);
    const savedDraft = await call(path+'/draft',200,{who:a});
    assert.equal(savedDraft.answers.find(answer=>answer.questionId===q.questionId).manualAnswer,'reviewed fixture');
    await call(setPath,404,{who:b});
    const attempt = await call(setPath+'/attempts',201,{who:a,method:'POST',body:{}});
    const attemptPath = 'pdf-attempts/'+attempt.attemptId;
    const response = {revision:1,responses:[{questionId:q.questionId,unitId:null,answer:'practice response'}]};
    await call(attemptPath,200,{who:a,method:'PATCH',body:response});
    await call(attemptPath,409,{who:a,method:'PATCH',body:response});
    await call(attemptPath,404,{who:b});
    const restored = await call(attemptPath,200,{who:a});
    assert.deepEqual(restored.responses,response.responses);
    assert.deepEqual(restored.questions,detail.questions);
    assert.equal((await call(setPath+'/attempts',201,{who:a,method:'POST',body:{}})).responses.length,0);
    console.log(id+' PASS owner-scoped set list/detail, review readback and independent attempt snapshot');
    console.log(id+' PASS upload, owner isolation, worker, preview, correction, revision and save replay');
  }
  const [owner,other] = accounts;
  await call('auth/session',200,{who:owner});
  async function waitJob(path) {
    for (let index=0;index<60;index++) {
      const result=await call(path,200,{who:owner});
      if (result.status === 'READY' || result.status === 'FAILED') return result;
      await delay(250);
    }
    assert.fail('Worker timed out for '+path);
  }
  for (const [index,name] of archiveNames.entries()) {
    const body = new FormData();
    body.append('file',new Blob([images[index]],{type:'image/png'}),'archive.png');
    const attachment = await call('attachments',201,{who:owner,method:'POST',body});
    const input = {attachmentId:attachment.attachmentId};
    const key = randomUUID();
    const ai = await call('ai-intake',202,{who:owner,method:'POST',body:input,key});
    assert.equal((await call('ai-intake',200,{who:owner,method:'POST',body:input,key})).jobId,ai.jobId);
    const aiPath = 'ai-intake/'+ai.jobId;
    await call(aiPath,404,{who:other});
    await call('attachments/'+attachment.attachmentId+'/content',404,{who:other});
    assert.deepEqual(await call('attachments/'+attachment.attachmentId+'/content',200,{who:owner}),images[index]);
    if (!index) {
      const w2=await call('intake-batches',202,{who:owner,method:'POST',body:{attachmentIds:[attachment.attachmentId]}});
      assert.equal((await waitJob('intake-jobs/'+w2.jobId)).status,'READY');
    }
    let result = await waitJob(aiPath);
    if (name === 'S05-control') {
      assert.equal(result.status,'FAILED');
      manifest[hash(images[index])] = manifest[hash(images[archiveNames.indexOf('S05-improved')])];
      writeFileSync(archiveManifest,JSON.stringify(manifest));
      await call(aiPath+'/retry',202,{who:owner,method:'POST'});
      result = await waitJob(aiPath);
    }
    assert.equal(result.status,'READY');
    const original = JSON.parse(JSON.parse(readFileSync(join(fixture,manifest[hash(images[index])].file),'utf8')).choices[0].message.tool_calls[0].function.arguments);
    assert.deepEqual(result.questions,original.questions);
    const edit={version:result.version,questions:structuredClone(result.questions)};
    edit.questions[0].units[0].reasoning+=' [复核]';
    await call(aiPath+'/review',404,{who:other,method:'POST',body:edit});
    await call(aiPath+'/review',200,{who:owner,method:'POST',body:edit});
    await call(aiPath+'/review',409,{who:owner,method:'POST',body:edit});
    assert.deepEqual((await call(aiPath+'?version=1',200,{who:owner})).questions,result.questions);
    assert.deepEqual((await call(aiPath+'?version=2',200,{who:owner})).questions,edit.questions);
    console.log(name+' PASS AI replay, account isolation, immutable review and formula fidelity');
  }
  console.log('PASS unified PDF, AI archive replay and W2 HTTP');
} finally {
  for (const child of children) child.kill();
}
