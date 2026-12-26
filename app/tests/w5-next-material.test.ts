import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

test('W5 Next material mount uses W2 account access and never synthetic W5 tokens', () => {
  const route = read('../src/app/api/v1/practice/[[...path]]/route.ts')
  const runtime = read('../src/lib/w5/material-runtime.ts')
  const adapter = read('../src/lib/w5/material-route.ts')
  assert.match(route, /withAccountAccess/)
  assert.match(route, /handleMaterialRequest/)
  assert.match(route, /export \{ handler as GET, handler as POST, handler as PUT, handler as DELETE \}/)
  assert.match(runtime, /W5_MATERIAL_DB_PATH/)
  assert.doesNotMatch(route + runtime + adapter, /W5_MATERIAL_SYNTHETIC_TOKENS|synthetic-owner|mock-alice|mock-bob/)
  assert.match(adapter, /material-images/)
  assert.match(adapter, /material-jobs/)
  assert.match(adapter, /question-sets/)
  assert.match(adapter, /AppError/)
})
