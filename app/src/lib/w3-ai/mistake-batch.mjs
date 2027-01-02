import {randomUUID,createHash} from 'node:crypto';
import {statSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {validQuestions} from './store.mjs';

const safeId=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const hash=text=>createHash('sha256').update(text).digest('hex');
const fail=(status,code)=>({status,data:null,error:code});

export function validMistakeBatch(key,input) {
  return typeof key==='string' && uuid.test(key) && input && Object.keys(input).length===4 &&
    Number.isSafeInteger(input.version) && input.version>0 &&
    typeof input.subjectId==='string' && safeId.test(input.subjectId) &&
    typeof input.catalogVersion==='string' && safeId.test(input.catalogVersion) &&
    Array.isArray(input.items) && input.items.length===3 && input.items.every((item,i)=>
      item && Object.keys(item).length===2 && item.questionId===i+1 &&
      Array.isArray(item.nodeIds) && item.nodeIds.length>=1 && item.nodeIds.length<=3 &&
      new Set(item.nodeIds).size===item.nodeIds.length &&
      item.nodeIds.every(node=>typeof node==='string'&&safeId.test(node)));
}

export function expandBatchProtection(main, owner, protection) {
  if (!protection.mistakeIds.size && !protection.attachmentIds.size) return protection;
  const sourceImages = main.prepare(
    'SELECT attachmentId FROM AccountMistakeAttachment WHERE userId=? AND mistakeId=?');
  const mistakes = main.prepare('SELECT content FROM AccountMistake WHERE userId=? AND id=?');
  const history = main.prepare('SELECT snapshot FROM AccountMistakeHistory WHERE userId=? AND mistakeId=?');
  const legacyImages = content => {
    if (typeof content !== 'string') return;
    for (const match of content.matchAll(/\[原题插图[:：]\s*([\w-]{1,128})\]/gu)) protection.attachmentIds.add(match[1]);
  };
  for (const id of protection.mistakeIds) {
    for (const link of sourceImages.all(owner,id)) protection.attachmentIds.add(link.attachmentId);
    legacyImages(mistakes.get(owner,id)?.content);
    for (const row of history.all(owner,id)) {
      const snapshot=JSON.parse(row.snapshot);
      legacyImages(snapshot?.content);
      for (const id of Array.isArray(snapshot?.attachmentIds)?snapshot.attachmentIds:[]) {
        if(typeof id==='string'&&/^[\w-]{1,128}$/.test(id)) protection.attachmentIds.add(id);
      }
    }
  }
  const derived=main.prepare('SELECT i.mistakeId FROM AiMistakeBatch b JOIN AiMistakeBatchItem i ON i.owner=b.owner AND i.actionId=b.actionId WHERE b.owner=? AND b.attachmentId=?');
  for (const image of protection.attachmentIds) {
    for (const row of derived.all(owner,image)) protection.mistakeIds.add(row.mistakeId);
  }
  return protection;
}

export function readBatchProtection(mainPath,owner,protection) {
  const main=new DatabaseSync(mainPath,{readOnly:true});
  try{return expandBatchProtection(main,owner,protection);}
  finally{main.close();}
}
function commitCanonical(main,input,owner,jobId,key,job,review,questions,catalogPath,protectedMistakes,executionMode) {
  const fingerprint=hash(JSON.stringify([executionMode,jobId,input.version,input.subjectId,input.catalogVersion,input.items.map(i=>[i.questionId,[...i.nodeIds].sort()])]));
  const prior=main.prepare('SELECT * FROM AiMistakeBatch WHERE owner=? AND actionId=?').get(owner,key);
  if(prior){
    if(prior.fingerprint!==fingerprint) return fail(409,'IDEMPOTENCY_CONFLICT');
    const rows=main.prepare('SELECT i.questionId,i.mistakeId,m.deletedAt FROM AiMistakeBatchItem i JOIN AccountMistake m ON m.userId=i.owner AND m.id=i.mistakeId WHERE i.owner=? AND i.actionId=? ORDER BY i.questionId').all(owner,key);
    if(rows.some(r=>protectedMistakes.has(r.mistakeId))) return fail(409,'PRACTICE_RESOURCE_PROTECTED');
    if(rows.length!==3||rows.some(r=>r.deletedAt)) return fail(409,'CONFIRMATION_HISTORY_RETAINED');
    return {status:200,error:null,data:{jobId,version:prior.reviewVersion,items:rows.map(({questionId,mistakeId})=>({questionId,mistakeId}))}};
  }
  if(job.version!==input.version) return fail(409,'REVISION_CONFLICT');
  if(!review||review.origin!=='MANUAL_REVIEW') return fail(409,'REVIEW_REQUIRED');
  if(main.prepare('SELECT 1 FROM AiMistakeBatch WHERE owner=? AND jobId=?').get(owner,jobId)) return fail(409,'SOURCE_ALREADY_CONFIRMED');
  const ready=main.prepare("SELECT sha256 FROM Attachment WHERE userId=? AND id=? AND state='READY' AND mimeType IN ('image/png','image/jpeg','image/webp')").get(owner,job.attachment);
  if(!ready||ready.sha256!==job.digest) return fail(404,'RESOURCE_NOT_FOUND');
  const catalog=new DatabaseSync(catalogPath,{readOnly:true});
  let allowed;
  try {
    const mapping=catalog.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='subject_ref'").get()
      ? catalog.prepare('SELECT subject_key FROM subject_ref WHERE w3_subject_id=?').get(input.subjectId) : null;
    allowed=new Set(catalog.prepare('SELECT n.node_id FROM knowledge_version_node n JOIN knowledge_system s ON s.current_version_id=n.version_id WHERE s.subject_id=? AND s.is_active=1 AND n.version_id=?')
      .all(mapping?.subject_key??input.subjectId,input.catalogVersion).map(r=>r.node_id));
  } finally {catalog.close();}
  const node=main.prepare('SELECT 1 FROM KnowledgeNode WHERE id=? AND subjectId=? AND catalogArchived=0 AND bindingClass=\'KNOWLEDGE\'');
  if(input.items.some(i=>i.nodeIds.some(n=>!allowed.has(n)||!node.get(n,input.subjectId)))) return fail(409,'CATALOG_SCOPE_INVALID');
  const content=questions.map(q=>q.units.map(u=>[u.prompt,u.latex,u.answer,u.reasoning].filter(Boolean).join('\n')).join('\n\n'));
  if(content.some(c=>!c.trim()||c.length>16000)) return fail(400,'INVALID_REQUEST');
  const reviewDigest=hash(review.payload), now=new Date().toISOString(), items=[];
  main.prepare('INSERT INTO AiMistakeBatch VALUES(?,?,?,?,?,?,?,?)').run(owner,key,jobId,fingerprint,input.version,reviewDigest,job.attachment,job.digest);
  for(const item of input.items){
    const i=item.questionId-1,q=questions[i],mistakeId=randomUUID(),title=content[i].trim().split('\n')[0].slice(0,180);
    const source='AI 人工校对';
    main.prepare("INSERT INTO AccountMistake(id,userId,subjectId,title,content,userNote,userWork,source,reviewStatus,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,'pending',?,?)")
      .run(mistakeId,owner,input.subjectId,title,content[i],q.userNote??null,q.userWork??null,source,now,now);
    for(const n of item.nodeIds)main.prepare('INSERT INTO AccountMistakeNode(mistakeId,nodeId) VALUES(?,?)').run(mistakeId,n);
    main.prepare('INSERT INTO AccountMistakeAttachment(mistakeId,userId,attachmentId,position) VALUES(?,?,?,0)').run(mistakeId,owner,job.attachment);
    main.prepare('INSERT INTO AccountMistakeConfirmation(userId,actionId,requestHash,mistakeId) VALUES(?,?,?,?)').run(owner,'ai-batch:'+key+':'+item.questionId,fingerprint,mistakeId);
    const snapshot={schemaVersion:1,id:mistakeId,title,content:content[i],source,reviewStatus:'pending',revision:1,
      createdAt:now,updatedAt:now,knowledgeNodeIds:item.nodeIds,attachmentIds:[job.attachment],linksConfirmed:true,
      aiProvenance:{executionMode, originalOrigin:executionMode === "archive-replay" ? "AI_REPLAY" : "LIVE_DEEPSEEK",jobId,reviewVersion:input.version,reviewDigest,questionId:item.questionId,attachmentId:job.attachment,attachmentDigest:job.digest}};
    main.prepare('INSERT INTO AccountMistakeHistory(id,mistakeId,userId,revision,event,snapshot,createdAt) VALUES(?,?,?,1,?,?,?)')
      .run(randomUUID(),mistakeId,owner,'ai-batch-confirmed',JSON.stringify(snapshot),now);
    main.prepare('INSERT INTO AiMistakeBatchItem VALUES(?,?,?,?)').run(owner,key,item.questionId,mistakeId);
    items.push({questionId:item.questionId,mistakeId});
  }
  return {status:201,error:null,data:{jobId,version:input.version,items}};
}

export function saveMistakeBatch(ai,mainPath,catalogPath,owner,jobId,key,input,protection,executionMode="live-deepseek") {
  if(!validMistakeBatch(key,input)) return fail(400,'INVALID_REQUEST');
  const tables=executionMode==="archive-replay" ? ["AiReplayJob","AiReplayVersion","AI_REPLAY"]
    : executionMode==="live-deepseek" ? ["AiLiveJob","AiLiveVersion","LIVE_DEEPSEEK"] : null;
  if(!tables)return fail(503,'SERVICE_UNAVAILABLE');
  key=key.toLowerCase();
  const aiPath=ai.prepare('PRAGMA database_list').all().find(r=>r.name==='main')?.file;
  const files=[mainPath,catalogPath,aiPath];
  if(files.some(p=>!p||!path.isAbsolute(p))) return fail(503,'SERVICE_UNAVAILABLE');
  const ids=files.map(p=>statSync(p,{bigint:true}));
  if(ids.some((s,i)=>ids.slice(0,i).some(x=>x.dev===s.dev&&x.ino===s.ino))) return fail(503,'SERVICE_UNAVAILABLE');
  // Review mutations take this same SQLite write lock. Hold it until main commits.
  // No AI database writes occur here. A process crash leaves a committed main
  // receipt replayable, or rolls back the complete canonical transaction.
  ai.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
  try {
    const job=ai.prepare("SELECT * FROM "+tables[0]+" WHERE owner=? AND id=?").get(owner,jobId);
    if(!job)return fail(404,'RESOURCE_NOT_FOUND');
    if(protection.attachmentIds.has(job.attachment))return fail(409,'PRACTICE_RESOURCE_PROTECTED');
    const review=ai.prepare("SELECT * FROM "+tables[1]+" WHERE owner=? AND job=? AND version=?").get(owner,jobId,input.version);
    if (!ai.prepare("SELECT 1 FROM "+tables[1]+" WHERE owner=? AND job=? AND version=1 AND origin=?").get(owner,jobId,tables[2])) return fail(409,"REVIEW_REQUIRED");
    const questions=review?JSON.parse(review.payload).questions:[];
    if(review&&(!validQuestions(questions,{allowPersonal:true})||questions.length!==3||questions.some((q,i)=>q.id!==i+1)))return fail(409,'INVALID_REVIEW_SHAPE');
    const main=new DatabaseSync(mainPath);
    try {
      main.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
      try {
        const current=expandBatchProtection(main,owner,protection);
        const result=current.attachmentIds.has(job.attachment)
          ? fail(409,'PRACTICE_RESOURCE_PROTECTED')
          : commitCanonical(main,input,owner,jobId,key,job,review,questions,catalogPath,current.mistakeIds,executionMode);
        main.exec('COMMIT');return result;
      }catch(error){main.exec('ROLLBACK');throw error;}
    }finally{main.close();}
  }finally{ai.exec('ROLLBACK');}
}
