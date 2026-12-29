import {readFileSync,writeFileSync,copyFileSync,mkdirSync,readdirSync,existsSync} from 'node:fs';
import {randomUUID,randomBytes,scryptSync,createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import assert from 'node:assert/strict';
const [repo,root,image,expected]=process.argv.slice(2);
assert.ok([repo,root,image,expected].every(x=>typeof x==='string'&&path.isAbsolute(x)));
const sha=b=>createHash('sha256').update(b).digest('hex');
const bytes=readFileSync(image);
assert.equal(sha(bytes),'11482f5dac08aaf847bd689b7d4ea3d696bf1ec6a843b443c22c14f528fc5ac2');
const questions=JSON.parse(readFileSync(expected,'utf8'));
assert.deepEqual(questions.map(q=>q.id),[1,2,3]);
assert.ok(!existsSync(root),'Use a new data root');
mkdirSync(root,{mode:0o700});
for(const sub of ['archive','attachments','pdf','replay'])mkdirSync(path.join(root,sub),{mode:0o700});
const db=new DatabaseSync(path.join(root,'auth.sqlite'));
const accounts={};
try{
 const migration=path.join(repo,'prisma/migrations');
 for(const file of readdirSync(migration,{withFileTypes:true}).filter(x=>x.isDirectory()).map(x=>x.name).sort()){
   db.exec(readFileSync(path.join(migration,file,'migration.sql'),'utf8'));
 }
 db.exec(readFileSync(path.join(repo,'src/lib/w3-ai/mistake-batch-candidate.sql'),'utf8'));
 db.exec("INSERT INTO Subject(id,name) VALUES('math','Mathematics'); INSERT INTO KnowledgeNode(id,subjectId,name) VALUES('math-continuity','math','Continuity')");
 for(const suffix of ['a','b']){
  const login='v7-synthetic-'+suffix,password=randomBytes(21).toString('base64url');
  const id=randomUUID(),salt=randomBytes(16);
  const verifier=scryptSync(password,salt,64,{N:131072,r:8,p:1,maxmem:167772160});
  db.prepare('INSERT INTO User(id,name,examDate) VALUES(?,?,CURRENT_TIMESTAMP)').run(id,login);
  db.prepare('INSERT INTO Account(id,userId,loginName,passwordHash) VALUES(?,?,?,?)')
    .run(randomUUID(),id,login,`scrypt-v2:131072:8:1:${salt.toString('hex')}:${verifier.toString('hex')}`);
  accounts[suffix]={login,password};
 }
 assert.equal(db.prepare('pragma integrity_check').get().integrity_check,'ok');
 assert.deepEqual(db.prepare('pragma foreign_key_check').all(),[]);
}finally{db.close()}
const w4=new DatabaseSync(path.join(root,'knowledge.sqlite'));
try{
 w4.exec(readFileSync(path.join(repo,'src/lib/w4/schema.sql'),'utf8'));
 w4.exec(`BEGIN;
 INSERT INTO knowledge_system(id,key,subject_id,name,is_active,created_at) VALUES('math-system','math','math','Mathematics',1,CURRENT_TIMESTAMP);
 INSERT INTO knowledge_version(id,system_id,version,status,mode,source_kind,source_ref,snapshot_hash,created_at)
 VALUES('v1','math-system',1,'DRAFT','replace','synthetic','v7-fixture','fixture',CURRENT_TIMESTAMP);
 INSERT INTO standard_node(id,system_id,created_at) VALUES('math-continuity','math-system',CURRENT_TIMESTAMP);
 INSERT INTO knowledge_version_node(version_id,node_id,sibling_order,title,definition,formula)
 VALUES('v1','math-continuity',1,'Continuity','','');
 UPDATE knowledge_version SET status='PUBLISHED' WHERE id='v1';
 UPDATE knowledge_system SET current_version_id='v1' WHERE id='math-system';
 COMMIT;`);
 assert.deepEqual(w4.prepare('pragma foreign_key_check').all(),[]);
}finally{w4.close()}
const raw=JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{type:'function',function:{name:'submit_math_result',arguments:JSON.stringify({uncertainty:'Synthetic fixed replay',questions})}}]}}]});
const write=(file,value)=>writeFileSync(path.join(root,file),value,{flag:'wx',mode:0o600});
write('replay/three-raw.txt',raw);
write('replay/manifest.json',JSON.stringify({[sha(bytes)]:{file:'three-raw.txt',sha256:sha(raw)}}));
write('qa-credentials.json',JSON.stringify(accounts));
console.log('PASS isolated SQLite and replay manifest, synthetic account secrets written to private file');
