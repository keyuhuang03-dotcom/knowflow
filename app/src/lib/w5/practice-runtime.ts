import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import katex from 'katex'
import { getMaterialRuntime } from './material-runtime'
import { openAuthority } from './sqlite-candidate.mjs'
import { createPracticeHandler, type PracticeHandlerDependencies } from './practice-handler'
import { collectActivePracticeProtection } from './practice-access'
import { authorizedExportImages, renderPdf } from './pdf-renderer.mjs'
import { returnPracticeMistake } from './mistake-return'

type Storage = ReturnType<typeof getMaterialRuntime>['storage']
type PracticeStoreSet = PracticeHandlerDependencies['stores']
type PracticeSelect = PracticeHandlerDependencies['select']
type MaterialSetReader = (owner: string, id: string, revision: number | null) => [number, unknown]
type MaterialImageRow = { mime_type: string; byte_size: number; sha256: string; content: Uint8Array }
type AttachmentRow = unknown
type PracticeAuthority = {
  isOriginal: (owner: string, digest: string) => boolean
  select: PracticeSelect
  selectMistakes: NonNullable<PracticeHandlerDependencies['selectMistakes']>
  currentMistakeRevision: NonNullable<PracticeHandlerDependencies['currentMistakeRevision']>
  resolveAttachment: (owner: string, id: string) => AttachmentRow
  close: () => void
}
type ExportJob = {
  id: string; status: string; layout: string; pageFormat: string; revision?: number; answerPolicy?: 1
  source?: { kind: 'authority' } | { kind: 'question-set'; setId: string; setRevision: number; attemptId?: string }
}
type ExportInput = {
  title: string
  layout: 'FOLLOW_QUESTION' | 'AT_END'
  items: { id: string; blocks: { kind: 'text' | 'latex' | 'image'; value: string }[] }[]
  references: { itemId: string; revision: number; text: string }[]
}
type LeaseRelease = { run: (...args: unknown[]) => { changes: number } }
type SqlGet = {
  get: (...args: unknown[]) => unknown
  run: (...args: unknown[]) => { changes: number }
  all?: (...args: unknown[]) => unknown[]
}
type SqlDb = { prepare: (sql: string) => SqlGet }
type PracticeRuntime = {
  handler: (request: Request, owner: string) => Promise<Response>
  processExport: () => Promise<boolean>
}

const runtimeKey = Symbol.for('knowflow.w5.practice.runtime')

export function defaultBrowser() {
  const configured = process.env.W5_BROWSER?.trim()
  if (configured) return configured
  const candidates = process.platform === 'win32'
    ? [
        path.join(process.env.PROGRAMFILES ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(process.env['PROGRAMFILES(X86)'] ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ]
    : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable']
  const found = candidates.find(candidate => candidate && existsSync(candidate))
  if (!found) throw new Error('W5_BROWSER is not configured and no supported browser was found')
  return found
}

function absoluteW3Path() {
  const raw = process.env.DATABASE_URL?.trim()
  if (!raw?.startsWith('file:')) throw new Error('W3 SQLite DATABASE_URL must use file:')
  return path.resolve(raw.slice(5).split('?')[0])
}

function absoluteW4Path() {
  const raw = process.env.W4_KNOWLEDGE_DB_PATH?.trim()
  if (!raw || !path.isAbsolute(raw)) throw new Error('W4_KNOWLEDGE_DB_PATH must be an absolute path')
  return path.resolve(raw)
}

function openRuntime(): PracticeRuntime {
  const material = getMaterialRuntime()
  const storage = material.storage as Storage
  const w3Path = absoluteW3Path(), w4Path = absoluteW4Path()
  const authority = openAuthority(w3Path, w4Path, material.file) as unknown as PracticeAuthority
  const db = storage.db as unknown as SqlDb
  const stores = storage.stores as unknown as PracticeStoreSet
  const transaction = storage.transaction as <T>(work: () => T) => T
  const attachment = authority.resolveAttachment
  const objectsRoot = process.env.W2_PRIVATE_ATTACHMENT_ROOT?.trim() ?? ''
  const materialSetReader = (material.service.getSet as unknown as MaterialSetReader)
  const listPracticeSets = ((owner: string) => {
    const rows = (db.prepare("SELECT payload FROM practice_document WHERE collection = 'sets' AND owner_id = ?")
      .all?.(owner) ?? []) as { payload: string }[]
    return rows
      .map(row => JSON.parse(row.payload) as { id: string; revision: number })
      .filter(set => stores.setHeads.get(JSON.stringify([owner, set.id])) === set.revision)
      .sort((a, b) => a.id.localeCompare(b.id))
  }) as NonNullable<PracticeHandlerDependencies['listPracticeSets']>
  const loadMaterialSet: PracticeHandlerDependencies['loadMaterialSet'] = (owner, materialSetId, revision) => {
    try {
      const reply = materialSetReader(owner, materialSetId, revision)
      if (reply[0] !== 200) return null
      const envelope = reply[1] as { data?: unknown } | undefined
      return (envelope?.data ?? null) as ReturnType<NonNullable<PracticeHandlerDependencies['loadMaterialSet']>>
    } catch {
      return null
    }
  }

  const queued = db.prepare(`SELECT job.owner_id, job.item_key FROM practice_document job
    LEFT JOIN practice_export_lease lease ON lease.owner_id = job.owner_id AND lease.job_id = job.item_key
    WHERE collection = 'exports' AND (json_extract(payload, '$.status') = 'QUEUED'
      OR (json_extract(payload, '$.status') = 'RUNNING' AND lease.expires_at <= ?))
    ORDER BY job.rowid LIMIT 1`)
  const acquire = db.prepare(`INSERT INTO practice_export_lease VALUES (?, ?, ?, ?)
    ON CONFLICT(owner_id, job_id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at`)
  const release = db.prepare(
    'DELETE FROM practice_export_lease WHERE owner_id = ? AND job_id = ? AND token = ? AND expires_at > ?',
  )
  const materialStore = storage as unknown as {
    savePdf: (owner: string, id: string, bytes: Buffer) => void
  }
  const download = (owner: string, id: string) => {
    const row = db.prepare('SELECT content FROM practice_pdf WHERE owner_id = ? AND job_id = ?').get(owner, id) as
      | { content: Uint8Array }
      | undefined
    return row && Buffer.from(row.content)
  }
  const latex = (value: string, options: unknown) =>
    katex.renderToString(value, options as Parameters<typeof katex.renderToString>[1])
  const materialImage = db.prepare(
    'SELECT mime_type, byte_size, sha256, content FROM w5_material_image WHERE owner_id = ? AND id = ?',
  )
  const exportImage = (owner: string) => {
    const w2Images = authorizedExportImages(owner, attachment, objectsRoot)
    const cache = new Map<string, string | null>()
    let usedBytes = 0
    return (id: string) => {
      if (cache.has(id)) return cache.get(id) ?? null
      let data = w2Images(id)
      if (!data) {
        const row = materialImage.get(owner, id) as MaterialImageRow | undefined
        if (!row || !['image/png', 'image/jpeg', 'image/webp'].includes(row.mime_type) ||
          !Number.isSafeInteger(row.byte_size) || row.byte_size < 1 || row.byte_size > 4 * 1024 * 1024) {
          cache.set(id, null)
          return null
        }
        const bytes = Buffer.from(row.content)
        if (bytes.length !== row.byte_size || createHash('sha256').update(bytes).digest('hex') !== row.sha256) {
          cache.set(id, null)
          return null
        }
        data = `data:${row.mime_type};base64,${bytes.toString('base64')}`
      }
      const encodedLength = data.length - data.indexOf(',') - 1
      const byteLength = Math.floor((encodedLength * 3) / 4)
      if (usedBytes + byteLength > 16 * 1024 * 1024) {
        cache.set(id, null)
        return null
      }
      usedBytes += byteLength
      cache.set(id, data)
      return data
    }
  }

  const processExport = async (): Promise<boolean> => {
    const claim = transaction(() => {
      const now = Date.now()
      const row = queued.get(now) as { owner_id: string; item_key: string } | undefined
      if (!row) return null
      const key = JSON.stringify([row.owner_id, row.item_key])
      const job = stores.exports.get(key) as ExportJob | undefined
      if (!job) return null
      const token = randomUUID()
      acquire.run(row.owner_id, row.item_key, token, now + 60000)
      stores.exports.set(key, { ...job, status: 'RUNNING' })
      return {
        key, job, token, owner: row.owner_id,
        input: stores.exportInputs.get(key) as ExportInput | undefined,
      }
    })
    if (!claim) return false
    const { key, job, token, owner, input } = claim
    try {
      if (!input || job.source?.kind !== 'question-set' || job.answerPolicy !== 1) {
        throw new Error('Export requires regeneration under the current answer policy')
      }
      const active = collectActivePracticeProtection(owner)
      const sourceProtected = input.items.some(item => {
        const enriched = item as typeof item & {
          source?: { kind?: string; id?: string }
        }
        if (enriched.source?.kind === 'mistake' && enriched.source.id &&
          (active.mistakeIds.has(enriched.source.id) || active.mistakeIds.has(item.id))) return true
        if (enriched.source?.kind === 'question-set' && enriched.source.id &&
          active.materialSetIds.has(enriched.source.id)) return true
        return item.blocks.some(block => block.kind === 'image' && active.attachmentIds.has(block.value))
      })
      if (sourceProtected) throw new Error('Practice is in progress; answer-bearing export is withheld')
      const browser = defaultBrowser()
      const image = exportImage(owner)
      const bytes = await renderPdf(input, { browser, tempRoot: os.tmpdir(), latex, image })
      transaction(() => {
        if (!(release as unknown as LeaseRelease).run(owner, job.id, token, Date.now()).changes) return
        materialStore.savePdf(owner, job.id, bytes)
        stores.exports.set(key, { ...job, status: 'READY' })
      })
    } catch (error) {
      transaction(() => {
        if ((release as unknown as LeaseRelease).run(owner, job.id, token, Date.now()).changes) {
          stores.exports.set(key, { ...job, status: 'FAILED' })
        }
      })
      console.error('[w5-practice-export]', error instanceof Error ? error.message : 'export failed')
    }
    return true
  }

  let inFlight = false
  const kick = () => {
    if (inFlight) return
    inFlight = true
    void processExport().catch(() => {}).finally(() => { inFlight = false })
  }

  const handler = createPracticeHandler({
    stores,
    select: authority.select,
    selectMistakes: authority.selectMistakes,
    currentMistakeRevision: authority.currentMistakeRevision,
    figureDigest(owner, id) {
      const row = materialImage.get(owner, id) as MaterialImageRow | undefined
      if (!row || row.byte_size > 4 * 1024 * 1024 || authority.isOriginal(owner, row.sha256) ||
          db.prepare('SELECT 1 FROM w5_material_job WHERE owner_id=? AND source_attachment_id=?').get(owner, id)) return
      if (createHash('sha256').update(row.content).digest('hex') === row.sha256) return row.sha256
    },
    listPracticeSets,
    listAttempts(owner, after, limit) {
      const rows = db.prepare(`SELECT item_key AS id,
        json_extract(payload, '$.setId') AS setId,
        json_extract(payload, '$.setRevision') AS setRevision,
        json_extract(payload, '$.revision') AS revision,
        json_extract(payload, '$.status') AS status,
        json_extract(payload, '$.createdAt') AS createdAt,
        json_extract(payload, '$.submittedAt') AS submittedAt
        FROM practice_document
        WHERE collection='attempts' AND owner_id=? AND item_key>?
        ORDER BY item_key LIMIT ?`).all?.(owner, after, limit)
      return (rows ?? []) as ReturnType<NonNullable<PracticeHandlerDependencies['listAttempts']>>
    },
    loadMaterialSet,
    resolveAttachment: authority.resolveAttachment,
    transaction,
    download,
    afterCreateExport: kick,
    returnMistake: input => returnPracticeMistake(w3Path, w4Path, input),
    activeProtection: collectActivePracticeProtection,
  })
  const timer = setInterval(kick, 250)
  timer.unref?.()
  return { handler, processExport }
}

export function getPracticeRuntime(): PracticeRuntime {
  const store = globalThis as unknown as Record<symbol, PracticeRuntime | undefined>
  const existing = store[runtimeKey]
  if (existing) return existing
  const runtime = openRuntime()
  store[runtimeKey] = runtime
  return runtime
}
