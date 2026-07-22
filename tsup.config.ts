import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  target: 'node20',
  platform: 'node',
  outDir: 'dist',
  clean: true,
  // CLI 入口需要 shebang 与可执行权限，tsup 会自动处理
  shims: true,
  // 应用而非库，无需 .d.ts；source map 便于排错
  dts: false,
  sourcemap: true,
})
