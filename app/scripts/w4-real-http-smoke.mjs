import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
const appDir = resolve(fileURLToPath(new URL('..', import.meta.url)))
const work = await mkdtemp(join(tmpdir(), 'knowflow-w4-http-'))
const w2db = join(work, 'w2.sqlite')
const w4db = join(work, 'w4.sqlite')
const port = 3417
const base = `http://127.0.0.1:${port}`
const userId = randomUUID()
const accountId = randomUUID()
const sessionId = randomUUID()
const token = randomBytes(32).toString('base64url')
const tokenHash = createHash('sha256').update('bearer\0' + token).digest('hex')
let server
let serverLog = ''
function log(...args) {
  console.log(...args)
}
function startServer() {
  server = spawn(process.execPath, ['scripts/start-web.mjs'], {
    cwd: appDir,
    env: {
      ...process.env,
      HOSTNAME: '127.0.0.1',
      PORT: String(port),
      DATABASE_URL: 'file:' + w2db.replaceAll('\\', '/'),
      W4_KNOWLEDGE_DB_PATH: w4db,
      // 角色只能由环境白名单授予；app_user 仅镜像当前角色，不能作为提权来源。
      W4_KNOWLEDGE_ADMIN_IDS: userId,
      W4_KNOWLEDGE_READONLY_IDS: '',
      W2_AUTH_PROFILE: 'integration',
      AUTH_TRUST_PROXY_IP: 'true',
      AUTH_USERNAME: 'legacy-w4-owner',
      AUTH_SECRET: 'synthetic-w4-http-cookie-secret-0123456789',
      AUTH_PASSWORD_HASH: 'scrypt:' + 'a'.repeat(32) + ':' + 'b'.repeat(128),
      APP_ORIGIN: 'https://web.example.test',
      UPLOAD_ROOT: join(work, 'uploads'),
      MISTAKE_AI_API_KEY: '',
      DEEPSEEK_API_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server.stdout.on('data', chunk => { serverLog += chunk.toString() })
  server.stderr.on('data', chunk => { serverLog += chunk.toString() })
  server.once('exit', code => { serverLog += `\n[server exit ${code}]\n` })
}
async function waitForServer() {
  for (let i = 0; i < 150; i += 1) {
    if (server.exitCode !== null) throw new Error('server exited before ready\n' + serverLog)
    try {
      const response = await fetch(base + '/login', { redirect: 'manual' })
      if (response.status < 500) return
    } catch {}
    await new Promise(r => setTimeout(r, 200))
  }
  throw new Error('server did not became ready\n' + serverLog)
}
async function jsonRequest(path, init = {}) {
  const response = await fetch(base + path, init)
  const text = await response.text()
  let body
  try { body = text ? JSON.parse(text) : null } catch { body = text }
  return { response, body }
}
try {
  // Build an isolated W2 database with every frozen W2 migration.
  const migrations = (await readdir(join(appDir, 'prisma/migrations'), { withFileTypes: true }))
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  const w2 = new DatabaseSync(w2db)
  try {
    for (const name of migrations) {
      w2.exec(await readFile(join(appDir, 'prisma/migrations', name, 'migration.sql'), 'utf8'))
    }
    w2.prepare('INSERT INTO User (id,name,examDate) VALUES (?,?,?)').run(userId, 'W4 HTTP fixture', new Date().toISOString())
    w2.prepare('INSERT INTO Account (id,userId,loginName,passwordHash) VALUES (?,?,?,?)')
      .run(accountId, userId, 'w4-http-admin', 'synthetic-unused-password-hash')
    w2.prepare('INSERT INTO AccountSession (id,accountId,tokenHash,expiresAt) VALUES (?,?,?,?)')
      .run(sessionId, accountId, tokenHash, new Date(Date.now() + 3600_000).toISOString())
  } finally { w2.close() }

  // Isolated W4 SQLite schema and a subject mapping fixture; roles come from the server env above.
  const w3SubjectId = '11111111-2222-4333-8444-555555555555'
  const w4 = new DatabaseSync(w4db)
  try {
    w4.exec(await readFile(join(appDir, 'src/lib/w4/schema.sql'), 'utf8'))
    w4.prepare('INSERT INTO subject_ref (subject_key,w3_subject_id,display_name,unit,created_at) VALUES (?,?,?,?,?)')
      .run('math-limits', w3SubjectId, '高等数学', '极限单元', new Date().toISOString())
  } finally { w4.close() }

  startServer()
  await waitForServer()
  const bearer = { Authorization: 'Bearer ' + token, 'X-Expected-User-Id': userId }
  const importBody = {
    mode: 'replace', publish: true, source: { kind: 'fixture', ref: 'w4-real-http-v1' },
    system: { key: 'math-limits', subjectId: 'math-limits', name: '高等数学 · 极限单元' },
    nodes: [
      { id: 'limits.function', title: '函数极限', definition: '函数在一点的极限', formula: '\\lim_{x\\to a} f(x)', parentId: null, order: 0 },
      { id: 'limits.sides', title: '左右极限', definition: '左右两侧趋近的极限', formula: 'f(x^-), f(x^+)', parentId: 'limits.function', order: 10 },
    ],
    edges: [{ id: 'edge-function-sides', sourceId: 'limits.function', targetId: 'limits.sides', kind: 'related' }],
  }

  const unauth = await jsonRequest('/api/v1/knowledge')
  assert.equal(unauth.response.status, 401)
  assert.equal(unauth.body.error.code, 'SESSION_INVALID')
  log('CHECK unauth.status=401 code=SESSION_INVALID')

  const preview = await jsonRequest('/api/v1/knowledge/imports', {
    method: 'POST',
    headers: { ...bearer, 'Content-Type': 'application/json', 'Idempotency-Key': 'w4-real-http-preview-0001' },
    body: JSON.stringify({ ...importBody, publish: false, dryRun: true }),
  })
  assert.equal(preview.response.status, 200)
  assert.equal(preview.body.data.dryRun, true)
  assert.equal(preview.body.data.plan.validation, 'passed')
  assert.equal(preview.body.data.plan.nodeCount, 2)
  const beforeImport = await jsonRequest('/api/v1/knowledge?subjectId=math-limits', { headers: bearer })
  assert.equal(beforeImport.response.status, 404)
  log('CHECK dryRun.status=200 validation=' + preview.body.data.plan.validation + ' noSideEffect=true')

  const imported = await jsonRequest('/api/v1/knowledge/imports', {
    method: 'POST',
    headers: { ...bearer, 'Content-Type': 'application/json', 'Idempotency-Key': 'w4-real-http-import-0001' },
    body: JSON.stringify(importBody),
  })
  assert.equal(imported.response.status, 201)
  assert.equal(imported.body.data.version.status, 'PUBLISHED')
  const systemId = imported.body.data.systemId
  log('CHECK import.status=201 systemId=' + systemId + ' version=' + imported.body.data.version.id)

  const assetDb = new DatabaseSync(w4db)
  try {
    const now = new Date().toISOString()
    assetDb.prepare('INSERT INTO asset (user_id,kind,id,subject_id,saved,archived,revision,created_at) VALUES (?,?,?,?,1,0,1,?)')
      .run(userId, 'mistake', 'fixture-mistake-1', 'math-limits', now)
    assetDb.prepare('INSERT INTO asset_node (user_id,kind,asset_id,node_id,created_at) VALUES (?,?,?,?,?)')
      .run(userId, 'mistake', 'fixture-mistake-1', 'limits.function', now)
  } finally { assetDb.close() }

  const graph = await jsonRequest('/api/v1/knowledge?subjectId=math-limits', { headers: bearer })
  assert.equal(graph.response.status, 200)
  assert.equal(graph.response.headers.get('cache-control'), 'private, no-store')
  assert.equal(graph.body.data.subjectId, 'math-limits')
  assert.equal(graph.body.data.nodes.length, 2)
  assert.equal(graph.body.data.nodes.find(node => node.id === 'limits.sides').parentId, 'limits.function')
  assert.equal(graph.body.data.nodes.find(node => node.id === 'limits.function').mistakeCount, 1)
  assert.equal(graph.body.data.totals.mistakes, 1)
  assert.deepEqual(graph.body.data.edges, [{ id: 'edge-function-sides', sourceId: 'limits.function', targetId: 'limits.sides', kind: 'related' }])
  assert.equal(graph.body.data.totals.nodes, 2)
  log('CHECK graph.status=200 subjectId=' + graph.body.data.subjectId + ' nodes=' + graph.body.data.nodes.length + ' edges=' + graph.body.data.edges.length + ' mistakes=' + graph.body.data.totals.mistakes)
  const originalTitle = graph.body.data.nodes.find(node => node.id === 'limits.sides').title

  const mapped = await jsonRequest('/api/v1/knowledge?subjectId=' + w3SubjectId, { headers: bearer })
  assert.equal(mapped.response.status, 200)
  assert.equal(mapped.body.data.subjectId, 'math-limits')
  assert.equal(mapped.body.data.subjectRef.w3SubjectId, w3SubjectId)
  log('CHECK subjectMapping.status=200 subjectId=' + mapped.body.data.subjectId + ' w3SubjectId=' + mapped.body.data.subjectRef.w3SubjectId)

  const replay = await jsonRequest('/api/v1/knowledge/imports', {
    method: 'POST',
    headers: { ...bearer, 'Content-Type': 'application/json', 'Idempotency-Key': 'w4-real-http-import-0001' },
    body: JSON.stringify(importBody),
  })
  assert.equal(replay.response.status, 200)
  assert.equal(replay.body.data.replayed, true)
  assert.equal(replay.body.data.version.id, imported.body.data.version.id)
  log('CHECK replay.status=200 replayed=true sameVersion=' + replay.body.data.version.id)

  const mergeBody = {
    mode: 'merge',
    systemId,
    baseVersionId: imported.body.data.version.id,
    publish: true,
    source: { kind: 'fixture', ref: 'w4-real-http-v2' },
    nodes: [
      { id: 'limits.sides', title: 'One-sided limits (revised)', definition: 'left and right limits', formula: 'f(x^-), f(x^+)', parentId: 'limits.function', order: 10 },
      { id: 'limits.squeeze', title: 'Squeeze theorem', definition: 'sandwich theorem', formula: 'g(x) <= f(x) <= h(x)', parentId: 'limits.function', order: 20 },
    ],
    edges: [
      { id: 'edge-function-sides', sourceId: 'limits.function', targetId: 'limits.sides', kind: 'related' },
      { id: 'edge-function-squeeze', sourceId: 'limits.function', targetId: 'limits.squeeze', kind: 'related' },
    ],
  }
  const merged = await jsonRequest('/api/v1/knowledge/imports', {
    method: 'POST',
    headers: { ...bearer, 'Content-Type': 'application/json', 'Idempotency-Key': 'w4-real-http-import-0002' },
    body: JSON.stringify(mergeBody),
  })
  assert.ok([200, 201].includes(merged.response.status))
  assert.equal(merged.body.data.version.version, 2)
  assert.equal(merged.body.data.version.status, 'PUBLISHED')
  const current = await jsonRequest('/api/v1/knowledge?subjectId=math-limits', { headers: bearer })
  assert.equal(current.response.status, 200)
  assert.equal(current.body.data.version, 2)
  assert.equal(current.body.data.nodes.length, 3)
  assert.notEqual(current.body.data.nodes.find(node => node.id === 'limits.sides').title, originalTitle)
  assert.equal(current.body.data.nodes.find(node => node.id === 'limits.function').mistakeCount, 1)
  const historyV1 = await jsonRequest('/api/v1/knowledge?subjectId=math-limits&version=1', { headers: bearer })
  assert.equal(historyV1.response.status, 200)
  assert.equal(historyV1.body.data.version, 1)
  assert.equal(historyV1.body.data.nodes.length, 2)
  assert.equal(historyV1.body.data.nodes.find(node => node.id === 'limits.sides').title, originalTitle)
  assert.equal(historyV1.body.data.nodes.find(node => node.id === 'limits.function').mistakeCount, 1)
  log('CHECK merge.status=' + merged.response.status + ' version=2 stableIds=true assetReferencePreserved=true')

  const versions = await jsonRequest('/api/v1/knowledge/versions?systemId=' + encodeURIComponent(systemId), { headers: bearer })
  assert.equal(versions.response.status, 200)
  assert.equal(versions.body.data.versions.length, 2)
  assert.deepEqual(versions.body.data.versions.map(v => v.version), [2, 1])
  log('CHECK versions.status=200 count=' + versions.body.data.versions.length + ' order=2,1')

  const invalidImports = [
    {
      key: 'w4-real-http-invalid-cycle-0001',
      expectedStatus: 409,
      expectedCode: 'CATALOG_CYCLE',
      body: {
        mode: 'replace', publish: true, source: { kind: 'fixture', ref: 'invalid-cycle' },
        system: { key: 'invalid-cycle', subjectId: 'math-limits', name: 'Invalid cycle' },
        nodes: [
          { id: 'cycle.a', title: 'A', definition: '', formula: '', parentId: 'cycle.b', order: 0 },
          { id: 'cycle.b', title: 'B', definition: '', formula: '', parentId: 'cycle.a', order: 0 },
        ],
        edges: [],
      },
    },
    {
      key: 'w4-real-http-invalid-orphan-0001',
      expectedStatus: 400,
      expectedCode: 'INVALID_REQUEST',
      body: {
        mode: 'replace', publish: true, source: { kind: 'fixture', ref: 'invalid-orphan' },
        system: { key: 'invalid-orphan', subjectId: 'math-limits', name: 'Invalid orphan' },
        nodes: [{ id: 'orphan.a', title: 'A', definition: '', formula: '', parentId: 'missing.parent', order: 0 }],
        edges: [],
      },
    },
    {
      key: 'w4-real-http-invalid-duplicate-0001',
      expectedStatus: 400,
      expectedCode: 'INVALID_REQUEST',
      body: {
        mode: 'replace', publish: true, source: { kind: 'fixture', ref: 'invalid-duplicate' },
        system: { key: 'invalid-duplicate', subjectId: 'math-limits', name: 'Invalid duplicate' },
        nodes: [
          { id: 'dup.a', title: 'A1', definition: '', formula: '', parentId: null, order: 0 },
          { id: 'dup.a', title: 'A2', definition: '', formula: '', parentId: null, order: 1 },
        ],
        edges: [],
      },
    },
    {
      key: 'w4-real-http-invalid-edge-0001',
      expectedStatus: 400,
      expectedCode: 'INVALID_REQUEST',
      body: {
        mode: 'replace', publish: true, source: { kind: 'fixture', ref: 'invalid-edge-ref' },
        system: { key: 'invalid-edge-ref', subjectId: 'math-limits', name: 'Invalid edge reference' },
        nodes: [{ id: 'edge.a', title: 'A', definition: '', formula: '', parentId: null, order: 0 }],
        edges: [{ id: 'edge-missing-target', sourceId: 'edge.a', targetId: 'edge.missing', kind: 'related' }],
      },
    },
  ]
  for (const invalidImport of invalidImports) {
    const rejected = await jsonRequest('/api/v1/knowledge/imports', {
      method: 'POST',
      headers: { ...bearer, 'Content-Type': 'application/json', 'Idempotency-Key': invalidImport.key },
      body: JSON.stringify(invalidImport.body),
    })
    assert.equal(rejected.response.status, invalidImport.expectedStatus)
    assert.equal(rejected.body.error.code, invalidImport.expectedCode)
    log('CHECK invalidImport.' + invalidImport.body.system.key + '.status=' + rejected.response.status + ' code=' + rejected.body.error.code)
  }
  const stableAfterInvalid = await jsonRequest('/api/v1/knowledge?subjectId=math-limits', { headers: bearer })
  assert.equal(stableAfterInvalid.response.status, 200)
  assert.equal(stableAfterInvalid.body.data.version, 2)
  const stableAssets = await jsonRequest('/api/v1/knowledge?subjectId=math-limits&version=1', { headers: bearer })
  assert.equal(stableAssets.body.data.nodes.find(node => node.id === 'limits.function').mistakeCount, 1)
  log('CHECK invalidImports.rollback=true currentVersionStill=2 historyAssetStill=1')

  const invalid = await jsonRequest('/api/v1/knowledge', { headers: { Authorization: 'Bearer x', 'X-Expected-User-Id': userId } })
  assert.equal(invalid.response.status, 401)
  log('CHECK invalidToken.status=401')

  log('PASS real HTTP W4 service: Next production server, isolated W2/W4 SQLite, Bearer auth, import publish, graph read, idempotent replay, versions and invalid token rejection')
} catch (error) {
  console.error('W4 real HTTP smoke failed:', error)
  if (serverLog) console.error('--- server log ---\n' + serverLog)
  process.exitCode = 1
} finally {
  if (server && server.exitCode === null) {
    server.kill()
    await new Promise(resolve => { server.once('exit', resolve); setTimeout(resolve, 3000) })
  }
  await rm(work, { recursive: true, force: true })
}
