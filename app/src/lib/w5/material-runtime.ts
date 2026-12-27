import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { createMaterialService } from './material-service.mjs'
import { createArchiveReplayExtractor } from './material-fixtures.mjs'
import { openPracticeDatabase } from './sqlite-candidate.mjs'

/**
 * Lazy singleton for the mounted W5 material routes.
 *
 * PR #16 ships the material candidate as an isolated Node HTTP server. The Next
 * mount reuses the same domain/service/schema snapshot (see ./material-*.mjs and
 * ./sqlite-candidate.mjs) but deliberately keeps the W5 SQLite file separate from
 * the Prisma W3/W4 database. The owner is always the W2 session user id.
 */
type MaterialRuntime = {
  file: string
  storage: ReturnType<typeof openPracticeDatabase>
  service: ReturnType<typeof createMaterialService>
}

const runtimeKey = Symbol.for('knowflow.w5.material.runtime')

function openRuntime(): MaterialRuntime {
  const configured = process.env.W5_MATERIAL_DB_PATH
  const file = path.resolve(configured || path.join(process.cwd(), 'data', 'w5-material.w5.sqlite'))
  if (!file.toLowerCase().endsWith('.w5.sqlite')) {
    throw new Error('W5_MATERIAL_DB_PATH must end with .w5.sqlite')
  }
  mkdirSync(path.dirname(file), { recursive: true })
  const storage = openPracticeDatabase(file)
  try {
    const createService = createMaterialService as unknown as (options: {
      db: MaterialRuntime['storage']['db'];
      transaction: MaterialRuntime['storage']['transaction'];
      extractor: ReturnType<typeof createArchiveReplayExtractor>;
    }) => MaterialRuntime['service']
    const service = createService({
      db: storage.db,
      transaction: storage.transaction,
      extractor: createArchiveReplayExtractor(),
    })
    // The isolated candidate processes archived jobs with a small polling loop.
    // A single Node server owns this timer; multiple triggers are safe because
    // the service claims work with a durable lease and CAS.
    const timer = setInterval(() => {
      void service.processNextJob().catch(() => {})
    }, 500)
    timer.unref?.()
    return { file, storage, service }
  } catch (error) {
    storage.db.close()
    throw error
  }
}

export function getMaterialRuntime(): MaterialRuntime {
  const store = globalThis as unknown as Record<symbol, MaterialRuntime | undefined>
  const existing = store[runtimeKey]
  if (existing) return existing
  const runtime = openRuntime()
  store[runtimeKey] = runtime
  return runtime
}
