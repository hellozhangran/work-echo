// 提炼器契约。一组 RawRecord(同 source+groupId,时间正序)→ 1~5 条 Activity。
// 粒度决策见 ADR 0003。实现可换:RuleRefiner(兜底/测试) <-> LlmRefiner(经 pi-ai)。
import type { Activity, RawRecord, TokenUsage } from '../../core/types.js'

/** 一次提炼的产出:活动 + 本次 LLM 用量(规则提炼无 usage) */
export interface RefineOutput {
  activities: Activity[]
  usage?: TokenUsage
}

export interface Refiner {
  /** 提炼器标识(含模型/版本),写入 Activity.refinedBy */
  readonly id: string
  /** 失败直接抛错,不在提炼器内部降级(由 pipeline 决定退避与兜底) */
  refine(raws: RawRecord[]): Promise<RefineOutput>
}
