// 前端构建配置:root 在 web/,产物到 web/dist(由 wecho serve 托管)。
// 开发期把 /api 代理到本机服务,并改写 Host、去掉 Origin,否则会被本机访问守卫 403(见 docs/design/api.md)。
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/** 本机服务端口:默认 4319,serve 用了 --port 时用 WECHO_API_PORT 对上 */
const apiPort = process.env.WECHO_API_PORT ?? '4319'

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // 本机单页应用,一个包即可;React + Markdown 渲染刚过默认的 500 kB 提示线
    chunkSizeWarningLimit: 700,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${apiPort}`,
        // 把 Host 改写成目标地址(守卫只认 127.0.0.1:<端口> / localhost:<端口>)
        changeOrigin: true,
        configure: (proxy) => {
          // 浏览器对写请求会带 Origin: http://127.0.0.1:5173,不在允许列表里;代理后等同本机直接访问,去掉即可
          proxy.on('proxyReq', (proxyReq) => proxyReq.removeHeader('origin'))
        },
      },
    },
  },
})
