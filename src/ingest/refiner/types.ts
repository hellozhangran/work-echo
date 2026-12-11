// 提炼器契约。一组 RawRecord(同 source+groupId,时间正序)→ 1~5 条 Activity。
// 粒度决策见 ADR 0003。实现可换:RuleRefiner(兜底/测试) <-> LlmRefiner(经 pi-ai)。
import type { Activity, RawRecord } from '../../core/types.js'

export interface Refiner {
  /** 提炼器标识(含模型/版本),写入 Activity.refinedBy */
  readonly id: string
  refine(raws: RawRecord[]): Promise<Activity[]>
}
