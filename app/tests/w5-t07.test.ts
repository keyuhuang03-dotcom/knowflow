import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { returnPracticeMistake, type MistakeReturnInput } from '../src/lib/w5/mistake-return'

type DB = { exec(sql: string): void; close(): void; prepare(sql: string): {
  get(...args: string[]): Record<string, unknown>; all(...args: string[]): Record<string, unknown>[]; run(...args: string[]): unknown
} }
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (file: string) => DB }
function fixture() {
  const dir=mkdtempSync(join(tmpdir(),'w5-t07-')), w3=join(dir,'w3.sqlite'), w4=join(dir,'w4.sqlite')
  const db=new DatabaseSync(w3), catalog=new DatabaseSync(w4)
  for (const migration of readdirSync('prisma/migrations',{withFileTypes:true}).filter(entry=>entry.isDirectory()).map(entry=>entry.name).sort()) {
    db.exec(readFileSync(join('prisma/migrations',migration,'migration.sql'),'utf8'))
  }
  db.exec(`INSERT INTO User(id,name,examDate) VALUES('owner-a','A',CURRENT_TIMESTAMP),('owner-b','B',CURRENT_TIMESTAMP);
    INSERT INTO Subject(id,name) VALUES('math','数学'); INSERT INTO KnowledgeNode(id,subjectId,name) VALUES('n','math','节点');`)
  catalog.exec(`CREATE TABLE knowledge_system(subject_id TEXT, is_active INTEGER, current_version_id TEXT);
    CREATE TABLE knowledge_version_node(version_id TEXT,node_id TEXT);
    INSERT INTO knowledge_system VALUES('math',1,'v1'); INSERT INTO knowledge_version_node VALUES('v1','n');`)
  catalog.close()
  const input: MistakeReturnInput = { owner:'owner-a',requestKey:randomUUID(),fingerprint:'first',scope:{subjectId:'math',catalogVersion:'v1',nodeIds:['n']},
    attemptId:'attempt-1',attemptRevision:3,setId:'set-1',setRevision:1,
    item:{id:'q1',blocks:[{kind:'text',value:'合成题'}],source:{kind:'question-set',id:'material-1',revision:1},referenceRevision:1},
    grade:{id:'grade-1',revision:2,referenceRevision:1,outcome:'INCORRECT',rationale:'人工错判',answer:{itemId:'q1',text:'B',attachmentIds:[]}} }
  return { input, db, invoke: (request: MistakeReturnInput) => returnPracticeMistake(w3,w4,request), close:()=>{db.close();rmSync(dir,{recursive:true,force:true})} }
}
test('T07 W3 durable request receipt, source dedupe across sets/revisions, owner-scoped independent creation, existing W3 reuse',()=>{
  const f=fixture();try {
    const first=f.invoke(f.input);assert.ok(first.ok);assert.equal(first.data.created,true)
    assert.deepEqual(f.invoke(f.input),first)
    assert.deepEqual(f.invoke({...f.input,fingerprint:'changed'}),{ok:false,status:409,code:'IDEMPOTENCY_CONFLICT'})
    f.db.prepare('UPDATE AccountMistake SET userNote=?,userWork=?,revision=2 WHERE id=?').run('保留','修正',first.data.mistakeId)
    const previous=f.db.prepare('SELECT * FROM AccountMistake WHERE id=?').get(first.data.mistakeId)
    const next=f.invoke({...f.input,requestKey:randomUUID(),fingerprint:'next',attemptId:'attempt-2',setId:'set-2',item:{...f.input.item,source:{kind:'question-set',id:'other-set',revision:2}}})
    assert.ok(next.ok);assert.equal(next.data.created,false);assert.equal(next.data.mistakeId,first.data.mistakeId)
    const reuse=f.invoke({...f.input,requestKey:randomUUID(),fingerprint:'reuse',item:{...f.input.item,id:first.data.mistakeId,source:{kind:'mistake',id:first.data.mistakeId,revision:2}}})
    assert.ok(reuse.ok);assert.equal(reuse.data.mistakeId,first.data.mistakeId)
    assert.deepEqual(f.db.prepare('SELECT * FROM AccountMistake WHERE id=?').get(first.data.mistakeId),previous)
    assert.equal(f.db.prepare('SELECT count(*) n FROM AccountMistakeHistory').get().n,1)
    const other=f.invoke({...f.input,owner:'owner-b'});assert.ok(other.ok);assert.notEqual(other.data.mistakeId,first.data.mistakeId)
    assert.deepEqual(f.invoke({...f.input,owner:'owner-b',requestKey:randomUUID(),fingerprint:'foreign',item:{...f.input.item,source:{kind:'mistake',id:first.data.mistakeId,revision:2}}}),{ok:false,status:404,code:'RESOURCE_NOT_FOUND'})
    assert.equal(f.db.prepare('SELECT count(*) n FROM AccountMistake').get().n,2)
  } finally { f.close() }
})
test('T07 W3 atomic failure leaves no partial canonical row, confirmation, link or history; logical deletion does not revive',()=>{
  const f=fixture();try {
    f.db.exec("CREATE TRIGGER fail_t07 BEFORE INSERT ON AccountMistakeHistory BEGIN SELECT RAISE(ABORT,'synthetic fail'); END;")
    assert.throws(()=>f.invoke(f.input),/synthetic fail/)
    for(const table of ['AccountMistake','AccountMistakeConfirmation','AccountMistakeNode','AccountMistakeHistory'])assert.equal(f.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0)
    f.db.exec('DROP TRIGGER fail_t07')
    const first=f.invoke(f.input);assert.ok(first.ok)
    f.db.prepare('UPDATE AccountMistake SET deletedAt=CURRENT_TIMESTAMP WHERE id=?').run(first.data.mistakeId)
    assert.deepEqual(f.invoke({...f.input,requestKey:randomUUID(),fingerprint:'new'}),{ok:false,status:409,code:'MISTAKE_HISTORY_RETAINED'})
    assert.equal(f.db.prepare('SELECT count(*) n FROM AccountMistake').get().n,1)
  }finally { f.close() }
})
