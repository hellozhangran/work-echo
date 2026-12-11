// 活动相关只读接口:列表 / 详情 / 原文 / 检索。活动一律用短 id 标识,日期参数是本地 YYYY-MM-DD(含端点)。
import { Type } from '@earendil-works/pi-ai'
import type { Hono } from 'hono'
import type { Activity } from '../../core/types.js'
import {
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  localDayEnd,
  localDayStart,
} from '../../retrieval/index.js'
import type { ServerDeps } from '../app.js'
import { ApiError, ok, okList, parseQuery } from '../http.js'
import { activityDetailView, activityView, rawTurnView } from '../views.js'

/** 活动列表默认条数与上限 */
const DEFAULT_LIST_LIMIT = 50
const MAX_LIST_LIMIT = 200

const DATE = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })
const PROJECT = Type.String({ minLength: 1 })

const listQuery = Type.Object({
  from: Type.Optional(DATE),
  to: Type.Optional(DATE),
  project: Type.Optional(PROJECT),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LIST_LIMIT })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
})

const searchQuery = Type.Object({
  q: Type.String({ minLength: 1 }),
  from: Type.Optional(DATE),
  to: Type.Optional(DATE),
  project: Type.Optional(PROJECT),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_SEARCH_LIMIT })),
})

const rawQuery = Type.Object({
  turn: Type.Optional(Type.Integer({ minimum: 1 })),
})

/** 本地日期范围 → 毫秒区间 [from 当天 0 点, to 次日 0 点);日期不存在(如 13 月)抛 bad_request */
function dayRange(
  from: string | undefined,
  to: string | undefined,
): { fromMs: number | undefined; toMs: number | undefined } {
  try {
    return {
      fromMs: from !== undefined ? localDayStart(from, ' from 日期') : undefined,
      toMs: to !== undefined ? localDayEnd(to, ' to 日期') : undefined,
    }
  } catch (error: unknown) {
    throw new ApiError('bad_request', error instanceof Error ? error.message : String(error))
  }
}

/** 注册活动列表 / 详情 / 原文 / 检索 */
export function registerActivityRoutes(app: Hono, deps: ServerDeps): void {
  const { store } = deps

  /** 按短 id 取活动,不存在抛 not_found */
  const mustGet = async (shortId: string): Promise<Activity> => {
    const activity = await store.getActivityByShortId(shortId)
    if (activity === undefined) throw new ApiError('not_found', `活动不存在: ${shortId}`)
    return activity
  }

  // 时间倒序列表(不含 detail)
  app.get('/api/activities', async (c) => {
    const q = parseQuery(c, listQuery)
    const limit = q.limit ?? DEFAULT_LIST_LIMIT
    const offset = q.offset ?? 0
    const { activities, total } = await store.queryActivities({
      ...dayRange(q.from, q.to),
      project: q.project,
      limit,
      offset,
      order: 'desc',
    })
    return okList(c, activities.map(activityView), { total, limit, offset })
  })

  // 详情:含 detail 与轮次清单
  app.get('/api/activities/:shortId', async (c) => {
    const activity = await mustGet(c.req.param('shortId'))
    return ok(c, activityDetailView(activity, await store.getRawsByIds(activity.rawIds)))
  })

  // 原文:不给 turn 返回全部轮次,给 turn(从 1 起)只返回那一轮
  app.get('/api/activities/:shortId/raw', async (c) => {
    const { turn } = parseQuery(c, rawQuery)
    const activity = await mustGet(c.req.param('shortId'))
    const raws = await store.getRawsByIds(activity.rawIds)
    const all = raws.map((r, i) => rawTurnView(r, i + 1))
    if (turn === undefined) {
      return ok(c, { shortId: activity.shortId, turnCount: raws.length, turns: all })
    }
    const one = all[turn - 1]
    if (one === undefined) {
      throw new ApiError('not_found', `该活动只有 ${raws.length} 轮,没有第 ${turn} 轮`)
    }
    return ok(c, { shortId: activity.shortId, turnCount: raws.length, turns: [one] })
  })

  // 检索:按相关度排序;meta.retriever 标明检索方式(两种方式的 score 量纲不同,页面据此决定要不要显示)
  app.get('/api/search', async (c) => {
    const q = parseQuery(c, searchQuery)
    // 先在这里校验日期,不合法返回 400 而不是让检索层的报错变成 500
    dayRange(q.from, q.to)
    const limit = q.limit ?? DEFAULT_SEARCH_LIMIT
    const hits = await deps.retriever.search({
      query: q.q,
      from: q.from,
      to: q.to,
      project: q.project,
      limit,
    })
    return okList(
      c,
      hits.map((h) => ({ ...activityView(h.activity), score: h.score })),
      { total: hits.length, limit, offset: 0, retriever: deps.retriever.mode },
    )
  })
}
