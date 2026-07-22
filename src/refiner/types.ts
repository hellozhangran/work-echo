// 提炼器契约。读 RawRecord,产出 Activity。
// 实现可换:RuleRefiner(兜底/测试) <-> LlmRefiner(经 pi-ai)。
import type { Activity, RawRecord } from '../core/types.js'

export interface Refiner {
  /** 提炼器标识(含模型/版本),写入 Activity.refinedBy */
  readonly id: string
  refine(raw: RawRecord): Promise<Activity>
}
