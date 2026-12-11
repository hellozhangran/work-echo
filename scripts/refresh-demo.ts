// 重新生成演示活动快照 evals/demo/activities.json(pnpm eval:refresh-demo)。
// 用 batch 档 LLM 把 evals/demo/sessions 里的虚构 session 逐个提炼一次。需要 API key,会产生少量费用,平时不用跑;
// 只有改了演示 session 或提炼提示词之后才需要。没有可用的模型时直接失败,不会退回规则提炼。
import { fileURLToPath } from 'node:url'
import { loadConfig, loadDotEnv } from '../src/config/index.js'
import { buildSnapshot, demoPaths, writeSnapshot } from '../src/evals/demo.js'
import { createLlmRefiner } from '../src/ingest/refiner/llm.js'
import { getLlmModel } from '../src/llm/index.js'

/** 主流程:解析 batch 档模型 → 逐组提炼 → 写快照 */
async function main(): Promise<void> {
  loadDotEnv()
  const config = loadConfig()
  const model = getLlmModel('batch', {
    config: config.llm,
    override: process.argv[2],
    onNotice: (line) => console.log(line),
  })
  if (model === undefined) {
    throw new Error('没有可用的 batch 档模型:请配置 DEEPSEEK_API_KEY 或 ANTHROPIC_API_KEY')
  }
  const paths = demoPaths(fileURLToPath(new URL('../evals/demo', import.meta.url)))
  console.log(`用 ${model.provider}/${model.id} 提炼 ${paths.sessionsDir}`)
  const { snapshot, usage } = await buildSnapshot({
    sessionsDir: paths.sessionsDir,
    refiner: createLlmRefiner({ model }),
    onGroup: (done, total, key) => console.log(`[${done}/${total}] ${key}`),
  })
  writeSnapshot(paths.snapshotFile, snapshot)
  const activities = snapshot.groups.reduce((sum, g) => sum + g.activities.length, 0)
  console.log(
    `已写入 ${paths.snapshotFile}:${snapshot.groups.length} 个 session,${activities} 条活动;` +
      `用量 ${usage.inputTokens} + ${usage.outputTokens} token,$${usage.costUsd.toFixed(4)}`,
  )
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
