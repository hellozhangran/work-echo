import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { commitHeadline } from '../../../src/core/commit.js'
import type { RawRecord } from '../../../src/core/types.js'
import {
  GitUnavailableError,
  type RunGit,
  commitToRecord,
  createGitCollector,
  createRunGit,
  gitLogArgs,
  parseGitLog,
  repoIdOf,
} from '../../../src/ingest/collectors/git.js'

const Z = '\0'
const H1 = 'f45648a69bde8f396c732c26d59ba44d93438007'
const H2 = '92d8adef1535bfcc71ad1fa6dec780aaec728f4a'
const H3 = 'febceab4ce32f5b33e6fdc93600a3043ec8105dc'
const H4 = '39593b7f4e7e3419ab1ae347aa5c5376f1d4979c'
const ME = 'demo@example.com'

/**
 * 固定样本:`git log -z --numstat --format=%H%x00%ae%x00%aI%x00%s%x00%b%x00` 在 git 2.48.1 上的真实输出
 * (虚构的演示仓库,逐字节照抄):普通提交、无改动文件的空提交、二进制文件 + 重命名、
 * 多行正文(正文里有制表符和长得像 numstat 的行)+ 带空格的中文路径。
 */
const SAMPLE = [
  `${H1}${Z}${ME}${Z}2026-12-02T09:30:00+08:00${Z}fix: 主干修复${Z}${Z}${Z}\n1\t0\tm.txt${Z}`,
  `${H2}${Z}${ME}${Z}2026-12-02T00:10:00+08:00${Z}chore: 空提交${Z}${Z}${Z}`,
  `${H3}${Z}${ME}${Z}2026-12-01T23:30:00+08:00${Z}refactor: 重命名并加二进制${Z}${Z}${Z}\n-\t-\tlogo.bin${Z}1\t0\t${Z}src/a.ts${Z}src/b.ts${Z}`,
  `${H4}${Z}${ME}${Z}2026-12-01T10:00:00+08:00${Z}feat: 初始化账务服务${Z}第一段正文。\n\n第二段:含制表符\t与特殊字符 | \\ " ' 和 1\t2\tpath 这样像 numstat 的行。\n${Z}${Z}\n1\t0\tdocs/说明 文档.md${Z}2\t0\tsrc/a.ts${Z}`,
].join('')

/** 拼一条提交的输出(与真实输出同形状) */
function entry(hash: string, email: string, at: Date, subject: string, numstat = ''): string {
  const head = `${hash}${Z}${email}${Z}${at.toISOString()}${Z}${subject}${Z}${Z}${Z}`
  return numstat === '' ? head : `${head}\n${numstat}${Z}`
}

describe('parseGitLog', () => {
  it('真实输出样本:字段、文件统计、重命名、二进制、多行正文、非 ASCII 路径', () => {
    const commits = parseGitLog(SAMPLE)
    expect(commits.map((c) => c.hash)).toEqual([H1, H2, H3, H4])
    expect(commits.map((c) => c.subject)).toEqual([
      'fix: 主干修复',
      'chore: 空提交',
      'refactor: 重命名并加二进制',
      'feat: 初始化账务服务',
    ])
    expect(commits.every((c) => c.authorEmail === ME)).toBe(true)
    expect(commits[0]?.authoredAt.toISOString()).toBe('2026-12-02T01:30:00.000Z')
    expect(commits[0]?.files).toEqual([{ path: 'm.txt', added: 1, deleted: 0 }])
    // 空提交:没有文件,正文为空
    expect(commits[1]).toMatchObject({ body: '', files: [] })
    // 二进制文件没有行数;重命名带旧路径
    expect(commits[2]?.files).toEqual([
      { path: 'logo.bin', added: undefined, deleted: undefined },
      { path: 'src/b.ts', oldPath: 'src/a.ts', added: 1, deleted: 0 },
    ])
    // 正文原样保留(含制表符与像 numstat 的行),末尾换行去掉;路径里的空格与中文不转义
    expect(commits[3]?.body).toBe(
      '第一段正文。\n\n第二段:含制表符\t与特殊字符 | \\ " \' 和 1\t2\tpath 这样像 numstat 的行。',
    )
    expect(commits[3]?.files).toEqual([
      { path: 'docs/说明 文档.md', added: 1, deleted: 0 },
      { path: 'src/a.ts', added: 2, deleted: 0 },
    ])
  })

  it('空输出 → 没有提交', () => {
    expect(parseGitLog('')).toEqual([])
  })

  it('正文里有和分隔方式相近的字符(控制字符、单独一行的哈希、制表符开头的行)也不会切错', () => {
    const body = `见 ${H2}\n${H3}\n\t3\t4\tx\n\u001f\u001e 结束`
    const output = `${H1}${Z}${ME}${Z}2026-12-02T09:30:00+08:00${Z}feat: 标题${Z}${body}\n${Z}${Z}\n5\t6\ta.ts${Z}${entry(H4, ME, new Date('2026-12-01T02:00:00Z'), 'fix: 下一条')}`
    const commits = parseGitLog(output)
    expect(commits).toHaveLength(2)
    expect(commits[0]?.body).toBe(body)
    expect(commits[0]?.files).toEqual([{ path: 'a.ts', added: 5, deleted: 6 }])
    expect(commits[1]?.subject).toBe('fix: 下一条')
  })

  it('重命名的新旧路径原样取用:哪怕路径长得像哈希或 numstat', () => {
    const output = `${entry(H1, ME, new Date('2026-12-02T01:30:00Z'), 'refactor: 挪文件')}\n0\t0\t${Z}${H2}${Z}1\t2\tb${Z}${entry(H3, ME, new Date('2026-12-01T01:00:00Z'), 'fix: 后一条')}`
    const commits = parseGitLog(output)
    expect(commits).toHaveLength(2)
    expect(commits[0]?.files).toEqual([{ path: '1\t2\tb', oldPath: H2, added: 0, deleted: 0 }])
    expect(commits[1]?.hash).toBe(H3)
  })

  it('形状对不上:抛错,不猜', () => {
    // 不是哈希开头
    expect(() => parseGitLog(`oops${Z}a${Z}b${Z}c${Z}d${Z}`)).toThrow(/不符合预期/)
    // 字段不够
    expect(() => parseGitLog(`${H1}${Z}${ME}${Z}2026-12-02T09:30:00+08:00`)).toThrow(/不符合预期/)
    // 时间不是时间
    expect(() => parseGitLog(`${H1}${Z}${ME}${Z}昨天${Z}标题${Z}${Z}`)).toThrow(/不符合预期/)
    // 重命名缺路径
    expect(() =>
      parseGitLog(`${H1}${Z}${ME}${Z}2026-12-02T09:30:00+08:00${Z}标题${Z}${Z}${Z}\n1\t0\t${Z}old`),
    ).toThrow(/重命名/)
  })
})

describe('gitLogArgs', () => {
  it('只读的 log:排除 stash / notes、不要合并、窗口、按邮箱固定字符串匹配、关掉会影响输出的配置', () => {
    const args = gitLogArgs(new Date('2026-09-01T08:00:00.123Z'), [ME, 'second@example.com'])
    expect(args[0]).toBe('log')
    // --exclude 必须在 --all 之前才生效
    expect(args.indexOf('--exclude=refs/stash')).toBeLessThan(args.indexOf('--all'))
    expect(args).toContain('--no-merges')
    expect(args).toContain('--since=2026-09-01T08:00:00Z')
    expect(args).toContain('--fixed-strings')
    expect(args).toContain(`--author=<${ME}>`)
    expect(args).toContain('--author=<second@example.com>')
    for (const flag of ['--no-show-signature', '--no-color', '--no-textconv', '--no-ext-diff']) {
      expect(args).toContain(flag)
    }
    expect(args).toContain('--numstat')
    expect(args).toContain('-z')
    // 没有 -p / --patch:不取 diff 正文
    expect(args.some((a) => a === '-p' || a === '--patch')).toBe(false)
  })
})

describe('commitToRecord', () => {
  const root = '/work/ledger-service'
  const [first, , third] = parseGitLog(SAMPLE)

  it('sourceId / groupId / project / 时间 / content / raw', () => {
    if (first === undefined) throw new Error('样本缺提交')
    const now = new Date('2026-12-03T00:00:00Z')
    const record = commitToRecord(root, first, now)
    const repoId = repoIdOf(root)
    expect(repoId).toMatch(/^[0-9a-f]{12}$/)
    expect(record.id).toBe(`git:${repoId}:${H1}`)
    expect(record.source).toBe('git')
    expect(record.sourceId).toBe(`${repoId}:${H1}`)
    expect(record.groupId).toMatch(new RegExp(`^${repoId}:\\d{4}-\\d{2}-\\d{2}$`))
    expect(record.timestamp).toEqual(first.authoredAt)
    expect(record.project).toBe(root)
    expect(record.collectedAt).toEqual(now)
    expect(record.content).toBe(
      'commit f45648a6\nfix: 主干修复\n\n改动文件(共 1 个,+1 −0):\nm.txt +1 −0',
    )
    expect(commitHeadline(record.content)).toEqual({
      shortHash: 'f45648a6',
      subject: 'fix: 主干修复',
    })
    expect(record.raw).toEqual({
      repo: root,
      hash: H1,
      authorEmail: ME,
      authoredAt: '2026-12-02T01:30:00.000Z',
      subject: 'fix: 主干修复',
      body: '',
      fileCount: 1,
      files: [{ path: 'm.txt', added: 1, deleted: 0 }],
    })
    // 同一条提交再映射一次:id 与内容 hash 不变(重复采集靠它去重)
    const again = commitToRecord(root, first)
    expect(again.id).toBe(record.id)
    expect(again.contentHash).toBe(record.contentHash)
  })

  it('不同仓库的同一个哈希是两条记录', () => {
    if (third === undefined) throw new Error('样本缺提交')
    expect(commitToRecord('/work/a', third).id).not.toBe(commitToRecord('/work/b', third).id)
  })

  it('分组按本机的本地日期:跨零点的两条提交分到两天;时间写成别的时区也按本地日期算', () => {
    // 用本地时间的年月日时分构造,测试不依赖运行机器的时区
    const lateNight = new Date(2026, 11, 1, 23, 30)
    const afterMidnight = new Date(2026, 11, 2, 0, 10)
    const [a, b] = parseGitLog(
      entry(H1, ME, lateNight, 'feat: 夜里') + entry(H2, ME, afterMidnight, 'fix: 零点后'),
    )
    if (a === undefined || b === undefined) throw new Error('样本缺提交')
    const repoId = repoIdOf(root)
    expect(commitToRecord(root, a).groupId).toBe(`${repoId}:2026-12-01`)
    expect(commitToRecord(root, b).groupId).toBe(`${repoId}:2026-12-02`)
    // toISOString 是 UTC 写法:同一时刻换了个时区写,日期仍按本地算
    expect(afterMidnight.toISOString().endsWith('Z')).toBe(true)
  })

  it('raw 里的文件条目有上限,总数另记', () => {
    if (first === undefined) throw new Error('样本缺提交')
    const files = Array.from({ length: 620 }, (_, i) => ({ path: `f${i}`, added: 1, deleted: 0 }))
    const raw = commitToRecord(root, { ...first, files }).raw as {
      fileCount: number
      files: unknown[]
    }
    expect(raw.fileCount).toBe(620)
    expect(raw.files).toHaveLength(500)
  })
})

/** 假的 git:按子命令与工作目录应答,并记下每次调用 */
function fakeGit(
  world: {
    /** 路径 → rev-parse 的两行输出(工作区根、公共 .git 目录);没有的路径报「不是仓库」 */
    repos?: Record<string, [string, string]>
    /** 工作区根 → user.email;没有的仓库按未配置处理(非零码退出) */
    emails?: Record<string, string>
    /** 工作区根 → git log 的输出;给 Error 表示失败 */
    logs?: Record<string, string | Error>
    /** rev-parse 时报别的错的路径 */
    broken?: Record<string, string>
  } = {},
) {
  const calls: { args: readonly string[]; cwd: string }[] = []
  const runGit: RunGit = async (args, cwd) => {
    calls.push({ args, cwd })
    if (args[0] === 'rev-parse') {
      const broken = world.broken?.[cwd]
      if (broken !== undefined) throw new Error(broken)
      const found = world.repos?.[cwd]
      if (found === undefined) {
        throw new Error('fatal: not a git repository (or any of the parent directories): .git')
      }
      return `${found[0]}\n${found[1]}\n`
    }
    if (args[0] === 'config') {
      const email = world.emails?.[cwd]
      if (email === undefined) throw new Error('exit 1')
      return `${email}\n`
    }
    const log = world.logs?.[cwd] ?? ''
    if (log instanceof Error) throw log
    return log
  }
  return { runGit, calls, logCalls: () => calls.filter((c) => c.args[0] === 'log') }
}

/** 跑一次采集,收集全部记录 */
async function drain(
  collector: ReturnType<typeof createGitCollector>,
  since = new Date('2026-01-01T00:00:00Z'),
): Promise<RawRecord[]> {
  const records: RawRecord[] = []
  for await (const record of collector.collect({ since })) records.push(record)
  return records
}

describe('createGitCollector(假 git)', () => {
  const A = '/work/ledger-service'
  const B = '/work/notes'
  const exists = () => true

  it('显式仓库:只留本人(仓库邮箱 + 配置邮箱,不分大小写)、窗口内的提交', async () => {
    const since = new Date('2026-12-01T00:00:00Z')
    const log = [
      entry(H1, 'Demo@Example.com', new Date('2026-12-02T01:30:00Z'), 'fix: 本人,大小写不同'),
      entry(H2, 'second@example.com', new Date('2026-12-02T02:00:00Z'), 'feat: 配置里的另一个邮箱'),
      // --author 是子串匹配,可能带出别人的:xdemo@example.com 含 demo@example.com
      entry(H3, 'xdemo@example.com', new Date('2026-12-02T03:00:00Z'), 'feat: 别人的'),
      // --since 看的是提交者时间:变基过的旧提交作者时间在窗口外
      entry(H4, ME, new Date('2026-11-20T03:00:00Z'), 'feat: 窗口外'),
    ].join('')
    const git = fakeGit({ repos: { [A]: [A, '.git'] }, emails: { [A]: ME }, logs: { [A]: log } })
    const lines: string[] = []
    const collector = createGitCollector({
      settings: { discover: false, repos: [A], authors: ['second@example.com'] },
      listProjects: async () => {
        throw new Error('discover 关闭时不该调用')
      },
      runGit: git.runGit,
      pathExists: exists,
      log: (line) => lines.push(line),
    })
    expect(collector.source).toBe('git')
    const records = await drain(collector, since)
    expect(records.map((r) => commitHeadline(r.content).subject)).toEqual([
      'fix: 本人,大小写不同',
      'feat: 配置里的另一个邮箱',
    ])
    expect(records.every((r) => r.project === A && r.source === 'git')).toBe(true)
    // git log 带上了两个邮箱与窗口
    const args = git.logCalls()[0]?.args ?? []
    expect(args).toContain(`--author=<${ME}>`)
    expect(args).toContain('--author=<second@example.com>')
    expect(args).toContain('--since=2026-12-01T00:00:00Z')
    expect(lines).toEqual([])
  })

  it('自动发现:子目录归到仓库根、同一仓库的多个工作区算一个、与显式仓库去重;路径不存在 / 不是仓库 / 读不了的跳过并各提示一次', async () => {
    const git = fakeGit({
      repos: {
        [A]: [A, '.git'],
        [`${A}/src/billing`]: [A, '../../.git'],
        // 另一个工作区:工作区根不同,公共 .git 目录相同
        '/work/ledger-wt': ['/work/ledger-wt', `${A}/.git`],
        [B]: [B, '.git'],
        // 子模块:公共目录不叫 .git,仓库根取工作区根
        '/work/app/vendor/lib': ['/work/app/vendor/lib', '/work/app/.git/modules/lib'],
      },
      emails: { [A]: ME, [B]: ME, '/work/app/vendor/lib': ME },
      logs: {
        [A]: entry(H1, ME, new Date('2026-12-02T01:30:00Z'), 'fix: 账务'),
        [B]: entry(H2, ME, new Date('2026-12-02T02:30:00Z'), 'docs: 笔记'),
      },
      broken: { '/work/locked': 'fatal: detected dubious ownership in repository' },
    })
    const lines: string[] = []
    const collector = createGitCollector({
      settings: { discover: true, repos: [A], authors: [] },
      listProjects: async () => [
        `${A}/src/billing`,
        '/work/ledger-wt',
        B,
        '/work/gone',
        '/work/plain-dir',
        '/work/locked',
        '/work/app/vendor/lib',
        A,
      ],
      runGit: git.runGit,
      pathExists: (path) => path !== '/work/gone',
      log: (line) => lines.push(line),
    })
    const records = await drain(collector)
    // A 只查了一次(显式 + 子目录 + 另一个工作区 + 重复路径),B、子模块各一次
    expect(git.logCalls().map((c) => c.cwd)).toEqual([A, B, '/work/app/vendor/lib'])
    expect(records.map((r) => r.project)).toEqual([A, B])
    expect(lines).toEqual([
      'git 采集:跳过读不了的路径 /work/locked(fatal: detected dubious ownership in repository)',
      'git 采集:跳过不存在的路径 /work/gone',
      'git 采集:跳过不是 git 仓库的路径 /work/plain-dir',
    ])
    // 不存在的路径没有去跑 git
    expect(git.calls.some((c) => c.cwd === '/work/gone')).toBe(false)
    // 再采一次:同样的路径不再提示
    await drain(collector)
    expect(lines).toHaveLength(3)
  })

  it('从别的工作区发现的仓库:标识与 project 用主工作区的根,git 在发现它的那个工作区里跑', async () => {
    const git = fakeGit({
      repos: { '/work/ledger-wt': ['/work/ledger-wt', `${A}/.git`] },
      emails: { '/work/ledger-wt': ME },
      logs: { '/work/ledger-wt': entry(H1, ME, new Date('2026-12-02T01:30:00Z'), 'fix: 账务') },
    })
    const collector = createGitCollector({
      settings: { discover: true, repos: [], authors: [] },
      listProjects: async () => ['/work/ledger-wt'],
      runGit: git.runGit,
      pathExists: exists,
    })
    const records = await drain(collector)
    expect(records.map((r) => r.project)).toEqual([A])
    expect(records[0]?.sourceId).toBe(`${repoIdOf(A)}:${H1}`)
    expect(git.logCalls()[0]?.cwd).toBe('/work/ledger-wt')
  })

  it('discover 关闭:只用显式列出的仓库,不看已采集的项目路径', async () => {
    const git = fakeGit({
      repos: { [A]: [A, '.git'], [B]: [B, '.git'] },
      emails: { [A]: ME, [B]: ME },
      logs: { [A]: entry(H1, ME, new Date('2026-12-02T01:30:00Z'), 'fix: 账务') },
    })
    let asked = 0
    const collector = createGitCollector({
      settings: { discover: false, repos: [A], authors: [] },
      listProjects: async () => {
        asked += 1
        return [B]
      },
      runGit: git.runGit,
      pathExists: exists,
    })
    expect((await drain(collector)).map((r) => r.project)).toEqual([A])
    expect(asked).toBe(0)
    expect(git.calls.some((c) => c.cwd === B)).toBe(false)
  })

  it('取不到作者邮箱(仓库没有 user.email,也没配 authors):跳过该仓库并提示一次;配了 authors 就能采', async () => {
    const world = {
      repos: { [A]: [A, '.git'] as [string, string] },
      logs: { [A]: entry(H1, 'second@example.com', new Date('2026-12-02T01:30:00Z'), 'fix: 账务') },
    }
    const git = fakeGit(world)
    const lines: string[] = []
    const collector = createGitCollector({
      settings: { discover: false, repos: [A], authors: [] },
      listProjects: async () => [],
      runGit: git.runGit,
      pathExists: exists,
      log: (line) => lines.push(line),
    })
    expect(await drain(collector)).toEqual([])
    expect(await drain(collector)).toEqual([])
    expect(git.logCalls()).toHaveLength(0)
    expect(lines).toEqual([
      `git 采集:跳过 ${A}(取不到作者邮箱:仓库没有 user.email,sources.git.authors 也没配)`,
    ])

    const withAuthors = createGitCollector({
      settings: { discover: false, repos: [A], authors: ['Second@Example.com'] },
      listProjects: async () => [],
      runGit: fakeGit(world).runGit,
      pathExists: exists,
    })
    expect(await drain(withAuthors)).toHaveLength(1)
  })

  it('某个仓库 git log 失败或输出解析不了:跳过它并提示一次,其余仓库照常', async () => {
    const git = fakeGit({
      repos: { [A]: [A, '.git'], [B]: [B, '.git'], '/work/odd': ['/work/odd', '.git'] },
      emails: { [A]: ME, [B]: ME, '/work/odd': ME },
      logs: {
        [A]: new Error('超时(10000 毫秒)'),
        '/work/odd': 'not-a-log',
        [B]: entry(H2, ME, new Date('2026-12-02T02:30:00Z'), 'docs: 笔记'),
      },
    })
    const lines: string[] = []
    const collector = createGitCollector({
      settings: { discover: false, repos: [A, '/work/odd', B], authors: [] },
      listProjects: async () => [],
      runGit: git.runGit,
      pathExists: exists,
      log: (line) => lines.push(line),
    })
    expect((await drain(collector)).map((r) => r.project)).toEqual([B])
    expect((await drain(collector)).map((r) => r.project)).toEqual([B])
    expect(lines).toEqual([
      `git 采集:跳过 ${A}(超时(10000 毫秒))`,
      'git 采集:跳过 /work/odd(git log 的输出不符合预期(第 1 条提交附近))',
    ])
  })

  it('rev-parse 的输出不成形:当作读不了', async () => {
    const lines: string[] = []
    const collector = createGitCollector({
      settings: { discover: false, repos: [A], authors: [] },
      listProjects: async () => [],
      runGit: async () => 'only-one-line\n',
      pathExists: exists,
      log: (line) => lines.push(line),
    })
    expect(await drain(collector)).toEqual([])
    expect(lines).toEqual([`git 采集:跳过读不了的路径 ${A}(rev-parse 的输出不符合预期)`])
  })

  it('本机没有 git:提示一次,什么都不产出,也不抛错(在找仓库、取邮箱、取提交任一步发现都一样)', async () => {
    for (const failAt of ['rev-parse', 'config', 'log']) {
      const git = fakeGit({ repos: { [A]: [A, '.git'] }, emails: { [A]: ME } })
      const lines: string[] = []
      const collector = createGitCollector({
        settings: { discover: false, repos: [A], authors: [] },
        listProjects: async () => [],
        runGit: async (args, cwd) => {
          if (args[0] === failAt) throw new GitUnavailableError()
          return git.runGit(args, cwd)
        },
        pathExists: exists,
        log: (line) => lines.push(line),
      })
      expect(await drain(collector), failAt).toEqual([])
      expect(await drain(collector), failAt).toEqual([])
      expect(lines, failAt).toEqual([
        'git 采集:未找到 git 命令,跳过 git 提交采集(装好 git 后重启即可)',
      ])
    }
  })

  it('别的意外错误(如列项目路径失败)照常抛出,交给 pipeline 处理', async () => {
    const collector = createGitCollector({
      settings: { discover: true, repos: [], authors: [] },
      listProjects: async () => {
        throw new Error('库读不了')
      },
      runGit: fakeGit().runGit,
      pathExists: exists,
    })
    await expect(drain(collector)).rejects.toThrow('库读不了')
  })
})

describe('createRunGit', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  /** 临时工作目录 */
  const tempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'wecho-rungit-'))
    dirs.push(dir)
    return dir
  }
  /** 用 node 顶替 git,验证执行器本身的行为(参数数组、环境变量、超时、输出上限) */
  const node = (options: Parameters<typeof createRunGit>[0] = {}) =>
    createRunGit({ ...options, command: process.execPath })

  it('参数按数组原样传入(不经 shell),在给定目录里执行', async () => {
    const dir = tempDir()
    const script = 'process.stdout.write(JSON.stringify([process.argv.slice(1), process.cwd()]))'
    const out = await node()(['-e', script, '--', '$(echo x); `y` && z', "a'b"], dir)
    const [argv, cwd] = JSON.parse(out) as [string[], string]
    expect(argv).toEqual(['$(echo x); `y` && z', "a'b"])
    expect(cwd.endsWith(dir.split('/').pop() ?? dir)).toBe(true)
  })

  it('环境变量:GIT_OPTIONAL_LOCKS=0,去掉会改变「读哪个仓库」的变量,其余原样带上', async () => {
    const script =
      'process.stdout.write(JSON.stringify([process.env.GIT_OPTIONAL_LOCKS, process.env.GIT_DIR, process.env.GIT_WORK_TREE, process.env.GIT_CONFIG_GLOBAL]))'
    const run = node({
      env: {
        ...process.env,
        GIT_DIR: '/elsewhere/.git',
        GIT_WORK_TREE: '/elsewhere',
        GIT_CONFIG_GLOBAL: '/dev/null',
      },
    })
    expect(JSON.parse(await run(['-e', script], tempDir()))).toEqual(['0', null, null, '/dev/null'])
  })

  it('非零码退出:报 stderr 的首行', async () => {
    const script = 'process.stderr.write("fatal: 出错了\\n第二行\\n"); process.exit(3)'
    await expect(node()(['-e', script], tempDir())).rejects.toThrow('fatal: 出错了')
  })

  it('超时与输出超过上限都算失败', async () => {
    const dir = tempDir()
    await expect(
      node({ timeoutMs: 200 })(['-e', 'setTimeout(() => {}, 10000)'], dir),
    ).rejects.toThrow(/超时/)
    await expect(
      node({ maxOutputBytes: 100 })(['-e', 'process.stdout.write("x".repeat(5000))'], dir),
    ).rejects.toThrow('输出超过上限')
  })

  it('没有这个命令 → GitUnavailableError;工作目录不存在是普通错误', async () => {
    const missing = createRunGit({ command: 'wecho-no-such-git-binary' })
    await expect(missing(['--version'], tempDir())).rejects.toBeInstanceOf(GitUnavailableError)
    const gone = join(tempDir(), 'gone')
    const error = await node()(['-e', '0'], gone).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(GitUnavailableError)
  })
})
