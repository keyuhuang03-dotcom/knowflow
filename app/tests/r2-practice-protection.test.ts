import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openPracticeDatabase } from '../src/lib/w5/sqlite-candidate.mjs'

test('persisted IN_PROGRESS attempts protect their mistake, material and image ids until terminal state', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kf-r2-protection-'))
  const file = path.join(dir, 'protection.w5.sqlite')
  process.env.W5_MATERIAL_DB_PATH = file
  let storage: ReturnType<typeof openPracticeDatabase> | undefined
  try {
    storage = openPracticeDatabase(file)
    const { collectActivePracticeProtection } = await import('../src/lib/w5/practice-access')
    const key = (owner: string, id: string) => JSON.stringify([owner, id])
    const attempt = {
      id: 'attempt-1', status: 'IN_PROGRESS', revision: 1,
      items: [{
        id: 'item-1', source: { kind: 'question-set', id: 'material-1', revision: 2 },
        blocks: [{ kind: 'text', value: 'plain public stem' }, { kind: 'image', value: 'material-image-1' }],
      }],
    }
    storage.stores.attempts.set(key('owner-a', 'attempt-1'), attempt)
    storage.db.prepare('INSERT INTO w5_formal_set(owner_id,id,current_revision,created_at,updated_at) VALUES (?,?,?,?,?)')
      .run('owner-a', 'material-1', 2, 1, 1)
    storage.db.prepare(`INSERT INTO w5_formal_set_version
      (owner_id,set_id,revision,title,source_job_id,source_job_revision,snapshot_json,created_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run('owner-a', 'material-1', 2, 'Synthetic', 'job-1', 1, '[]', 1)
    storage.stores.attempts.set(key('owner-b', 'attempt-2'), { ...attempt, id: 'attempt-2', items: [{
      id: 'item-b', source: { kind: 'mistake', id: 'mistake-b' }, blocks: [{ kind: 'image', value: 'attachment-b' }],
    }] })
    const a = collectActivePracticeProtection('owner-a')
    assert.deepEqual([...a.attachmentIds], ['material-image-1'])
    assert.deepEqual([...a.materialSetIds], ['material-1'])
    assert.deepEqual([...a.materialJobIds], ['job-1'])
    assert.equal(a.mistakeIds.has('item-1'), true)
    assert.equal(a.attachmentIds.has('attachment-b'), false)
    const b = collectActivePracticeProtection('owner-b')
    assert.equal(b.mistakeIds.has('mistake-b'), true)
    assert.equal(b.attachmentIds.has('attachment-b'), true)

    storage.stores.attempts.set(key('owner-a', 'attempt-1'), { ...attempt, status: 'SUBMITTED' })
    const afterSubmit = collectActivePracticeProtection('owner-a')
    assert.equal(afterSubmit.attachmentIds.size, 0)
    assert.equal(afterSubmit.materialSetIds.size, 0)

    const abandoned = { ...attempt, id: 'attempt-3' }
    storage.stores.attempts.set(key('owner-a', 'attempt-3'), abandoned)
    storage.stores.attempts.set(key('owner-a', 'attempt-3'), { ...abandoned, status: 'ABANDONED' })
    const afterAbandon = collectActivePracticeProtection('owner-a')
    assert.equal(afterAbandon.attachmentIds.size, 0)
    assert.equal(afterAbandon.materialSetIds.size, 0)
    assert.equal(collectActivePracticeProtection('owner-b').attachmentIds.has('attachment-b'), true)
  } finally {
    delete process.env.W5_MATERIAL_DB_PATH
    storage?.db.close()
    const store = globalThis as unknown as Record<symbol, { storage?: { db?: { close(): void } } } | undefined>
    try { store[Symbol.for('knowflow.w5.material.runtime')]?.storage?.db?.close() } catch {}
    delete store[Symbol.for('knowflow.w5.material.runtime')]
    rmSync(dir, { recursive: true, force: true })
  }
})
