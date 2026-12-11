import {
  type Context,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai'
import { describe, expect, it } from 'vitest'
import {
  completeCallOptions,
  createLlmModel,
  getLlmModel,
  parseModelSpec,
  resolveModelChoice,
  streamAssistant,
} from '../../src/llm/index.js'
import { PROVIDERS } from '../../src/llm/registry.js'

const BOTH = { ANTHROPIC_API_KEY: 'a', DEEPSEEK_API_KEY: 'd' }

describe('parseModelSpec', () => {
  it('provider/model、裸 provider、裸 model 三种形式;未知 provider 报错', () => {
    expect(parseModelSpec('deepseek/deepseek-v4-pro')).toEqual({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
    })
    expect(parseModelSpec('deepseek')).toEqual({ provider: 'deepseek' })
    expect(parseModelSpec('claude-haiku-4-5')).toEqual({ model: 'claude-haiku-4-5' })
    expect(() => parseModelSpec('openai/gpt-5')).toThrow('未知 provider')
  })
})

describe('resolveModelChoice', () => {
  it('无任何配置:取注册表首个有 key 的 provider 的该档默认模型', () => {
    expect(resolveModelChoice('chat', { env: BOTH })).toEqual({
      provider: 'anthropic',
      model: PROVIDERS.anthropic.models.chat,
    })
    expect(resolveModelChoice('batch', { env: BOTH })).toEqual({
      provider: 'anthropic',
      model: PROVIDERS.anthropic.models.batch,
    })
  })

  it('优先级:override > 环境变量 > config.json > 默认', () => {
    const config = { batch: 'deepseek/deepseek-v4-pro', chat: 'deepseek' }
    // 只有 config
    expect(resolveModelChoice('batch', { env: BOTH, config })).toEqual({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
    })
    // 裸 provider 用该档默认模型
    expect(resolveModelChoice('chat', { env: BOTH, config })).toEqual({
      provider: 'deepseek',
      model: PROVIDERS.deepseek.models.chat,
    })
    // 环境变量压过 config
    const env = { ...BOTH, WECHO_BATCH_MODEL: 'anthropic/claude-sonnet-5' }
    expect(resolveModelChoice('batch', { env, config })).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-5',
    })
    // override 压过环境变量
    expect(resolveModelChoice('batch', { env, config, override: 'deepseek' })).toEqual({
      provider: 'deepseek',
      model: PROVIDERS.deepseek.models.batch,
    })
    // 环境变量只影响对应档
    expect(resolveModelChoice('chat', { env: { ...BOTH, WECHO_BATCH_MODEL: 'deepseek' } })).toEqual(
      { provider: 'anthropic', model: PROVIDERS.anthropic.models.chat },
    )
  })

  it('空串视为未设置', () => {
    expect(
      resolveModelChoice('batch', { env: { ...BOTH, WECHO_BATCH_MODEL: '' }, override: '' }),
    ).toEqual({ provider: 'anthropic', model: PROVIDERS.anthropic.models.batch })
  })

  it('override 指定的 provider 无 key:直接报错,不回退', () => {
    const env = { DEEPSEEK_API_KEY: 'd' }
    expect(() => resolveModelChoice('batch', { env, override: 'anthropic/x' })).toThrow(
      'anthropic 未配置 ANTHROPIC_API_KEY',
    )
    expect(() => resolveModelChoice('batch', { env: {}, override: 'deepseek' })).toThrow(
      'deepseek 未配置 DEEPSEEK_API_KEY',
    )
  })

  it('env / config 指定的 provider 无 key:回退到有 key 的,经 onNotice 提示', () => {
    const notices: string[] = []
    const onNotice = (m: string) => notices.push(m)
    expect(
      resolveModelChoice('batch', {
        env: { DEEPSEEK_API_KEY: 'd', WECHO_BATCH_MODEL: 'anthropic/claude-sonnet-5' },
        onNotice,
      }),
    ).toEqual({ provider: 'deepseek', model: PROVIDERS.deepseek.models.batch })
    expect(
      resolveModelChoice('chat', {
        env: { ANTHROPIC_API_KEY: 'a' },
        config: { chat: 'deepseek' },
        onNotice,
      }),
    ).toEqual({ provider: 'anthropic', model: PROVIDERS.anthropic.models.chat })
    expect(notices).toEqual([
      `WECHO_BATCH_MODEL 指定的 anthropic 无 key,已回退到 deepseek/${PROVIDERS.deepseek.models.batch}`,
      `config.json llm.chat 指定的 deepseek 无 key,已回退到 anthropic/${PROVIDERS.anthropic.models.chat}`,
    ])
    // 不传 onNotice 也能正常回退
    expect(
      resolveModelChoice('chat', { env: { ANTHROPIC_API_KEY: 'a' }, config: { chat: 'deepseek' } }),
    ).toEqual({ provider: 'anthropic', model: PROVIDERS.anthropic.models.chat })
  })

  it('裸 model id:挂到首个有 key 的 provider', () => {
    expect(
      resolveModelChoice('batch', { env: { DEEPSEEK_API_KEY: 'd' }, override: 'deepseek-v4-pro' }),
    ).toEqual({ provider: 'deepseek', model: 'deepseek-v4-pro' })
  })

  it('全无 key 返回 undefined;未知 provider 报错', () => {
    expect(resolveModelChoice('chat', { env: {} })).toBeUndefined()
    expect(resolveModelChoice('batch', { env: {}, config: { batch: 'deepseek' } })).toBeUndefined()
    expect(resolveModelChoice('batch', { env: {}, override: 'gpt-5' })).toBeUndefined()
    expect(() => resolveModelChoice('batch', { env: BOTH, override: 'openai/gpt-5' })).toThrow(
      '未知 provider',
    )
  })
})

describe('resolveModelChoice(judge 档)', () => {
  it('没有单独指定:跟随 chat 档当前解析出的模型(默认、环境变量、config、chat 的显式指定都跟)', () => {
    expect(resolveModelChoice('judge', { env: BOTH })).toEqual({
      provider: 'anthropic',
      model: PROVIDERS.anthropic.models.chat,
    })
    expect(resolveModelChoice('judge', { env: { ...BOTH, WECHO_CHAT_MODEL: 'deepseek' } })).toEqual(
      { provider: 'deepseek', model: PROVIDERS.deepseek.models.chat },
    )
    expect(
      resolveModelChoice('judge', { env: BOTH, config: { chat: 'deepseek/deepseek-v4-flash' } }),
    ).toEqual({ provider: 'deepseek', model: 'deepseek-v4-flash' })
    // eval 的 --model 指定了作答模型:judge 跟着它
    expect(
      resolveModelChoice('judge', { env: BOTH, chatOverride: 'deepseek/deepseek-v4-flash' }),
    ).toEqual({ provider: 'deepseek', model: 'deepseek-v4-flash' })
    // batch 档的配置不影响 judge
    expect(resolveModelChoice('judge', { env: BOTH, config: { batch: 'deepseek' } })).toEqual({
      provider: 'anthropic',
      model: PROVIDERS.anthropic.models.chat,
    })
  })

  it('优先级:--judge-model > WECHO_JUDGE_MODEL > config.json llm.judge > 跟随 chat', () => {
    const config = { judge: 'deepseek/deepseek-v4-flash', chat: 'anthropic' }
    expect(resolveModelChoice('judge', { env: BOTH, config })).toEqual({
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
    })
    const env = { ...BOTH, WECHO_JUDGE_MODEL: 'anthropic/claude-haiku-4-5' }
    expect(resolveModelChoice('judge', { env, config })).toEqual({
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
    })
    expect(
      resolveModelChoice('judge', { env, config, override: 'deepseek', chatOverride: 'anthropic' }),
    ).toEqual({ provider: 'deepseek', model: PROVIDERS.deepseek.models.chat })
  })

  it('裸 provider / 裸 model / 无 key 回退都按 chat 档的默认模型;显式指定的无 key 报错', () => {
    // 裸 provider:该 provider 的 chat 档默认模型
    expect(
      resolveModelChoice('judge', { env: { ...BOTH, WECHO_JUDGE_MODEL: 'deepseek' } }),
    ).toEqual({ provider: 'deepseek', model: PROVIDERS.deepseek.models.chat })
    // 裸 model id:挂到首个有 key 的 provider
    expect(
      resolveModelChoice('judge', {
        env: { DEEPSEEK_API_KEY: 'd' },
        override: 'deepseek-v4-flash',
      }),
    ).toEqual({ provider: 'deepseek', model: 'deepseek-v4-flash' })
    // 环境变量指定的 provider 无 key:回退并提示
    const notices: string[] = []
    expect(
      resolveModelChoice('judge', {
        env: { DEEPSEEK_API_KEY: 'd', WECHO_JUDGE_MODEL: 'anthropic/claude-sonnet-5' },
        onNotice: (m) => notices.push(m),
      }),
    ).toEqual({ provider: 'deepseek', model: PROVIDERS.deepseek.models.chat })
    expect(notices).toEqual([
      `WECHO_JUDGE_MODEL 指定的 anthropic 无 key,已回退到 deepseek/${PROVIDERS.deepseek.models.chat}`,
    ])
    expect(() =>
      resolveModelChoice('judge', { env: { DEEPSEEK_API_KEY: 'd' }, override: 'anthropic' }),
    ).toThrow('anthropic 未配置 ANTHROPIC_API_KEY')
    // 跟随 chat 时,chat 的显式指定无 key 同样报错;全无 key 返回 undefined
    expect(() =>
      resolveModelChoice('judge', { env: { DEEPSEEK_API_KEY: 'd' }, chatOverride: 'anthropic' }),
    ).toThrow('anthropic 未配置 ANTHROPIC_API_KEY')
    expect(resolveModelChoice('judge', { env: {} })).toBeUndefined()
  })

  it('chatOverride 只在 judge 跟随 chat 时起作用,不影响其他档', () => {
    expect(resolveModelChoice('chat', { env: BOTH, chatOverride: 'deepseek' })).toEqual({
      provider: 'anthropic',
      model: PROVIDERS.anthropic.models.chat,
    })
  })
})

describe('completeCallOptions', () => {
  it('强制工具调用按 provider 的形状构造 toolChoice;温度原样带上;都不给就是空选项', () => {
    expect(completeCallOptions(PROVIDERS.deepseek)).toEqual({})
    expect(completeCallOptions(PROVIDERS.deepseek, { forceTool: 't', temperature: 0 })).toEqual({
      toolChoice: { type: 'function', function: { name: 't' } },
      temperature: 0,
    })
    expect(completeCallOptions(PROVIDERS.anthropic, { forceTool: 't' })).toEqual({
      toolChoice: { type: 'tool', name: 't' },
    })
  })
})

describe('createLlmModel / getLlmModel', () => {
  it('注册表里的默认模型都能在 pi-ai 目录中找到', () => {
    for (const [provider, entry] of Object.entries(PROVIDERS)) {
      for (const model of Object.values(entry.models)) {
        const m = createLlmModel({ provider: provider as keyof typeof PROVIDERS, model })
        expect(m.provider).toBe(provider)
        expect(m.id).toBe(model)
      }
    }
  })

  it('cost 取模型目录单价(美元/百万 token)', () => {
    const m = createLlmModel({ provider: 'anthropic', model: 'claude-haiku-4-5' })
    expect(m.cost?.input).toBeGreaterThan(0)
    expect(m.cost?.output).toBeGreaterThan(m.cost?.input ?? 0)
  })

  it('未知模型 id 报错', () => {
    expect(() => createLlmModel({ provider: 'anthropic', model: 'no-such-model' })).toThrow(
      '未知模型',
    )
  })

  it('getLlmModel:有 key 返回模型对象,无 key 返回 undefined', () => {
    expect(getLlmModel('batch', { env: { DEEPSEEK_API_KEY: 'd' } })?.id).toBe(
      PROVIDERS.deepseek.models.batch,
    )
    expect(getLlmModel('chat', { env: {} })).toBeUndefined()
  })
})

describe('registry forceTool', () => {
  it('各家 toolChoice 形状', () => {
    expect(PROVIDERS.anthropic.forceTool('t')).toEqual({ type: 'tool', name: 't' })
    expect(PROVIDERS.deepseek.forceTool('t')).toEqual({ type: 'function', function: { name: 't' } })
  })
})

describe('streamAssistant(faux provider 走真实事件流)', () => {
  const context: Context = {
    systemPrompt: 's',
    messages: [{ role: 'user', content: 'hi', timestamp: 0 }],
  }

  /** 装配 faux provider,返回 models 与其模型 */
  function setup() {
    const faux = fauxProvider()
    const models = createModels()
    models.setProvider(faux.provider)
    return { faux, models, model: faux.getModel() }
  }

  it('文本增量逐段回调,拼起来等于最终文本;工具调用原样带回', async () => {
    const { faux, models, model } = setup()
    faux.setResponses([
      fauxAssistantMessage(
        [fauxText('你好,我查一下'), fauxToolCall('search_activities', { query: 'x' })],
        { stopReason: 'toolUse' },
      ),
    ])
    const deltas: string[] = []
    const msg = await streamAssistant(models, model, context, {
      onTextDelta: (d) => deltas.push(d),
    })
    expect(deltas.length).toBeGreaterThan(0)
    expect(deltas.join('')).toBe('你好,我查一下')
    expect(msg.stopReason).toBe('toolUse')
    expect(msg.content.find((c) => c.type === 'toolCall')).toMatchObject({
      name: 'search_activities',
      arguments: { query: 'x' },
    })
  })

  it('中断:返回 stopReason=aborted 而不是抛错', async () => {
    const { faux, models, model } = setup()
    faux.setResponses([fauxAssistantMessage('很长的回答'.repeat(50))])
    const controller = new AbortController()
    controller.abort()
    const msg = await streamAssistant(models, model, context, { signal: controller.signal })
    expect(msg.stopReason).toBe('aborted')
  })

  it('createLlmModel 带出 api 与 stream', () => {
    const m = createLlmModel({ provider: 'deepseek', model: 'deepseek-v4-flash' })
    expect(m.api).toBe('openai-completions')
    expect(typeof m.stream).toBe('function')
  })
})
