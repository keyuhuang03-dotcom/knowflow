import { randomUUID } from 'node:crypto'
import openapi from './practice-openapi.json'
import type { MistakeReturnInput, MistakeReturnResult } from './mistake-return'
import type { ActivePracticeProtection } from './practice-access'
import {
  approvedReview, latestReview, reviewBlocks, reviewReceipt, type QuestionReview, type ReviewBlock,
} from './practice-review'

type JsonSchema = {
  $ref?: string
  type?: string
  enum?: unknown[]
  minLength?: number
  maxLength?: number
  minimum?: number
  maximum?: number
  minItems?: number
  required?: string[]
  properties?: Record<string, JsonSchema>
  items?: JsonSchema
}
type Operation = {
  operationId: string
  requestBody?: { content: { 'application/json': { schema: JsonSchema } } }
}
type PracticeSpec = {
  paths: Record<string, Record<string, Operation>>
  components: { schemas: Record<string, JsonSchema> }
}

const spec = openapi as unknown as PracticeSpec
const PRACTICE_OPERATIONS = new Set([
  'listPracticeSets', 'composePracticeSet', 'getPracticeSet', 'revisePracticeSet', 'startPracticeAttempt',
  'getPracticeAttempt', 'savePracticeAnswers', 'submitPracticeAttempt', 'recordManualJudgment',
  'getAttemptHistory', 'reviseReference', 'previewA4Export', 'requestA4Export',
  'getA4Export', 'retryA4Export', 'downloadA4Export', 'composePracticeSetFromMaterial',
  'deletePracticeSet', 'addPracticeSetItems', 'returnPracticeMistake', 'composePracticeSetFromMistakes',
])
const routes = Object.entries(spec.paths).flatMap(([path, methods]) =>
  Object.entries(methods)
    .filter(([, operation]) => PRACTICE_OPERATIONS.has(operation.operationId))
    .map(([method, operation]) => ({
      method: method.toUpperCase(),
      operation,
      pattern: new RegExp('^' + path.replace('{id}', '([\\w-]+)') + '$'),
    })))
routes.push({
  method: 'GET',
  operation: { operationId: 'getPracticeSetStatus' } as Operation,
  pattern: /^\/api\/v1\/practice\/sets\/([\w-]+)\/status$/,
}, {
  method: 'POST',
  operation: {
    operationId: 'recomposePracticeSet',
    requestBody: { content: { 'application/json': { schema: {
      type: 'object', required: ['expectedRevision', 'subjectId', 'catalogVersion'],
      properties: {
        expectedRevision: { type: 'integer', minimum: 1 },
        subjectId: { type: 'string', minLength: 1, maxLength: 128 },
        catalogVersion: { type: 'string', minLength: 1, maxLength: 128 },
      },
    } } } },
  } as Operation,
  pattern: /^\/api\/v1\/practice\/sets\/([\w-]+)\/recompose$/,
}, {
  method: 'POST',
  operation: {
    operationId: 'abandonPracticeAttempt',
    requestBody: { content: { 'application/json': { schema: {
      type: 'object', required: ['expectedRevision'],
      properties: { expectedRevision: { type: 'integer', minimum: 1 } },
    } } } },
  } as Operation,
  pattern: /^\/api\/v1\/practice\/attempts\/([\w-]+)\/abandon$/,
})

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
      .map(key => [key, canonical((value as Record<string, unknown>)[key])]))
  }
  return value
}

function valid(value: unknown, schema: JsonSchema): boolean {
  if (schema.$ref) return valid(value, spec.components.schemas[schema.$ref.split('/').at(-1) as string])
  if (schema.enum) return schema.enum.includes(value)
  if (schema.type === 'string') {
    return typeof value === 'string' && value.length >= (schema.minLength ?? 0) &&
      value.length <= (schema.maxLength ?? Infinity)
  }
  if (schema.type === 'integer') {
    return Number.isSafeInteger(value) && (value as number) >= (schema.minimum ?? -Infinity) &&
      (value as number) <= (schema.maximum ?? Infinity)
  }
  if (schema.type === 'boolean') return typeof value === 'boolean'
  if (schema.type === 'array') {
    return Array.isArray(value) && value.length >= (schema.minItems ?? 0) &&
      value.every(item => valid(item, schema.items as JsonSchema))
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (schema.required ?? []).every(key => Object.hasOwn(record, key)) &&
    Object.keys(record).every(key => Object.hasOwn(schema.properties ?? {}, key) &&
      valid(record[key], (schema.properties as Record<string, JsonSchema>)[key]))
}

type Block = { kind: 'text' | 'latex' | 'image'; value: string }
type AssetRef = { kind: string; id: string; revision: number }
type Item = { id: string; blocks: Block[]; source: AssetRef; referenceRevision: number }
function publicItem(item: Item): Item {
  return {
    id: item.id,
    // Trusted material/reviewed stems already contain only the public fields.
    // Do not re-run keyword filtering here: normal text such as
    // "选择正确答案：A.1 B.2" is valid public text and is covered by T10.
    blocks: (Array.isArray(item.blocks) ? item.blocks : []).flatMap(block =>
      block && ['text', 'latex', 'image'].includes(block.kind) && typeof block.value === 'string'
        ? [{ kind: block.kind, value: block.value }] : []),
    source: { kind: item.source.kind, id: item.source.id, revision: item.source.revision },
    referenceRevision: item.referenceRevision,
  }
}

function publicSet(set: PracticeSet) {
  return { id: set.id, title: set.title, revision: set.revision, items: set.items.map(publicItem) }
}

function publicAttempt(attempt: Attempt) {
  return {
    id: attempt.id, setId: attempt.setId, setRevision: attempt.setRevision, revision: attempt.revision,
    status: attempt.status, items: attempt.items.map(publicItem),
    answers: attempt.answers.map(({ itemId, text, attachmentIds }) => ({ itemId, text, attachmentIds })),
    ...(attempt.status === 'SUBMITTED' && attempt.autoGrades ? { autoGrades: attempt.autoGrades } : {}),
  }
}
type SecurityTag = 'structured-material-v1' | 'reviewed-mistake-v1'
type PracticeSet = { id: string; revision: number; title: string; items: Item[]; deletedAt?: string; security?: SecurityTag }
type Answer = { itemId: string; text: string; attachmentIds: string[] }
type Attempt = {
  id: string; revision: number; status: 'IN_PROGRESS' | 'SUBMITTED' | 'ABANDONED'
  setId: string; setRevision: number; items: Item[]; answers: Answer[]
  autoGrades?: AutoGrade[]
  createdAt?: string
  submittedAt?: string
  abandonedAt?: string
  security?: SecurityTag
}
type Reference = { itemId: string; revision: number; text: string; reviewOnly?: true }
type Grade = {
  id: string; attemptId: string; submissionRevision: number; revision: number
  answer: Answer; referenceRevision: number; outcome: string; rationale: string
  gradingMode: 'MANUAL'; supersedesGradeId?: string
}
type AutoGrade = {
  id: string; attemptId: string; itemId: string; submissionRevision: number; revision: number
  answer: Answer; referenceRevision: number; outcome: 'CORRECT' | 'INCORRECT'
  gradingMode: 'AUTO'; reason: 'OBJECTIVE_OPTION_EXACT'
}
type GradingState = {
  itemId: string; status: 'AUTO_GRADED' | 'MANUAL_GRADED' | 'NEEDS_MANUAL'
  outcome: string | null; gradingMode: 'AUTO' | 'MANUAL' | null
  referenceRevision: number | null; manualOverridesAuto: boolean
}
type ExportJob = {
  id: string; status: 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED'
  layout: string; pageFormat: string; revision?: number; source?: ExportSource; answerPolicy?: 1
}
type ExportSource =
  | { kind: 'authority'; scope: { subjectId: string; catalogVersion: string; nodeIds: string[]; limit: number } }
  | { kind: 'question-set'; setId: string; setRevision: number; attemptId?: string }
type PracticeInput = {
  subjectId?: string
  catalogVersion?: string
  nodeIds?: string[]
  limit?: number
  expectedRevision?: number
  title?: string
  itemIds?: string[]
  setId?: string
  setRevision?: number
  answers?: Answer[]
  itemId?: string
  outcome?: string
  rationale?: string
  referenceRevision?: number
  text?: string
  layout?: string
  sections?: string[]
  scope?: PracticeInput
  attemptId?: string
  materialSetId?: string
  materialSetRevision?: number
  questionIds?: string[]
  mistakeIds?: string[]
  attemptRevision?: number
  judgmentRevision?: number
}
type Store = { get(key: string): unknown; set(key: string, value: unknown): void }
type PracticeStores = Record<
  'sets' | 'setHeads' | 'attempts' | 'exports' | 'grades' | 'operations' | 'exportInputs' | 'references',
  Store
>
type Reply = [number, unknown]

const failure = (status: number, code: string): Reply =>
  [status, { error: { code, message: code, requestId: randomUUID() } }]
const success = (status: number, data: unknown): Reply => [status, { data }]
const missing = (): Reply => failure(404, 'RESOURCE_NOT_FOUND')
const invalid = (): Reply => failure(400, 'INVALID_REQUEST')
const reviewRequired = (): Reply => failure(409, 'QUESTION_REVIEW_REQUIRED')
const isTrusted = (record: { security?: string } | undefined) =>
  record?.security === 'structured-material-v1' || record?.security === 'reviewed-mistake-v1'

export type PracticeHandlerDependencies = {
  stores: PracticeStores
  select: (owner: string, input: PracticeInput) => Item[] | null
  selectMistakes?: (owner: string, subjectId: string, catalogVersion: string, ids: string[]) => Item[] | null
  listPracticeSets?: (owner: string) => PracticeSet[]
  listAttempts?: (owner: string, after: string, limit: number) => Pick<Attempt, 'id' | 'setId' | 'setRevision' | 'revision' | 'status' | 'createdAt' | 'submittedAt'>[]
  loadMaterialSet?: (owner: string, materialSetId: string, revision: number) => MaterialPracticeSnapshot | null
  resolveAttachment?: (owner: string, id: string) => unknown
  transaction?: <T>(work: () => T) => T
  download?: (owner: string, id: string) => Buffer | undefined | null
  afterCreateExport?: () => void
  returnMistake?: (input: MistakeReturnInput) => MistakeReturnResult
  /** Current persisted active-attempt protection, read inside the request transaction. */
  activeProtection?: (owner: string) => ActivePracticeProtection
  currentMistakeRevision?: (owner: string, id: string) => number | undefined
  figureDigest?: (owner: string, id: string) => string | undefined
}

type MaterialQuestionLike = {
  id: string
  status: string
  content?: {
    stem?: { kind: 'text' | 'latex'; value: string }[]
    options?: { label: string; text: string }[]
    answer?: { status?: string; text?: string }
    figures?: { id: string; role?: string; status?: string; attachmentId?: string; caption?: string }[]
  }
}
export type MaterialPracticeSnapshot = {
  id: string
  revision: number
  title: string
  items: MaterialQuestionLike[]
}

/** Only an exact option-label answer can be graded without a human. All other shapes stay manual. */
function autoVerdict(item: Item, answer: Answer, referenceText: string): boolean | null {
  if (!answer.text.trim() || /[\r\n]/.test(answer.text)) return null
  const labels = item.blocks.flatMap(block => {
    if (block.kind !== 'text') return []
    const match = /^\s*([A-H])[.、．)]\s+/.exec(block.value)
    return match ? [match[1]] : []
  })
  if (!labels.length || new Set(labels).size !== labels.length) return null
  const normalize = (value: string) => {
    const compact = value.trim().toUpperCase().replace(/[\s,，、;；]/g, '')
    if (!compact || !/^[A-H]+$/.test(compact)) return null
    const unique = [...new Set(compact.split(''))].sort()
    return unique.every(label => labels.includes(label)) ? unique.join('') : null
  }
  const expected = normalize(referenceText)
  const actual = normalize(answer.text)
  return expected === null || actual === null ? null : expected === actual
}

function mapMaterialQuestion(material: MaterialPracticeSnapshot, question: MaterialQuestionLike):
  { item?: Item; seed?: { itemId: string; text: string }; error?: Reply } {
  if (!question || typeof question.id !== 'string' || !question.id || question.status !== 'COMPLETE' || !question.content) {
    return { error: failure(409, 'INCOMPLETE_REQUIRED_FIGURES') }
  }
  const content = question.content
  const stem = Array.isArray(content.stem) ? content.stem : []
  const options = Array.isArray(content.options) ? content.options : []
  const figures = Array.isArray(content.figures) ? content.figures : []
  if (!stem.length || stem.some(block => !block || !['text', 'latex'].includes(block.kind) || typeof block.value !== 'string')) {
    return { error: failure(409, 'INVALID_STATE') }
  }
  if (figures.some(figure => figure.role === 'REQUIRED' && !(figure.status === 'PRESENT' && figure.attachmentId))) {
    return { error: failure(409, 'INCOMPLETE_REQUIRED_FIGURES') }
  }
  const blocks: Block[] = []
  for (const block of stem) blocks.push({ kind: block.kind as 'text' | 'latex', value: block.value })
  for (const option of options) blocks.push({ kind: 'text', value: `${option.label}. ${option.text}` })
  for (const figure of figures) {
    if (figure.status === 'PRESENT' && figure.attachmentId) blocks.push({ kind: 'image', value: figure.attachmentId })
    else blocks.push({ kind: 'text', value: `[可选题图未提供：${figure.caption || figure.id}]` })
  }
  const answer = content.answer
  return {
    item: {
      id: question.id, blocks,
      source: { kind: 'question-set', id: material.id, revision: material.revision },
      referenceRevision: 1,
    },
    ...(answer?.status === 'PRESENT' && typeof answer.text === 'string' && answer.text.trim()
      ? { seed: { itemId: question.id, text: answer.text } } : {}),
  }
}

/**
 * Web Request/Response adapter for the PR #14 practice contract. The service
 * and storage are the same SQLite candidate snapshot; the W2 account guard
 * supplies the owner and this file never reads an identity from the body.
 */
export function createPracticeHandler({
  stores, select, selectMistakes, listPracticeSets = () => [], listAttempts, loadMaterialSet, resolveAttachment = () => false,
  transaction = work => work(), download, afterCreateExport, returnMistake, activeProtection, currentMistakeRevision, figureDigest,
}: PracticeHandlerDependencies) {
  const { sets, setHeads, attempts, exports, grades, operations, exportInputs, references } = stores
  const scope = (owner: string, id: string) => JSON.stringify([owner, id])
  const getSet = (owner: string, id: string, revision: number) =>
    sets.get(scope(owner, id + ':' + revision)) as PracticeSet | undefined
  const setReference = (owner: string, setId: string, version: number, itemId: string) =>
    scope(owner, JSON.stringify(['review', setId, version, itemId]))
  const reviewIndexKey = (owner: string) => scope(owner, 'question-reviews')
  const reviewsOf = (owner: string): QuestionReview[] =>
    (setHeads.get(reviewIndexKey(owner)) as QuestionReview[] | undefined) ?? []
  const noProtection = (): ActivePracticeProtection => ({
    mistakeIds: new Set(), attachmentIds: new Set(), materialSetIds: new Set(), materialJobIds: new Set(),
  })
  const protectionFor = (owner: string) => activeProtection?.(owner) ?? noProtection()
  const validFigures = (owner: string, review: QuestionReview) =>
    review.blocks?.every(block => block.kind !== 'image' || review.figures?.some(figure =>
      figure.id === block.value && figure.sha256 === figureDigest?.(owner, block.value)))
  const hasCurrentItemReview = (owner: string, set: PracticeSet, item: Item) => {
    if (item.source.kind !== 'mistake') return true
    if (currentMistakeRevision && currentMistakeRevision(owner, item.source.id) !== item.source.revision) return false
    const review = approvedReview(reviewsOf(owner), item.source)
    const reference = references.get(setReference(owner, set.id, set.revision, item.id)) as Reference | undefined
    return Boolean(review && validFigures(owner, review) && JSON.stringify(review.blocks) === JSON.stringify(item.blocks) &&
      review.referenceText === reference?.text)
  }
  const hasCurrentReview = (owner: string, set: PracticeSet) =>
    set.items.every(item => hasCurrentItemReview(owner, set, item))
  const itemProtected = (protection: ActivePracticeProtection, item: Pick<Item, 'id' | 'blocks' | 'source'>) => {
    if (item.source?.kind === 'mistake' &&
      (protection.mistakeIds.has(item.source.id) || protection.mistakeIds.has(item.id))) return true
    if (item.source?.kind === 'question-set' && protection.materialSetIds.has(item.source.id)) return true
    return Array.isArray(item.blocks) &&
      item.blocks.some(block => block.kind === 'image' && protection.attachmentIds.has(block.value))
  }
  const protectedItem = (owner: string, attemptId: string, itemId: string | undefined) => {
    if (!itemId) return false
    const attempt = attempts.get(scope(owner, attemptId)) as Attempt | undefined
    const item = attempt?.items.find(candidate => candidate.id === itemId)
    return Boolean(item && itemProtected(protectionFor(owner), item))
  }
  const protectedExportSource = (owner: string, source: ExportSource | undefined) => {
    if (!source || source.kind === 'authority') return true
    const protection = protectionFor(owner)
    const linkedSet = getSet(owner, source.setId, source.setRevision)
    if (!linkedSet || !isTrusted(linkedSet) || linkedSet.items.some(item => itemProtected(protection, item))) return true
    if (source.attemptId) {
      const linkedAttempt = attempts.get(scope(owner, source.attemptId)) as Attempt | undefined
      if (!linkedAttempt || !isTrusted(linkedAttempt) || linkedAttempt.status !== 'SUBMITTED' ||
          linkedAttempt.setId !== source.setId || linkedAttempt.setRevision !== source.setRevision ||
          linkedAttempt.items.some(item => itemProtected(protection, item))) return true
    }
    return !source.attemptId && !hasCurrentReview(owner, linkedSet)
  }
  /** Replace raw authority blocks with the explicitly approved revision. */
  const reviewed = (owner: string, items: Item[]): { items: Item[]; references: Reference[] } | null => {
    const reviews = reviewsOf(owner)
    const mapped: Item[] = []
    const seeds: Reference[] = []
    for (const item of items) {
      if (item.source.kind !== 'mistake') return null
      const approval = approvedReview(reviews, item.source)
      if (!approval?.blocks || !validFigures(owner, approval)) return null
      mapped.push({ ...item, blocks: approval.blocks.map(block => ({ ...block })) })
      if (approval.referenceText) {
        seeds.push({ itemId: item.id, revision: item.referenceRevision, text: approval.referenceText })
      }
    }
    return { items: mapped, references: seeds }
  }
  const putSet = (owner: string, set: PracticeSet) => {
    for (const item of set.items) {
      const ref = references.get(setReference(owner, set.id, set.revision - 1, item.id))
      if (ref) references.set(setReference(owner, set.id, set.revision, item.id), ref)
    }
    sets.set(scope(owner, set.id + ':' + set.revision), { ...set, items: set.items.map(publicItem) })
    setHeads.set(scope(owner, set.id), set.revision)
  }
  const send = (reply: Reply) => Response.json(reply[1], {
    status: reply[0],
    headers: { 'Cache-Control': 'private, no-store' },
  })

  const reviewMutation = async (request: Request, owner: string): Promise<Response> => {
    let raw: unknown
    try {
      const bytes = Buffer.from(await request.arrayBuffer())
      if (!bytes.byteLength || bytes.byteLength > 65536) return send(invalid())
      raw = JSON.parse(bytes.toString('utf8'))
    } catch { return send(invalid()) }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return send(invalid())
    const value = raw as Record<string, unknown>
    const keys = new Set(['subjectId', 'catalogVersion', 'mistakeId', 'sourceRevision', 'action', 'blocks', 'referenceText', 'note'])
    if (Object.keys(value).some(key => !keys.has(key))) return send(invalid())
    if (value.action !== 'APPROVE' && value.action !== 'REVOKE') return send(invalid())
    const validRef = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value)
    if (!validRef(value.subjectId) || !validRef(value.catalogVersion) || !validRef(value.mistakeId) ||
      !Number.isSafeInteger(value.sourceRevision) || (value.sourceRevision as number) < 1) return send(invalid())
    let blocks: ReviewBlock[] | undefined
    let referenceText: string | undefined
    if (value.action === 'APPROVE') {
      blocks = reviewBlocks(value.blocks) ?? undefined
      if (!blocks) return send(invalid())
      if (value.referenceText !== undefined) {
        if (typeof value.referenceText !== 'string') return send(invalid())
        referenceText = value.referenceText.trim()
        if (!referenceText || referenceText.length > 12000) return send(invalid())
      }
    }
    let note: string | undefined
    if (value.note !== undefined) {
      if (typeof value.note !== 'string' || value.note.length > 2000) return send(invalid())
      note = value.note.trim() || undefined
    }
    const reply = transaction((): Reply => {
      if (!selectMistakes) return failure(503, 'SERVICE_UNAVAILABLE')
      const source = { kind: 'mistake' as const, id: value.mistakeId as string, revision: value.sourceRevision as number }
      const items = selectMistakes(owner, value.subjectId as string, value.catalogVersion as string, [source.id])
      if (items === null) return failure(409, 'REVISION_CONFLICT')
      if (!items.length) return missing()
      const item = items.find(candidate => candidate.source.kind === 'mistake' && candidate.source.id === source.id)
      if (!item) return missing()
      if (item.source.revision !== source.revision) return failure(409, 'REVISION_CONFLICT')
      const list = reviewsOf(owner)
      const prior = latestReview(list, source)
      const key = request.headers.get('idempotency-key')
      if (key && !/^[\w-]{1,128}$/.test(key)) return invalid()
      const receiptKey = key && scope(owner, 'review:' + key.toLowerCase())
      const fingerprint = JSON.stringify(canonical(value))
      const receipt = receiptKey ? operations.get(receiptKey) as { fingerprint: string; reviewId: string } | undefined : undefined
      if (receipt && receipt.fingerprint !== fingerprint) return failure(409, 'IDEMPOTENCY_CONFLICT')
      if (receipt && (!prior || receipt.reviewId !== prior.id)) return reviewRequired()
      if (protectionFor(owner).mistakeIds.has(source.id) && value.action === 'APPROVE' && prior) {
        return failure(409, 'PRACTICE_RESOURCE_PROTECTED')
      }
      if (receipt && prior) return success(prior.status === 'APPROVED' ? 201 : 200, reviewReceipt(prior))
      const figures = []
      for (const block of blocks ?? []) {
        if (block.kind !== 'image') continue
        const sha256 = figureDigest?.(owner, block.value)
        if (!sha256) return reviewRequired()
        figures.push({ id: block.value, sha256 })
      }
      const now = new Date().toISOString()
      const record: QuestionReview = {
        kind: 'question-review', schemaVersion: 1, id: randomUUID(), source,
        ...(figures.length ? { figures } : {}),
        version: (prior?.version ?? 0) + 1, status: value.action === 'APPROVE' ? 'APPROVED' : 'REVOKED',
        ...(blocks ? { blocks } : {}), ...(referenceText ? { referenceText } : {}), ...(note ? { note } : {}),
        createdAt: prior?.createdAt ?? now, updatedAt: now,
      }
      // `operations` is append-only in the SQLite store (immutable document
      // trigger). Human review decisions therefore live in the small mutable
      // setHeads collection under a reserved key that cannot be a set UUID.
      setHeads.set(reviewIndexKey(owner), [...list, record])
      if (receiptKey) operations.set(receiptKey, { fingerprint, reviewId: record.id })
      return success(value.action === 'APPROVE' ? 201 : 200, reviewReceipt(record))
    })
    return send(reply)
  }

  return async (request: Request, owner: string): Promise<Response> => {
    const url = new URL(request.url)
    if (request.method === 'GET' && url.pathname === '/api/v1/practice/attempts') {
      const cursor = url.searchParams.get('cursor') ?? ''
      const rawLimit = url.searchParams.get('limit') ?? '20'
      if (!/^(?:[1-9]|[1-4][0-9]|50)$/.test(rawLimit) ||
          (url.searchParams.has('cursor') && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(cursor)) ||
          [...url.searchParams.keys()].some(key => !['limit', 'cursor'].includes(key) || url.searchParams.getAll(key).length !== 1)) {
        return send(invalid())
      }
      if (!listAttempts) return send(failure(503, 'SERVICE_UNAVAILABLE'))
      const limit = Number(rawLimit)
      const rows = listAttempts(owner, cursor, limit + 1)
      const items = rows.slice(0, limit)
      return send(success(200, { items, nextCursor: rows.length > limit ? items.at(-1)?.id : null }))
    }
    if (url.pathname === '/api/v1/practice/question-reviews') {
      if (request.method === 'GET') {
        const protectedIds = protectionFor(owner).mistakeIds
        return send(success(200, { items: reviewsOf(owner).filter(record => !protectedIds.has(record.source.id)).map(reviewReceipt) }))
      }
      if (request.method === 'POST') return reviewMutation(request, owner)
      return send(missing())
    }
    const route = routes.find(x => x.method === request.method && x.pattern.test(url.pathname))
    if (!route) return send(missing())
    const id = route.pattern.exec(url.pathname)?.[1] ?? ''
    const op = route.operation.operationId
    const revisionParam = url.searchParams.get('revision')
    if (op === 'recomposePracticeSet' && url.search) return send(invalid())
    if ((op === 'getPracticeSet' || op === 'getPracticeSetStatus') && revisionParam !== null &&
      (!/^[1-9]\d*$/.test(revisionParam) || !Number.isSafeInteger(Number(revisionParam)))) return send(invalid())
    const requestedRevision = revisionParam === null ? undefined : Number(revisionParam)
    let input: PracticeInput = {}
    let key: string | undefined
    let fingerprint: string | undefined
    if (route.operation.requestBody) {
      const keyHeader = request.headers.get('idempotency-key')
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(keyHeader ?? '')) return send(invalid())
      let raw: unknown
      try {
        const bytes = Buffer.from(await request.arrayBuffer())
        if (bytes.byteLength > 65536) return send(invalid())
        raw = JSON.parse(bytes.toString('utf8'))
      } catch {
        return send(invalid())
      }
      if (!valid(raw, route.operation.requestBody.content['application/json'].schema)) return send(invalid())
      input = raw as PracticeInput
      key = scope(owner, (keyHeader as string).toLowerCase())
      fingerprint = JSON.stringify([op, id, canonical(input)])
    }
    try {
      const visibleReply = (reply: Reply): Reply => {
        if (reply[0] >= 300 || Buffer.isBuffer(reply[1])) return reply
        const { data } = reply[1] as { data: unknown }
        switch (op) {
          case 'listPracticeSets':
            return success(reply[0], { items: (data as { items: PracticeSet[] }).items
              .filter(set => hasCurrentReview(owner, set)).map(publicSet) })
          case 'composePracticeSet':
          case 'composePracticeSetFromMistakes':
          case 'recomposePracticeSet':
          case 'composePracticeSetFromMaterial':
          case 'getPracticeSet':
          case 'revisePracticeSet':
          case 'addPracticeSetItems':
            if (!hasCurrentReview(owner, data as PracticeSet)) return reviewRequired()
            return success(reply[0], publicSet(data as PracticeSet))
          case 'deletePracticeSet':
            return success(reply[0], { ...publicSet(data as PracticeSet), deletedAt: (data as PracticeSet).deletedAt })
          case 'startPracticeAttempt':
          case 'getPracticeAttempt':
          case 'savePracticeAnswers':
          case 'submitPracticeAttempt':
          case 'abandonPracticeAttempt':
            return success(reply[0], publicAttempt(data as Attempt))
          default:
            return reply
        }
      }
      let createdExport = false
      const response = transaction((): Reply => {
        const existing = key ? operations.get(key) as { fingerprint?: string; reply?: Reply; answerPolicy?: 1 } | undefined : undefined
        if (existing && existing.fingerprint !== fingerprint) return failure(409, 'IDEMPOTENCY_CONFLICT')
        if (existing && (existing as { policyVersion?: number }).policyVersion !== 2) return reviewRequired()
        if (existing && existing.answerPolicy !== 1 &&
          ['previewA4Export', 'requestA4Export', 'retryA4Export'].includes(op)) return failure(409, 'INVALID_STATE')
        if (existing?.reply) {
          const protection = protectionFor(owner)
          const cached = existing.reply[0] < 300 && !Buffer.isBuffer(existing.reply[1])
            ? (existing.reply[1] as { data?: unknown }).data : undefined
          if (op === 'recordManualJudgment' || op === 'reviseReference') {
            const result = cached as { itemId?: string; answer?: { itemId?: string } } | undefined
            if (protectedItem(owner, id, result?.answer?.itemId ?? result?.itemId)) {
              return failure(409, 'PRACTICE_RESOURCE_PROTECTED')
            }
          }
          if (op === 'submitPracticeAttempt' || op === 'getPracticeAttempt') {
            const result = cached as Attempt | undefined
            if (result?.autoGrades?.length) {
              const kept = result.autoGrades.filter(grade => {
                const item = result.items.find(candidate => candidate.id === grade.itemId)
                return !item || !itemProtected(protection, item)
              })
              if (kept.length !== result.autoGrades.length) {
                return visibleReply(success(existing.reply[0], { ...result, autoGrades: kept }))
              }
            }
          }
          if (op === 'previewA4Export' || op === 'requestA4Export') {
            const result = cached as { source?: ExportSource } | undefined
            if (protectedExportSource(owner, result?.source)) return failure(409, 'PRACTICE_RESOURCE_PROTECTED')
          }
          if (op === 'getA4Export' || op === 'retryA4Export') {
            const result = cached as ExportJob | undefined
            if (protectedExportSource(owner, result?.source)) return failure(409, 'PRACTICE_RESOURCE_PROTECTED')
          }
          if (op === 'returnPracticeMistake') {
            const current = attempts.get(scope(owner, id)) as Attempt | undefined
            const item = current?.items.find(candidate => candidate.id === input.itemId)
            if (item && itemProtected(protection, item)) return failure(409, 'PRACTICE_RESOURCE_PROTECTED')
          }
          return visibleReply(existing.reply)
        }
        const set = getSet(owner, id, requestedRevision ?? setHeads.get(scope(owner, id)) as number)
        const attempt = attempts.get(scope(owner, id)) as Attempt | undefined
        const exportJob = exports.get(scope(owner, id)) as ExportJob | undefined
        let reply: Reply
        switch (op) {
          case 'listPracticeSets':
            reply = success(200, { items: listPracticeSets(owner).filter(item => !item.deletedAt && isTrusted(item)) })
            break
          case 'composePracticeSet': {
            const items = select(owner, input)
            if (!items) { reply = failure(503, 'ASSET_RULES_UNAVAILABLE'); break }
            if (!items.length) { reply = failure(409, 'NO_ELIGIBLE_QUESTIONS'); break }
            const checked = reviewed(owner, items)
            if (!checked) { reply = reviewRequired(); break }
            const created: PracticeSet = {
              id: randomUUID(), revision: 1, title: '合成练习', items: checked.items,
              security: 'reviewed-mistake-v1',
            }
            putSet(owner, created)
            for (const seed of checked.references) {
              references.set(setReference(owner, created.id, created.revision, seed.itemId), seed)
            }
            reply = success(201, created)
            break
          }
          case 'composePracticeSetFromMistakes': {
            const ids = input.mistakeIds as string[]
            const title = input.title?.trim()
            if (!title || title.length > 80 || ids.length < 1 || ids.length > 50 ||
              new Set(ids).size !== ids.length || ids.some(itemId => !/^[A-Za-z0-9_-]{1,128}$/.test(itemId))) {
              reply = invalid(); break
            }
            if (!selectMistakes) { reply = reviewRequired(); break }
            const items = selectMistakes(owner, input.subjectId as string, input.catalogVersion as string, ids)
            if (items === null) { reply = failure(409, 'REVISION_CONFLICT'); break }
            if (items.length !== ids.length ||
              items.some((item, index) => item.source.kind !== 'mistake' || item.source.id !== ids[index])) {
              reply = missing(); break
            }
            const checked = reviewed(owner, items)
            if (!checked) { reply = reviewRequired(); break }
            const created: PracticeSet = {
              id: randomUUID(), revision: 1, title, items: checked.items,
              security: 'reviewed-mistake-v1',
            }
            putSet(owner, created)
            for (const seed of checked.references) {
              references.set(setReference(owner, created.id, created.revision, seed.itemId), seed)
            }
            reply = success(201, created)
            break
          }
          case 'composePracticeSetFromMaterial': {
            if (!loadMaterialSet || !/^[a-z0-9-]{1,64}$/i.test(input.materialSetId ?? '')) { reply = invalid(); break }
            const material = loadMaterialSet(owner, input.materialSetId as string, input.materialSetRevision as number)
            if (!material) { reply = missing(); break }
            if (!Array.isArray(material.items) || !material.items.length) { reply = failure(409, 'NO_ELIGIBLE_QUESTIONS'); break }
            const mappedItems: Item[] = []
            const referenceSeeds: { itemId: string; text: string }[] = []
            const seen = new Set<string>()
            let blocked: Reply | undefined
            for (const question of material.items) {
              if (!question || typeof question.id !== 'string' || !question.id || seen.has(question.id)) {
                blocked = failure(409, 'INVALID_STATE'); break
              }
              seen.add(question.id)
              const mapped = mapMaterialQuestion(material, question)
              if (mapped.error) { blocked = mapped.error; break }
              mappedItems.push(mapped.item as Item)
              if (mapped.seed) referenceSeeds.push(mapped.seed)
            }
            if (blocked) { reply = blocked; break }
            const created: PracticeSet = { id: randomUUID(), revision: 1, title: material.title, items: mappedItems, security: 'structured-material-v1' }
            putSet(owner, created)
            for (const seed of referenceSeeds) {
              references.set(setReference(owner, created.id, created.revision, seed.itemId),
                { itemId: seed.itemId, revision: 1, text: seed.text } satisfies Reference)
            }
            reply = success(201, created)
            break
          }
          case 'getPracticeSet':
            reply = set ? (isTrusted(set) ? success(200, set) : reviewRequired()) : missing()
            break
          case 'getPracticeSetStatus': {
            if (!set) { reply = missing(); break }
            const trusted = isTrusted(set)
            const sources = set.items.filter(item => !trusted || !hasCurrentItemReview(owner, set, item))
              .map(item => ({ id: item.id, kind: item.source.kind, sourceId: item.source.id, revision: item.source.revision }))
            const reason = set.deletedAt ? 'SET_DELETED' : sources.length ? 'QUESTION_REVIEW_REQUIRED' : null
            reply = success(200, { id: set.id, revision: set.revision, expired: reason !== null, reason, sources })
            break
          }
          case 'recomposePracticeSet': {
            if (!set) { reply = missing(); break }
            if (set.deletedAt) { reply = failure(409, 'INVALID_STATE'); break }
            if (set.revision !== input.expectedRevision) { reply = failure(409, 'REVISION_CONFLICT'); break }
            const ids = set.items.map(item => item.source.id)
            if (!selectMistakes || !ids.length || new Set(ids).size !== ids.length ||
                set.items.some(item => item.source.kind !== 'mistake')) { reply = reviewRequired(); break }
            const items = selectMistakes(owner, input.subjectId as string, input.catalogVersion as string, ids)
            if (items === null) { reply = failure(409, 'REVISION_CONFLICT'); break }
            if (items.length !== ids.length || items.some((item, index) =>
              item.source.kind !== 'mistake' || item.source.id !== ids[index])) { reply = missing(); break }
            const checked = reviewed(owner, items)
            if (!checked) { reply = reviewRequired(); break }
            const created: PracticeSet = {
              id: randomUUID(), revision: 1, title: set.title, items: checked.items, security: 'reviewed-mistake-v1',
            }
            putSet(owner, created)
            for (const seed of checked.references) {
              references.set(setReference(owner, created.id, created.revision, seed.itemId), seed)
            }
            reply = success(201, created)
            break
          }
          case 'revisePracticeSet': {
            if (!set) { reply = missing(); break }
            if (!isTrusted(set)) { reply = reviewRequired(); break }
            if (set.deletedAt) { reply = failure(409, 'INVALID_STATE'); break }
            if (set.revision !== input.expectedRevision) { reply = failure(409, 'REVISION_CONFLICT'); break }
            const items = new Map(set.items.map(item => [item.id, item]))
            const itemIds = input.itemIds as string[]
            if (new Set(itemIds).size !== itemIds.length || itemIds.some(itemId => !items.has(itemId))) {
              reply = invalid()
              break
            }
            const next: PracticeSet = {
              ...set, revision: set.revision + 1, title: input.title as string,
              items: itemIds.map(itemId => items.get(itemId) as Item),
            }
            putSet(owner, next)
            reply = success(200, next)
            break
          }
          case 'deletePracticeSet': {
            if (!set) { reply = missing(); break }
            if (!isTrusted(set)) { reply = reviewRequired(); break }
            if (set.revision !== input.expectedRevision) { reply = failure(409, 'REVISION_CONFLICT'); break }
            if (set.deletedAt) { reply = failure(409, 'INVALID_STATE'); break }
            const deleted: PracticeSet = {
              ...set, revision: set.revision + 1, deletedAt: new Date().toISOString(),
            }
            putSet(owner, deleted)
            reply = success(200, deleted)
            break
          }
          case 'addPracticeSetItems': {
            if (!set) { reply = missing(); break }
            if (!isTrusted(set)) { reply = reviewRequired(); break }
            if (set.deletedAt) { reply = failure(409, 'INVALID_STATE'); break }
            if (set.revision !== input.expectedRevision) { reply = failure(409, 'REVISION_CONFLICT'); break }
            if (!loadMaterialSet || !/^[a-z0-9-]{1,64}$/i.test(input.materialSetId ?? '')) { reply = invalid(); break }
            const material = loadMaterialSet(owner, input.materialSetId as string, input.materialSetRevision as number)
            if (!material) { reply = missing(); break }
            const questionIds = input.questionIds as string[]
            const byId = new Map(material.items.map(question => [question.id, question]))
            const existingIds = new Set(set.items.map(item => item.id))
            if (new Set(questionIds).size !== questionIds.length ||
              questionIds.some(questionId => existingIds.has(questionId) || !byId.has(questionId))) {
              reply = invalid(); break
            }
            const additions: Item[] = []
            const seeds: { itemId: string; text: string }[] = []
            let blocked: Reply | undefined
            for (const questionId of questionIds) {
              const mapped = mapMaterialQuestion(material, byId.get(questionId) as MaterialQuestionLike)
              if (mapped.error) { blocked = mapped.error; break }
              additions.push(mapped.item as Item)
              if (mapped.seed) seeds.push(mapped.seed)
            }
            if (blocked) { reply = blocked; break }
            const extended: PracticeSet = {
              ...set, revision: set.revision + 1, items: [...set.items, ...additions],
            }
            putSet(owner, extended)
            for (const seed of seeds) {
              references.set(setReference(owner, extended.id, extended.revision, seed.itemId),
                { itemId: seed.itemId, revision: 1, text: seed.text } satisfies Reference)
            }
            reply = success(200, extended)
            break
          }
          case 'startPracticeAttempt': {
            const headRevision = setHeads.get(scope(owner, input.setId as string))
            if (!headRevision) { reply = missing(); break }
            const head = getSet(owner, input.setId as string, headRevision as number)
            if (head?.deletedAt) { reply = failure(409, 'INVALID_STATE'); break }
            const source = getSet(owner, input.setId as string, input.setRevision as number)
            if (!source) { reply = failure(409, 'REVISION_CONFLICT'); break }
            if (source.deletedAt) { reply = failure(409, 'INVALID_STATE'); break }
            if (!isTrusted(source)) { reply = reviewRequired(); break }
            if (!hasCurrentReview(owner, source)) { reply = reviewRequired(); break }
            const created: Attempt = {
              id: randomUUID(), setId: input.setId as string, setRevision: input.setRevision as number,
              revision: 1, status: 'IN_PROGRESS', items: source.items.map(publicItem), answers: [], createdAt: new Date().toISOString(),
              security: source.security,
            }
            attempts.set(scope(owner, created.id), created)
            for (const item of source.items) {
              const seed = references.get(setReference(owner, source.id, source.revision, item.id)) as Reference | undefined
              if (seed) references.set(scope(owner, `${created.id}:${item.id}`), [{ ...seed }])
            }
            reply = success(201, created)
            break
          }
          case 'abandonPracticeAttempt': {
            if (!attempt) { reply = missing(); break }
            if (!isTrusted(attempt)) { reply = reviewRequired(); break }
            if (attempt.revision !== input.expectedRevision) { reply = failure(409, 'REVISION_CONFLICT'); break }
            if (attempt.status !== 'IN_PROGRESS') { reply = failure(409, 'INVALID_STATE'); break }
            const abandoned: Attempt = {
              ...attempt, revision: attempt.revision + 1, status: 'ABANDONED',
              abandonedAt: new Date().toISOString(), autoGrades: [],
            }
            attempts.set(scope(owner, id), abandoned)
            reply = success(200, abandoned)
            break
          }
          case 'getPracticeAttempt': {
            if (!attempt) { reply = missing(); break }
            if (!isTrusted(attempt)) { reply = reviewRequired(); break }
            let result = attempt
            if (attempt.status === 'SUBMITTED' && attempt.autoGrades?.length) {
              const protection = protectionFor(owner)
              result = { ...attempt, autoGrades: attempt.autoGrades.filter(grade => {
                const item = attempt.items.find(candidate => candidate.id === grade.itemId)
                return !item || !itemProtected(protection, item)
              }) }
            }
            reply = success(200, result)
            break
          }
          case 'savePracticeAnswers':
          case 'submitPracticeAttempt': {
            if (!attempt) { reply = missing(); break }
            if (!isTrusted(attempt)) { reply = reviewRequired(); break }
            if (attempt.revision !== input.expectedRevision) { reply = failure(409, 'REVISION_CONFLICT'); break }
            if (attempt.status !== 'IN_PROGRESS') { reply = failure(409, 'INVALID_STATE'); break }
            if (input.answers && (new Set(input.answers.map(x => x.itemId)).size !== input.answers.length ||
              input.answers.some(x => !attempt.items.some(item => item.id === x.itemId) ||
                x.attachmentIds.some(attachment => !resolveAttachment(owner, attachment))))) {
              reply = invalid()
              break
            }
            const advancing: Attempt = { ...attempt, revision: attempt.revision + 1 }
            let next: Attempt
            if (op === 'savePracticeAnswers') {
              next = { ...advancing, answers: input.answers as Answer[] }
            } else {
              // Submission, answer snapshot and deterministic grading share this SQLite transaction.
              // Only exact option-label answers are automatic; everything else stays NEEDS_MANUAL.
              const submitted = advancing.answers.map(answer => structuredClone(answer))
              const autoGrades: AutoGrade[] = []
              for (const item of attempt.items) {
                const reference = (references.get(scope(owner, id + ':' + item.id)) as Reference[] | undefined)?.at(-1)
                const answer = submitted.find(candidate => candidate.itemId === item.id)
                if (!reference || reference.reviewOnly || !answer) continue
                const verdict = autoVerdict(item, answer, reference.text)
                if (verdict === null) continue
                autoGrades.push({
                  id: randomUUID(), attemptId: id, itemId: item.id, submissionRevision: advancing.revision,
                  revision: (attempt.autoGrades?.filter(grade => grade.itemId === item.id).at(-1)?.revision ?? 0) + 1,
                  answer: structuredClone(answer), referenceRevision: reference.revision, outcome: verdict ? 'CORRECT' : 'INCORRECT',
                  gradingMode: 'AUTO', reason: 'OBJECTIVE_OPTION_EXACT',
                })
              }
              next = {
                ...advancing, status: 'SUBMITTED', answers: submitted, submittedAt: new Date().toISOString(),
                autoGrades: [...(attempt.autoGrades ?? []), ...autoGrades],
              }
            }
            attempts.set(scope(owner, id), next)
            if (op === 'submitPracticeAttempt') {
              const protection = protectionFor(owner)
              const kept = (next.autoGrades ?? []).filter(grade => {
                const item = next.items.find(candidate => candidate.id === grade.itemId)
                return !item || !itemProtected(protection, item)
              })
              reply = success(200, { ...next, autoGrades: kept })
            } else {
              reply = success(200, next)
            }
            break
          }
          case 'recordManualJudgment': {
            if (!attempt) { reply = missing(); break }
            if (!isTrusted(attempt)) { reply = reviewRequired(); break }
            if (attempt.status !== 'SUBMITTED') { reply = failure(409, 'INVALID_STATE'); break }
            const item = attempt.items.find(x => x.id === input.itemId)
            if (!item) { reply = invalid(); break }
            if (itemProtected(protectionFor(owner), item)) {
              reply = failure(409, 'PRACTICE_RESOURCE_PROTECTED'); break
            }
            const historyKey = scope(owner, id + ':' + input.itemId)
            const history = (grades.get(historyKey) as Grade[] | undefined) ?? []
            const revisions = (references.get(historyKey) as Reference[] | undefined) ?? []
            if ((history.at(-1)?.revision ?? 0) !== input.expectedRevision ||
              (revisions.at(-1)?.revision ?? item.referenceRevision) !== input.referenceRevision) {
              reply = failure(409, 'REVISION_CONFLICT')
              break
            }
            const grade: Grade = {
              id: randomUUID(), attemptId: id, submissionRevision: attempt.revision,
              revision: (history.at(-1)?.revision ?? 0) + 1,
              answer: attempt.answers.find(x => x.itemId === item.id) ??
                { itemId: item.id, text: '', attachmentIds: [] },
              referenceRevision: input.referenceRevision as number, outcome: input.outcome as string,
              rationale: input.rationale as string,
              gradingMode: 'MANUAL',
              ...(history.at(-1) ? { supersedesGradeId: (history.at(-1) as Grade).id } : {}),
            }
            grades.set(historyKey, [...history, grade])
            reply = success(201, grade)
            break
          }
          case 'returnPracticeMistake': {
            if (!attempt) { reply = missing(); break }
            if (!isTrusted(attempt)) { reply = reviewRequired(); break }
            if (attempt.status !== 'SUBMITTED') { reply = failure(409, 'INVALID_STATE'); break }
            const item = attempt.items.find(x => x.id === input.itemId)
            if (!item) { reply = missing(); break }
            if (itemProtected(protectionFor(owner), item)) {
              reply = failure(409, 'PRACTICE_RESOURCE_PROTECTED'); break
            }
            const grade = (grades.get(scope(owner, id + ':' + item.id)) as Grade[] | undefined)?.at(-1)
            if (attempt.revision !== input.attemptRevision || (grade && grade.revision !== input.judgmentRevision)) {
              reply = failure(409, 'REVISION_CONFLICT'); break
            }
            if (!grade || grade.outcome !== 'INCORRECT' || grade.submissionRevision !== attempt.revision ||
              (grade.gradingMode && grade.gradingMode !== 'MANUAL')) {
              reply = failure(409, 'MISTAKE_NOT_ELIGIBLE'); break
            }
            const nodes = input.nodeIds as string[]
            if (nodes.length < 1 || nodes.length > 3 || new Set(nodes).size !== nodes.length) { reply = invalid(); break }
            if (!returnMistake || !key || !fingerprint) { reply = failure(503, 'SERVICE_UNAVAILABLE'); break }
            const result = returnMistake({ owner, requestKey: JSON.parse(key)[1], fingerprint,
              scope: { subjectId: input.subjectId as string, catalogVersion: input.catalogVersion as string, nodeIds: nodes },
              attemptId: id, attemptRevision: attempt.revision, setId: attempt.setId, setRevision: attempt.setRevision,
              item, grade })
            reply = result.ok ? success(result.data.created ? 201 : 200, result.data) : failure(result.status, result.code)
            break
          }
          case 'getAttemptHistory': {
            if (!attempt) { reply = missing(); break }
            if (!isTrusted(attempt)) { reply = reviewRequired(); break }
            if (attempt.status !== 'SUBMITTED') {
              reply = success(200, { attempt: publicAttempt(attempt), grades: [], references: [],
                autoGrades: [], gradingStates: [] })
              break
            }
            const history = <T,>(store: Store): T[] => attempt.items.flatMap(item =>
              (store.get(scope(owner, id + ':' + item.id)) as T[] | undefined) ?? [])
            const protection = protectionFor(owner)
            const blockedItems = new Set(attempt.items
              .filter(item => itemProtected(protection, item)).map(item => item.id))
            const autoGrades = (attempt.autoGrades ?? []).filter(grade => !blockedItems.has(grade.itemId))
            const gradingStates: GradingState[] = attempt.items
              .filter(item => !blockedItems.has(item.id)).map(item => {
              const manual = ((grades.get(scope(owner, id + ':' + item.id)) as Grade[] | undefined) ?? []).at(-1)
              const automatic = autoGrades.filter(grade => grade.itemId === item.id).at(-1)
              if (manual) {
                return {
                  itemId: item.id, status: 'MANUAL_GRADED', outcome: manual.outcome, gradingMode: 'MANUAL',
                  referenceRevision: manual.referenceRevision, manualOverridesAuto: Boolean(automatic),
                }
              }
              if (automatic) {
                return {
                  itemId: item.id, status: 'AUTO_GRADED', outcome: automatic.outcome, gradingMode: 'AUTO',
                  referenceRevision: automatic.referenceRevision, manualOverridesAuto: false,
                }
              }
              return {
                itemId: item.id, status: 'NEEDS_MANUAL', outcome: null, gradingMode: null,
                referenceRevision: null, manualOverridesAuto: false,
              }
            })
            reply = success(200, {
              attempt: publicAttempt(attempt),
              grades: history<Grade>(grades).filter(grade => !blockedItems.has(grade.answer.itemId))
                .map(grade => ({ ...grade, gradingMode: grade.gradingMode ?? 'MANUAL' as const })),
              references: attempt.items.flatMap(item => {
                if (blockedItems.has(item.id)) return []
                const saved = references.get(scope(owner, id + ':' + item.id)) as Reference[] | undefined
                return (saved ?? [])
                  .map(({ itemId, revision, text }) => ({ itemId, revision, text }))
              }), autoGrades, gradingStates,
            })
            break
          }
          case 'reviseReference': {
            if (!attempt) { reply = missing(); break }
            if (!isTrusted(attempt)) { reply = reviewRequired(); break }
            if (attempt.status !== 'SUBMITTED') { reply = failure(409, 'INVALID_STATE'); break }
            const item = attempt.items.find(x => x.id === input.itemId)
            if (!item) { reply = invalid(); break }
            if (itemProtected(protectionFor(owner), item)) {
              reply = failure(409, 'PRACTICE_RESOURCE_PROTECTED'); break
            }
            const refKey = scope(owner, id + ':' + input.itemId)
            const history = (references.get(refKey) as Reference[] | undefined) ?? []
            const revision = history.at(-1)?.revision ?? item.referenceRevision
            if (revision !== input.expectedRevision) { reply = failure(409, 'REVISION_CONFLICT'); break }
            const changed: Reference = { itemId: item.id, revision: revision + 1, text: input.text as string }
            references.set(refKey, [...history, changed])
            reply = success(201, changed)
            break
          }
          case 'previewA4Export':
          case 'requestA4Export': {
            if (Boolean(input.setId) !== Boolean(input.setRevision)) { reply = invalid(); break }
            if (!input.setId && !input.scope) { reply = invalid(); break }
            if (!input.setId) { reply = reviewRequired(); break }
            if (input.setId && !setHeads.get(scope(owner, input.setId))) { reply = missing(); break }
            const source = input.setId ? getSet(owner, input.setId, input.setRevision as number) : undefined
            if (input.setId && !source) { reply = failure(409, 'REVISION_CONFLICT'); break }
            if (!source || !isTrusted(source)) { reply = reviewRequired(); break }
            const submission = input.attemptId
              ? attempts.get(scope(owner, input.attemptId)) as Attempt | undefined
              : undefined
            if (input.attemptId && !submission) { reply = missing(); break }
            if (!submission && !hasCurrentReview(owner, source)) { reply = reviewRequired(); break }
            if (submission && !isTrusted(submission)) { reply = reviewRequired(); break }
            if (submission && (!source || submission.setId !== source.id || submission.setRevision !== source.revision ||
              submission.status !== 'SUBMITTED')) {
              reply = failure(409, 'INVALID_STATE')
              break
            }
            const exportSource: ExportSource = source
              ? { kind: 'question-set', setId: source.id, setRevision: source.revision,
                  ...(submission ? { attemptId: submission.id } : {}) }
              : { kind: 'authority', scope: input.scope as Extract<ExportSource, { kind: 'authority' }>['scope'] }
            const items = (submission ? submission.items : source ? source.items : select(owner, input.scope as PracticeInput))?.map(publicItem)
            if (!items) { reply = failure(503, 'ASSET_RULES_UNAVAILABLE'); break }
            if (!items.length) { reply = failure(409, 'NO_ELIGIBLE_QUESTIONS'); break }
            if (items.some(item => itemProtected(protectionFor(owner), item))) {
              reply = failure(409, 'PRACTICE_RESOURCE_PROTECTED'); break
            }
            const exportReferences = submission && (input.sections ?? []).includes('answer') ? items.flatMap(item => {
              const current = (references.get(scope(owner, submission.id + ':' + item.id)) as Reference[] | undefined)?.at(-1)
              return current ? [current] : []
            }) : []
            if (op === 'previewA4Export') {
              reply = success(200, { title: input.title, layout: input.layout, items, references: exportReferences, source: exportSource })
              break
            }
            const created: ExportJob = {
              id: randomUUID(), status: 'QUEUED', layout: input.layout as string, pageFormat: 'A4_PORTRAIT',
              source: exportSource, answerPolicy: 1,
            }
            exportInputs.set(scope(owner, created.id), { ...input, items, references: exportReferences })
            exports.set(scope(owner, created.id), created)
            createdExport = true
            reply = success(202, created)
            break
          }
          case 'getA4Export':
            if (exportJob?.answerPolicy !== 1) { reply = missing(); break }
            if (protectedExportSource(owner, exportJob.source)) {
              reply = failure(409, 'PRACTICE_RESOURCE_PROTECTED'); break
            }
            reply = success(200, exportJob)
            break
          case 'retryA4Export': {
            if (exportJob?.answerPolicy !== 1) { reply = missing(); break }
            if (protectedExportSource(owner, exportJob.source)) {
              reply = failure(409, 'PRACTICE_RESOURCE_PROTECTED'); break
            }
            if (exportJob.status !== 'FAILED') { reply = failure(409, 'INVALID_STATE'); break }
            if ((exportJob.revision ?? 1) !== input.expectedRevision) {
              reply = failure(409, 'REVISION_CONFLICT')
              break
            }
            const next: ExportJob = { ...exportJob, status: 'QUEUED', revision: (input.expectedRevision as number) + 1 }
            exports.set(scope(owner, id), next)
            reply = success(202, next)
            break
          }
          case 'downloadA4Export': {
            if (exportJob?.answerPolicy !== 1) { reply = missing(); break }
            if (protectedExportSource(owner, exportJob.source)) {
              reply = failure(409, 'PRACTICE_RESOURCE_PROTECTED'); break
            }
            const pdf = exportJob.status === 'READY' ? download?.(owner, id) : undefined
            reply = pdf ? [200, pdf] : failure(503, 'EXPORT_UNAVAILABLE')
            break
          }
          default:
            reply = missing()
        }
        reply = visibleReply(reply)
        if (key && reply[0] < 300) operations.set(key, { fingerprint, reply, answerPolicy: 1, policyVersion: 2 })
        return reply
      })
      if (createdExport) afterCreateExport?.()
      if (Buffer.isBuffer(response[1])) {
        return new Response(new Uint8Array(response[1]), {
          status: 200,
          headers: {
            'Content-Type': 'application/pdf',
            'Content-Length': String(response[1].length),
            'Cache-Control': 'private, no-store',
            'Content-Disposition': 'attachment; filename="practice.pdf"',
          },
        })
      }
      return send(response)
    } catch (error) {
      console.error('[w5-practice]', error instanceof Error ? error.message : 'unknown error')
      return send(failure(503, 'SERVICE_UNAVAILABLE'))
    }
  }
}
