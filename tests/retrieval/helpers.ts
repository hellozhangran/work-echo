// 检索测试公共件:假 Embedder(不依赖 Ollama)与造活动的小函数。
import type { Activity } from '../../src/core/types.js'
import type { EmbedKind, Embedder, EmbedderCheck } from '../../src/retrieval/embedder.js'
import type { Store } from '../../src/store/types.js'

/** 构造活动:一组一条,id 与组 id 对应 */
export function act(groupId: string, overrides: Partial<Activity> = {}): Activity {
  return {
    id: `act:claude:${groupId}:0`,
    rawIds: [`claude:${groupId}:0`],
    source: 'claude',
    timestamp: new Date('2026-07-22T10:00:00'),
    project: '/Users/demo/code/app',
    title: `标题 ${groupId}`,
    summary: `摘要 ${groupId}`,
    detail: `经过 ${groupId}`,
    type: 'coding',
    tags: [],
    refinedBy: 'rule:v2',
    refinedAt: new Date('2026-07-22T11:00:00'),
    ...overrides,
  }
}

/** 写入若干活动,每条自成一组 */
export async function seed(store: Store, activities: Activity[]): Promise<void> {
  for (const a of activities) {
    await store.replaceGroupActivities('claude', a.id.split(':')[2] ?? a.id, 'h', [a])
  }
}

/** 取命中的组 id,便于断言顺序 */
export function groups(hits: { activity: Activity }[]): string[] {
  return hits.map((h) => h.activity.id.split(':')[2] ?? '')
}

export interface FakeEmbedder extends Embedder {
  /** 每次 embed 调用的入参 */
  calls: { texts: string[]; kind: EmbedKind }[]
  /** 设了之后 embed 抛这个错;设回 undefined 恢复 */
  failWith: Error | undefined
  /** check 的返回 */
  checkResult: EmbedderCheck
  checks: number
}

/**
 * 假 Embedder:向量由 vectorOf(文本, 用途) 给出(测试里写手算得出距离的低维向量)。
 * 不做归一化,测试自己给单位向量。
 */
export function fakeEmbedder(
  vectorOf: (text: string, kind: EmbedKind) => number[],
  model = 'fake-embed',
): FakeEmbedder {
  const embedder: FakeEmbedder = {
    model,
    calls: [],
    failWith: undefined,
    checkResult: { ok: true },
    checks: 0,
    async embed(texts, kind) {
      embedder.calls.push({ texts: [...texts], kind })
      if (embedder.failWith !== undefined) throw embedder.failWith
      return texts.map((t) => new Float32Array(vectorOf(t, kind)))
    },
    async check() {
      embedder.checks += 1
      return embedder.checkResult
    },
  }
  return embedder
}
