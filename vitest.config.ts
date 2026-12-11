import { defineConfig } from 'vitest/config'

export default defineConfig({
  // 前端测试里的 JSX 走自动运行时(不需要每个文件 import React)
  esbuild: { jsx: 'automatic' },
  test: {
    // 两个项目:服务端跑在 node,前端(web/src)跑在 jsdom
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'web',
          environment: 'jsdom',
          include: ['web/src/**/*.test.{ts,tsx}'],
        },
      },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      // 前端只统计纯逻辑(lib / i18n),组件不计入门槛
      include: ['src/**/*.ts', 'web/src/lib/**/*.ts', 'web/src/i18n/**/*.ts'],
      // index.ts 是组装壳:无业务逻辑,人工验收
      exclude: ['src/index.ts', '**/*.test.ts', '**/*.test.tsx', '**/types.ts'],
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
