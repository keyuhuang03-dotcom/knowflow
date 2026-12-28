import { randomUUID } from 'node:crypto'
import { AppError, MAX_IMAGE_BYTES } from './material-domain.mjs'
import { getMaterialRuntime } from './material-runtime'
import { getActivePracticeProtection } from './practice-access'

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function errorBody(status: number, code: string, message: string) {
  return { error: { code, message, requestId: randomUUID() } }
}

function fail(status: number, code: string, message = code) {
  return Response.json(errorBody(status, code, message), {
    status,
    headers: { 'Cache-Control': 'private, no-store' },
  })
}

async function readJson(request: Request, limit: number): Promise<unknown> {
  const type = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (type !== 'application/json') throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', '写请求必须使用 application/json')
  const reader = request.body?.getReader()
  if (!reader) throw new AppError(400, 'INVALID_REQUEST', '请求体为空')
  const parts: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.length
      if (length > limit) {
        await reader.cancel()
        throw new AppError(413, 'FILE_TOO_LARGE', '请求体超过当前接口限制')
      }
      parts.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = Buffer.concat(parts, length)
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new AppError(400, 'INVALID_REQUEST', '请求体不是有效 JSON')
  }
}

function requireIdempotencyKey(request: Request) {
  const key = request.headers.get('idempotency-key')
  if (typeof key !== 'string' || !UUID.test(key)) {
    throw new AppError(400, 'INVALID_REQUEST', '写请求必须带 UUID Idempotency-Key')
  }
  return key
}

function dispatchBody(status: number, body: { data?: unknown; error?: { code: string; message: string; requestId?: string } }) {
  if (body.error) body = { error: { ...body.error, requestId: randomUUID() } }
  return Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })
}

/**
 * Web Request/Response adapter for the PR #16 material service. The service
 * snapshot and its SQLite schema live in ./material-*.mjs; this file only maps
 * the formal Next route segments to the same owner-scoped methods used by the
 * isolated candidate handler.
 */
export async function handleMaterialRequest(request: Request, owner: string, path: string[]) {
  try {
    const runtime = getMaterialRuntime()
    const { service } = runtime
    const method = request.method
    const [first, second, third, fourth, fifth, sixth, seventh] = path
    const write = method !== 'GET' && method !== 'HEAD'

    if (write) requireIdempotencyKey(request)

    const protection = await getActivePracticeProtection(owner)
    if ((first === 'question-sets' && second && protection.materialSetIds.has(second)) ||
        (first === 'material-jobs' && second && protection.materialJobIds.has(second)) ||
        (first === 'material-images' && second && third === 'content' && protection.attachmentIds.has(second))) {
      return fail(409, 'PRACTICE_RESOURCE_PROTECTED', 'Practice is in progress; answer-bearing resources are unavailable until formal submit or abandon.')
    }

    if (first === 'material-images' && !second && method === 'POST') {
      const input = await readJson(request, Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 131072)
      const reply = await service.uploadImage(owner, requireIdempotencyKey(request), input)
      return dispatchBody(reply[0], reply[1])
    }
    if (first === 'material-images' && second && !third && method === 'GET') {
      const reply = await service.getImage(owner, second)
      return dispatchBody(reply[0], reply[1])
    }
    if (first === 'material-images' && second && third === 'content' && method === 'GET') {
      const content = await service.getImageContent(owner, second)
      if (!content) return fail(404, 'RESOURCE_NOT_FOUND', '图片资料不存在')
      return new Response(new Uint8Array(content.bytes), {
        status: 200,
        headers: {
          'Content-Type': content.mimeType,
          'Content-Length': String(content.bytes.length),
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          ETag: `"sha256-${content.sha256}"`,
        },
      })
    }
    if (first === 'material-jobs' && !second && method === 'POST') {
      const input = await readJson(request, 65536)
      const reply = await service.createJob(owner, requireIdempotencyKey(request), input)
      if (reply[0] < 300) void service.processNextJob().catch(() => {})
      return dispatchBody(reply[0], reply[1])
    }
    if (first === 'material-jobs' && second && !third && method === 'GET') {
      const reply = await service.getJob(owner, second)
      return dispatchBody(reply[0], reply[1])
    }
    if (first === 'material-jobs' && second && third === 'retry' && method === 'POST') {
      const input = await readJson(request, 65536)
      const reply = await service.retryJob(owner, requireIdempotencyKey(request), second, input)
      if (reply[0] < 300) void service.processNextJob().catch(() => {})
      return dispatchBody(reply[0], reply[1])
    }
    if (first === 'material-jobs' && second && third === 'abandon' && method === 'POST') {
      const input = await readJson(request, 65536)
      const reply = await service.abandonJob(owner, requireIdempotencyKey(request), second, input)
      return dispatchBody(reply[0], reply[1])
    }
    if (first === 'material-jobs' && second && third === 'questions' && fourth && !fifth && method === 'PUT') {
      const input = await readJson(request, 65536)
      const reply = await service.correctQuestion(owner, requireIdempotencyKey(request), second, fourth, input)
      return dispatchBody(reply[0], reply[1])
    }
    if (first === 'material-jobs' && second && third === 'questions' && fourth &&
        fifth === 'figures' && sixth && seventh === 'supplement' && method === 'POST') {
      const input = await readJson(request, 65536)
      const reply = await service.supplementFigure(owner, requireIdempotencyKey(request), second, fourth, sixth, input)
      return dispatchBody(reply[0], reply[1])
    }
    if (first === 'question-sets' && !second && method === 'POST') {
      const input = await readJson(request, 65536)
      const reply = await service.createSet(owner, requireIdempotencyKey(request), input)
      return dispatchBody(reply[0], reply[1])
    }
    if (first === 'question-sets' && second && !third && method === 'GET') {
      const raw = new URL(request.url).searchParams.get('revision')
      if (raw !== null && !/^[1-9][0-9]{0,8}$/.test(raw)) throw new AppError(400, 'INVALID_REQUEST', 'revision 查询参数不合法')
      const reply = await (service.getSet as (owner: string, id: string, revision: number | null) => ReturnType<typeof service.getSet>)(owner, second, raw === null ? null : Number(raw))
      return dispatchBody(reply[0], reply[1])
    }
    if (first === 'question-sets' && second && !third && method === 'PUT') {
      const input = await readJson(request, 65536)
      const reply = await service.updateSet(owner, requireIdempotencyKey(request), second, input)
      return dispatchBody(reply[0], reply[1])
    }
    return fail(404, 'RESOURCE_NOT_FOUND', '接口不存在')
  } catch (error) {
    if (error instanceof AppError) return fail(error.status, error.code, error.message)
    // Keep the error envelope bounded; never echo request bodies or credentials.
    console.error('[w5-material]', error instanceof Error ? error.message : 'unknown error')
    return fail(503, 'SERVICE_UNAVAILABLE', '素材提题服务暂不可用')
  }
}
