import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createPracticeHandler, type MaterialPracticeSnapshot, type PracticeHandlerDependencies } from '../src/lib/w5/practice-handler'

type ListedSets = ReturnType<NonNullable<PracticeHandlerDependencies['listPracticeSets']>>
type ListedSet = ListedSets[number]
type GradeRecord = {
  id: string
  revision: number
  submissionRevision: number
  referenceRevision: number
  gradingMode: string
  supersedesGradeId?: string
  itemId?: string
  outcome?: string
}
type AcceptanceData = {
  id: string
  revision: number
  status: string
  title: string
  deletedAt?: string
  source?: unknown
  items: { id: string }[]
  references: { revision: number }[]
  autoGrades: GradeRecord[]
  grades: GradeRecord[]
  gradingStates: { status: string; outcome: string | null; manualOverridesAuto: boolean }[]
  gradingMode?: string
  supersedesGradeId?: string
  referenceRevision?: number
  submissionRevision?: number
}

class MemoryStore {
  data = new Map<string, unknown>()
  get(key: string) {
    const value = this.data.get(key)
    return value === undefined ? undefined : structuredClone(value)
  }
  set(key: string, value: unknown) { this.data.set(key, structuredClone(value)) }
}

const collections = ['sets', 'setHeads', 'attempts', 'exports', 'grades', 'operations', 'exportInputs', 'references'] as const
type StoreMap = Record<(typeof collections)[number], MemoryStore>
const newStores = (): StoreMap => Object.fromEntries(collections.map(name => [name, new MemoryStore()])) as StoreMap
const question = (id: string, answer: string) => ({
  id, status: 'COMPLETE',
  content: {
    stem: [{ kind: 'text' as const, value: `合成题 ${id}` }],
    options: ['A', 'B', 'C', 'D'].map(label => ({ label, text: `选项 ${label}` })),
    answer: { status: answer ? 'PRESENT' as const : 'MISSING' as const, text: answer },
    analysis: '合成解析', figures: [],
  },
})
const q1 = question('question-axis-1', 'C')
const q2 = question('question-proof-2', '证明过程略')

test('legacy exercise snapshots and receipts keep protected fields server-side', async () => {
  const { stores, call } = setup()
  const key = (id: string) => JSON.stringify(['owner-a', id])
  const item = { ...authorityItems[0], reasoning: 'hidden reasoning',
    blocks: [{ kind: 'text', value: '{"question":"legacy","answer":"secret"}', explanation: 'hidden explanation' }] }
  stores.sets.set(key('old-set:1'), { id: 'old-set', revision: 1, title: 'old', items: [item] })
  stores.setHeads.set(key('old-set'), 1)
  const oldSet = await call('owner-a', 'GET', '/sets/old-set')
  assert.equal(oldSet.status, 409)
  assert.equal(oldSet.json.error.code, 'QUESTION_REVIEW_REQUIRED')
  assert.doesNotMatch(JSON.stringify(oldSet.json), /secret|hidden reasoning|hidden explanation/)
  assert.deepEqual((await call('owner-a', 'GET', '/sets')).json.data.items, [])
  const authorityComposed = await call('owner-a', 'POST', '/sets/from-mistakes', {
    subjectId: 'math', catalogVersion: 'v1', mistakeIds: ['mistake-axis'], title: '旧错题重练',
  })
  assert.equal(authorityComposed.status, 409)
  assert.equal(authorityComposed.json.error.code, 'QUESTION_REVIEW_REQUIRED')
  const attempt = { id: 'old-attempt', setId: 'old-set', setRevision: 1, revision: 1,
    status: 'IN_PROGRESS', items: [item], answers: [], autoGrades: [{ outcome: 'CORRECT' }] }
  stores.attempts.set(key(attempt.id), attempt)
  stores.references.set(key(attempt.id + ':' + item.id), [{ itemId: item.id, revision: 1, text: 'secret' }])
  const replayKey = '00000000-0000-4000-8000-000000000177'
  stores.operations.set(key(replayKey), { fingerprint: JSON.stringify(['startPracticeAttempt', '',
    { setId: 'old-set', setRevision: 1 }]), reply: [201, { data: attempt }] })
  for (const result of [
    await call('owner-a', 'GET', '/attempts/old-attempt'),
    await call('owner-a', 'GET', '/attempts/old-attempt/history'),
    await call('owner-a', 'POST', '/attempts', { setId: 'old-set', setRevision: 1 }, replayKey),
  ]) {
    // Unclassified records from before the security boundary are quarantined,
    // including old idempotency replies. They are never replayed to a client.
    assert.equal(result.status, 409)
    assert.equal(result.json.error.code, 'QUESTION_REVIEW_REQUIRED')
    assert.doesNotMatch(JSON.stringify(result.json), /secret|hidden reasoning|hidden explanation|CORRECT/)
  }
  assert.equal((await call('owner-b', 'GET', '/attempts/old-attempt/history')).status, 404)
  stores.exports.set(key('old-export'), { id: 'old-export', status: 'READY' })
  assert.equal((await call('owner-a', 'GET', '/exports/old-export/content')).status, 404)
})
const material = (revision: number, items: ReturnType<typeof question>[]): MaterialPracticeSnapshot =>
  ({ id: 'material-axis-final', revision, title: `合成题集 v${revision}`, items })
const materials: Record<number, MaterialPracticeSnapshot> = {
  1: material(1, [q1]),
  2: material(2, [q1, q2]),
}
const authorityItems = [
  { id: 'authority-axis', blocks: [{ kind: 'text' as const, value: '权威错题' }], source: { kind: 'mistake', id: 'mistake-axis', revision: 1 }, referenceRevision: 1 },
]

function setup(activeProtection?: PracticeHandlerDependencies['activeProtection']) {
  const stores = newStores()
  const transaction = <T,>(work: () => T): T => {
    const snapshot = new Map(collections.map(name => [name, new Map(stores[name].data)]))
    try { return work() } catch (error) {
      for (const name of collections) stores[name].data = new Map(snapshot.get(name))
      throw error
    }
  }
  const handler = createPracticeHandler({
    stores, transaction,
    listPracticeSets: owner => [...stores.setHeads.data.entries()].flatMap(([key, revision]): ListedSet[] => {
      const [keyOwner, id] = JSON.parse(key) as [string, string]
      if (keyOwner !== owner) return []
      const record = stores.sets.get(JSON.stringify([owner, `${id}:${revision}`])) as ListedSet | undefined
      return record ? [record] : []
    }),
    select: (owner, input) => {
      assert.equal(input.limit, 20)
      return owner === 'owner-a' ? structuredClone(authorityItems) : null
    },
    loadMaterialSet: (owner, id, revision) => owner === 'owner-a' && id === materials[revision]?.id ? structuredClone(materials[revision]) : null,
    resolveAttachment: () => true,
    activeProtection,
  })
  let sequence = 0
  const call = async (owner: string, method: string, path: string, body?: unknown, key?: string) => {
    const headers: Record<string, string> = {}
    // Each mutation uses a distinct idempotency key unless a test supplies one to replay it.
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      headers['Idempotency-Key'] = key ?? `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`
    }
    const response = await handler(new Request(`https://acceptance.invalid/api/v1/practice${path}`, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), owner)
    return { status: response.status, json: await response.json() as { data: AcceptanceData; error: { code: string } } }
  }
  return { stores, transaction, handler, call }
}

test('T05 explicit AUTO/MANUAL grading, replay, immutable references and regrade history', async () => {
  const { stores, call } = setup()
  const composed = await call('owner-a', 'POST', '/sets/from-material', { materialSetId: materials[1].id, materialSetRevision: 1 })
  assert.equal(composed.status, 201)
  const setId = composed.json.data.id as string
  const started = await call('owner-a', 'POST', '/attempts', { setId, setRevision: 1 })
  assert.equal(started.status, 201)
  const attemptId = started.json.data.id as string
  const beforeSubmit = await call('owner-a', 'GET', `/attempts/${attemptId}/history`)
  assert.equal(beforeSubmit.status, 200)
  assert.deepEqual(beforeSubmit.json.data.references, [])
  assert.deepEqual(beforeSubmit.json.data.grades, [])
  assert.deepEqual(beforeSubmit.json.data.autoGrades, [])
  const saved = await call('owner-a', 'PUT', `/attempts/${attemptId}/answers`, {
    expectedRevision: 1, answers: [{ itemId: q1.id, text: 'A', attachmentIds: [] }],
  })
  assert.equal(saved.json.data.revision, 2)
  const submitKey = randomUUID()
  const submitted = await call('owner-a', 'POST', `/attempts/${attemptId}/submission`, { expectedRevision: 2 }, submitKey)
  assert.equal(submitted.status, 200)
  assert.equal(submitted.json.data.status, 'SUBMITTED')
  assert.equal(submitted.json.data.autoGrades.length, 1)
  assert.equal(submitted.json.data.autoGrades[0].outcome, 'INCORRECT')
  assert.equal(submitted.json.data.autoGrades[0].gradingMode, 'AUTO')
  assert.equal(submitted.json.data.autoGrades[0].referenceRevision, 1)
  const replay = await call('owner-a', 'POST', `/attempts/${attemptId}/submission`, { expectedRevision: 2 }, submitKey)
  assert.deepEqual(replay.json.data, submitted.json.data)
  assert.equal(stores.grades.data.size, 0, 'AUTO grades must not consume manual revision numbers')
  assert.equal((await call('owner-a', 'POST', `/attempts/${attemptId}/submission`, { expectedRevision: 3 })).json.error.code, 'INVALID_STATE')
  let history = await call('owner-a', 'GET', `/attempts/${attemptId}/history`)
  assert.equal(history.json.data.autoGrades.length, 1)
  assert.deepEqual(history.json.data.grades, [])
  assert.equal(history.json.data.gradingStates[0].status, 'AUTO_GRADED')
  assert.equal(history.json.data.gradingStates[0].outcome, 'INCORRECT')
  const t07 = await call('owner-a', 'POST', `/attempts/${attemptId}/mistakes`, {itemId:q1.id,attemptRevision:3,judgmentRevision:1,subjectId:'math',catalogVersion:'v1',nodeIds:['node']})
  assert.equal(t07.status,409); assert.equal(t07.json.error.code,'MISTAKE_NOT_ELIGIBLE', 'AUTO INCORRECT is not human-confirmed')
  const manual1 = await call('owner-a', 'POST', `/attempts/${attemptId}/judgments`, {
    expectedRevision: 0, itemId: q1.id, outcome: 'CORRECT', rationale: '人工核对答案键', referenceRevision: 1,
  })
  assert.equal(manual1.status, 201)
  assert.equal(manual1.json.data.revision, 1)
  assert.equal(manual1.json.data.gradingMode, 'MANUAL')
  const manual2 = await call('owner-a', 'POST', `/attempts/${attemptId}/judgments`, {
    expectedRevision: 1, itemId: q1.id, outcome: 'INCORRECT', rationale: '显式重评', referenceRevision: 1,
  })
  assert.equal(manual2.json.data.revision, 2)
  assert.equal(manual2.json.data.supersedesGradeId, manual1.json.data.id)
  const revised = await call('owner-a', 'POST', `/attempts/${attemptId}/references`, {
    expectedRevision: 1, itemId: q1.id, text: 'A',
  })
  assert.equal(revised.status, 201)
  assert.equal(revised.json.data.revision, 2)
  history = await call('owner-a', 'GET', `/attempts/${attemptId}/history`)
  assert.equal(history.json.data.autoGrades[0].outcome, 'INCORRECT', 'new reference must not silently re-grade AUTO history')
  assert.equal(history.json.data.autoGrades[0].referenceRevision, 1)
  assert.equal(history.json.data.grades.length, 2, 'new reference must not silently change MANUAL history')
  assert.equal(history.json.data.gradingStates[0].status, 'MANUAL_GRADED')
  assert.equal(history.json.data.gradingStates[0].manualOverridesAuto, true)
  assert.equal(history.json.data.grades[1].referenceRevision, 1)
  const manual3 = await call('owner-a', 'POST', `/attempts/${attemptId}/judgments`, {
    expectedRevision: 2, itemId: q1.id, outcome: 'CORRECT', rationale: '按新参考修订后显式重评', referenceRevision: 2,
  })
  assert.equal(manual3.json.data.revision, 3)
  assert.equal(manual3.json.data.referenceRevision, 2)
  assert.equal(manual3.json.data.submissionRevision, 3)
  assert.equal(manual3.json.data.supersedesGradeId, manual2.json.data.id)
  history = await call('owner-a', 'GET', `/attempts/${attemptId}/history`)
  assert.equal(history.json.data.grades.length, 3)
  assert.deepEqual(history.json.data.grades.map(grade => grade.referenceRevision), [1, 1, 2])
  assert.equal(history.json.data.autoGrades[0].outcome, 'INCORRECT')
  assert.equal(history.json.data.gradingStates[0].outcome, 'CORRECT')
  assert.deepEqual(history.json.data.references.map(reference => reference.revision), [1, 2])
})

test('T05 non-deterministic answer stays NEEDS_MANUAL until an explicit human judgment', async () => {
  const { call } = setup()
  const composed = await call('owner-a', 'POST', '/sets/from-material', { materialSetId: materials[2].id, materialSetRevision: 2 })
  const setId = composed.json.data.id
  const started = await call('owner-a', 'POST', '/attempts', { setId, setRevision: 1 })
  const attemptId = started.json.data.id
  await call('owner-a', 'PUT', `/attempts/${attemptId}/answers`, {
    expectedRevision: 1, answers: [
      { itemId: q1.id, text: 'C', attachmentIds: [] },
      { itemId: q2.id, text: '证明过程略，需人工判断步骤', attachmentIds: [] },
    ],
  })
  const submitted = await call('owner-a', 'POST', `/attempts/${attemptId}/submission`, { expectedRevision: 2 })
  assert.equal(submitted.json.data.autoGrades.length, 1)
  assert.equal(submitted.json.data.autoGrades[0].itemId, q1.id)
  assert.equal(submitted.json.data.autoGrades[0].outcome, 'CORRECT')
  let history = await call('owner-a', 'GET', `/attempts/${attemptId}/history`)
  assert.deepEqual(history.json.data.gradingStates.map(state => state.status), ['AUTO_GRADED', 'NEEDS_MANUAL'])
  const manual = await call('owner-a', 'POST', `/attempts/${attemptId}/judgments`, {
    expectedRevision: 0, itemId: q2.id, outcome: 'UNDETERMINED', rationale: '证明依据不足以自动判分', referenceRevision: 1,
  })
  assert.equal(manual.status, 201)
  history = await call('owner-a', 'GET', `/attempts/${attemptId}/history`)
  assert.equal(history.json.data.gradingStates[1].status, 'MANUAL_GRADED')
  assert.equal(history.json.data.gradingStates[1].outcome, 'UNDETERMINED')
  assert.equal(history.json.data.gradingStates[1].manualOverridesAuto, false)
})

test('T02 immutable revisions, logical delete, owner isolation and no new attempts after delete', async () => {
  const { call } = setup()
  const composed = await call('owner-a', 'POST', '/sets/from-material', { materialSetId: materials[1].id, materialSetRevision: 1 })
  const setId = composed.json.data.id
  const extendKey = randomUUID()
  const extendBody = { expectedRevision: 1, materialSetId: materials[2].id, materialSetRevision: 2, questionIds: [q2.id] }
  const extended = await call('owner-a', 'POST', `/sets/${setId}/items`, extendBody, extendKey)
  assert.equal(extended.status, 200)
  assert.equal(extended.json.data.revision, 2)
  assert.deepEqual(extended.json.data.items.map(item => item.id), [q1.id, q2.id])
  assert.deepEqual((await call('owner-a', 'POST', `/sets/${setId}/items`, extendBody, extendKey)).json.data, extended.json.data)
  assert.equal((await call('owner-a', 'POST', `/sets/${setId}/items`, { ...extendBody, materialSetRevision: 1 }, extendKey)).json.error.code, 'IDEMPOTENCY_CONFLICT')
  assert.equal((await call('owner-a', 'POST', `/sets/${setId}/items`, { ...extendBody, expectedRevision: 2 })).status, 400, 'duplicate item ids rejected')
  const oldAttempt = await call('owner-a', 'POST', '/attempts', { setId, setRevision: 2 })
  assert.equal(oldAttempt.status, 201)
  assert.deepEqual(oldAttempt.json.data.items.map(item => item.id), [q1.id, q2.id])
  const revised = await call('owner-a', 'PUT', `/sets/${setId}`, { expectedRevision: 2, title: '重新排序后的题集', itemIds: [q2.id, q1.id] })
  assert.equal(revised.json.data.revision, 3)
  assert.deepEqual(revised.json.data.items.map(item => item.id), [q2.id, q1.id])
  assert.equal((await call('owner-a', 'PUT', `/sets/${setId}`, { expectedRevision: 2, title: '过期写', itemIds: [q1.id] })).status, 409)
  assert.deepEqual((await call('owner-a', 'GET', `/sets/${setId}?revision=2`)).json.data.items.map(item => item.id), [q1.id, q2.id])
  assert.deepEqual((await call('owner-a', 'GET', `/attempts/${oldAttempt.json.data.id}`)).json.data.items.map(item => item.id), [q1.id, q2.id])
  assert.deepEqual((await call('owner-a', 'GET', `/sets/${setId}`)).json.data.items.map(item => item.id), [q2.id, q1.id])
  const deleteKey = randomUUID()
  const deleted = await call('owner-a', 'DELETE', `/sets/${setId}`, { expectedRevision: 3 }, deleteKey)
  assert.equal(deleted.status, 200)
  assert.equal(deleted.json.data.revision, 4)
  assert.ok(deleted.json.data.deletedAt)
  assert.deepEqual((await call('owner-a', 'DELETE', `/sets/${setId}`, { expectedRevision: 3 }, deleteKey)).json.data, deleted.json.data)
  assert.equal((await call('owner-a', 'DELETE', `/sets/${setId}`, { expectedRevision: 4 })).json.error.code, 'INVALID_STATE')
  assert.deepEqual((await call('owner-a', 'GET', '/sets')).json.data.items, [])
  assert.equal((await call('owner-a', 'POST', '/attempts', { setId, setRevision: 4 })).json.error.code, 'INVALID_STATE')
  assert.equal((await call('owner-a', 'POST', '/attempts', { setId, setRevision: 2 })).json.error.code, 'INVALID_STATE')
  assert.equal((await call('owner-a', 'PUT', `/sets/${setId}`, { expectedRevision: 4, title: '复活', itemIds: [q1.id] })).json.error.code, 'INVALID_STATE')
  assert.deepEqual((await call('owner-a', 'GET', `/attempts/${oldAttempt.json.data.id}`)).json.data.items.map(item => item.id), [q1.id, q2.id])
  assert.equal((await call('owner-a', 'GET', `/attempts/${oldAttempt.json.data.id}/history`)).status, 200)
  assert.equal((await call('owner-a', 'GET', `/sets/${setId}?revision=3`)).json.data.deletedAt, undefined)
  assert.deepEqual((await call('owner-a', 'GET', `/sets/${setId}?revision=3`)).json.data.items.map(item => item.id), [q2.id, q1.id])
  assert.equal((await call('owner-a', 'GET', `/sets/${setId}?revision=0`)).status, 400)
  assert.deepEqual((await call('owner-b', 'GET', '/sets')).json.data.items, [])
  assert.equal((await call('owner-b', 'GET', `/sets/${setId}`)).status, 404)
  assert.equal((await call('owner-b', 'GET', `/attempts/${oldAttempt.json.data.id}`)).status, 404)
  assert.equal((await call('owner-b', 'GET', `/attempts/${oldAttempt.json.data.id}/history`)).status, 404)
})

test('T05 transaction rollback leaves no set, references or idempotency success behind', async () => {
  const { stores, call } = setup()
  const original = stores.references.set.bind(stores.references)
  let fail = true
  stores.references.set = (key: string, value: unknown) => {
    if (fail) throw new Error('synthetic transaction failure after set write')
    original(key, value)
  }
  const body = { materialSetId: materials[2].id, materialSetRevision: 2 }
  const key = randomUUID()
  const failed = await call('owner-a', 'POST', '/sets/from-material', body, key)
  assert.equal(failed.status, 503)
  assert.equal(failed.json.error.code, 'SERVICE_UNAVAILABLE')
  assert.equal(stores.sets.data.size, 0)
  assert.equal(stores.setHeads.data.size, 0)
  assert.equal(stores.references.data.size, 0)
  assert.equal(stores.operations.data.size, 0)
  fail = false
  const recovered = await call('owner-a', 'POST', '/sets/from-material', body, key)
  assert.equal(recovered.status, 201)
  assert.equal((await call('owner-a', 'GET', '/sets')).json.data.items.length, 1)
})

test('A4 sources are explicit: authority scope or immutable set/version, never a fabricated catalog', async () => {
  const { call } = setup()
  const scope = { subjectId: 'math', catalogVersion: 'v1', nodeIds: [], limit: 20 }
  const authority = await call('owner-a', 'POST', '/export-preview', { title: '权威范围导出', scope, sections: ['mistake'], layout: 'AT_END' })
  // Scope-only export still derives its stem from an unreviewed authority query.
  assert.equal(authority.status, 409)
  assert.equal(authority.json.error.code, 'QUESTION_REVIEW_REQUIRED')
  assert.doesNotMatch(JSON.stringify(authority.json), /authority-axis|权威错题/)
  assert.equal((await call('owner-a', 'POST', '/export-preview', { title: '无来源', sections: ['mistake'], layout: 'AT_END' })).status, 400)
  const composed = await call('owner-a', 'POST', '/sets/from-material', { materialSetId: materials[2].id, materialSetRevision: 2 })
  const setId = composed.json.data.id
  const started = await call('owner-a', 'POST', '/attempts', { setId, setRevision: 1 })
  const attemptId = started.json.data.id
  await call('owner-a', 'PUT', `/attempts/${attemptId}/answers`, {
    expectedRevision: 1, answers: [{ itemId: q1.id, text: 'C', attachmentIds: [] }],
  })
  await call('owner-a', 'POST', `/attempts/${attemptId}/submission`, { expectedRevision: 2 })
  const exportBody = { title: '不可变快照导出', sections: ['mistake', 'answer'], layout: 'FOLLOW_QUESTION', setId, setRevision: 1, attemptId }
  const snapshot = await call('owner-a', 'POST', '/export-preview', exportBody)
  assert.equal(snapshot.status, 200)
  assert.deepEqual(snapshot.json.data.source, { kind: 'question-set', setId, setRevision: 1, attemptId })
  assert.deepEqual(snapshot.json.data.items.map(item => item.id), [q1.id, q2.id])
  assert.deepEqual(snapshot.json.data.references.map(reference => reference.revision), [1, 1])
  const key = randomUUID()
  const queued = await call('owner-a', 'POST', '/exports', exportBody, key)
  assert.equal(queued.status, 202)
  assert.deepEqual(queued.json.data.source, snapshot.json.data.source)
  assert.deepEqual((await call('owner-a', 'POST', '/exports', exportBody, key)).json.data, queued.json.data)
  await call('owner-a', 'PUT', `/sets/${setId}`, { expectedRevision: 1, title: '新版本不应改写旧导出', itemIds: [q2.id] })
  const oldPreview = await call('owner-a', 'POST', '/export-preview', exportBody)
  assert.equal(oldPreview.json.data.title, '不可变快照导出')
  assert.deepEqual(oldPreview.json.data.items.map(item => item.id), [q1.id, q2.id])
  assert.equal((await call('owner-a', 'POST', '/export-preview', { ...exportBody, setRevision: 2 })).status, 409)
  assert.equal((await call('owner-a', 'POST', '/export-preview', { ...exportBody, setId: randomUUID(), setRevision: 1 })).status, 404)
  assert.equal((await call('owner-a', 'POST', '/export-preview', { title: '只带题集缺版本', sections: ['answer'], layout: 'AT_END', setId })).status, 400)
  assert.equal((await call('owner-b', 'POST', '/export-preview', exportBody)).status, 404)
  const composed2 = await call('owner-a', 'POST', '/sets/from-material', { materialSetId: materials[1].id, materialSetRevision: 1 })
  const attempt2 = await call('owner-a', 'POST', '/attempts', { setId: composed2.json.data.id, setRevision: 1 })
  assert.equal((await call('owner-a', 'POST', '/export-preview', { ...exportBody, attemptId: attempt2.json.data.id })).status, 409)
})

test('T02–T04 active practice dynamically withholds answers, grades, references, replays and A4 exports for the linked source', async () => {
  const active: ReturnType<NonNullable<PracticeHandlerDependencies['activeProtection']>> = {
    mistakeIds: new Set(), attachmentIds: new Set(), materialSetIds: new Set(), materialJobIds: new Set(),
  }
  const { call } = setup(() => active)
  const composed = await call('owner-a', 'POST', '/sets/from-material', { materialSetId: materials[2].id, materialSetRevision: 2 })
  const setId = composed.json.data.id
  const started = await call('owner-a', 'POST', '/attempts', { setId, setRevision: 1 })
  const attemptId = started.json.data.id
  await call('owner-a', 'PUT', `/attempts/${attemptId}/answers`, {
    expectedRevision: 1, answers: [{ itemId: q1.id, text: 'C', attachmentIds: [] }],
  })
  const submitKey = randomUUID()
  const submitted = await call('owner-a', 'POST', `/attempts/${attemptId}/submission`, { expectedRevision: 2 }, submitKey)
  assert.equal(submitted.status, 200)
  assert.equal(submitted.json.data.autoGrades.length, 1)
  const exportBody = { title: '动态保护导出', sections: ['mistake', 'answer'], layout: 'FOLLOW_QUESTION', setId, setRevision: 1, attemptId }
  assert.equal((await call('owner-a', 'POST', '/export-preview', exportBody)).status, 200)

  // A newer in-progress attempt on the same material makes the old attempt's
  // answer/grading views protected again, even though that old attempt is SUBMITTED.
  active.materialSetIds.add(materials[2].id)
  const shieldedAttempt = await call('owner-a', 'GET', `/attempts/${attemptId}`)
  assert.equal(shieldedAttempt.status, 200)
  assert.deepEqual(shieldedAttempt.json.data.autoGrades, [])
  const shieldedHistory = await call('owner-a', 'GET', `/attempts/${attemptId}/history`)
  assert.equal(shieldedHistory.status, 200)
  assert.deepEqual(shieldedHistory.json.data.autoGrades, [])
  assert.deepEqual(shieldedHistory.json.data.grades, [])
  assert.deepEqual(shieldedHistory.json.data.references, [])
  assert.deepEqual(shieldedHistory.json.data.gradingStates, [])
  const shieldedReplay = await call('owner-a', 'POST', `/attempts/${attemptId}/submission`, { expectedRevision: 2 }, submitKey)
  assert.equal(shieldedReplay.status, 200)
  assert.deepEqual(shieldedReplay.json.data.autoGrades, [])
  assert.equal((await call('owner-a', 'POST', `/attempts/${attemptId}/judgments`, {
    expectedRevision: 0, itemId: q1.id, outcome: 'INCORRECT', rationale: 'should be shielded', referenceRevision: 1,
  })).json.error.code, 'PRACTICE_RESOURCE_PROTECTED')
  assert.equal((await call('owner-a', 'POST', `/attempts/${attemptId}/references`, {
    expectedRevision: 1, itemId: q1.id, text: 'C',
  })).json.error.code, 'PRACTICE_RESOURCE_PROTECTED')
  assert.equal((await call('owner-a', 'POST', '/export-preview', exportBody)).json.error.code, 'PRACTICE_RESOURCE_PROTECTED')
  assert.equal((await call('owner-a', 'POST', '/exports', exportBody)).status, 409)

  active.materialSetIds.clear()
  assert.equal((await call('owner-a', 'GET', `/attempts/${attemptId}/history`)).json.data.autoGrades.length, 1)
  assert.equal((await call('owner-a', 'GET', `/attempts/${attemptId}`)).json.data.autoGrades.length, 1)
  assert.equal((await call('owner-a', 'POST', '/export-preview', exportBody)).status, 200)
})
