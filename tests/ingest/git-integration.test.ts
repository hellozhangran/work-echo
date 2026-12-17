// git 提交采集的集成测试(spec 0017):在临时目录里真的 `git init` 一个仓库、提交若干次,
// 跑真实的 git → 采集器 → pipeline → 规则提炼,再追加提交验证增量与重提炼。
// 全程隔离开发机的 git 配置(全局 / 系统配置、签名、钩子模板都不读),提交时间用环境变量固定。
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_INGEST } from '../../src/config/index.js'
import { commitHeadline } from '../../src/core/commit.js'
import { makeRawRecord } from '../../src/core/normalize.js'
import { createGitCollector, createRunGit, repoIdOf } from '../../src/ingest/collectors/git.js'
import { type PipelineDeps, collect, refineTick, setup } from '../../src/ingest/pipeline.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import type { Store } from '../../src/store/types.js'

/** 与开发机隔离的 git 环境:不读全局 / 系统配置(提交签名、钩子路径、模板等都在那里),不继承指向别的仓库的变量 */
const GIT_ENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: '/nonexistent-home',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
}

/** 本机有没有 git;没有就跳过整组(采集器在这种机器上的行为由单测覆盖) */
const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { env: GIT_ENV, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const ME = 'demo@example.com'
/** 固定的「现在」:本地时间 2026-12-03 12:00(提交都在此前两天内) */
const NOW = new Date(2026, 11, 3, 12, 0)
const MIN = 60 * 1000

/** 在 cwd 里跑一条 git(测试建仓库用;被测的采集器走自己的 runGit) */
function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync('git', args, { cwd, env: { ...GIT_ENV, ...env }, encoding: 'utf8' })
}

/** 提交暂存区;作者时间与提交时间都固定为 at,可换作者 */
function commit(
  cwd: string,
  at: Date,
  message: string,
  opts: { email?: string; args?: string[] } = {},
): string {
  const env: NodeJS.ProcessEnv = {
    GIT_AUTHOR_DATE: at.toISOString(),
    GIT_COMMITTER_DATE: at.toISOString(),
    // 换作者时提交者也用环境变量给上:全局配置已隔离,没配 user.email 的仓库里 git 只能靠系统用户名推身份,
    // CI 的机器推不出来会直接拒绝提交。只走环境变量,不写仓库配置,「仓库没有 user.email」这个前提不变
    ...(opts.email !== undefined
      ? {
          GIT_AUTHOR_EMAIL: opts.email,
          GIT_AUTHOR_NAME: 'Other Dev',
          GIT_COMMITTER_EMAIL: opts.email,
          GIT_COMMITTER_NAME: 'Other Dev',
        }
      : {}),
  }
  git(cwd, ['commit', '-q', '-m', message, ...(opts.args ?? [])], env)
  return git(cwd, ['rev-parse', 'HEAD']).trim()
}

/** 写文件并加入暂存区 */
function write(cwd: string, file: string, content: string): void {
  writeFileSync(join(cwd, file), content)
  git(cwd, ['add', file])
}

describe.skipIf(!hasGit)('git 提交采集(临时仓库集成)', () => {
  let tmp: string
  /** 仓库根(真实路径) */
  let repo: string
  let store: Store
  let now: Date
  let lines: string[]
  /** 各提交的完整哈希 */
  let hashes: { init: string; rename: string; midnight: string; other: string; fix: string }

  const day1 = (h: number, m: number) => new Date(2026, 11, 1, h, m)
  const day2 = (h: number, m: number) => new Date(2026, 11, 2, h, m)
  const group = (day: string) => `${repoIdOf(repo)}:${day}`

  /** 建仓库:两天内本人 4 条提交(含重命名、二进制文件、带正文的说明),另有一条别人的提交和一条合并提交 */
  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'wecho-git-it-')))
    repo = join(tmp, 'ledger-service')
    mkdirSync(join(repo, 'src'), { recursive: true })
    git(repo, ['init', '-q', '-b', 'main', '.'])
    // 仓库级配置,不碰全局
    git(repo, ['config', 'user.email', ME])
    git(repo, ['config', 'user.name', 'Demo Dev'])

    write(repo, 'src/ledger.ts', 'export const SECRET_LINE_IN_DIFF = 1\nexport const b = 2\n')
    write(repo, 'README.md', '# 账务服务\n')
    const init = commit(
      repo,
      day1(10, 0),
      'feat: 初始化账务服务\n\n先搭骨架。\n含制表符\t与 1\t2\tpath 这样像统计行的内容。',
    )
    git(repo, ['mv', 'src/ledger.ts', 'src/journal.ts'])
    writeFileSync(join(repo, 'logo.bin'), Buffer.from([0, 1, 2, 3, 0, 255]))
    git(repo, ['add', 'logo.bin'])
    const rename = commit(repo, day1(23, 30), 'refactor: ledger 改名为 journal')
    write(repo, '说明 文档.md', '零点后的提交\n')
    const midnight = commit(repo, day2(0, 10), 'docs: 补说明文档')

    git(repo, ['checkout', '-q', '-b', 'feat'])
    write(repo, 'src/other.ts', 'export const other = 1\n')
    const other = commit(repo, day2(9, 0), 'feat: 同事的提交', { email: 'other@example.com' })
    git(repo, ['checkout', '-q', 'main'])
    write(repo, 'src/fix.ts', 'export const fixed = true\n')
    const fix = commit(repo, day2(9, 30), 'fix: 修对账金额的舍入')
    git(repo, ['merge', '-q', '--no-ff', 'feat', '-m', "Merge branch 'feat'"], {
      GIT_AUTHOR_DATE: day2(10, 0).toISOString(),
      GIT_COMMITTER_DATE: day2(10, 0).toISOString(),
    })
    hashes = { init, rename, midnight, other, fix }

    store = createSqliteStore(':memory:')
    now = NOW
    lines = []
  })

  afterEach(async () => {
    await store.close()
    rmSync(tmp, { recursive: true, force: true })
  })

  /** 被测的采集器:真实的 git 执行器,只是换成隔离的环境变量 */
  function collector(settings: { discover: boolean; repos: string[]; authors?: string[] }) {
    return createGitCollector({
      settings: { authors: [], ...settings },
      listProjects: () => store.listRawProjects('git'),
      runGit: createRunGit({ env: GIT_ENV }),
      log: (line) => lines.push(line),
    })
  }

  /** 只有 git 采集器、只用规则提炼的管道 */
  function deps(settings: {
    discover: boolean
    repos: string[]
    authors?: string[]
  }): PipelineDeps {
    return {
      store,
      collectors: [collector(settings)],
      settings: DEFAULT_INGEST,
      now: () => now,
    }
  }

  it('采集 → 规则提炼:只有本人的非合并提交,同仓库同一天一组;重复采集不产生重复记录', async () => {
    const d = deps({ discover: false, repos: [repo] })
    const result = await setup(d, { days: 90, refineDays: 7, confirm: async () => false })
    expect(result.collect.query).toEqual({ records: 4, inserted: 4, updated: 0 })
    expect(lines).toEqual([])

    // raw:4 条(没有别人的那条,也没有合并提交),跨零点的分到两天
    const first = await store.getGroupRaws('git', group('2026-12-01'))
    const second = await store.getGroupRaws('git', group('2026-12-02'))
    expect(first.map((r) => r.sourceId)).toEqual([
      `${repoIdOf(repo)}:${hashes.init}`,
      `${repoIdOf(repo)}:${hashes.rename}`,
    ])
    expect(second.map((r) => r.sourceId)).toEqual([
      `${repoIdOf(repo)}:${hashes.midnight}`,
      `${repoIdOf(repo)}:${hashes.fix}`,
    ])
    expect((await store.listGroupStates()).map((g) => g.source)).toEqual(['git', 'git'])
    expect([...first, ...second].every((r) => r.project === repo)).toBe(true)
    expect(first[0]?.timestamp).toEqual(day1(10, 0))

    // 内容:说明全文 + 文件统计(重命名、二进制、带空格的中文路径),没有 diff 正文
    expect(first[0]?.content).toBe(
      [
        `commit ${hashes.init.slice(0, 8)}`,
        'feat: 初始化账务服务',
        '',
        '先搭骨架。',
        '含制表符\t与 1\t2\tpath 这样像统计行的内容。',
        '',
        '改动文件(共 2 个,+3 −0):',
        'README.md +1 −0',
        'src/ledger.ts +2 −0',
      ].join('\n'),
    )
    expect(first[1]?.content).toContain('logo.bin (二进制)')
    expect(first[1]?.content).toContain('src/ledger.ts → src/journal.ts +0 −0')
    expect(second[0]?.content).toContain('说明 文档.md +1 −0')
    for (const r of [...first, ...second]) {
      expect(r.content).not.toContain('SECRET_LINE_IN_DIFF')
      expect(JSON.stringify(r.raw)).not.toContain('SECRET_LINE_IN_DIFF')
    }

    // 活动:每天一条规则活动,来源是 git,detail 列出各提交的短哈希与说明
    const activities = await store.listActivities({})
    expect(activities.map((a) => [a.source, a.title, a.rawIds.length])).toEqual([
      ['git', 'ledger-service:2 个提交', 2],
      ['git', 'ledger-service:2 个提交', 2],
    ])
    const dayTwo = activities[0]
    expect(dayTwo?.summary).toBe('2 个提交:docs: 补说明文档;fix: 修对账金额的舍入')
    expect(dayTwo?.detail).toBe(
      `- ${hashes.midnight.slice(0, 8)} docs: 补说明文档\n- ${hashes.fix.slice(0, 8)} fix: 修对账金额的舍入`,
    )
    expect(dayTwo?.project).toBe(repo)

    // 再采一次:没有新增,也不重新提炼
    const refinedAt = activities.map((a) => a.refinedAt.getTime())
    expect((await collect(d)).query).toEqual({ records: 4, inserted: 0, updated: 0 })
    await refineTick(d)
    expect((await store.listActivities({})).map((a) => a.refinedAt.getTime())).toEqual(refinedAt)
  })

  it('增量:当天追加提交后该组重新提炼,别的天不动;改写提交(amend)后旧哈希的记录保留;stash 不会被当成提交', async () => {
    const d = deps({ discover: false, repos: [repo] })
    await setup(d, { days: 90, refineDays: 7, confirm: async () => false })
    const before = await store.listActivities({})
    const dayOneRefinedAt = before[1]?.refinedAt.getTime()

    // 12-02 下午又提交了一次;采集时它刚发生 5 分钟:未静置,先不提炼
    write(repo, 'src/report.ts', 'export const report = 1\n')
    const added = commit(repo, day2(15, 0), 'feat: 加日结报表')
    now = new Date(day2(15, 5))
    expect((await collect(d)).query).toEqual({ records: 5, inserted: 1, updated: 0 })
    await refineTick(d)
    expect((await store.listActivities({}))[0]?.rawIds).toHaveLength(2)

    // 静置满(默认 30 分钟)后重新提炼:12-02 的活动覆盖 3 条提交,12-01 的没动
    now = new Date(day2(15, 0).getTime() + 31 * MIN)
    await refineTick(d)
    const after = await store.listActivities({})
    expect(after.map((a) => a.title)).toEqual([
      'ledger-service:3 个提交',
      'ledger-service:2 个提交',
    ])
    expect(after[0]?.detail).toContain(`- ${added.slice(0, 8)} feat: 加日结报表`)
    expect(after[1]?.refinedAt.getTime()).toBe(dayOneRefinedAt)

    // 改写最后一条提交:哈希变了,旧哈希的记录保留,不报错
    const amended = commit(repo, day2(15, 0), 'feat: 加日结报表(补充说明)', { args: ['--amend'] })
    expect(amended).not.toBe(added)
    expect((await collect(d)).query).toEqual({ records: 5, inserted: 1, updated: 0 })
    const subjects = (await store.getGroupRaws('git', group('2026-12-02'))).map(
      (r) => commitHeadline(r.content).subject,
    )
    expect(subjects).toEqual([
      'docs: 补说明文档',
      'fix: 修对账金额的舍入',
      'feat: 加日结报表',
      'feat: 加日结报表(补充说明)',
    ])

    // stash 会在 refs/stash 下产生「index on …」这样的非合并提交,不该被采进来
    write(repo, 'src/wip.ts', 'export const wip = 1\n')
    git(repo, ['stash', '-q'], {
      GIT_AUTHOR_DATE: day2(16, 0).toISOString(),
      GIT_COMMITTER_DATE: day2(16, 0).toISOString(),
    })
    expect((await collect(d)).query).toEqual({ records: 5, inserted: 0, updated: 0 })
    expect(lines).toEqual([])
  })

  it('自动发现:从会话记录的项目路径(仓库子目录、另一个工作区)找到同一个仓库,只采一份;不存在 / 不是仓库的路径跳过并提示', async () => {
    // 另一个工作区(worktree):路径不同,仓库是同一个
    const worktree = join(tmp, 'ledger-wt')
    git(repo, ['worktree', 'add', '-q', worktree, 'feat'])
    const plain = join(tmp, 'plain-dir')
    mkdirSync(plain)
    const gone = join(tmp, 'gone')
    const sessionAt = day2(11, 0)
    const cwds = [join(repo, 'src'), worktree, plain, gone]
    for (const [i, cwd] of cwds.entries()) {
      await store.saveRaw(
        makeRawRecord({
          source: 'claude',
          sourceId: `s${i}:0`,
          groupId: `s${i}`,
          timestamp: sessionAt,
          project: cwd,
          content: '用户: 看一下对账任务',
          raw: {},
        }),
      )
    }

    const d = deps({ discover: true, repos: [] })
    expect((await collect(d)).query).toEqual({ records: 4, inserted: 4, updated: 0 })
    const raws = [
      ...(await store.getGroupRaws('git', group('2026-12-01'))),
      ...(await store.getGroupRaws('git', group('2026-12-02'))),
    ]
    // 标识与 project 都是主工作区的根,没有因为工作区路径不同而采成两份
    expect(raws).toHaveLength(4)
    expect(raws.every((r) => r.project === repo)).toBe(true)
    expect(lines).toEqual([
      `git 采集:跳过不存在的路径 ${gone}`,
      `git 采集:跳过不是 git 仓库的路径 ${plain}`,
    ])
    // 再采一次:不重复提示;git 自己的记录不参与发现
    await collect(d)
    expect(lines).toHaveLength(2)
    expect(await store.listRawProjects('git')).toEqual(cwds.slice().sort())

    // discover 关闭且没有显式仓库:什么都不采
    const off = createSqliteStore(':memory:')
    try {
      const none = createGitCollector({
        settings: { discover: false, repos: [], authors: [] },
        listProjects: async () => cwds,
        runGit: createRunGit({ env: GIT_ENV }),
      })
      const result = await collect({ store: off, collectors: [none], settings: DEFAULT_INGEST })
      expect(result.query.records).toBe(0)
    } finally {
      await off.close()
    }
  })

  it('作者:配置里追加的邮箱也算本人;仓库没有 user.email 又没配 authors 时跳过并提示;窗口外的提交不采', async () => {
    // 追加同事的邮箱:5 条(仍不含合并提交)
    const both = deps({ discover: false, repos: [repo], authors: ['other@example.com'] })
    expect((await collect(both)).query.records).toBe(5)

    // 没有 user.email 的仓库(全局配置已隔离,取不到)
    const bare = join(tmp, 'no-email')
    mkdirSync(bare)
    git(bare, ['init', '-q', '-b', 'main', '.'])
    write(bare, 'a.txt', 'a\n')
    commit(bare, day2(8, 0), 'chore: 没配邮箱的仓库', { email: ME })
    const skipped = deps({ discover: false, repos: [bare] })
    expect((await collect(skipped)).query.records).toBe(0)
    expect(lines).toEqual([
      `git 采集:跳过 ${bare}(取不到作者邮箱:仓库没有 user.email,sources.git.authors 也没配)`,
    ])
    // 配了 authors 就能采
    const fixed = deps({ discover: false, repos: [bare], authors: [ME] })
    expect((await collect(fixed)).query.records).toBe(1)

    // 窗口只有 1 天(从 12-02 12:00 起):12-01 的和 12-02 上午的都在窗口外
    const fresh = createSqliteStore(':memory:')
    try {
      const narrow = await collect(
        { ...deps({ discover: false, repos: [repo] }), store: fresh },
        { since: new Date(NOW.getTime() - 24 * 60 * MIN) },
      )
      expect(narrow.query.records).toBe(0)
      const wide = await collect(
        { ...deps({ discover: false, repos: [repo] }), store: fresh },
        { since: day2(9, 15) },
      )
      expect(wide.query.records).toBe(1)
    } finally {
      await fresh.close()
    }
  })
})
