import { randomUUID } from 'node:crypto'
import { withAccountAccess } from '@/lib/auth-v1'
import { handleMaterialRequest } from '@/lib/w5/material-route'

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
  return handleMaterialRequest(request, userId, path.map(part => decodeURIComponent(part)))
}

const handler = withAccountAccess<[RouteContext]>(invalidSession, owned)
export { handler as GET, handler as POST, handler as PUT }
