// LLM 配置层:按用途(role)解析出 provider + 模型,并给出可调用的模型对象。
// 解析优先级:显式 override(如 refine --model)> 环境变量 > ~/.wecho/config.json > 注册表默认值;
// 所选 provider 无 key 时按注册表顺序回退到有 key 的,全无 key 返回 undefined。
// judge 档(评测里的 LLM 评审,spec 0016)没有自己的默认模型:没单独指定时跟随 chat 档当前解析出的模型。
import {
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  type Models,
  createModels,
} from '@earendil-works/pi-ai'
import type { LlmSettings } from '../config/types.js'
import {
  type LlmRole,
  PROVIDERS,
  PROVIDER_NAMES,
  type ProviderEntry,
  type ProviderName,
  type TierRole,
  isProviderName,
} from './registry.js'

export {
  type LlmRole,
  PROVIDERS,
  PROVIDER_NAMES,
  type ProviderName,
  type TierRole,
} from './registry.js'

/** 各档对应的环境变量 */
const ROLE_ENV: Record<LlmRole, string> = {
  chat: 'WECHO_CHAT_MODEL',
  batch: 'WECHO_BATCH_MODEL',
  judge: 'WECHO_JUDGE_MODEL',
}

/** 某档在注册表里取哪一档的默认模型:judge 用 chat 档的 */
function tierOf(role: LlmRole): TierRole {
  return role === 'judge' ? 'chat' : role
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
  /**
   * 只对 judge 档有意义:judge 没有单独指定(override / 环境变量 / config.json 都没有)时跟随 chat 档,
   * 这里给 chat 档自己的显式指定(eval 的 --model),保证「跟随」的是这次实际作答的模型。
   */
  chatOverride?: string | undefined
  /** env / config.json 所配 provider 无 key 而回退时的提示,由调用方决定怎么输出 */
  onNotice?: ((message: string) => void) | undefined
}

export interface CompleteOptions {
  /** 强制模型调用该名字的工具 */
  forceTool?: string
  /** 采样温度;不给用 provider 的默认值(评审要尽量稳定,给 0) */
  temperature?: number
}

export interface StreamCallOptions {
  /** 中断信号,传给模型流 */
  signal?: AbortSignal | undefined
  /** 文本增量回调(流式打印用) */
  onTextDelta?: ((delta: string) => void) | undefined
  /** 本次输出 token 上限 */
  maxTokens?: number | undefined
  /** 'none':带着工具声明但禁止调用(收尾作答用;对话里有工具往来时部分 API 要求必须带 tools) */
  toolChoice?: 'none' | undefined
  /** 会话 id,支持的 provider 用它做缓存路由 */
  sessionId?: string | undefined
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
  /** pi-ai 的 API 标识(构造历史消息时用) */
  readonly api: string
  complete(context: Context, options?: CompleteOptions): Promise<AssistantMessage>
  /**
   * 流式调用,返回最终消息。失败不抛错:stopReason 为 error / aborted 且带 errorMessage(pi-ai 约定)。
   * 不开扩展思考;开短期提示缓存;关掉 SDK 自带重试,重试统一由 Agent Loop 负责。
   */
  stream(context: Context, options?: StreamCallOptions): Promise<AssistantMessage>
}

/**
 * 流式调用一个 pi-ai 模型:转发文本增量,返回最终 AssistantMessage。
 * 单独导出便于用 faux provider 测真实事件流路径。
 */
export async function streamAssistant(
  models: Models,
  model: Model<Api>,
  context: Context,
  options: StreamCallOptions = {},
): Promise<AssistantMessage> {
  const events = models.stream(model, context, {
    cacheRetention: 'short',
    maxRetries: 0,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    ...(options.toolChoice !== undefined ? { toolChoice: options.toolChoice } : {}),
    // toolChoice 等字段是各 API 的扩展选项,泛型 options 无法静态收窄,这里断言
  } as never)
  for await (const event of events) {
    if (event.type === 'text_delta') options.onTextDelta?.(event.delta)
  }
  return events.result()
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
  // judge 档没有单独指定:跟随 chat 档(连同 chat 档自己的显式指定与无 key 回退)
  if (role === 'judge' && picked === undefined) {
    return resolveModelChoice('chat', { ...options, override: options.chatOverride })
  }
  const tier = tierOf(role)
  const parsed = picked !== undefined ? parseModelSpec(picked.spec) : {}
  const withKey = PROVIDER_NAMES.filter((p) => hasKey(p, env))

  if (parsed.provider !== undefined) {
    // 指定的 provider 有 key 就用
    if (withKey.includes(parsed.provider)) {
      return {
        provider: parsed.provider,
        model: parsed.model ?? PROVIDERS[parsed.provider].models[tier],
      }
    }
    if (picked?.source === 'override') {
      throw new Error(`${parsed.provider} 未配置 ${PROVIDERS[parsed.provider].envKey}`)
    }
    // env / config 指定的无 key:回退到注册表顺序第一个有 key 的,用其该档默认模型
    const fallback = withKey[0]
    if (fallback === undefined) return undefined
    const choice = { provider: fallback, model: PROVIDERS[fallback].models[tier] }
    options.onNotice?.(
      `${picked?.source} 指定的 ${parsed.provider} 无 key,已回退到 ${choice.provider}/${choice.model}`,
    )
    return choice
  }
  // 未指定 provider(无配置或裸 model id):注册表顺序第一个有 key 的
  const first = withKey[0]
  if (first === undefined) return undefined
  return { provider: first, model: parsed.model ?? PROVIDERS[first].models[tier] }
}

/**
 * 把 complete 的选项翻译成 pi-ai 的调用选项:强制工具调用的 toolChoice 形状随 provider 而异,取注册表里的构造函数。
 * 单独导出便于单测(真实的 complete 要联网)。
 */
export function completeCallOptions(
  entry: Pick<ProviderEntry, 'forceTool'>,
  options: CompleteOptions = {},
): Record<string, unknown> {
  return {
    ...(options.forceTool !== undefined ? { toolChoice: entry.forceTool(options.forceTool) } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
  }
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
    api: model.api,
    stream(context, options) {
      return streamAssistant(models, model, context, options)
    },
    complete(context, options = {}) {
      // toolChoice 形状随 provider 的 API 而异,pi-ai 的泛型 options 无法静态收窄,这里断言
      return models.complete(model, context, completeCallOptions(entry, options) as never)
    },
  }
}

/** 按用途取一个可调用的模型;全无 key 返回 undefined */
export function getLlmModel(role: LlmRole, options: ResolveOptions = {}): LlmModel | undefined {
  const choice = resolveModelChoice(role, options)
  return choice !== undefined ? createLlmModel(choice) : undefined
}
