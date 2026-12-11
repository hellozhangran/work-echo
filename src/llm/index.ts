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
  /** 最高优先级的显式指定(如 CLI --model);指定的 provider 无 key 时直接报错 */
  override?: string | undefined
  /** env / config.json 所配 provider 无 key 而回退时的提示,由调用方决定怎么输出 */
  onNotice?: ((message: string) => void) | undefined
}

export interface CompleteOptions {
  /** 强制模型调用该名字的工具 */
  forceTool?: string
}

/** 模型单价:美元 / 每百万 token */
export interface ModelPrice {
  input: number
  output: number
}

/** 可调用的模型:屏蔽 pi-ai 的 provider 装配与各家 toolChoice 差异 */
export interface LlmModel {
  readonly provider: ProviderName
  readonly id: string
  /** 单价(取 pi-ai 模型目录);目录里没有单价时为 undefined,预估只显示 token */
  readonly cost?: ModelPrice | undefined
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

/** 按优先级取第一个非空的模型描述及其来源:override > 环境变量 > config.json */
function pickSpec(
  role: LlmRole,
  options: ResolveOptions,
  env: NodeJS.ProcessEnv,
): { spec: string; source: string } | undefined {
  const override = nonEmpty(options.override)
  if (override !== undefined) return { spec: override, source: 'override' }
  const fromEnv = nonEmpty(env[ROLE_ENV[role]])
  if (fromEnv !== undefined) return { spec: fromEnv, source: ROLE_ENV[role] }
  const fromConfig = nonEmpty(options.config?.[role])
  if (fromConfig !== undefined) return { spec: fromConfig, source: `config.json llm.${role}` }
  return undefined
}

/**
 * 按优先级解析某档模型;全无 key 返回 undefined(调用方退回规则提炼等)。
 * override 指定的 provider 无 key 直接报错(尊重用户手动指定,不悄悄换模型/换成本);
 * env / config.json 指定的无 key 则按注册表回退,并经 onNotice 提示。
 */
export function resolveModelChoice(
  role: LlmRole,
  options: ResolveOptions = {},
): ModelChoice | undefined {
  const env = options.env ?? process.env
  const picked = pickSpec(role, options, env)
  const parsed = picked !== undefined ? parseModelSpec(picked.spec) : {}
  const withKey = PROVIDER_NAMES.filter((p) => hasKey(p, env))

  if (parsed.provider !== undefined) {
    // 指定的 provider 有 key 就用
    if (withKey.includes(parsed.provider)) {
      return {
        provider: parsed.provider,
        model: parsed.model ?? PROVIDERS[parsed.provider].models[role],
      }
    }
    if (picked?.source === 'override') {
      throw new Error(`${parsed.provider} 未配置 ${PROVIDERS[parsed.provider].envKey}`)
    }
    // env / config 指定的无 key:回退到注册表顺序第一个有 key 的,用其该档默认模型
    const fallback = withKey[0]
    if (fallback === undefined) return undefined
    const choice = { provider: fallback, model: PROVIDERS[fallback].models[role] }
    options.onNotice?.(
      `${picked?.source} 指定的 ${parsed.provider} 无 key,已回退到 ${choice.provider}/${choice.model}`,
    )
    return choice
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
  // 目录里单价全为 0 视为未知
  const cost =
    model.cost.input > 0 || model.cost.output > 0
      ? { input: model.cost.input, output: model.cost.output }
      : undefined
  return {
    provider: choice.provider,
    id: choice.model,
    cost,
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
