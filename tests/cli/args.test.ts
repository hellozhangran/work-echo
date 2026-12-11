import { describe, expect, it } from 'vitest'
import { parseCliArgs } from '../../src/cli/args.js'

describe('parseCliArgs', () => {
  it('空参数时无命令', () => {
    const r = parseCliArgs([])
    expect(r.command).toBeUndefined()
    expect(r.help).toBe(false)
  })

  it('识别 -h/--help 与 -v/--version', () => {
    expect(parseCliArgs(['--help']).help).toBe(true)
    expect(parseCliArgs(['-h']).help).toBe(true)
    expect(parseCliArgs(['--version']).version).toBe(true)
    expect(parseCliArgs(['-v']).version).toBe(true)
  })

  it('子命令 + 位置参数 + 选项', () => {
    const r = parseCliArgs(['search', 'sqlite', '--limit', '10'])
    expect(r.command).toBe('search')
    expect(r.positionals).toEqual(['sqlite'])
    expect(r.limit).toBe(10)
  })

  it('list 的过滤选项', () => {
    const r = parseCliArgs(['list', '--date', '2026-07-22', '--project', '/p/demo'])
    expect(r.date).toBe('2026-07-22')
    expect(r.project).toBe('/p/demo')
  })

  it('search 的 --from / --to / --project', () => {
    const r = parseCliArgs(['search', 'R2', '计费', '--from', '2026-07-01', '--to', '2026-07-22'])
    expect(r).toMatchObject({ positionals: ['R2', '计费'], from: '2026-07-01', to: '2026-07-22' })
    expect(parseCliArgs(['search', 'x'])).toMatchObject({ from: undefined, to: undefined })
  })

  it('ask / runs 的 --session / --resume / --json', () => {
    expect(parseCliArgs(['ask', '上周', '做了啥', '--session', 's1', '--json'])).toMatchObject({
      command: 'ask',
      positionals: ['上周', '做了啥'],
      session: 's1',
      json: true,
      resume: undefined,
    })
    expect(parseCliArgs(['ask', '--resume', 'r1'])).toMatchObject({ resume: 'r1', json: false })
  })

  it('memory / approve / reject:子命令在位置参数里,--content / --reason', () => {
    expect(parseCliArgs(['memory', 'add', '周报按项目分组'])).toMatchObject({
      command: 'memory',
      positionals: ['add', '周报按项目分组'],
    })
    expect(parseCliArgs(['approve', 'r1', '--content', '改过的内容'])).toMatchObject({
      command: 'approve',
      positionals: ['r1'],
      content: '改过的内容',
      reason: undefined,
    })
    expect(parseCliArgs(['reject', 'r1', '--reason', '只是这一次'])).toMatchObject({
      command: 'reject',
      positionals: ['r1'],
      content: undefined,
      reason: '只是这一次',
    })
  })

  it('setup / serve 的 --rule 与 --model', () => {
    const r = parseCliArgs(['serve', '--rule', '--model', 'claude-sonnet-5'])
    expect(r.rule).toBe(true)
    expect(r.model).toBe('claude-sonnet-5')
  })

  it('setup 的 --days / --refine-days / --yes', () => {
    const r = parseCliArgs(['setup', '--days', '3', '--refine-days', '0', '-y'])
    expect(r).toMatchObject({ command: 'setup', days: 3, refineDays: 0, yes: true })
    expect(parseCliArgs(['setup'])).toMatchObject({
      days: undefined,
      refineDays: undefined,
      yes: false,
    })
    expect(() => parseCliArgs(['setup', '--days', '0'])).toThrow('--days')
    expect(() => parseCliArgs(['setup', '--refine-days', '-1'])).toThrow('--refine-days')
  })

  it('--limit 非正整数报错', () => {
    expect(() => parseCliArgs(['list', '--limit', 'abc'])).toThrow('--limit')
    expect(() => parseCliArgs(['list', '--limit', '0'])).toThrow('--limit')
  })

  it('未知选项容错忽略', () => {
    expect(parseCliArgs(['list', '--unknown', 'x']).command).toBe('list')
  })

  it('serve 的 --port / --no-http', () => {
    expect(parseCliArgs(['serve'])).toMatchObject({ port: undefined, noHttp: false })
    expect(parseCliArgs(['serve', '--port', '43190', '--no-http'])).toMatchObject({
      command: 'serve',
      port: 43190,
      noHttp: true,
    })
    expect(() => parseCliArgs(['serve', '--port', '0'])).toThrow('--port')
    expect(() => parseCliArgs(['serve', '--port', 'abc'])).toThrow('--port')
  })
  it('eval 的 --dataset / --retrieval-only / --max-cost / --concurrency / --verbose', () => {
    const r = parseCliArgs([
      'eval',
      '--dataset',
      './golden.jsonl',
      '--retrieval-only',
      '--limit',
      '5',
      '--max-cost',
      '0.5',
      '--concurrency',
      '3',
      '--verbose',
      '--model',
      'deepseek',
    ])
    expect(r).toMatchObject({
      command: 'eval',
      dataset: './golden.jsonl',
      retrievalOnly: true,
      limit: 5,
      maxCost: 0.5,
      concurrency: 3,
      verbose: true,
      model: 'deepseek',
    })
    expect(parseCliArgs(['eval'])).toMatchObject({
      dataset: undefined,
      retrievalOnly: false,
      maxCost: undefined,
      concurrency: undefined,
      verbose: false,
    })
  })

  it('eval 的 --judge / --judge-model', () => {
    expect(parseCliArgs(['eval', '--judge', '--judge-model', 'deepseek/x'])).toMatchObject({
      command: 'eval',
      judge: true,
      judgeModel: 'deepseek/x',
    })
    expect(parseCliArgs(['eval', 'judge-check', '--judge-model', 'deepseek'])).toMatchObject({
      command: 'eval',
      positionals: ['judge-check'],
      judge: false,
      judgeModel: 'deepseek',
    })
    expect(parseCliArgs(['eval'])).toMatchObject({ judge: false, judgeModel: undefined })
  })

  it('eval compare 的位置参数与 --fail-on-regression', () => {
    expect(
      parseCliArgs(['eval', 'compare', 'previous', 'latest', '--fail-on-regression']),
    ).toMatchObject({
      command: 'eval',
      positionals: ['compare', 'previous', 'latest'],
      failOnRegression: true,
    })
    expect(parseCliArgs(['eval', 'compare', 'a.json', 'b.json']).failOnRegression).toBe(false)
  })

  it('--max-cost 必须是大于 0 的数,--concurrency 必须是 ≥ 1 的整数', () => {
    expect(() => parseCliArgs(['eval', '--max-cost', '0'])).toThrow(/--max-cost 必须是大于 0 的数/)
    expect(() => parseCliArgs(['eval', '--max-cost', 'abc'])).toThrow(/--max-cost/)
    expect(() => parseCliArgs(['eval', '--max-cost', ''])).toThrow(/--max-cost/)
    expect(() => parseCliArgs(['eval', '--concurrency', '0'])).toThrow(/--concurrency/)
  })

  it('eval 的 --retriever:只认 keyword / hybrid', () => {
    expect(parseCliArgs(['eval', '--retriever', 'hybrid']).retriever).toBe('hybrid')
    expect(parseCliArgs(['eval', '--retriever', 'keyword']).retriever).toBe('keyword')
    expect(parseCliArgs(['eval']).retriever).toBeUndefined()
    expect(() => parseCliArgs(['eval', '--retriever', 'vector'])).toThrow(
      /--retriever 必须是 keyword 或 hybrid,拿到: vector/,
    )
  })

  it('demo init 的 --dir', () => {
    expect(parseCliArgs(['demo', 'init', '--dir', '/tmp/demo'])).toMatchObject({
      command: 'demo',
      positionals: ['init'],
      dir: '/tmp/demo',
    })
    expect(parseCliArgs(['demo', 'init']).dir).toBeUndefined()
  })

  it('index 的 --rebuild', () => {
    expect(parseCliArgs(['index', '--rebuild'])).toMatchObject({ command: 'index', rebuild: true })
    expect(parseCliArgs(['index']).rebuild).toBe(false)
  })

  it('mcp:没有自己的参数', () => {
    expect(parseCliArgs(['mcp'])).toMatchObject({ command: 'mcp', positionals: [], help: false })
  })
})
