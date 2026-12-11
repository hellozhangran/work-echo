// Hono 应用(spec 0010)。薄壳:守卫 → 路由(只做参数校验和调用已有的层)→ 统一错误处理。
// createApp 返回的实例可直接 app.request() 测试,不需要监听端口。
import { Hono } from 'hono'
import type { ServerSettings } from '../config/types.js'
import { createGuard } from './guard.js'
import { ApiError, failFrom, ok } from './http.js'

/** 应用依赖,由 serve 组装 */
export interface ServerDeps {
  /** 版本号(package.json) */
  version: string
  /** server 配置段 */
  server: ServerSettings
}

/** 组装应用:守卫、各资源路由、未知接口 404、统一错误处理 */
export function createApp(deps: ServerDeps): Hono {
  const app = new Hono()
  app.use('*', createGuard(deps.server))
  app.onError((error, c) => failFrom(c, error))

  app.get('/api/health', (c) => ok(c, { version: deps.version }))

  app.all('/api/*', () => {
    throw new ApiError('not_found', '接口不存在')
  })
  app.notFound((c) => failFrom(c, new ApiError('not_found', '页面不存在')))
  return app
}
