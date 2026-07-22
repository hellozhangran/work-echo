#!/usr/bin/env node
// 校验提交信息是否符合 Conventional Commits 规范。
// 由 lefthook 的 commit-msg 钩子调用，参数为提交信息文件路径。
import { readFileSync } from 'node:fs'

const TYPES = [
  'feat',
  'fix',
  'refactor',
  'docs',
  'test',
  'chore',
  'perf',
  'ci',
  'build',
  'style',
  'revert',
]

const path = process.argv[2]
if (!path) {
  console.error('verify-commit-msg: 缺少提交信息文件路径')
  process.exit(1)
}

const raw = readFileSync(path, 'utf8')
// 取第一行非注释、非空内容作为标题
const subject =
  raw
    .split('\n')
    .find((line) => line.trim() && !line.startsWith('#'))
    ?.trim() ?? ''

// 放行 merge / revert 自动生成的提交
if (/^(Merge|Revert)\b/.test(subject)) process.exit(0)

const pattern = new RegExp(`^(${TYPES.join('|')})(\\([\\w./-]+\\))?!?: .{1,}`)

if (!pattern.test(subject)) {
  console.error('\n✗ 提交信息不符合 Conventional Commits 规范。')
  console.error(`  当前: ${subject || '(空)'}`)
  console.error('  格式: <type>(<scope>?): <描述>')
  console.error(`  type: ${TYPES.join(', ')}`)
  console.error('  示例: feat(cli): 支持 --help 参数\n')
  process.exit(1)
}

process.exit(0)
