// 静态文件(spec 0010 §8):web/dist 存在时托管它,/api 之外的未知路径回退 index.html(前端路由);
// 不存在时 / 返回一段说明文字。只读文件系统,不依赖具体的 HTTP 运行时,所以同样能用 app.request() 测。
import { readFile, stat } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import type { Hono } from 'hono'
import { ApiError } from './http.js'

/** 扩展名 → Content-Type */
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
}

const NO_WEB_NOTICE = [
  'wecho 本地服务正在运行。',
  '',
  '还没有构建 Web 页面(web/dist 不存在),目前只提供 HTTP 接口:',
  '  GET /api/health    健康检查',
  '  GET /api/status    采集与提炼状态',
  '接口清单见 docs/design/api.md。',
  '',
].join('\n')

/** 是否存在且是普通文件 */
async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/**
 * 把请求路径解析成 root 之下的文件路径;路径不合法(解码失败、想跳出 root)返回 undefined。
 */
function resolveWithin(root: string, requestPath: string): string | undefined {
  let decoded: string
  try {
    decoded = decodeURIComponent(requestPath)
  } catch {
    return undefined
  }
  const file = resolve(root, `.${decoded}`)
  return file.startsWith(`${root}${sep}`) ? file : undefined
}

/** 注册静态托管;要挂在全部 /api 路由之后 */
export function registerStaticRoutes(app: Hono, webDir: string | undefined): void {
  const root = webDir !== undefined ? resolve(webDir) : undefined

  app.get('*', async (c) => {
    const index = root !== undefined ? resolve(root, 'index.html') : undefined
    // 每次请求现查:serve 运行期间构建出 web/dist 不用重启
    if (root === undefined || index === undefined || !(await isFile(index))) {
      if (c.req.path === '/') return c.text(NO_WEB_NOTICE)
      throw new ApiError('not_found', '页面不存在(web/dist 未构建)')
    }
    const file = resolveWithin(root, c.req.path)
    if (file !== undefined && (await isFile(file))) {
      return c.body(await readFile(file), 200, {
        'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
        // 入口页每次都要拿最新的;其余文件交给浏览器默认策略
        ...(file === index ? { 'Cache-Control': 'no-cache' } : {}),
      })
    }
    // 未知路径交给前端路由
    return c.body(await readFile(index), 200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
    })
  })
}
