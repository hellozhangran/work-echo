// 按配置组装采集器(CLI 的 setup / serve / status 共用)。
import type { SourceSettings } from '../../config/types.js'
import { createClaudeCollector } from './claude.js'
import { createCodexCollector } from './codex.js'
import { type RunGit, createGitCollector } from './git.js'
import type { AnyCollector } from './types.js'

export interface CollectorDeps {
  /** 已采集记录里的项目路径(git 自动发现仓库用) */
  listProjects: () => Promise<string[]>
  /** 采集器的提示输出(git 跳过了哪些路径 / 仓库) */
  log?: ((line: string) => void) | undefined
  /** git 执行器(测试注入) */
  runGit?: RunGit | undefined
}

/**
 * 采集器列表:Claude + Codex(config.json 的 sources 段可以改根目录),
 * `sources.git.enabled` 为 true 时再加 git 提交采集器——关掉就完全不创建,不会执行任何 git 命令。
 * 会话采集器排在前面:pipeline 按顺序先采会话,git 的自动发现才能看到刚采进来的项目路径。
 */
export function createCollectors(sources: SourceSettings, deps: CollectorDeps): AnyCollector[] {
  const collectors: AnyCollector[] = [
    createClaudeCollector(sources.claude),
    createCodexCollector(sources.codex),
  ]
  if (sources.git.enabled) {
    collectors.push(
      createGitCollector({
        settings: sources.git,
        listProjects: deps.listProjects,
        log: deps.log,
        runGit: deps.runGit,
      }),
    )
  }
  return collectors
}
