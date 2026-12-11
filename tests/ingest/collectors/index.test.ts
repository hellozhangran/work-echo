import { describe, expect, it } from 'vitest'
import { DEFAULT_GIT_SOURCE } from '../../../src/config/index.js'
import { createCollectors } from '../../../src/ingest/collectors/index.js'
import { isQueryCollector } from '../../../src/ingest/collectors/types.js'

describe('createCollectors', () => {
  /** 任何 git 调用都算错:组装阶段不该执行 git */
  const deps = {
    listProjects: async () => [],
    runGit: async () => {
      throw new Error('不该执行 git')
    },
  }

  it('默认:Claude、Codex 两个文件型采集器在前,git(查询型)在后;根目录可由配置改', () => {
    const collectors = createCollectors(
      { claude: '/data/claude', codex: '/data/codex', git: DEFAULT_GIT_SOURCE },
      deps,
    )
    expect(collectors.map((c) => c.source)).toEqual(['claude', 'codex', 'git'])
    expect(collectors.map(isQueryCollector)).toEqual([false, false, true])
    const [claude, codex] = collectors
    expect(claude !== undefined && !isQueryCollector(claude) && claude.root).toBe('/data/claude')
    expect(codex !== undefined && !isQueryCollector(codex) && codex.root).toBe('/data/codex')
  })

  it('sources.git.enabled 为 false:完全不创建 git 采集器', () => {
    const collectors = createCollectors({ git: { ...DEFAULT_GIT_SOURCE, enabled: false } }, deps)
    expect(collectors.map((c) => c.source)).toEqual(['claude', 'codex'])
  })
})
