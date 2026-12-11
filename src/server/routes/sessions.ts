// 会话接口:列表 / 新建 / 详情(含其下运行)/ 删除 / 在会话里提问。
import { Type, uuidv7 } from '@earendil-works/pi-ai'
import type { Hono } from 'hono'
import type { ServerDeps } from '../app.js'
import { ApiError, ok, okList, parseBody, parseQuery } from '../http.js'
import { loadRunView, sessionView } from '../views.js'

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

/** 问题长度上限(字符) */
const MAX_QUESTION = 8000

const runBody = Type.Object({
  question: Type.String({ minLength: 1, maxLength: MAX_QUESTION }),
})

/** 注册会话列表 / 新建 / 详情 / 删除 / 提问 */
export function registerSessionRoutes(app: Hono, deps: ServerDeps): void {
  const { store, runs } = deps
  const now = deps.now ?? (() => new Date())

  app.get('/api/sessions', async (c) => {
    const q = parseQuery(c, listQuery)
    const limit = q.limit ?? DEFAULT_LIMIT
    const offset = q.offset ?? 0
    const { sessions, total } = await store.listChatSessions({ limit, offset })
    // 有运行停在等确认上的会话带一个标记(这种运行很少,一次查出来)
    const waiting = new Set(
      (await store.listRuns({ status: 'waiting_approval' })).map((r) => r.sessionId),
    )
    return okList(
      c,
      sessions.map((s) => sessionView(s, waiting.has(s.id))),
      { total, limit, offset },
    )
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
    const runs = (await store.listRuns({ sessionId: id })).reverse()
    return ok(c, {
      session: sessionView(
        session,
        runs.some((r) => r.status === 'waiting_approval'),
      ),
      runs: await Promise.all(runs.map((r) => loadRunView(store, r))),
    })
  })

  // 删除会话及其运行、步骤;有运行在进行中时拒绝(否则 Loop 还会往已删除的运行里写步骤)
  app.delete('/api/sessions/:id', async (c) => {
    const id = c.req.param('id')
    if (runs.isSessionActive(id)) {
      throw new ApiError('conflict', '该会话有运行在进行中,请先中断')
    }
    if (!(await store.deleteChatSession(id))) throw new ApiError('not_found', `会话不存在: ${id}`)
    return ok(c, { deleted: true })
  })

  // 提问:通过并发检查后后台开始运行,立即返回 runId;过程与结果走 /api/runs/:id/events
  app.post('/api/sessions/:id/runs', async (c) => {
    const body = await parseBody(c, runBody)
    const question = body.question.trim()
    if (question === '') throw new ApiError('bad_request', '请求体不合法: question 不能为空')
    return ok(c, { runId: await runs.start(c.req.param('id'), question) }, 201)
  })
}
