// 长期记忆接口(spec 0015):用户自己的查看 / 新增 / 修改 / 删除。
// 这些是用户亲手做的操作,不经过 Agent Loop,也不需要确认;规则(长度、条数上限)在 memory/long-term。
import { Type } from '@earendil-works/pi-ai'
import type { Hono } from 'hono'
import { MemoryError, addMemory, editMemory, removeMemory } from '../../memory/long-term.js'
import type { ServerDeps } from '../app.js'
import { ApiError, ok, okList, parseBody } from '../http.js'
import { memoryView } from '../views.js'

// 长度与空白的规则由 long-term 统一判(给出带字数的提示),这里只要求是字符串
const contentBody = Type.Object({
  content: Type.String(),
})

/** 把记忆规则的错误转成接口错误:内容不合法 400,满额 409,找不到 404 */
function memoryApiError(error: unknown): unknown {
  if (!(error instanceof MemoryError)) return error
  if (error.code === 'not_found') return new ApiError('not_found', error.message)
  if (error.code === 'full') return new ApiError('conflict', error.message)
  return new ApiError('bad_request', error.message)
}

/** 注册记忆的列表 / 新增 / 修改 / 删除 */
export function registerMemoryRoutes(app: Hono, deps: ServerDeps): void {
  const { store } = deps
  const now = deps.now ?? (() => new Date())

  // 全部记忆,按更新时间倒序(上限 200 条,不分页)
  app.get('/api/memories', async (c) => {
    const memories = await store.listMemories()
    return okList(c, memories.map(memoryView), {
      total: memories.length,
      limit: memories.length,
      offset: 0,
    })
  })

  // 手动新增(source = user)
  app.post('/api/memories', async (c) => {
    const body = await parseBody(c, contentBody)
    try {
      const memory = await addMemory(store, { content: body.content, source: 'user', now: now() })
      return ok(c, memoryView(memory), 201)
    } catch (error: unknown) {
      throw memoryApiError(error)
    }
  })

  // 修改内容;:id 可以是完整 id 或短 id
  app.patch('/api/memories/:id', async (c) => {
    const body = await parseBody(c, contentBody)
    try {
      return ok(c, memoryView(await editMemory(store, c.req.param('id'), body.content, now())))
    } catch (error: unknown) {
      throw memoryApiError(error)
    }
  })

  app.delete('/api/memories/:id', async (c) => {
    try {
      await removeMemory(store, c.req.param('id'))
      return ok(c, { deleted: true })
    } catch (error: unknown) {
      throw memoryApiError(error)
    }
  })
}
