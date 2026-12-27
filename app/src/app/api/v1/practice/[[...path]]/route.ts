import { randomUUID } from 'node:crypto'
import { withAccountAccess } from '@/lib/auth-v1'
import { handleMaterialRequest } from '@/lib/w5/material-route'
import { getPracticeRuntime } from '@/lib/w5/practice-runtime'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ path?: string[] }> }

async function invalidSession() {
  return Response.json(
    { error: { code: 'SESSION_INVALID', message: '请先登录后再继续。', requestId: randomUUID() } },
    { status: 401, headers: { 'WWW-Authenticate': 'Bearer', 'Cache-Control': 'private, no-store' } },
  )
}

async function owned(request: Request, userId: string, context: RouteContext) {
  const { path = [] } = await context.params
  const segments = path.map(part => decodeURIComponent(part))
  if (['material-images', 'material-jobs', 'question-sets'].includes(segments[0])) {
    return handleMaterialRequest(request, userId, segments)
  }
  try {
    return await getPracticeRuntime().handler(request, userId)
  } catch (error) {
    console.error('[w5-practice-runtime]', error instanceof Error ? error.message : 'unavailable')
    return Response.json(
      { error: { code: 'SERVICE_UNAVAILABLE', message: '练习服务暂不可用', requestId: randomUUID() } },
      { status: 503, headers: { 'Cache-Control': 'private, no-store' } },
    )
  }
}

const handler = withAccountAccess<[RouteContext]>(invalidSession, owned)
export { handler as GET, handler as POST, handler as PUT, handler as DELETE }
