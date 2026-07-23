import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts'],
      // index.ts 与 tui/app.ts 是组装/渲染壳:无业务逻辑,人工验收(见 spec 0005)
      exclude: ['src/index.ts', 'src/tui/app.ts', 'src/**/*.test.ts', 'src/**/types.ts'],
      // 呼应全局规则：80% 覆盖率门槛
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 80,
        statements: 80,
      },
    },
  },
})
