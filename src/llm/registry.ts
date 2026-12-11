// LLM provider 注册表:每个 provider 一项。加 provider 只在这里加一项。
// 注册顺序即"无 key 回退"的查找顺序,第一项也是默认 provider。
import type { Provider } from '@earendil-works/pi-ai'
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic'
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek'

/** 模型用途分档:chat 对话(要质量),batch 提炼/压缩(要便宜快),judge 评测里的 LLM 评审(spec 0016) */
export type LlmRole = 'chat' | 'batch' | 'judge'

/** 注册表里有各自默认模型的档;judge 没有自己的默认模型,没单独指定时跟随 chat 档 */
export type TierRole = Exclude<LlmRole, 'judge'>

export interface ProviderEntry {
  /** pi-ai provider 工厂 */
  factory: () => Provider
  /** API key 所在环境变量 */
  envKey: string
  /** 各档默认模型 id */
  models: Record<TierRole, string>
  /** 构造"强制调用指定工具"的 toolChoice(各家 API 形状不同) */
  forceTool: (name: string) => unknown
}

export const PROVIDERS = {
  anthropic: {
    factory: anthropicProvider,
    envKey: 'ANTHROPIC_API_KEY',
    models: { chat: 'claude-sonnet-5', batch: 'claude-haiku-4-5' },
    forceTool: (name: string) => ({ type: 'tool', name }),
  },
  deepseek: {
    factory: deepseekProvider,
    envKey: 'DEEPSEEK_API_KEY',
    models: { chat: 'deepseek-v4-pro', batch: 'deepseek-v4-flash' },
    forceTool: (name: string) => ({ type: 'function', function: { name } }),
  },
} satisfies Record<string, ProviderEntry>

export type ProviderName = keyof typeof PROVIDERS

/** 注册顺序的 provider 名列表 */
export const PROVIDER_NAMES = Object.keys(PROVIDERS) as ProviderName[]

/** 判断字符串是否为已注册的 provider 名 */
export function isProviderName(name: string): name is ProviderName {
  return Object.hasOwn(PROVIDERS, name)
}
