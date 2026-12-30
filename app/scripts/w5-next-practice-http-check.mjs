import assert from 'node:assert/strict';
import sharp from 'sharp';
import {spawn} from 'node:child_process';
import {createHash,randomBytes,randomUUID,scryptSync} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {createServer} from 'node:net';
import {pathToFileURL} from 'node:url';

const {syntheticMaterialImage:fixture}=await import(pathToFileURL(resolve('src/lib/w5/material-fixtures.mjs')).href);
const dir=mkdtempSync(join(tmpdir(),'w5-next-practice-http-'));
const artifactDir=process.env.W5_E2E_OUT_DIR;
let server,db; let requests=0;
const requestEvidence=[];
try{
  const auth=join(dir,'auth.sqlite'),material=join(dir,'material.w5.sqlite'),knowledge=join(dir,'knowledge.sqlite');
  const accountDb=new DatabaseSync(auth);
  for(const d of readdirSync('prisma/migrations',{withFileTypes:true}).filter(d=>d.isDirectory()).sort((a,b)=>a.name.localeCompare(b.name)))accountDb.exec(readFileSync(join('prisma/migrations',d.name,'migration.sql'),'utf8'));
  const testPassword=randomBytes(24).toString('base64url');
  const accounts=['w5-practice-a','w5-practice-b'].map(name=>{
    const id=randomUUID(),accountId=randomUUID(),token=randomBytes(32).toString('base64url');
    accountDb.prepare('INSERT INTO User(id,name,examDate) VALUES(?,?,CURRENT_TIMESTAMP)').run(id,name);
    const salt=randomBytes(16);
    const verifier=scryptSync(testPassword,salt,64,{N:131072,r:8,p:1,maxmem:167772160});
    accountDb.prepare('INSERT INTO Account(id,userId,loginName,passwordHash) VALUES(?,?,?,?)').run(accountId,id,name,`scrypt-v2:131072:8:1:${salt.toString('hex')}:${verifier.toString('hex')}`);
    accountDb.prepare('INSERT INTO AccountSession(id,accountId,tokenHash,expiresAt) VALUES(?,?,?,?)').run(randomUUID(),accountId,createHash('sha256').update('bearer\0'+token).digest('hex'),new Date(Date.now()+3600000).toISOString());
    return {id,token,name,accountId};
  });
  // Synthetic W3/W4 authority fixture: a confirmed AccountMistake linked to a stable W4 node.
  const authorityMistakeId='w5-mistake-projection-fixture';
  accountDb.prepare("INSERT INTO Subject(id,name) VALUES('math','数学')").run();
  accountDb.prepare("INSERT INTO KnowledgeNode(id,subjectId,name) VALUES('math-continuity','math','连续性')").run();
  accountDb.prepare("INSERT INTO AccountMistake(id,userId,subjectId,title,content,updatedAt) VALUES(?,?,'math',?,?,CURRENT_TIMESTAMP)").run(authorityMistakeId,accounts[0].id,'合成权威错题：连续性','求 f(x) 在 x=0 处的连续性类型。');
  accountDb.prepare("INSERT INTO AccountMistakeNode(mistakeId,nodeId) VALUES(?, 'math-continuity')").run(authorityMistakeId);
  accountDb.prepare("INSERT INTO AccountMistakeConfirmation(userId,actionId,requestHash,mistakeId) VALUES(?, 'w5-authority-confirm-fixture', 'synthetic-confirmed', ?)").run(accounts[0].id,authorityMistakeId);
  accountDb.prepare("INSERT INTO KnowledgeNode(id,subjectId,name) VALUES('math-limits','math','极限')").run();
  const selectedMistakes = [authorityMistakeId];
  for (let i=1;i<=50;i++) {
    const id='w5-selected-'+i, owner=accounts[i===50 ? 1 : 0].id;
    const content=i===1 ? JSON.stringify({units:[
      {prompt:'[合成验收] 题目\n1. 选择正确答案：A.1 B.2',latex:String.raw`\lim_{x\to0}x`,answer:'P1_PRIVATE_ANSWER $x^2$',reasoning:'P1_PRIVATE_REASON'},
      {prompt:'{x∈ℝ}\n2. **计算**下列分式',latex:String.raw`\frac{1}{x+1}`,answer:'P1_PRIVATE_UNIT_2',reasoning:'P1_PRIVATE_EXPLANATION_2'},
    ]}) : '合成题干 '+i;
    accountDb.prepare("INSERT INTO AccountMistake(id,userId,subjectId,title,content,updatedAt) VALUES(?,?,'math',?,?,CURRENT_TIMESTAMP)").run(id,owner,id,content);
    accountDb.prepare("INSERT INTO AccountMistakeNode(mistakeId,nodeId) VALUES(?, 'math-limits')").run(id);
    accountDb.prepare("INSERT INTO AccountMistakeConfirmation(userId,actionId,requestHash,mistakeId) VALUES(?,?, 'synthetic-confirmed', ?)").run(owner,id,id);
    if(i<50) selectedMistakes.push(id);
  }
  const w3AttachmentId='w3-local-attachment-fixture';
  const w3AttachmentBytes=fixture('retryOnce').bytes;
  accountDb.prepare("INSERT INTO Attachment(id,userId,storageKey,mimeType,byteSize,sha256,state,createdAt,updatedAt) VALUES(?,?,?,?,?,?,'READY',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)").run(w3AttachmentId,accounts[0].id,'w3-local-attachment-fixture','image/png',w3AttachmentBytes.length,createHash('sha256').update(w3AttachmentBytes).digest('hex'));
  accountDb.prepare('INSERT INTO AccountMistakeAttachment(userId,mistakeId,attachmentId,position) VALUES(?,?,?,0)').run(accounts[0].id,'w5-selected-1',w3AttachmentId);
  accountDb.close();
  const w4=new DatabaseSync(knowledge);
  w4.exec(readFileSync('src/lib/w4/schema.sql','utf8'));
  w4.exec(`BEGIN;
    INSERT INTO knowledge_system(id,key,subject_id,name,is_active,created_at)
      VALUES('math-system','math','math','合成数学',1,CURRENT_TIMESTAMP);
    INSERT INTO knowledge_version(id,system_id,version,status,mode,source_kind,source_ref,snapshot_hash,created_at)
      VALUES('v1','math-system',1,'DRAFT','replace','synthetic','practice-http','fixture',CURRENT_TIMESTAMP);
    INSERT INTO standard_node(id,system_id,created_at) VALUES
      ('math-limits','math-system',CURRENT_TIMESTAMP),('math-continuity','math-system',CURRENT_TIMESTAMP),
      ('math-sides','math-system',CURRENT_TIMESTAMP);
    INSERT INTO knowledge_version_node(version_id,node_id,sibling_order,title,definition,formula) VALUES
      ('v1','math-limits',1,'极限','',''),('v1','math-continuity',2,'连续性','',''),('v1','math-sides',3,'左右极限','','');
    UPDATE knowledge_version SET status='PUBLISHED' WHERE id='v1';
    UPDATE knowledge_system SET current_version_id='v1' WHERE id='math-system';
    COMMIT;`);
  w4.close();
  const socket=createServer();await new Promise((ok,bad)=>socket.listen(0,'127.0.0.1',ok).once('error',bad));const port=socket.address().port;await new Promise(ok=>socket.close(ok));
  mkdirSync(join(dir,'w2'));
  writeFileSync(join(dir,'w2','w3-local-attachment-fixture'),w3AttachmentBytes);
  const browser=[process.env.W5_BROWSER,join(process.env.ProgramFiles??'','Google','Chrome','Application','chrome.exe'),join(process.env['ProgramFiles(x86)']??'','Microsoft','Edge','Application','msedge.exe')].find(x=>x&&existsSync(x));
  const env=Object.fromEntries(Object.entries(process.env).filter(([n])=>/^(path|home|tmp|temp|systemroot|windir|programfiles|programfiles\(x86\))$/i.test(n)));
  Object.assign(env,{DATABASE_URL:'file:'+auth,W2_AUTH_PROFILE:'integration',W2_PRIVATE_ATTACHMENT_ROOT:join(dir,'w2'),W3_PDF_PRIVATE_ROOT:join(dir,'pdf'),W4_KNOWLEDGE_DB_PATH:knowledge,W5_MATERIAL_DB_PATH:material,W5_BROWSER:browser??'',DEEPSEEK_API_KEY:'',MISTAKE_AI_API_KEY:'',NEXT_TELEMETRY_DISABLED:'1',HOSTNAME:'127.0.0.1',PORT:String(port)});
  Object.assign(env,{W3_AI_MODE:'archive-replay',W3_AI_ISOLATED_STORE:join(dir,'w3-ai-replay.sqlite')});
  env.W4_KNOWLEDGE_ASSET_SOURCE='w3';
  const authBefore=createHash('sha256').update(readFileSync(auth)).digest('hex');
  const startServer=()=>spawn(process.execPath,['scripts/start-web.mjs'],{env,stdio:'inherit'});
  server=startServer();
  const base='http://127.0.0.1:'+port+'/api/v1/', [a,b]=accounts;
  async function call(method,path,status,who=a,body,key=randomUUID(),expected=who?.id){
    const h={};if(who)h.Authorization='Bearer '+who.token;if(expected)h['X-Expected-User-Id']=expected;if(method!=='GET'&&key){h['Idempotency-Key']=key;}if(body!==undefined)h['Content-Type']='application/json';
    // Represent the TLS terminator only on the isolated loopback fixture.
    if(path==='auth/token')h['X-Forwarded-Proto']='https';
    const res=await fetch(base+path,{method,headers:h,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000)});requests++;
    const type=res.headers.get('content-type')||'';const v=type.includes('json')?await res.json():Buffer.from(await res.arrayBuffer());
    requestEvidence.push({
      method,path,account:who?.id===a.id?'A':who?.id===b.id?'B':'anonymous',
      expected:status,status:res.status,code:v?.error?.code??null,
      cacheControl:res.headers.get('cache-control'),
      responseBytes:Buffer.isBuffer(v)?v.length:Buffer.byteLength(JSON.stringify(v)),
    });
    assert.ok([status].flat().includes(res.status),method+' '+path+' '+res.status+' '+JSON.stringify(v).slice(0,800));
    if(path.startsWith('practice/'))assert.equal(res.headers.get('cache-control'),'private, no-store');
    return res.status>=400?v.error:(type.includes('json')?(v.data??v):v);
  }
  async function waitForServer(){
    for(let i=0;;i++){
      assert.ok(i<160&&server.exitCode===null);
      try{await fetch(base+'auth/session',{signal:AbortSignal.timeout(2000)});break;}
      catch{await delay(250);}
    }
  }
  await waitForServer();
  assert.equal((await call('GET','auth/session',200)).user.id,a.id);
  for(const verb of ['GET','POST','PUT'])assert.equal((await call(verb,'practice/sets'+(verb==='GET'?'':'/from-material'),401,null,verb==='GET'?undefined:{})).code,'SESSION_INVALID');
  assert.equal((await call('POST','practice/sets/from-material',401,a,{materialSetId:'x',materialSetRevision:1},randomUUID(),b.id)).code,'SESSION_INVALID');
  assert.equal(existsSync(material),false,'unauthenticated traffic must not create material DB');
  assert.deepEqual((await call('GET','practice/sets',200)).items,[]);
  console.log('PASS unauthenticated practice verbs/owner mismatch, empty list 200');
  const path='practice/';
  async function upload(variant,who=a){
    const f=fixture(variant),body={fileName:f.fileName,mimeType:f.mimeType,contentBase64:f.contentBase64};
    const value=await call('POST',path+'material-images',201,who,body);
    assert.equal(value.sha256,f.sha256);return value;
  }
  async function waitJob(id,expected){for(let i=0;i<120;i++){const j=await call('GET',path+'material-jobs/'+id,200);if(!['QUEUED','PROCESSING'].includes(j.status)){assert.equal(j.status,expected,JSON.stringify(j.failure));return j;}await delay(150);}assert.fail('material worker timeout');}
  const image=await upload('partial');
  const queued=await call('POST',path+'material-jobs',202,a,{attachmentId:image.id,mode:'ARCHIVE_REPLAY'});
  const job=await waitJob(queued.id,'PARTIAL');
  const q=job.questions.find(q=>q.status==='INCOMPLETE'),complete=job.questions.find(q=>q.status==='COMPLETE');
  const supplement=await upload('ready');
  const fig=q.content.figures.find(f=>f.role==='REQUIRED');
  await call('POST',path+'material-jobs/'+job.id+'/questions/'+q.id+'/figures/'+fig.id+'/supplement',200,a,{expectedRevision:q.revision,attachmentId:supplement.id});
  // Practice snapshot image blocks carry the owner-scoped material image id.
  // The shared attachment content endpoint resolves it only for the owner;
  // a real W2/W3 Attachment (seeded above) keeps precedence and still works.
  const materialImageRes=await fetch(base+'attachments/'+supplement.id+'/content',{headers:{Authorization:'Bearer '+a.token},signal:AbortSignal.timeout(15000)});requests++;
  assert.equal(materialImageRes.status,200);
  assert.equal(materialImageRes.headers.get('content-type'),'image/png');
  assert.equal(materialImageRes.headers.get('content-length'),String(fixture('ready').bytes.length));
  assert.equal(materialImageRes.headers.get('cache-control'),'private, no-store');
  assert.equal(materialImageRes.headers.get('x-content-type-options'),'nosniff');
  assert.equal(materialImageRes.headers.get('etag'),'"sha256-'+fixture('ready').sha256+'"');
  assert.deepEqual(Buffer.from(await materialImageRes.arrayBuffer()),fixture('ready').bytes);
  assert.equal((await call('GET','attachments/'+supplement.id+'/content',404,b)).code,'RESOURCE_NOT_FOUND');
  assert.equal((await call('GET','attachments/'+supplement.id+'/content',401,null)).code,'SESSION_INVALID');
  assert.equal((await call('GET','attachments/'+supplement.id+'/content',401,a,undefined,randomUUID(),b.id)).code,'SESSION_INVALID');
  const w3Res=await fetch(base+'attachments/'+w3AttachmentId+'/content',{headers:{Authorization:'Bearer '+a.token},signal:AbortSignal.timeout(15000)});requests++;
  assert.equal(w3Res.status,200);
  assert.deepEqual(Buffer.from(await w3Res.arrayBuffer()),w3AttachmentBytes);
  assert.equal((await call('GET','attachments/'+w3AttachmentId+'/content',404,b)).code,'RESOURCE_NOT_FOUND');
  console.log('PASS attachment compatibility: own material image 200/sha; cross-account, anonymous, wrong-observer 404/401; W3 attachment precedence');
  const current=await call('GET',path+'material-jobs/'+job.id,200);
  const materialKey=randomUUID(),materialBody={title:'W5 formal material mapping',jobId:job.id,expectedJobRevision:current.revision,questionIds:[complete.id,q.id]};
  const materialSet=await call('POST',path+'question-sets',201,a,materialBody,materialKey);
  assert.equal(materialSet.items.length,2);
  console.log('PASS material fixture job READY and owned formal set',materialSet.id);
  assert.equal((await call('POST',path+'sets/from-material',400,a,{materialSetId:materialSet.id})).code,'INVALID_REQUEST');
  const mapKey=randomUUID(),mapBody={materialSetId:materialSet.id,materialSetRevision:materialSet.revision};
  const set=await call('POST',path+'sets/from-material',201,a,mapBody,mapKey);
  assert.deepEqual(await call('POST',path+'sets/from-material',201,a,mapBody,mapKey),set);
  assert.equal((await call('POST',path+'sets/from-material',409,a,{...mapBody,materialSetRevision:2},mapKey)).code,'IDEMPOTENCY_CONFLICT');
  assert.equal(set.revision,1);assert.equal(set.title,materialSet.title);assert.equal(set.items.length,2);
  const mappedQ=set.items.find(x=>x.id===q.id),mappedComplete=set.items.find(x=>x.id===complete.id);
  assert.ok(mappedQ.blocks.some(x=>x.kind==='image'&&x.value===supplement.id));
  assert.ok(mappedComplete.blocks.some(x=>x.kind==='text'&&x.value.includes(complete.content.stem[0].value)));
  assert.deepEqual(mappedQ.source,{kind:'question-set',id:materialSet.id,revision:materialSet.revision});
  assert.equal(mappedQ.referenceRevision,1);
  const listed=await call('GET',path+'sets',200);assert.deepEqual(listed.items,[set]);
  assert.deepEqual(await call('GET',path+'sets/'+set.id,200),set);
  assert.deepEqual((await call('GET',path+'sets',200,b)).items,[]);
  await call('GET',path+'sets/'+set.id,404,b);
  await call('POST',path+'sets/from-material',404,b,mapBody);
  console.log('PASS from-material mapping, list, replay/conflict, cross-account 404');
  const mistakeBody={subjectId:'math',catalogVersion:'v1',nodeIds:['math-continuity'],limit:20};
  const reviewPath=path+'question-reviews';
  const diagram=await sharp(Buffer.from('<svg width="240" height="90" xmlns="http://www.w3.org/2000/svg"><path d="M10 80L60 10L220 80Z" fill="none" stroke="blue" stroke-width="4"/></svg>')).png().toBuffer();
  const figure=await call('POST',path+'material-images',201,a,{
    fileName:'triangle.png',mimeType:'image/png',contentBase64:diagram.toString('base64'),
  });
  const publicUnits=[
    {kind:'text',value:'[合成验收] 题目\n1. 选择正确答案：A.1 B.2'},
    {kind:'latex',value:String.raw`\lim_{x\to0}x`},
    {kind:'text',value:'{x∈ℝ}\n2. **计算**下列分式'},
    {kind:'latex',value:String.raw`\frac{1}{x+1}`},
    {kind:'image',value:figure.id},
  ];
  const reviewBody=(mistakeId,blocks,extra={})=>({subjectId:'math',catalogVersion:'v1',mistakeId,sourceRevision:1,action:'APPROVE',blocks,...extra});
  assert.equal((await call('POST',path+'sets',409,a,mistakeBody)).code,'QUESTION_REVIEW_REQUIRED');
  assert.deepEqual((await call('GET',reviewPath,200)).items,[]);
  const firstReview=await call('POST',reviewPath,201,a,reviewBody(authorityMistakeId,[{kind:'text',value:'求 f(x) 在 x=0 处的连续性类型。'}]));
  assert.equal(firstReview.kind,'reviewed-question');assert.equal(firstReview.status,'APPROVED');
  for(const id of selectedMistakes){
    if(id===authorityMistakeId)continue;
    if(id==='w5-selected-1'){
      const duplicate=await upload('retryOnce');
      await call('POST',reviewPath,409,a,reviewBody(id,[{kind:'image',value:duplicate.id}]));
      await call('POST',reviewPath,409,a,reviewBody(id,[{kind:'image',value:w3AttachmentId}]));
      const approved=await call('POST',reviewPath,201,a,reviewBody(id,publicUnits,{referenceText:'P1_PRIVATE_ANSWER $x^2$ P1_PRIVATE_REASON'}));
      assert.equal(approved.figures[0].sha256,createHash('sha256').update(diagram).digest('hex'));
    }else{
      await call('POST',reviewPath,201,a,reviewBody(id,[{kind:'text',value:'合成公共题干 '+id.split('-').at(-1)}]));
    }
  }
  const mistakeSet=await call('POST',path+'sets',201,a,mistakeBody);
  assert.equal(mistakeSet.revision,1);assert.equal(mistakeSet.items.length,1);
  assert.deepEqual(mistakeSet.items[0].source,{kind:'mistake',id:authorityMistakeId,revision:1});
  assert.ok(mistakeSet.items[0].blocks.some(x=>x.kind==='text'&&x.value.includes('求 f(x)')));
  assert.ok((await call('GET',path+'sets',200)).items.some(x=>x.id===mistakeSet.id));
  assert.equal((await call('GET',path+'sets/'+mistakeSet.id,404,b)).code,'RESOURCE_NOT_FOUND');
  console.log('PASS W3/W4 read-only authority projection creates mistake practice',mistakeSet.id);
  const batchPath=path+'sets/from-mistakes';
  const batchBody={subjectId:'math',catalogVersion:'v1',title:' 已选错题 ',mistakeIds:[...selectedMistakes].reverse()};
  const listBefore=(await call('GET',path+'sets',200)).items.length;
  for(const ids of [[],[...selectedMistakes,'w5-selected-50'],[authorityMistakeId,authorityMistakeId]]) {
    await call('POST',batchPath,400,a,{...batchBody,mistakeIds:ids});
  }
  await call('POST',batchPath,409,a,{...batchBody,catalogVersion:'stale'});
  await call('POST',batchPath,404,a,{...batchBody,mistakeIds:[authorityMistakeId,'w5-selected-50']});
  await call('POST',batchPath,404,b,{...batchBody,mistakeIds:[authorityMistakeId]});
  assert.equal((await call('GET',path+'sets',200)).items.length,listBefore);
  const batchKey=randomUUID();
  const [batch,replayed]=await Promise.all([
    call('POST',batchPath,201,a,batchBody,batchKey),call('POST',batchPath,201,a,batchBody,batchKey),
  ]);
  assert.deepEqual(replayed,batch);
  assert.equal(batch.title,'已选错题');
  assert.deepEqual(batch.items.map(item=>item.source.id),batchBody.mistakeIds);
  assert.doesNotMatch(JSON.stringify(batch),/P1_PRIVATE/);
  assert.deepEqual(batch.items.find(item=>item.id==='w5-selected-1').blocks,publicUnits);
  assert.equal(batch.items.find(item=>item.id==='w5-selected-1').blocks[1].value,String.raw`\lim_{x\to0}x`);
  await call('POST',batchPath,409,a,{...batchBody,title:'异体'},batchKey);
  assert.equal((await call('GET',path+'sets',200)).items.length,listBefore+1);
  const one=await call('POST',batchPath,201,a,{...batchBody,mistakeIds:['w5-selected-1']});
  const archiveJob=await call('POST','ai-intake',202,a,{attachmentId:w3AttachmentId});
  const archive = new DatabaseSync(env.W3_AI_ISOLATED_STORE);
  try {
    archive.prepare("INSERT INTO AiReplayVersion(owner,job,version,origin,payload) VALUES(?,?,1,'AI_REPLAY',?)")
      .run(a.id,archiveJob.jobId,JSON.stringify({questions:[{id:1,units:[{prompt:'求极限',latex:'x^2',answer:'PRIVATE_ARCHIVE_ANSWER',reasoning:'PRIVATE_ARCHIVE_REASON'}]}]}));
    archive.prepare("UPDATE AiReplayJob SET status='READY', version=1 WHERE id=?").run(archiveJob.jobId);
  } finally { archive.close(); }
  const batchAttempt=await call('POST',path+'attempts',201,a,{setId:one.id,setRevision:1});
  const batchExport={title:'P1 公式与答案隔离',sections:['mistake','answer'],layout:'FOLLOW_QUESTION',
    setId:one.id,setRevision:1,attemptId:batchAttempt.id};
  assert.doesNotMatch(JSON.stringify(batchAttempt),/P1_PRIVATE/);
  assert.deepEqual((await call('GET',path+'attempts/'+batchAttempt.id+'/history',200)).references,[]);
  await call('GET',path+'attempts/'+batchAttempt.id+'/history',404,b);
  await call('POST',path+'export-preview',409,a,batchExport);
  await call('POST',path+'exports',409,a,batchExport);
  const concurrentAttempt=await call('POST',path+'attempts',201,a,{setId:one.id,setRevision:1});
  const sourceImagePath='attachments/'+w3AttachmentId+'/content';
  const diagramPath='attachments/'+figure.id+'/content';
  assert.deepEqual(await call('GET',diagramPath,200),diagram);
  await call('GET',diagramPath,404,b);
  await call('GET',diagramPath,401,null);
  console.log('PASS independent approved diagram is owner-only; original and copied source refused');
  assert.equal((await call('GET',sourceImagePath,409)).code,'PRACTICE_RESOURCE_PROTECTED');
  await call('GET',sourceImagePath,404,b);
  assert.equal((await call('GET','ai-intake/'+archiveJob.jobId+'?version=1',409)).code,'PRACTICE_RESOURCE_PROTECTED');
  await call('GET','ai-intake/'+archiveJob.jobId+'/history',409);
  await call('GET','ai-intake/'+archiveJob.jobId,404,b);
  for(const resource of ['assets/mistakes/w5-selected-1','assets/mistakes/w5-selected-1/history','../mistakes/w5-selected-1']){
    assert.equal((await call('GET',resource,409)).code,'PRACTICE_RESOURCE_PROTECTED');
    await call('GET',resource,404,b);
  }
  assert.match(JSON.stringify(await call('GET','assets/mistakes/'+authorityMistakeId,200)),/连续性/);
  assert.doesNotMatch(JSON.stringify(await call('GET',reviewPath,200)),/P1_PRIVATE/);
  const stopped=new Promise(resolve=>server.once('exit',resolve));
  server.kill();
  await Promise.race([stopped,delay(5000).then(()=>{throw Error('isolated Next did not stop');})]);
  server=startServer();
  await waitForServer();
  assert.equal((await call('GET',path+'attempts/'+concurrentAttempt.id,200)).status,'IN_PROGRESS');
  await call('GET',sourceImagePath,409);
  console.log('PASS process restart preserves the active attempt and source protection');
  await call('POST',path+'attempts/'+batchAttempt.id+'/submission',200,a,{expectedRevision:1});
  assert.deepEqual((await call('GET',path+'attempts/'+batchAttempt.id+'/history',200)).references,[]);
  await call('GET',sourceImagePath,409);
  const abandonPath=path+'attempts/'+concurrentAttempt.id+'/abandon';
  const abandonKey=randomUUID();
  const abandoned=await call('POST',abandonPath,200,a,{expectedRevision:1},abandonKey);
  assert.equal(abandoned.status,'ABANDONED');
  assert.deepEqual(await call('POST',abandonPath,200,a,{expectedRevision:1},abandonKey),abandoned);
  await call('POST',path+'attempts/'+concurrentAttempt.id+'/submission',409,a,{expectedRevision:abandoned.revision});
  assert.deepEqual(await call('GET',sourceImagePath,200),w3AttachmentBytes);
  assert.match(JSON.stringify(await call('GET','ai-intake/'+archiveJob.jobId+'?version=1',200)),/PRIVATE_ARCHIVE_ANSWER/);
  console.log('PASS same-source attempts keep the original attachment and submitted references protected until formal abandon');
  const batchHistory=await call('GET',path+'attempts/'+batchAttempt.id+'/history',200);
  assert.match(batchHistory.references[0].text,/P1_PRIVATE_ANSWER[\s\S]+P1_PRIVATE_REASON/);
  assert.deepEqual(batchHistory.autoGrades,[]);
  const selectedPreview=await call('POST',path+'export-preview',200,a,batchExport);
  assert.match(selectedPreview.references[0].text,/P1_PRIVATE_ANSWER/);
  const racingAttempt=await call('POST',path+'attempts',201,a,{setId:one.id,setRevision:1});
  const racePath=path+'attempts/'+racingAttempt.id;
  const terminals=await Promise.all(['submission','abandon'].map(operation=>
    call('POST',racePath+'/'+operation,[200,409],a,{expectedRevision:1})));
  const terminal=terminals.find(result=>result.status);
  assert.ok(['SUBMITTED','ABANDONED'].includes(terminal?.status));
  assert.equal(terminals.filter(result=>result.code==='REVISION_CONFLICT').length,1);
  assert.equal((await call('GET',racePath,200)).status,terminal.status);
  await call('GET',sourceImagePath,200);
  console.log('PASS competing submit and abandon have exactly one terminal result');
  const reviewRevoked=await call('POST',reviewPath,200,a,{subjectId:'math',catalogVersion:'v1',
    mistakeId:authorityMistakeId,sourceRevision:1,action:'REVOKE'});
  assert.equal(reviewRevoked.status,'REVOKED');
  assert.equal((await call('POST',path+'attempts',409,a,{setId:mistakeSet.id,setRevision:1})).code,'QUESTION_REVIEW_REQUIRED');
  await call('POST',reviewPath,201,a,reviewBody(authorityMistakeId,firstReview.blocks));
  console.log('PASS selected mistakes 1/50, ordered atomic batch, replay, owner isolation and submitted review-only basis');
  const start=await call('POST',path+'attempts',201,a,{setId:set.id,setRevision:1});
  assert.equal(start.status,'IN_PROGRESS');assert.equal(start.revision,1);assert.equal(start.items.length,2);
  const startedHistory=await call('GET',path+'attempts/'+start.id+'/history',200);
  assert.equal(startedHistory.attempt.id,start.id);
  assert.deepEqual(startedHistory.references,[]);
  assert.deepEqual(startedHistory.grades,[]);
  assert.deepEqual(startedHistory.autoGrades,[]);
  const seededId=complete.id;
  const editedSet=await call('PUT',path+'sets/'+set.id,200,a,{expectedRevision:1,title:'W5 practice v2',itemIds:[complete.id]});
  assert.equal(editedSet.revision,2);assert.equal(editedSet.items.length,1);
  assert.equal((await call('PUT',path+'sets/'+set.id,409,a,{expectedRevision:1,title:'stale',itemIds:[complete.id]})).code,'REVISION_CONFLICT');
  assert.deepEqual(await call('GET',path+'sets/'+set.id,200),editedSet);
  assert.equal((await call('GET',path+'attempts/'+start.id,200)).items.length,2,'attempt snapshot immutable');
  await call('GET',path+'attempts/'+start.id,404,b);await call('GET',path+'attempts/'+start.id+'/history',404,b);
  console.log('PASS attempt snapshot, immutable set v1, revision conflict, cross-account history');
  const answers=start.items.map((item,i)=>({itemId:item.id,text:i===0?'C':'C',attachmentIds:[]}));
  const saveKey=randomUUID(),saveBody={expectedRevision:1,answers};
  const saved=await call('PUT',path+'attempts/'+start.id+'/answers',200,a,saveBody,saveKey);
  assert.equal(saved.revision,2);assert.equal(saved.status,'IN_PROGRESS');
  assert.deepEqual(await call('PUT',path+'attempts/'+start.id+'/answers',200,a,saveBody,saveKey),saved);
  assert.equal((await call('PUT',path+'attempts/'+start.id+'/answers',409,a,{...saveBody,answers:[]},saveKey)).code,'IDEMPOTENCY_CONFLICT');
  const submitKey=randomUUID(),submitBody={expectedRevision:2};
  const submitted=await call('POST',path+'attempts/'+start.id+'/submission',200,a,submitBody,submitKey);
  assert.equal(submitted.status,'SUBMITTED');assert.equal(submitted.revision,3);
  assert.deepEqual(await call('POST',path+'attempts/'+start.id+'/submission',200,a,submitBody,submitKey),submitted);
  assert.equal((await call('PUT',path+'attempts/'+start.id+'/answers',409,a,{expectedRevision:3,answers:[]})).code,'INVALID_STATE');
  console.log('PASS draft save/submit replay, idempotency conflict, frozen submitted state');
  const refRevise=await call('POST',path+'attempts/'+start.id+'/references',201,a,{itemId:seededId,expectedRevision:1,text:'参考答案修订 v2（合成验收）'});
  assert.equal(refRevise.revision,2);
  assert.equal((await call('POST',path+'attempts/'+start.id+'/references',409,a,{itemId:seededId,expectedRevision:1,text:'stale'})).code,'REVISION_CONFLICT');
  const historyAfterRef=await call('GET',path+'attempts/'+start.id+'/history',200);
  assert.ok(historyAfterRef.references.some(x=>x.itemId===seededId&&x.revision===2));
  const gradeItem=historyAfterRef.attempt.items.find(x=>x.id!==seededId)??historyAfterRef.attempt.items[0];
  const gradeRefs=historyAfterRef.references.filter(x=>x.itemId===gradeItem.id);
  const gradeRefRev=gradeRefs.at(-1)?.revision??gradeItem.referenceRevision;
  const g1=await call('POST',path+'attempts/'+start.id+'/judgments',201,a,{expectedRevision:0,itemId:gradeItem.id,outcome:'CORRECT',rationale:'合成人工判分一',referenceRevision:gradeRefRev});
  const g2=await call('POST',path+'attempts/'+start.id+'/judgments',201,a,{expectedRevision:1,itemId:gradeItem.id,outcome:'INCORRECT',rationale:'合成人工判分二',referenceRevision:gradeRefRev});
  assert.equal(g1.revision,1);assert.equal(g2.revision,2);
  assert.equal((await call('POST',path+'attempts/'+start.id+'/judgments',409,a,{expectedRevision:1,itemId:gradeItem.id,outcome:'CORRECT',rationale:'stale',referenceRevision:gradeRefRev})).code,'REVISION_CONFLICT');
  const historyFinal=await call('GET',path+'attempts/'+start.id+'/history',200);
  assert.equal(historyFinal.grades.length,2);assert.equal(historyFinal.grades.at(-1).outcome,'INCORRECT');
  assert.ok(historyFinal.references.some(x=>x.revision===2&&x.text.includes('合成验收')));
  console.log('PASS reference revision history, manual judgment CAS, history restore',seededId,gradeItem.id);
  async function verifyT07(){
  // T07 runs only after the pre-existing read-only authority assertion above.
  const t07Path=path+'attempts/'+start.id+'/mistakes';
  const retBody={itemId:gradeItem.id,attemptRevision:submitted.revision,judgmentRevision:g2.revision,subjectId:'math',catalogVersion:'v1',nodeIds:['math-continuity']};
  const knowledgeBefore=createHash('sha256').update(readFileSync(knowledge)).digest('hex');
  assert.equal((await call('POST',t07Path,404,b,retBody)).code,'RESOURCE_NOT_FOUND');
  assert.equal((await call('POST',t07Path,401,null,retBody)).code,'SESSION_INVALID');
  assert.equal((await call('POST',t07Path,401,a,retBody,randomUUID(),b.id)).code,'SESSION_INVALID');
  assert.equal((await call('POST',t07Path,409,a,{...retBody,judgmentRevision:g1.revision})).code,'REVISION_CONFLICT');
  assert.equal((await call('POST',t07Path,409,a,{...retBody,itemId:seededId,judgmentRevision:1})).code,'MISTAKE_NOT_ELIGIBLE');
  assert.equal((await call('POST',t07Path,409,a,{...retBody,catalogVersion:'wrong'})).code,'CATALOG_SCOPE_INVALID');
  assert.equal((await call('POST',t07Path,409,a,{...retBody,nodeIds:['not-a-node']})).code,'CATALOG_SCOPE_INVALID');
  assert.equal((await call('POST',t07Path,400,a,{...retBody,nodeIds:[]})).code,'INVALID_REQUEST');
  const dataBefore=await call('GET',path+'attempts/'+start.id+'/history',200);
  const returnKey=randomUUID();
  const returned=await call('POST',t07Path,201,a,retBody,returnKey);
  assert.equal(returned.created,true);assert.ok(returned.mistakeId);
  assert.equal(returned.provenance.setRevision,1);assert.equal(returned.provenance.attemptRevision,3);
  assert.equal(returned.provenance.judgmentRevision,2);assert.equal(returned.provenance.catalogVersion,'v1');
  assert.deepEqual(await call('POST',t07Path,201,a,retBody,returnKey),returned);
  assert.equal((await call('POST',t07Path,409,a,{...retBody,catalogVersion:'other'},returnKey)).code,'IDEMPOTENCY_CONFLICT');
  let writer=new DatabaseSync(auth);
  writer.prepare('UPDATE AccountMistake SET userNote=?,userWork=? WHERE id=? AND userId=?').run('合成笔记保留','人工修正保留',returned.mistakeId,a.id);
  const firstRow=writer.prepare('SELECT * FROM AccountMistake WHERE id=?').get(returned.mistakeId);
  const firstHistory=writer.prepare('SELECT * FROM AccountMistakeHistory WHERE mistakeId=?').all(returned.mistakeId);
  assert.equal(firstHistory.length,1);assert.deepEqual(JSON.parse(firstHistory[0].snapshot).w5Provenance,returned.provenance);
  writer.close();
  const repeats=await Promise.all([call('POST',t07Path,200,a,retBody),call('POST',t07Path,200,a,retBody)]);
  assert.ok(repeats.every(x=>x.mistakeId===returned.mistakeId&&!x.created));
  writer=new DatabaseSync(auth,{readOnly:true});
  assert.deepEqual(writer.prepare('SELECT * FROM AccountMistake WHERE id=?').get(returned.mistakeId),firstRow);
  assert.deepEqual(writer.prepare('SELECT * FROM AccountMistakeHistory WHERE mistakeId=?').all(returned.mistakeId),firstHistory);
  assert.equal(writer.prepare('SELECT count(*) n FROM AccountMistake WHERE userId=?').get(a.id).n,selectedMistakes.length+1);
  assert.equal(writer.prepare('SELECT count(*) n FROM AccountMistake WHERE userId=?').get(b.id).n,1);
  assert.equal(writer.prepare('PRAGMA integrity_check').get().integrity_check,'ok');writer.close();
  assert.deepEqual(await call('GET',path+'attempts/'+start.id+'/history',200),dataBefore);
  assert.equal((await call('POST',path+'sets',409,a,mistakeBody)).code,'QUESTION_REVIEW_REQUIRED');
  await call('POST',reviewPath,201,a,reviewBody(returned.mistakeId,[{kind:'text',value:'人工回流合成题面'}]));
  const projection=await call('POST',path+'sets',201,a,mistakeBody);
  assert.ok(projection.items.some(item=>item.source.id===returned.mistakeId));
  assert.equal((await call('POST',path+'sets',409,b,mistakeBody)).code,'NO_ELIGIBLE_QUESTIONS');
  assert.equal(createHash('sha256').update(readFileSync(knowledge)).digest('hex'),knowledgeBefore);
  const change=await call('POST',path+'attempts/'+start.id+'/judgments',201,a,{expectedRevision:2,itemId:gradeItem.id,outcome:'CORRECT',rationale:'合成改判',referenceRevision:gradeRefRev});
  assert.equal((await call('POST',t07Path,409,a,{...retBody,judgmentRevision:change.revision})).code,'MISTAKE_NOT_ELIGIBLE');
  const unknown=await call('POST',path+'attempts/'+start.id+'/judgments',201,a,{expectedRevision:3,itemId:gradeItem.id,outcome:'UNDETERMINED',rationale:'合成待定',referenceRevision:gradeRefRev});
  assert.equal((await call('POST',t07Path,409,a,{...retBody,judgmentRevision:unknown.revision})).code,'MISTAKE_NOT_ELIGIBLE');
  console.log('PASS T07 manual INCORRECT only, CAS, auth/isolation, immutable history, catalog scope, concurrent source dedupe, W3 projection/W4 DB unchanged');
  console.log('W5_T07_HTTP_PASS');
  }
  if(process.env.W5_T07_ONLY==='1'){
    assert.equal(createHash('sha256').update(readFileSync(auth)).digest('hex'),authBefore,'auth DB unchanged before T07');
    await verifyT07();
    console.log('W5_T07_ONLY_HTTP_PASS requests='+requests);
  } else {
  const scope={subjectId:'math',catalogVersion:'v1',nodeIds:[],limit:20};
  const exportBase={title:'W5 A4 合成验收',scope,sections:['mistake','answer'],layout:'FOLLOW_QUESTION',setId:set.id,setRevision:1,attemptId:start.id};
  const preview=await call('POST',path+'export-preview',200,a,exportBase);
  assert.equal(preview.items.length,2);assert.ok(preview.references.some(x=>x.itemId===seededId&&x.revision===2));
  const exportKey=randomUUID();
  const exportJob=await call('POST',path+'exports',202,a,exportBase,exportKey);
  assert.deepEqual(await call('POST',path+'exports',202,a,exportBase,exportKey),exportJob);
  assert.equal((await call('POST',path+'exports',409,a,{...exportBase,title:'changed'},exportKey)).code,'IDEMPOTENCY_CONFLICT');
  await call('GET',path+'exports/'+exportJob.id,404,b);
  let finalJob=exportJob;for(let i=0;i<240;i++){finalJob=await call('GET',path+'exports/'+exportJob.id,200,a);if(!['QUEUED','RUNNING'].includes(finalJob.status))break;await delay(500);}
  assert.equal(finalJob.status,'READY',JSON.stringify(finalJob));
  const pdf=await call('GET',path+'exports/'+exportJob.id+'/content',200,a);
  assert.ok(Buffer.isBuffer(pdf));assert.equal(pdf.subarray(0,4).toString(),'%PDF');assert.ok(pdf.length>3000);
  await call('GET',path+'exports/'+exportJob.id+'/content',404,b);
  const formulaKey=randomUUID();
  const formulaJob = await call('POST',path+'exports',202,a,batchExport,formulaKey);
  let formulaStatus = formulaJob;
  for (let i=0;i<240;i++) {
    formulaStatus=await call('GET',path+'exports/'+formulaJob.id,200,a);
    if (!['QUEUED','RUNNING'].includes(formulaStatus.status)) break;
    await delay(500);
  }
  assert.equal(formulaStatus.status,'READY');
  const formulaPdf=await call('GET',path+'exports/'+formulaJob.id+'/content',200,a);
  assert.equal(formulaPdf.subarray(0,5).toString(),'%PDF-');
  await call('GET',path+'exports/'+formulaJob.id+'/content',404,b);
  const legacyJob=randomUUID(), unknownSourceJob=randomUUID();
  const historical=new DatabaseSync(material);
  try {
    const add=historical.prepare("INSERT INTO practice_document VALUES('exports',?,?,?)");
    const addPdf=historical.prepare('INSERT INTO practice_pdf VALUES(?,?,?)');
    add.run(a.id,legacyJob,JSON.stringify({id:legacyJob,status:'READY'}));
    add.run(a.id,unknownSourceJob,JSON.stringify({id:unknownSourceJob,status:'READY',answerPolicy:1}));
    addPdf.run(a.id,legacyJob,formulaPdf);
    addPdf.run(a.id,unknownSourceJob,formulaPdf);
  } finally { historical.close(); }
  for(const [id,expected] of [[legacyJob,404],[unknownSourceJob,409]]){
    const resource=path+'exports/'+id;
    await call('GET',resource,expected);
    await call('GET',resource+'/content',expected);
    await call('POST',resource+'/retry',expected,a,{expectedRevision:1});
    await call('GET',resource+'/content',404,b);
  }
  const questionOnlyJob=await call('POST',path+'exports',202,a,{
    title:'P1 仅题面',sections:['mistake'],layout:'AT_END',setId:one.id,setRevision:1,
  });
  let questionOnlyStatus=questionOnlyJob;
  for(let i=0;i<240 && ['QUEUED','RUNNING'].includes(questionOnlyStatus.status);i++){
    await delay(500);
    questionOnlyStatus=await call('GET',path+'exports/'+questionOnlyJob.id,200,a);
  }
  assert.equal(questionOnlyStatus.status,'READY');
  const questionOnlyPdf=await call('GET',path+'exports/'+questionOnlyJob.id+'/content',200,a);
  assert.equal(questionOnlyPdf.subarray(0,5).toString(),'%PDF-');
  await call('GET',path+'exports/'+questionOnlyJob.id+'/content',404,b);
  if(artifactDir){
    mkdirSync(artifactDir,{recursive:true});
    writeFileSync(join(artifactDir,'w5-question-only.pdf'),questionOnlyPdf);
  }
  if (artifactDir) { mkdirSync(artifactDir,{recursive:true}); writeFileSync(join(artifactDir,'w5-selected-formula.pdf'),formulaPdf); }
  if(artifactDir){mkdirSync(artifactDir,{recursive:true});writeFileSync(join(artifactDir,'w5-practice-export.pdf'),pdf);writeFileSync(join(artifactDir,'w5-practice-http-summary.json'),JSON.stringify({ok:true,requests,accounts:accounts.map(x=>x.id),materialSetId:materialSet.id,practiceSetId:set.id,attemptId:start.id,exportJobId:exportJob.id,pdfBytes:pdf.length,pdfSha256:createHash('sha256').update(pdf).digest('hex'),seededId,gradeItemId:gradeItem.id},null,2));}
  console.log('PASS A4 preview/render/download private',exportJob.id,pdf.length,'bytes');
  db=new DatabaseSync(material,{readOnly:true});
  assert.equal(db.prepare('PRAGMA application_id').get().application_id,0x4b465735);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,3);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
  for(const id of [legacyJob,unknownSourceJob]){
    assert.deepEqual(Buffer.from(db.prepare('SELECT content FROM practice_pdf WHERE owner_id=? AND job_id=?').get(a.id,id).content),formulaPdf);
  }
  console.log('PASS old and source-less export status, retry and download stay restricted; original PDF bytes unchanged');
  assert.ok(statSync(material).ino!==statSync(auth).ino);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('User','AccountMistake','knowledge_system')").get().n,0);
  const after=createHash('sha256').update(readFileSync(auth)).digest('hex');assert.equal(after,authBefore,'auth database bytes unchanged by W5');
  console.log('PASS W5 schema v2, SQLite integrity/foreign keys, W2 auth DB unchanged');
  await verifyT07();
  const login=async()=>{
    const session=await call('POST','auth/token',200,null,{username:a.name,password:testPassword});
    assert.equal(session.user.id,a.id);
    return {id:a.id,token:session.accessToken};
  };
  const device1=await login();
  const device2History=await login();
  const historyPath='practice/attempts?limit=1';
  const firstHistoryPage=await call('GET',historyPath,200,device1);
  assert.equal(firstHistoryPage.items.length,1);
  assert.equal(typeof firstHistoryPage.nextCursor,'string');
  assert.deepEqual(await call('GET',historyPath,200,device2History),firstHistoryPage);
  const nextHistoryPage=await call('GET',historyPath+'&cursor='+firstHistoryPage.nextCursor,200,device2History);
  assert.ok(nextHistoryPage.items[0].id>firstHistoryPage.items[0].id);
  assert.ok(firstHistoryPage.items.every(item=>!('answers' in item)&&!('items' in item)));
  assert.deepEqual(await call('GET',historyPath,200,b),{items:[],nextCursor:null});
  await call('GET',historyPath+'&cursor=invalid',400,device2History);
  await call('GET','practice/attempts?limit=51',400,device2History);
  const sheet={subjectId:'math',nodeIds:['math-limits'],contentTypes:['MISTAKES'],
    assets:{mistakeIds:['w5-selected-1']}};
  const graph='knowledge/personal-assets?subjectId=math';
  const before=await call('POST','review-sheets/preview',200,a,sheet);
  assert.match(JSON.stringify(before),/w5-selected-1"/);
  assert.match(JSON.stringify(await call('GET',graph,200)),/w5-selected-1"/);
  const quick=await call('POST',path+'sets',201,a,{...mistakeBody,nodeIds:['math-limits'],limit:1});
  for(const [scenario,selected] of [['node-selection',quick],['whole-set',batch],['selected-mistake',one]]){
    const startBody={setId:selected.id,setRevision:selected.revision};
    const active=await call('POST',path+'attempts',201,a,startBody);
    const parallel=await call('POST',path+'attempts',201,a,startBody);
    assert.deepEqual(active.items,selected.items);
    assert.doesNotMatch(JSON.stringify(active),/P1_PRIVATE/);
    const endpoint=path+'attempts/'+active.id;
    const answers=active.items.map(item=>({itemId:item.id,text:'A',attachmentIds:[]}));
    const draft=await call('PUT',endpoint+'/answers',200,a,{expectedRevision:1,answers});
    assert.deepEqual((await call('GET',endpoint,200,device1)).answers,answers);
    await call('GET',sourceImagePath,409);
    await call('POST',endpoint+'/submission',200,a,{expectedRevision:draft.revision});
    assert.deepEqual((await call('GET',endpoint+'/history',200)).references,[]);
    await call('GET',sourceImagePath,409);
    await call('POST',path+'attempts/'+parallel.id+'/abandon',200,a,{expectedRevision:1});
    await call('GET',sourceImagePath,200);
    const item=active.items.find(candidate=>candidate.id==='w5-selected-1');
    assert.ok(item);
    await call('POST',endpoint+'/judgments',201,a,{itemId:item.id,expectedRevision:0,outcome:'CORRECT',
      referenceRevision:item.referenceRevision,rationale:'synthetic review'});
    const history=await call('GET',endpoint+'/history',200);
    assert.equal(history.grades[0].outcome,'CORRECT');
    const preview=await call('POST',path+'export-preview',200,a,{...batchExport,...startBody,attemptId:active.id});
    assert.equal(preview.items.length,selected.items.length);
    console.log('PASS backend scenario',scenario,active.items.length,'items');
  }
  const resumed=await call('POST',path+'attempts',201,device1,{setId:one.id,setRevision:1});
  const savedOnDevice=await call('PUT',path+'attempts/'+resumed.id+'/answers',200,device1,{
    expectedRevision:resumed.revision,answers:[{itemId:resumed.items[0].id,text:'A',attachmentIds:[]}],
  });
  await call('GET',sourceImagePath,409,device1);
  await call('POST','review-sheets/preview',404,device1,sheet);
  await call('POST','review-sheets/pdf',404,device1,{...sheet,sourceDigest:before.sourceDigest});
  await call('POST','review-sheets/preview',404,b,sheet);
  for(const resource of [graph,'../mistakes']){
    const projected=JSON.stringify(await call('GET',resource,200,device1));
    assert.doesNotMatch(projected,/w5-selected-1"|P1_PRIVATE/);
    assert.match(projected,/w5-selected-2"/);
  }
  console.log('PASS graph, mistake list, review-sheet preview and PDF reauthorization');
  const historicalPath=path+'exports/'+formulaJob.id;
  await call('GET',historicalPath,409,device1);
  await call('GET',historicalPath+'/content',409,device1);
  await call('GET',historicalPath+'/content',404,b);
  await call('POST',path+'exports',409,device1,batchExport,formulaKey);
  await call('POST',path+'export-preview',409,device1,batchExport);
  await call('DELETE','auth/session',204,device1);
  await call('GET','auth/session',401,device1);
  await call('GET',path+'attempts/'+resumed.id,401,device1);
  const device2=await login();
  const device3=await login();
  assert.equal((await call('GET',path+'attempts/'+resumed.id,200,device2)).status,'IN_PROGRESS');
  assert.equal((await call('GET',path+'attempts/'+resumed.id,200,device3)).answers[0].text,'A');
  const expire=new DatabaseSync(auth);
  try {
    expire.prepare('UPDATE AccountSession SET expiresAt=? WHERE accountId=? AND tokenHash=?')
      .run('2000-01-01T00:00:00.000Z',a.accountId,createHash('sha256').update('bearer\0'+device2.token).digest('hex'));
  } finally { expire.close(); }
  await call('GET',sourceImagePath,401,device2);
  await call('GET',sourceImagePath,409,device3);
  await call('POST',path+'attempts/'+resumed.id+'/abandon',200,device3,{expectedRevision:savedOnDevice.revision});
  assert.deepEqual(await call('GET',historicalPath+'/content',200,device3),formulaPdf);
  assert.deepEqual(await call('GET',sourceImagePath,200,device3),w3AttachmentBytes);
  const startOne=()=>call('POST',path+'attempts',201,a,{setId:one.id,setRevision:1});
  const firstOld=await startOne(), secondOld=await startOne();
  const oldSetPath=path+'sets/'+one.id;
  const rebuild={expectedRevision:1,subjectId:batchBody.subjectId,catalogVersion:batchBody.catalogVersion};
  assert.equal((await call('GET',oldSetPath+'/status',200,a)).expired,false);
  const revisionDb=new DatabaseSync(auth);
  try {
    assert.equal(revisionDb.prepare("UPDATE AccountMistake SET revision=2 WHERE userId=? AND id='w5-selected-1'").run(a.id).changes,1);
  } finally { revisionDb.close(); }
  await call('POST',path+'attempts',409,a,{setId:one.id,setRevision:1});
  const expired=await call('GET',oldSetPath+'/status',200,a);
  assert.equal(expired.reason,'QUESTION_REVIEW_REQUIRED');
  assert.equal(expired.sources[0].sourceId,'w5-selected-1');
  await call('GET',oldSetPath+'/status',404,b);
  await call('POST',oldSetPath+'/recompose',404,b,rebuild);
  await call('POST',oldSetPath+'/recompose',409,a,rebuild);
  const selection={...batchBody,mistakeIds:['w5-selected-1']};
  await call('POST',batchPath,409,a,selection);
  const revisionTwo={...reviewBody('w5-selected-1',publicUnits),sourceRevision:2};
  const approvalKey=randomUUID();
  const secondReview=await call('POST',reviewPath,201,a,revisionTwo,approvalKey);
  const rebuildKey=randomUUID();
  const latest=await call('POST',oldSetPath+'/recompose',201,a,rebuild,rebuildKey);
  assert.notEqual(latest.id,one.id);
  assert.deepEqual(await call('POST',oldSetPath+'/recompose',201,a,rebuild,rebuildKey),latest);
  await call('POST',oldSetPath+'/recompose',409,a,{...rebuild,expectedRevision:2},rebuildKey);
  assert.equal(latest.items[0].source.revision,2);
  const current=await call('POST',path+'attempts',201,a,{setId:latest.id,setRevision:1});
  await Promise.all([call('POST',path+'attempts/'+firstOld.id+'/submission',200,a,{expectedRevision:1}),
    call('POST',path+'attempts/'+secondOld.id+'/abandon',200,a,{expectedRevision:1})]);
  assert.deepEqual((await call('GET',path+'attempts/'+firstOld.id+'/history',200)).references,[]);
  await call('GET',sourceImagePath,409);
  await call('GET','ai-intake/'+archiveJob.jobId,409);
  await call('POST',path+'attempts/'+current.id+'/abandon',200,a,{expectedRevision:1});
  await call('GET',sourceImagePath,200);
  assert.deepEqual(await call('POST',reviewPath,201,a,revisionTwo,approvalKey),secondReview);
  await call('POST',reviewPath,200,a,{...revisionTwo,action:'REVOKE'});
  await call('POST',reviewPath,409,a,revisionTwo,approvalKey);
  await call('POST',batchPath,409,a,selection);
  console.log('PASS cross-revision submit and abandon maintain protection until last termination; revocation blocks composition');
  console.log('PASS real login, logout, expiry, multiple sessions and historical PDF reauthorization with byte equality');
  console.log('W5_NEXT_PRACTICE_HTTP_PASS requests='+requests);
  }
}catch(error){console.error('W5_NEXT_PRACTICE_HTTP_FAIL',error?.stack??String(error));process.exitCode=1;}
finally{
  if(artifactDir){
    mkdirSync(artifactDir,{recursive:true});
    writeFileSync(join(artifactDir,'w5-http-requests.json'),JSON.stringify(requestEvidence,null,2));
  }
  try{db?.close();if(server&&server.exitCode===null&&server.signalCode===null){server.kill();await Promise.race([new Promise(r=>server.once('exit',r)),delay(3000)]);}}catch{}
  for(let i=0;i<10;i++){try{rmSync(dir,{recursive:true,force:true});break;}catch(error){if(i===9){console.error('W5_NEXT_PRACTICE_HTTP_CLEANUP',error?.code??'unknown');break;}await delay(250);}}
}
