// 会话接口:列表 / 新建 / 详情(含其下运行)。
import { Type, uuidv7 } from '@earendil-works/pi-ai'
import type { Hono } from 'hono'
import type { ServerDeps } from '../app.js'
import { ApiError, ok, okList, parseBody, parseQuery } from '../http.js'
import { runView, sessionView } from '../views.js'

/** 会话列表默认条数与上限 */
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
/** 会话标题长度上限 */
const MAX_TITLE = 200

const listQuery = Type.Object({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LIMIT })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
})

const createBody = Type.Object({
  title: Type.Optional(Type.String({ maxLength: MAX_TITLE })),
})

/** 注册会话列表 / 新建 / 详情 */
export function registerSessionRoutes(app: Hono, deps: ServerDeps): void {
  const { store } = deps
  const now = deps.now ?? (() => new Date())

  app.get('/api/sessions', async (c) => {
    const q = parseQuery(c, listQuery)
    const limit = q.limit ?? DEFAULT_LIMIT
    const offset = q.offset ?? 0
    const { sessions, total } = await store.listChatSessions({ limit, offset })
    return okList(c, sessions.map(sessionView), { total, limit, offset })
  })

  // 新建空会话;标题可不给,首次提问时取问题开头
  app.post('/api/sessions', async (c) => {
    const body = await parseBody(c, createBody, { optional: true })
    const id = uuidv7()
    await store.createChatSession({ id, title: body.title?.trim() ?? '', now: now() })
    const session = await store.getChatSession(id)
    if (session === undefined) throw new ApiError('internal', '会话创建失败')
    return ok(c, sessionView(session), 201)
  })

  // 会话 + 其下运行(时间正序:问题、答案、引用、状态、用量)
  app.get('/api/sessions/:id', async (c) => {
    const id = c.req.param('id')
    const session = await store.getChatSession(id)
    if (session === undefined) throw new ApiError('not_found', `会话不存在: ${id}`)
    const runs = await store.listRuns({ sessionId: id })
    return ok(c, { session: sessionView(session), runs: runs.reverse().map(runView) })
  })
}
