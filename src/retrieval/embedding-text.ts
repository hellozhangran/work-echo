// 活动的向量文本(spec 0014):把一条活动拼成一段文本交给 Embedder,并对这段文本取 hash。
// 纯函数,只依赖 core;存储层用 hash 判断「活动内容变了,旧向量作废」,索引器用文本生成向量,两边必须同一口径。
import { hashContent } from '../core/normalize.js'
import type { Activity } from '../core/types.js'

/** 详情只取前这么多字:够表达做了什么,又不让长详情把标题与概要的权重稀释掉 */
export const EMBEDDING_DETAIL_CHARS = 1500

/** 拼向量文本用到的活动字段 */
export type EmbeddingSource = Pick<Activity, 'title' | 'summary' | 'tags' | 'project' | 'detail'>

/** 项目名:路径的最后一段(与界面上显示的一致),没有项目返回空串 */
function projectName(project: string | undefined): string {
  if (project === undefined) return ''
  return project.split('/').filter(Boolean).pop() ?? project
}

/** 活动的向量文本:标题 / 概要 / 标签(空格分隔)/ 项目名 / 详情(截前 1500 字),每项一行 */
export function embeddingText(a: EmbeddingSource): string {
  return [
    a.title,
    a.summary,
    a.tags.join(' '),
    projectName(a.project),
    a.detail.slice(0, EMBEDDING_DETAIL_CHARS),
  ].join('\n')
}

/** 向量文本的 sha256:存进向量表,活动重提炼后内容变了就对不上 */
export function embeddingTextHash(a: EmbeddingSource): string {
  return hashContent(embeddingText(a))
}
