import { createHash, randomUUID } from 'node:crypto'
// Runtime Node 22+ supports SQLite; repository uses Node 20 declarations.
type SqliteValue = string | number | null
type Sqlite = { exec(sql: string): void; close(): void; prepare(sql: string): {
  get(...values: SqliteValue[]): Record<string, unknown> | undefined;
  all(...values: SqliteValue[]): Record<string, unknown>[];
  run(...values: SqliteValue[]): unknown;
} }
const DatabaseSync = (process as unknown as { getBuiltinModule(name: string): { DatabaseSync: new (file: string, options?: {readOnly: boolean}) => Sqlite } }).getBuiltinModule('node:sqlite').DatabaseSync

type Block = { kind: 'text' | 'latex' | 'image'; value: string }
type Source = { kind: string; id: string; revision: number }
export type MistakeReturnInput = {
  owner: string; requestKey: string; fingerprint: string
  scope: { subjectId: string; catalogVersion: string; nodeIds: string[] }
  attemptId: string; attemptRevision: number; setId: string; setRevision: number
  item: { id: string; blocks: Block[]; source: Source; referenceRevision: number }
  grade: { id: string; revision: number; referenceRevision: number; outcome: string; rationale: string;
    answer: { itemId: string; text: string; attachmentIds: string[] } }
}
const provenance = (input: MistakeReturnInput) => ({
  source: input.item.source, itemId: input.item.id, setId: input.setId, setRevision: input.setRevision,
  attemptId: input.attemptId, attemptRevision: input.attemptRevision, judgmentId: input.grade.id,
  judgmentRevision: input.grade.revision, referenceRevision: input.grade.referenceRevision,
  subjectId: input.scope.subjectId, catalogVersion: input.scope.catalogVersion, nodeIds: [...input.scope.nodeIds].sort(),
})
export type MistakeReturnResult =
  | { ok: true; data: { mistakeId: string; created: boolean; provenance: ReturnType<typeof provenance> } }
  | { ok: false; status: number; code: string }
const fail = (status: number, code: string): MistakeReturnResult => ({ ok: false, status, code })
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const safeId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

type Existing = { id: string; subjectId: string | null; deletedAt: string | null }
type Confirmation = { requestHash: string; mistakeId: string }

/** W5 holds its own operation lock while this short W3 transaction commits the canonical record.
 * W3's source and request receipts survive a failure before W5 records the HTTP reply.
 * No W3 schema migration, no W4 writes and no alteration of existing mistake/history rows.
 * Paths are checked for physical separation by openAuthority before this adapter is installed.
 */
export function returnPracticeMistake(w3Path: string, w4Path: string, input: MistakeReturnInput): MistakeReturnResult {
  const { owner, requestKey, fingerprint, item, grade, scope } = input
  if (!safeId.test(scope.subjectId) || !safeId.test(scope.catalogVersion) ||
    scope.nodeIds.length < 1 || scope.nodeIds.length > 3 || new Set(scope.nodeIds).size !== scope.nodeIds.length ||
    scope.nodeIds.some(id => !safeId.test(id))) return fail(400, 'INVALID_REQUEST')
  if (!['mistake', 'question-set'].includes(item.source.kind)) return fail(409, 'INVALID_STATE')
  const evidence = provenance(input)
  // A material question id is stable across formal sets/revisions from the same job.
  // Existing W3 items already carry their canonical AccountMistake id.
  const sourceHash = hash(JSON.stringify(['w5-t07-v1', item.source.kind, item.source.kind === 'mistake' ? item.source.id : item.id]))
  const sourceAction = 'w5-t07-source:' + sourceHash
  const requestAction = 'w5-t07-request:' + requestKey
  const requestHash = hash(fingerprint)
  const db = new DatabaseSync(w3Path)
  let begun = false
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE')
    begun = true
    const confirmation = (action: string) => db.prepare('SELECT requestHash,mistakeId FROM AccountMistakeConfirmation WHERE userId=? AND actionId=?').get(owner, action) as Confirmation | undefined
    const lookup = (id: string) => db.prepare('SELECT id,subjectId,deletedAt FROM AccountMistake WHERE userId=? AND id=?').get(owner, id) as Existing | undefined
    const saveConfirmation = (action: string, digest: string, id: string) => db.prepare('INSERT INTO AccountMistakeConfirmation(userId,actionId,requestHash,mistakeId) VALUES(?,?,?,?)').run(owner, action, digest, id)
    const done = (result: MistakeReturnResult) => { db.exec('COMMIT'); begun = false; return result }
    const reject = (status: number, code: string) => { db.exec('ROLLBACK'); begun = false; return fail(status, code) }
    const receipt = confirmation(requestAction)
    if (receipt) {
      if (receipt.requestHash !== requestHash) return reject(409, 'IDEMPOTENCY_CONFLICT')
      const existing = lookup(receipt.mistakeId)
      if (!existing) return reject(404, 'RESOURCE_NOT_FOUND')
      const first = db.prepare('SELECT snapshot FROM AccountMistakeHistory WHERE mistakeId=? AND userId=? AND revision=1 AND event=?').get(existing.id, owner, 'w5-mistake-return') as { snapshot: string } | undefined
      const created = first ? JSON.parse(first.snapshot).returnRequest === requestAction : false
      return done({ ok: true, data: { mistakeId: existing.id, created, provenance: evidence } })
    }
    const source = confirmation(sourceAction)
    if (source && source.requestHash !== sourceHash) return reject(409, 'IDEMPOTENCY_CONFLICT')
    const existing = source ? lookup(source.mistakeId) : item.source.kind === 'mistake' ? lookup(item.source.id) : undefined
    if ((source || item.source.kind === 'mistake') && !existing) return reject(404, 'RESOURCE_NOT_FOUND')
    if (existing && existing.deletedAt) return reject(409, 'MISTAKE_HISTORY_RETAINED')
    if (existing && existing.subjectId !== scope.subjectId) return reject(409, 'CATALOG_SCOPE_INVALID')
    // Require an actual active catalog version and validate both W4 and W3 stable nodes.
    const catalogDb = new DatabaseSync(w4Path, { readOnly: true })
    try {
      const hasMapping = catalogDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='subject_ref'").get()
      const mapping = hasMapping ? catalogDb.prepare('SELECT subject_key FROM subject_ref WHERE w3_subject_id=?').get(scope.subjectId) : undefined
      const catalogSubject = typeof mapping?.subject_key === 'string' ? mapping.subject_key : scope.subjectId
      const catalog = catalogDb.prepare(`SELECT n.node_id FROM knowledge_version_node n
        JOIN knowledge_system s ON s.current_version_id=n.version_id
        WHERE s.subject_id=? AND s.is_active=1 AND n.version_id=?`).all(catalogSubject, scope.catalogVersion)
      const valid = new Set(catalog.map(row => row.node_id))
      if (scope.nodeIds.some(id => !valid.has(id))) return reject(409, 'CATALOG_SCOPE_INVALID')
    } finally { catalogDb.close() }
    const node = db.prepare('SELECT id FROM KnowledgeNode WHERE id=? AND subjectId=? AND catalogArchived=0 AND bindingClass=\'KNOWLEDGE\'')
    if (scope.nodeIds.some(id => !node.get(id, scope.subjectId))) return reject(409, 'CATALOG_SCOPE_INVALID')
    if (existing) {
      // Do not overwrite existing note/work/source/revision/links or revive deleted assets.
      if (!source) saveConfirmation(sourceAction, sourceHash, existing.id)
      saveConfirmation(requestAction, requestHash, existing.id)
      return done({ ok: true, data: { mistakeId: existing.id, created: false, provenance: evidence } })
    }
    const content = item.blocks.map(block => block.kind === 'image' ? `[原题插图：${block.value}]` : block.kind === 'latex' ? `$${block.value}$` : block.value).join('\n')
    if (!content.trim() || content.length > 16000 || grade.answer.text.length > 16000) return reject(400, 'INVALID_REQUEST')
    const id = randomUUID(), now = new Date().toISOString(), title = content.trim().split('\n')[0].slice(0, 180)
    const sourceText = 'W5 练习错题回流'
    db.prepare(`INSERT INTO AccountMistake(id,userId,subjectId,title,content,userWork,source,reviewStatus,createdAt,updatedAt)
      VALUES(?,?,?,?,?,?,?,'pending',?,?)`).run(id, owner, scope.subjectId, title, content, grade.answer.text, sourceText, now, now)
    const link = db.prepare('INSERT INTO AccountMistakeNode(mistakeId,nodeId) VALUES(?,?)')
    for (const nodeId of scope.nodeIds) link.run(id, nodeId)
    saveConfirmation(sourceAction, sourceHash, id)
    saveConfirmation(requestAction, requestHash, id)
    const snapshot = { schemaVersion: 1, id, title, content, userNote: null, userWork: grade.answer.text, source: sourceText,
      reviewStatus: 'pending', createdAt: now, updatedAt: now, deletedAt: null, revision: 1,
      knowledgeNodeIds: evidence.nodeIds, linksConfirmed: true, w5Provenance: evidence,
      originalBlocks: item.blocks, originalAnswer: grade.answer, judgmentRationale: grade.rationale, returnRequest: requestAction }
    db.prepare('INSERT INTO AccountMistakeHistory(id,mistakeId,userId,revision,event,snapshot,createdAt) VALUES(?,?,?,1,?,?,?)')
      .run(randomUUID(), id, owner, 'w5-mistake-return', JSON.stringify(snapshot), now)
    return done({ ok: true, data: { mistakeId: id, created: true, provenance: evidence } })
  } catch (error) {
    if (begun) db.exec('ROLLBACK')
    throw error
  } finally { db.close() }
}
