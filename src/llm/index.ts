// LLM 配置层:按用途(role)解析出 provider + 模型,并给出可调用的模型对象。
// 解析优先级:显式 override(如 refine --model)> 环境变量 > ~/.wecho/config.json > 注册表默认值;
// 所选 provider 无 key 时按注册表顺序回退到有 key 的,全无 key 返回 undefined。
import { type AssistantMessage, type Context, createModels } from '@earendil-works/pi-ai'
import type { LlmSettings } from '../config/types.js'
import {
  type LlmRole,
  PROVIDERS,
  PROVIDER_NAMES,
  type ProviderName,
  isProviderName,
} from './registry.js'

export { type LlmRole, PROVIDERS, PROVIDER_NAMES, type ProviderName } from './registry.js'

/** 各档对应的环境变量 */
const ROLE_ENV: Record<LlmRole, string> = {
  chat: 'WECHO_CHAT_MODEL',
  batch: 'WECHO_BATCH_MODEL',
}

/** 解析结果:具体用哪家的哪个模型 */
export interface ModelChoice {
  provider: ProviderName
  model: string
}

export interface ResolveOptions {
  /** 环境变量,默认 process.env */
  env?: NodeJS.ProcessEnv
  /** config.json 里的 llm 段 */
  config?: LlmSettings | undefined
  /** 最高优先级的显式指定(如 CLI --model) */
  override?: string | undefined
}

export interface CompleteOptions {
  /** 强制模型调用该名字的工具 */
  forceTool?: string
}

/** 可调用的模型:屏蔽 pi-ai 的 provider 装配与各家 toolChoice 差异 */
export interface LlmModel {
  readonly provider: ProviderName
  readonly id: string
  complete(context: Context, options?: CompleteOptions): Promise<AssistantMessage>
}

/** 解析模型描述:`provider/model`、裸 provider 名或裸 model id;未知 provider 报错 */
export function parseModelSpec(spec: string): { provider?: ProviderName; model?: string } {
  const slash = spec.indexOf('/')
  if (slash > 0) {
    const provider = spec.slice(0, slash)
    if (!isProviderName(provider)) {
      throw new Error(`未知 provider: ${provider},可选: ${PROVIDER_NAMES.join(' / ')}`)
    }
    return { provider, model: spec.slice(slash + 1) }
  }
  if (isProviderName(spec)) return { provider: spec }
  return { model: spec }
}

/** provider 的 API key 是否已配置(非空) */
function hasKey(provider: ProviderName, env: NodeJS.ProcessEnv): boolean {
  const key = env[PROVIDERS[provider].envKey]
  return key !== undefined && key !== ''
}

/** 空串视为未设置 */
function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value
}

/** 按优先级解析某档模型;全无 key 返回 undefined(调用方退回规则提炼等) */
export function resolveModelChoice(
  role: LlmRole,
  options: ResolveOptions = {},
): ModelChoice | undefined {
  const env = options.env ?? process.env
  // 取第一个非空来源:override > 环境变量 > config.json
  const spec =
    nonEmpty(options.override) ?? nonEmpty(env[ROLE_ENV[role]]) ?? nonEmpty(options.config?.[role])
  const parsed = spec !== undefined ? parseModelSpec(spec) : {}
  const withKey = PROVIDER_NAMES.filter((p) => hasKey(p, env))

  if (parsed.provider !== undefined) {
    // 指定的 provider 有 key 就用;否则落到下面的回退
    if (withKey.includes(parsed.provider)) {
      return {
        provider: parsed.provider,
        model: parsed.model ?? PROVIDERS[parsed.provider].models[role],
      }
    }
    const fallback = withKey[0]
    return fallback !== undefined
      ? { provider: fallback, model: PROVIDERS[fallback].models[role] }
      : undefined
  }
  // 未指定 provider(无配置或裸 model id):注册表顺序第一个有 key 的
  const first = withKey[0]
  if (first === undefined) return undefined
  return { provider: first, model: parsed.model ?? PROVIDERS[first].models[role] }
}

/** 按解析结果装配 pi-ai 模型;模型 id 不在 pi-ai 目录里直接报错 */
export function createLlmModel(choice: ModelChoice): LlmModel {
  const entry = PROVIDERS[choice.provider]
  const models = createModels()
  models.setProvider(entry.factory())
  const model = models.getModel(choice.provider, choice.model)
  if (model === undefined) throw new Error(`未知模型: ${choice.provider}/${choice.model}`)
  return {
    provider: choice.provider,
    id: choice.model,
    complete(context, options = {}) {
      const toolChoice =
        options.forceTool !== undefined ? entry.forceTool(options.forceTool) : undefined
      // toolChoice 形状随 provider 的 API 而异,pi-ai 的泛型 options 无法静态收窄,这里断言
      return models.complete(
        model,
        context,
        (toolChoice !== undefined ? { toolChoice } : {}) as never,
      )
    },
  }
}

/** 按用途取一个可调用的模型;全无 key 返回 undefined */
export function getLlmModel(role: LlmRole, options: ResolveOptions = {}): LlmModel | undefined {
  const choice = resolveModelChoice(role, options)
  return choice !== undefined ? createLlmModel(choice) : undefined
}
