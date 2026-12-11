// git 提交采集器(spec 0017)。查询型:对每个仓库跑一次 `git log`,把本人的非合并提交采成 RawRecord(一条提交一条)。
// 只读:只执行 rev-parse / config --get / log,不对仓库做任何写入;调 git 一律 execFile + 参数数组,带超时与输出上限。
// 仓库来源 = 配置里列出的 ∪ 从已采集记录的项目路径自动发现的;同一仓库同一本地日期的提交为一组。
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import type { GitSourceSettings } from '../../config/types.js'
import { type CommitFile, type CommitInfo, formatCommitContent } from '../../core/commit.js'
import { makeRawRecord, truncate } from '../../core/normalize.js'
import type { RawRecord } from '../../core/types.js'
import type { QueryCollector, QueryOptions } from './types.js'

/** 单次 git 调用的超时(毫秒) */
const GIT_TIMEOUT_MS = 10_000
/** 单次 git 调用的输出上限(字节);超过即失败,该仓库本次跳过 */
const GIT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024
/** raw 里保留的文件条目上限(一次提交动了上万个文件时不把库撑大;总数另记在 fileCount) */
const MAX_RAW_FILES = 500
/** raw 里提交说明正文的字符上限 */
const MAX_RAW_BODY_CHARS = 16_000
/**
 * 会让 git 不按 cwd 找仓库的环境变量:本进程若是被某个 git 钩子拉起的会带着它们,
 * 不去掉的话「在仓库 A 里跑 git」实际读到的是仓库 B。
 */
const GIT_REPO_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
]

/** 执行一次 git:args 是参数数组(不经 shell),cwd 是工作目录;成功返回 stdout,失败抛错 */
export type RunGit = (args: readonly string[], cwd: string) => Promise<string>

/** 本机没有 git 命令 */
export class GitUnavailableError extends Error {
  constructor() {
    super('未找到 git 命令')
    this.name = 'GitUnavailableError'
  }
}

export interface RunGitOptions {
  /** 超时(毫秒),默认 10 秒 */
  timeoutMs?: number | undefined
  /** 输出上限(字节),默认 32 MiB */
  maxOutputBytes?: number | undefined
  /** 传给 git 的环境变量,默认 process.env(测试用它隔离开发机的全局配置) */
  env?: NodeJS.ProcessEnv | undefined
  /** 可执行文件,默认 git(测试用它模拟没装 git) */
  command?: string | undefined
}

/** execFile 回调里的错误:带退出码 / 信号等字段 */
interface ExecError extends Error {
  code?: string | number | null
  killed?: boolean
}

/**
 * 默认的 git 执行器:execFile + 参数数组(不拼 shell 字符串),带超时与输出上限;
 * GIT_OPTIONAL_LOCKS=0 让只读命令不去刷新索引(不写仓库),并去掉会改变「读哪个仓库」的环境变量。
 */
export function createRunGit(options: RunGitOptions = {}): RunGit {
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS
  const command = options.command ?? 'git'
  return (args, cwd) =>
    new Promise<string>((done, fail) => {
      const inherited = Object.entries(options.env ?? process.env).filter(
        ([key]) => !GIT_REPO_ENV.includes(key),
      )
      const env = {
        ...Object.fromEntries(inherited),
        GIT_OPTIONAL_LOCKS: '0',
        // 不弹凭据提示;报错信息固定为英文,便于识别「不是仓库」
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
      }
      execFile(
        command,
        [...args],
        {
          cwd,
          env,
          timeout: timeoutMs,
          maxBuffer: options.maxOutputBytes ?? GIT_MAX_OUTPUT_BYTES,
          encoding: 'utf8',
          windowsHide: true,
        },
        (error: ExecError | null, stdout: string, stderr: string) => {
          if (error === null) {
            done(stdout)
            return
          }
          // 工作目录不存在时 Node 报的也是 ENOENT,要和「没有 git」分开
          if (error.code === 'ENOENT' && existsSync(cwd)) {
            fail(new GitUnavailableError())
            return
          }
          const reason =
            error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
              ? '输出超过上限'
              : error.killed === true
                ? `超时(${timeoutMs} 毫秒)`
                : stderr.trim().split('\n')[0] || error.message
          fail(new Error(reason))
        },
      )
    })
}

// ───────────────────────── git log 的参数与解析 ─────────────────────────

/**
 * 每条提交的字段:哈希、作者邮箱、作者时间(严格 ISO 8601)、标题、正文,各以 NUL 结尾。
 * 提交说明里可以有除 NUL 以外的任意字符,所以只有 NUL 是可靠的分隔符;配合 -z,文件路径也以 NUL 分隔且不转义。
 */
const LOG_FORMAT = '%H%x00%ae%x00%aI%x00%s%x00%b%x00'

/**
 * `git log` 的参数:
 * - `--exclude=refs/stash --exclude=refs/notes/* --all`:全部分支 / 远端分支 / 标签,但不含 stash 与 notes
 *   (stash 会带出「index on …」这类不是提交的提交);
 * - `--no-merges`:不要合并提交;`--since`:窗口起点(git 按提交者时间筛,调用方再按作者时间筛一遍);
 * - `--author=<邮箱>` 配合 -F -i:按固定字符串、不分大小写匹配「<邮箱>」,多个之间是「或」;
 * - 其余几项是把会影响输出的用户配置关掉(mailmap、签名、颜色、textconv、外部 diff),保证输出可解析。
 */
export function gitLogArgs(since: Date, emails: readonly string[]): string[] {
  return [
    'log',
    '--exclude=refs/stash',
    '--exclude=refs/notes/*',
    '--all',
    '--no-merges',
    `--since=${since.toISOString().replace(/\.\d{3}Z$/, 'Z')}`,
    '--fixed-strings',
    '--regexp-ignore-case',
    ...emails.map((email) => `--author=<${email}>`),
    '--no-use-mailmap',
    '--no-show-signature',
    '--no-color',
    '--no-textconv',
    '--no-ext-diff',
    '--encoding=UTF-8',
    '--numstat',
    '-z',
    `--format=${LOG_FORMAT}`,
  ]
}

const HASH = /^[0-9a-f]{40,64}$/
/** numstat 的一段:增行 \t 删行 \t 路径;二进制文件的行数是 `-`;重命名时路径为空,新旧路径在后面两段 */
const NUMSTAT = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/

/** numstat 的行数:`-`(二进制)→ undefined */
function lineCount(text: string | undefined): number | undefined {
  return text === undefined || text === '-' ? undefined : Number(text)
}

/**
 * 解析 `git log -z --numstat --format=LOG_FORMAT` 的输出(git 2.48 实测的形状):
 *   <哈希>\0<邮箱>\0<时间>\0<标题>\0<正文>\0  \0  [\n<增>\t<删>\t<路径>\0 …]  <下一条的哈希>…
 * 即 5 个字段之后有一个空段,然后是零到多个 numstat 段(第一个前面带一个换行),重命名是「<增>\t<删>\t\0<旧>\0<新>\0」。
 * 逐段读:字段个数固定,numstat 段必含制表符而哈希不含,所以不会把正文里长得像 numstat 的行认错。
 * 形状对不上时抛错(调用方跳过该仓库),不猜。
 */
export function parseGitLog(output: string): CommitInfo[] {
  const tokens = output.split('\0')
  const commits: CommitInfo[] = []
  let i = 0
  while (i < tokens.length) {
    const hash = (tokens[i] ?? '').replace(/^\n+/, '')
    // 提交之间的空段、输出末尾
    if (hash === '') {
      i += 1
      continue
    }
    const [authorEmail, date, subject, body] = tokens.slice(i + 1, i + 5)
    const authoredAt = new Date(date ?? '')
    if (
      !HASH.test(hash) ||
      authorEmail === undefined ||
      subject === undefined ||
      body === undefined ||
      Number.isNaN(authoredAt.getTime())
    ) {
      throw new Error(`git log 的输出不符合预期(第 ${commits.length + 1} 条提交附近)`)
    }
    i += 5
    const files: CommitFile[] = []
    while (i < tokens.length) {
      const token = (tokens[i] ?? '').replace(/^\n+/, '')
      if (token === '') {
        i += 1
        continue
      }
      const match = NUMSTAT.exec(token)
      if (match === null) break
      const added = lineCount(match[1])
      const deleted = lineCount(match[2])
      if (match[3] !== '') {
        files.push({ path: match[3] ?? '', added, deleted })
        i += 1
        continue
      }
      // 重命名:路径为空,后面两段依次是旧路径、新路径(原样,不做任何处理)
      const oldPath = tokens[i + 1]
      const path = tokens[i + 2]
      if (oldPath === undefined || path === undefined) {
        throw new Error(`git log 的输出不符合预期(第 ${commits.length + 1} 条提交的重命名)`)
      }
      files.push({ path, oldPath, added, deleted })
      i += 3
    }
    commits.push({ hash, authorEmail, authoredAt, subject, body: body.trimEnd(), files })
  }
  return commits
}

// ───────────────────────── 映射 ─────────────────────────

/** 仓库标识:仓库根路径的 sha256 前 12 位(路径本身放在 project 与 raw 里) */
export function repoIdOf(root: string): string {
  return createHash('sha256').update(root, 'utf8').digest('hex').slice(0, 12)
}

/** 本地日期 YYYY-MM-DD(按本机时区;分组用) */
function localDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 一条提交 → RawRecord:sourceId = 仓库标识:完整哈希;groupId = 仓库标识:本地日期(同仓库同一天为一组);
 * 时间取作者时间,project 是仓库根路径;raw 只存结构化的说明与文件统计,没有 diff 正文。
 */
export function commitToRecord(root: string, commit: CommitInfo, now = new Date()): RawRecord {
  const repoId = repoIdOf(root)
  return makeRawRecord(
    {
      source: 'git',
      sourceId: `${repoId}:${commit.hash}`,
      groupId: `${repoId}:${localDate(commit.authoredAt)}`,
      timestamp: commit.authoredAt,
      project: root,
      content: formatCommitContent(commit),
      raw: {
        repo: root,
        hash: commit.hash,
        authorEmail: commit.authorEmail,
        authoredAt: commit.authoredAt.toISOString(),
        subject: commit.subject,
        body: truncate(commit.body, MAX_RAW_BODY_CHARS),
        fileCount: commit.files.length,
        files: commit.files.slice(0, MAX_RAW_FILES),
      },
    },
    now,
  )
}

// ───────────────────────── 采集器 ─────────────────────────

export interface GitCollectorOptions {
  /** sources.git 配置段里与采集有关的三项(enabled 由组装方判断:关掉就不创建本采集器) */
  settings: Pick<GitSourceSettings, 'discover' | 'repos' | 'authors'>
  /** 已采集记录里的项目路径(自动发现用);discover 为 false 时不调用 */
  listProjects: () => Promise<string[]>
  /** git 执行器,默认 createRunGit();单测注入假的 */
  runGit?: RunGit | undefined
  /** 提示输出(跳过了哪些路径 / 仓库,各只提示一次) */
  log?: ((line: string) => void) | undefined
  /** 路径是否存在,默认 existsSync */
  pathExists?: ((path: string) => boolean) | undefined
}

/** 一个待采集的仓库:root 是标识与 project(主工作区的根),cwd 是实际跑 git 的目录 */
interface Repo {
  root: string
  cwd: string
}

/** 取错误信息 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 解析成真实路径(软链接、/tmp → /private/tmp 之类);解析不了就原样返回 */
function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * 创建 git 采集器。每次 collect:
 * 1) 定仓库列表:配置的 repos 加(discover 时)已采集记录的项目路径,逐个 `rev-parse` 找到所在仓库并去重
 *    ——子目录归到仓库根,同一仓库的多个工作区(worktree)按公共 .git 目录算一个;
 * 2) 每个仓库取作者邮箱(仓库的 user.email + 配置的 authors),跑一次 `git log`,解析后只留本人、窗口内的提交。
 * 路径不存在 / 不是仓库 / 读不了、取不到邮箱、git log 失败的都跳过并提示(同一条只提示一次),不影响其他仓库;
 * 本机没有 git 时提示一次、什么都不产出。不抛错。
 */
export function createGitCollector(options: GitCollectorOptions): QueryCollector {
  const { settings } = options
  const runGit = options.runGit ?? createRunGit()
  const pathExists = options.pathExists ?? existsSync
  /** 已经提示过的事项(进程内);serve 每个采集周期都会走到这里,不重复刷屏 */
  const warned = new Set<string>()

  /** 同一个 key 只提示一次 */
  const warnOnce = (key: string, line: string): void => {
    if (warned.has(key)) return
    warned.add(key)
    options.log?.(line)
  }

  /**
   * 找出 path 所在的仓库。`rev-parse --show-toplevel --git-common-dir` 两行输出:工作区根、公共 .git 目录
   * (相对路径时相对于 path)。公共目录相同即同一个仓库;公共目录叫 .git 时仓库根取它的上一级(主工作区),
   * 否则(子模块等)取工作区根。失败返回跳过原因。
   */
  const locate = async (
    path: string,
  ): Promise<
    { key: string; repo: Repo } | { skip: 'missing' | 'not-repo' | 'error'; detail: string }
  > => {
    if (!pathExists(path)) return { skip: 'missing', detail: '' }
    let output: string
    try {
      output = await runGit(['rev-parse', '--show-toplevel', '--git-common-dir'], path)
    } catch (error) {
      if (error instanceof GitUnavailableError) throw error
      const detail = messageOf(error)
      return { skip: /not a git repository/i.test(detail) ? 'not-repo' : 'error', detail }
    }
    const [toplevel, commonDir] = output.split('\n').map((line) => line.trim())
    if (toplevel === undefined || toplevel === '' || commonDir === undefined || commonDir === '') {
      return { skip: 'error', detail: 'rev-parse 的输出不符合预期' }
    }
    const key = realPath(resolve(path, commonDir))
    const root = basename(key) === '.git' ? dirname(key) : toplevel
    return { key, repo: { root, cwd: toplevel } }
  }

  /** 定本次要采的仓库:显式配置的在前,自动发现的在后,按公共 .git 目录去重;跳过的路径按原因各汇成一行提示 */
  const listRepos = async (): Promise<Repo[]> => {
    const discovered = settings.discover ? await options.listProjects() : []
    const candidates = [...new Set([...settings.repos, ...discovered])]
    const repos = new Map<string, Repo>()
    const skipped = { missing: [] as string[], 'not-repo': [] as string[] }
    for (const path of candidates) {
      const found = await locate(path)
      if ('repo' in found) {
        if (!repos.has(found.key)) repos.set(found.key, found.repo)
        continue
      }
      if (warned.has(`path:${path}`)) continue
      warned.add(`path:${path}`)
      if (found.skip === 'error')
        options.log?.(`git 采集:跳过读不了的路径 ${path}(${found.detail})`)
      else skipped[found.skip].push(path)
    }
    if (skipped.missing.length > 0) {
      options.log?.(`git 采集:跳过不存在的路径 ${skipped.missing.join('、')}`)
    }
    if (skipped['not-repo'].length > 0) {
      options.log?.(`git 采集:跳过不是 git 仓库的路径 ${skipped['not-repo'].join('、')}`)
    }
    return [...repos.values()]
  }

  /** 作者邮箱:仓库生效的 user.email(没配时 git 以非零码退出,当作没有)加配置的 authors,统一小写并去重 */
  const authorsOf = async (repo: Repo): Promise<string[]> => {
    let own = ''
    try {
      own = (await runGit(['config', '--get', 'user.email'], repo.cwd)).trim().toLowerCase()
    } catch (error) {
      if (error instanceof GitUnavailableError) throw error
    }
    return [...new Set([own, ...settings.authors.map((a) => a.toLowerCase())])].filter(
      (email) => email !== '',
    )
  }

  /** 一次采集:逐仓库产出窗口内本人的提交 */
  async function* collect(opts: QueryOptions): AsyncGenerator<RawRecord> {
    try {
      for (const repo of await listRepos()) {
        const emails = await authorsOf(repo)
        if (emails.length === 0) {
          warnOnce(
            `author:${repo.root}`,
            `git 采集:跳过 ${repo.root}(取不到作者邮箱:仓库没有 user.email,sources.git.authors 也没配)`,
          )
          continue
        }
        let commits: CommitInfo[]
        try {
          commits = parseGitLog(await runGit(gitLogArgs(opts.since, emails), repo.cwd))
        } catch (error) {
          if (error instanceof GitUnavailableError) throw error
          warnOnce(`log:${repo.root}`, `git 采集:跳过 ${repo.root}(${messageOf(error)})`)
          continue
        }
        for (const commit of commits) {
          // --author 是子串匹配、--since 看的是提交者时间:这里按作者邮箱全等、作者时间再筛一遍
          if (!emails.includes(commit.authorEmail.toLowerCase())) continue
          if (commit.authoredAt.getTime() < opts.since.getTime()) continue
          yield commitToRecord(repo.root, commit)
        }
      }
    } catch (error) {
      if (!(error instanceof GitUnavailableError)) throw error
      warnOnce('no-git', 'git 采集:未找到 git 命令,跳过 git 提交采集(装好 git 后重启即可)')
    }
  }

  return { source: 'git', collect }
}
