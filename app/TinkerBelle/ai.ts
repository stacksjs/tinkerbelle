import type { Store } from './store'

/**
 * AI in TinkerBelle: suggestions at the cursor and an assistant that writes code
 * for the connected app.
 *
 * The person brings their own key. It is kept in the operating system's
 * keychain, never in TinkerBelle's database and never sent to the window: the
 * window is told only whether one is set. What goes to the provider is the
 * code in the editor, the question, and the names of the app's models and
 * columns. No row of data is sent.
 */

export type AiProvider = 'anthropic' | 'openai' | 'ollama'

export interface AiSettings {
  enabled: boolean
  provider: AiProvider
  /** Empty means the provider's own fast default. */
  model: string
  /** Ollama's address. Local by default. */
  host: string
  /** Offer a suggestion after a pause, not only when asked. */
  automatic: boolean
}

export const defaultAiSettings: AiSettings = { enabled: false, provider: 'anthropic', model: '', host: 'http://127.0.0.1:11434', automatic: false }

export interface SecretStore {
  get: (name: string) => Promise<string | null>
  set: (name: string, value: string) => Promise<void>
  delete: (name: string) => Promise<void>
}

const SERVICE = 'app.tinkerbelle.desktop'

/** The operating system's keychain: macOS Keychain, libsecret, Windows Credential Manager. */
export const keychain: SecretStore = {
  get: name => Bun.secrets.get({ service: SERVICE, name }),
  set: (name, value) => Bun.secrets.set({ service: SERVICE, name, value }),
  delete: async (name) => {
    await Bun.secrets.delete({ service: SERVICE, name })
  },
}

export interface ModelSummary {
  name: string
  table?: string
  attributes: string[]
  relations: Array<{ kind: string, model: string }>
}

/** The app's shape as a few lines the model can use: names only, no data. */
export function describeModels(models: ModelSummary[], limit = 40): string {
  if (!models.length)
    return ''
  const clean = (value: string): string => value.replace(/[\r\n\t]+/g, ' ').trim()
  const lines = models.slice(0, limit).map((model) => {
    const relations = model.relations.length ? `; relations: ${model.relations.map(relation => `${clean(relation.kind)} ${clean(relation.model)}`).join(', ')}` : ''
    return `${clean(model.name)}(${model.attributes.slice(0, 24).map(clean).join(', ')})${relations}`
  })
  if (models.length > limit)
    lines.push(`and ${models.length - limit} more models`)
  return lines.join('\n')
}

export interface ChatMessage { role: 'user' | 'assistant', content: string }

interface AiModule {
  complete: (input: Record<string, unknown>, runtime: Record<string, unknown>) => Promise<{ completion: string }>
  createAIClient: (config: Record<string, unknown>) => { generate: (messages: ChatMessage[], options: Record<string, unknown>) => Promise<{ content: string }> }
}

export class AiNotReady extends Error {}

const ASSISTANT_SYSTEM = [
  'You help a developer write TypeScript to run against their Stacks application in a scratch buffer.',
  'The buffer runs in the booted app: its models, config and helpers are globals, top-level await works, and the value of the last expression is shown as the result.',
  'Answer with the code first, in one fenced ts block that can be run as it is, then at most two sentences on what it does. No preamble.',
  'Use only models, columns and relations that are listed. If what is asked needs something that is not listed, say so in one sentence and do not invent it.',
  'Code that writes or deletes must say so in a comment on its first line.',
].join('\n')

/** The first fenced block of an answer (supporting ``` and ~~~, extra info strings, inner backticks, and unclosed tails). */
export function extractCode(answer: string): string | null {
  const lines = answer.split(/\r?\n/)
  let fenceChar = ''
  let fenceLen = 0
  let collected: string[] | null = null
  for (const line of lines) {
    if (collected === null) {
      const open = /^\s*(`{3,}|~{3,})([^\r\n]*)$/.exec(line)
      if (!open)
        continue
      const marker = open[1]!
      const info = open[2]!.trim().toLowerCase()
      const lang = info.split(/\s+/)[0] ?? ''
      if (lang && !/^(?:ts|tsx|mts|typescript|js|jsx|javascript|sql)$/.test(lang))
        continue
      fenceChar = marker[0]!
      fenceLen = marker.length
      collected = []
      continue
    }
    const closeRe = new RegExp(`^\\s*${fenceChar === '~' ? '~' : '`'}{${fenceLen},}\\s*$`)
    if (closeRe.test(line))
      return collected.join('\n')
    collected.push(line)
  }
  if (collected && collected.length > 0) {
    const tail = collected.join('\n').trimEnd()
    return tail.length > 0 ? tail : null
  }
  return null
}

function isBlockedMetadataHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (lower === 'metadata.google.internal' || lower === 'metadata.goog' || lower === '169.254.169.254' || lower === 'fd00:ec2::254')
    return true
  // Link-local IPv4 (169.254.0.0/16) and IPv6 (fe80::/10)
  if (lower.startsWith('169.254.') || /^fe[89ab][0-9a-f]:/i.test(lower))
    return true
  return false
}

function normalizeOllamaHost(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed)
    return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return null
    if (parsed.username || parsed.password || parsed.search || parsed.hash)
      return null
    if (parsed.pathname && parsed.pathname !== '/')
      return null
    if (!parsed.hostname || isBlockedMetadataHost(parsed.hostname))
      return null
    return `${parsed.protocol}//${parsed.host}`
  }
  catch {
    return null
  }
}

function dynamicFence(content: string): string {
  let maxRun = 2
  const matches = content.match(/`+/g)
  if (matches) {
    for (const run of matches) {
      if (run.length > maxRun)
        maxRun = run.length
    }
  }
  return '`'.repeat(maxRun + 1)
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  if (!signal)
    return timeoutSignal
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeoutSignal]) : signal
}

async function loadAiSubpaths(): Promise<AiModule> {
  const [{ complete }, { createAIClient }] = await Promise.all([
    import('@stacksjs/ai/complete'),
    import('@stacksjs/ai/client'),
  ])
  return {
    complete: complete as unknown as AiModule['complete'],
    createAIClient: createAIClient as unknown as AiModule['createAIClient'],
  }
}

export const AI_MODEL_PRESETS: Record<AiProvider, Array<{ id: string, label: string }>> = {
  anthropic: [
    { id: '', label: 'Default (Claude Sonnet 5.5)' },
    { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
    { id: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (Fast)' },
    { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
  ],
  openai: [
    { id: '', label: 'Default' },
    { id: 'gpt-5', label: 'GPT-5' },
    { id: 'gpt-5-mini', label: 'GPT-5 mini (Fast)' },
    { id: 'gpt-4.1', label: 'GPT-4.1' },
    { id: 'o4-mini', label: 'o4-mini' },
  ],
  ollama: [],
}

/** Normalize chat history so it starts with a user turn and never contains consecutive same-role turns (required by Anthropic). */
export function normalizeChatMessages(raw: ChatMessage[]): ChatMessage[] {
  const cleaned: ChatMessage[] = raw
    .slice(-16)
    .filter(message => message && (message.role === 'user' || message.role === 'assistant'))
    .map(message => ({ role: message.role, content: String(message.content ?? '').slice(0, 8000) }))
    .filter(message => message.content.trim().length > 0)
  while (cleaned.length > 0 && cleaned[0]!.role === 'assistant')
    cleaned.shift()
  const merged: ChatMessage[] = []
  for (const msg of cleaned) {
    const prev = merged.at(-1)
    if (prev && prev.role === msg.role) {
      prev.content = `${prev.content}\n\n${msg.content}`.slice(0, 12_000)
    }
    else {
      merged.push({ ...msg })
    }
  }
  return merged
}

export class Assistant {
  constructor(private store: Store, private secrets: SecretStore = keychain, private load: () => Promise<AiModule> = loadAiSubpaths) {}

  /** Discover installed models for Ollama (via `/api/tags`) or return curated presets for cloud providers. */
  async listModels(provider?: AiProvider): Promise<{ provider: AiProvider, models: Array<{ id: string, label: string }>, reachable: boolean, error?: string }> {
    const settings = this.settings()
    const target = provider ?? settings.provider
    if (target !== 'ollama')
      return { provider: target, models: AI_MODEL_PRESETS[target], reachable: true }
    try {
      const response = await fetch(`${settings.host}/api/tags`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(3_000),
      })
      if (!response.ok)
        return { provider: 'ollama', models: [], reachable: false, error: `Ollama answered HTTP ${response.status}.` }
      const data = await response.json() as { models?: Array<{ name?: string, model?: string }> }
      const names = (data?.models ?? [])
        .map(m => String(m?.name ?? m?.model ?? '').trim())
        .filter(Boolean)
      const unique = [...new Set(names)].sort((a, b) => a.localeCompare(b))
      return {
        provider: 'ollama',
        models: unique.map(id => ({ id, label: id })),
        reachable: true,
      }
    }
    catch (error) {
      return {
        provider: 'ollama',
        models: [],
        reachable: false,
        error: error instanceof Error ? error.message : 'Could not reach Ollama.',
      }
    }
  }

  settings(): AiSettings {
    const merged = { ...defaultAiSettings, ...this.store.setting<Partial<AiSettings>>('ai', {}) }
    const validHost = normalizeOllamaHost(merged.host)
    merged.host = validHost ?? defaultAiSettings.host
    return merged
  }

  /** What the window may know: the settings and whether a key exists, never the key. */
  async status(): Promise<AiSettings & { hasKey: boolean }> {
    const settings = this.settings()
    let hasKey = settings.provider === 'ollama'
    if (!hasKey) {
      try {
        hasKey = Boolean(await this.secrets.get(`ai.${settings.provider}`))
      }
      catch {
        hasKey = false
      }
    }
    return { ...settings, hasKey }
  }

  async update(input: Partial<AiSettings> & { key?: string | null }): Promise<AiSettings & { hasKey: boolean }> {
    const prev = this.settings()
    const next: AiSettings = { ...prev }
    if (input.provider === 'anthropic' || input.provider === 'openai' || input.provider === 'ollama')
      next.provider = input.provider
    if (next.provider !== prev.provider && input.model === undefined)
      next.model = ''
    if (typeof input.enabled === 'boolean')
      next.enabled = input.enabled
    if (typeof input.automatic === 'boolean')
      next.automatic = input.automatic
    if (typeof input.model === 'string')
      next.model = input.model.trim().slice(0, 120)
    let hostRejected = false
    if (typeof input.host === 'string') {
      if (!input.host.trim()) {
        next.host = defaultAiSettings.host
      }
      else {
        const normalized = normalizeOllamaHost(input.host)
        if (normalized)
          next.host = normalized
        else
          hostRejected = true
      }
    }

    // Write/delete keychain secret before persisting settings so keychain failure never leaves partial state.
    if (next.provider !== 'ollama') {
      if (input.key === null)
        await this.secrets.delete(`ai.${next.provider}`)
      else if (typeof input.key === 'string' && input.key.trim())
        await this.secrets.set(`ai.${next.provider}`, input.key.trim())
    }

    this.store.setSetting('ai', next)
    const status = await this.status()
    return hostRejected ? { ...status, hostRejected: true } as typeof status : status
  }

  private async config(): Promise<Record<string, unknown>> {
    const settings = this.settings()
    if (!settings.enabled)
      throw new AiNotReady('AI is turned off in settings.')
    let key: string | null = null
    if (settings.provider !== 'ollama') {
      try {
        key = await this.secrets.get(`ai.${settings.provider}`)
      }
      catch (error) {
        throw new AiNotReady(`Could not read API key from the OS keychain: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (settings.provider !== 'ollama' && !key)
      throw new AiNotReady(`Add your ${settings.provider === 'anthropic' ? 'Anthropic' : 'OpenAI'} API key in settings first.`)
    const driver = {
      ...(key ? { apiKey: key } : {}),
      ...(settings.model ? { model: settings.model } : {}),
      ...(settings.provider === 'ollama' ? { host: settings.host, baseUrl: settings.host } : {}),
    }
    return {
      default: settings.provider,
      drivers: { [settings.provider]: driver },
      completion: { enabled: true, driver: settings.provider, ...(settings.model ? { model: settings.model } : {}) },
    }
  }

  /** The continuation at the cursor, or an empty string when there is none. */
  async suggest(input: { before: string, after?: string, models?: ModelSummary[], cacheScope?: string, signal?: AbortSignal }): Promise<string> {
    if (!input.before.trim())
      return ''
    const config = await this.config()
    const { complete } = await this.load()
    const before = input.before.slice(-8000)
    const after = (input.after ?? '').slice(0, 2000)
    // Prioritize models referenced near the cursor so they survive `@stacksjs/ai/complete`'s 300-char context budget.
    const allModels = input.models ?? []
    const windowText = `${before.slice(-600)} ${after.slice(0, 200)}`
    const prioritized = [...allModels].sort((a, b) => {
      const aHit = windowText.includes(a.name) ? 0 : 1
      const bHit = windowText.includes(b.name) ? 0 : 1
      return aHit - bHit
    })
    const context = describeModels(prioritized, 12)
    const signal = combineSignal(input.signal, 30_000)
    const result = await complete({
      before,
      after,
      kind: 'code',
      ...(context ? { context } : {}),
      ...(input.cacheScope ? { cacheScope: input.cacheScope } : {}),
      signal,
    } as never, { config })
    return result.completion
  }

  private buildAskPrompt(input: {
    messages: ChatMessage[]
    code?: string
    selection?: string
    errorContext?: string
    schemaContext?: string
    lastOutput?: string
    environment?: string
    models?: ModelSummary[]
  }): { system: string, messages: ChatMessage[] } {
    const shape = describeModels(input.models ?? [])
    const codeSnippet = input.code?.trim() ? input.code.slice(0, 6000) : ''
    const codeFence = codeSnippet ? dynamicFence(codeSnippet) : '```'
    const selectionSnippet = input.selection?.trim() ? input.selection.slice(0, 2000) : ''
    const errorSnippet = input.errorContext?.trim() ? input.errorContext.slice(0, 2000) : ''
    const schemaSnippet = input.schemaContext?.trim() ? input.schemaContext.slice(0, 2000) : ''
    const outputSnippet = input.lastOutput?.trim() ? input.lastOutput.slice(0, 1500) : ''
    const system = [
      ASSISTANT_SYSTEM,
      ...(input.environment ? [`Target environment: ${input.environment}`] : []),
      shape ? `The app's models, as Name(columns); relations:\n${shape}` : 'No models are listed for this connection.',
      ...(schemaSnippet ? [`Database tables and columns:\n${schemaSnippet}`] : []),
      codeSnippet ? `The buffer now holds:\n${codeFence}ts\n${codeSnippet}\n${codeFence}` : 'The buffer is empty.',
      ...(selectionSnippet ? [`The user currently selected:\n${dynamicFence(selectionSnippet)}ts\n${selectionSnippet}\n${dynamicFence(selectionSnippet)}`] : []),
      ...(errorSnippet ? [`The last error/diagnostics from the buffer:\n${dynamicFence(errorSnippet)}text\n${errorSnippet}\n${dynamicFence(errorSnippet)}`] : []),
      ...(outputSnippet ? [`Recent run output:\n${dynamicFence(outputSnippet)}text\n${outputSnippet}\n${dynamicFence(outputSnippet)}`] : []),
    ].join('\n\n')
    const messages = normalizeChatMessages(input.messages)
    if (!messages.length)
      throw new AiNotReady('Ask a question first.')
    return { system, messages }
  }

  /** An answer to a question about the buffer, as text and the code in it. */
  async ask(input: {
    messages: ChatMessage[]
    code?: string
    selection?: string
    errorContext?: string
    schemaContext?: string
    lastOutput?: string
    environment?: string
    models?: ModelSummary[]
    signal?: AbortSignal
  }): Promise<{ answer: string, code: string | null, model?: string, finishReason?: string, truncated?: boolean, usage?: { promptTokens?: number, completionTokens?: number, totalTokens?: number } }> {
    const config = await this.config()
    const { createAIClient } = await this.load()
    const { system, messages } = this.buildAskPrompt(input)
    const signal = combineSignal(input.signal, 90_000)
    const result = await createAIClient(config).generate(messages, { system, maxTokens: 1600, signal }) as {
      content: string
      model?: string
      finishReason?: string
      usage?: { promptTokens?: number, completionTokens?: number, totalTokens?: number }
    }
    const truncated = result.finishReason === 'max_tokens' || result.finishReason === 'length'
    return {
      answer: result.content,
      code: extractCode(result.content),
      ...(result.model ? { model: result.model } : {}),
      ...(result.finishReason ? { finishReason: result.finishReason } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(result.usage ? { usage: result.usage } : {}),
    }
  }

  /** Stream an answer token-by-token when the provider driver supports `streamEvents`. */
  async askStream(
    input: {
      messages: ChatMessage[]
      code?: string
      selection?: string
      errorContext?: string
      schemaContext?: string
      lastOutput?: string
      environment?: string
      models?: ModelSummary[]
      signal?: AbortSignal
    },
    onDelta: (text: string) => void,
  ): Promise<{ answer: string, code: string | null, model?: string, finishReason?: string, truncated?: boolean, usage?: { promptTokens?: number, completionTokens?: number, totalTokens?: number } }> {
    const config = await this.config()
    const { createAIClient } = await this.load()
    const { system, messages } = this.buildAskPrompt(input)
    const signal = combineSignal(input.signal, 90_000)
    const client = createAIClient(config) as {
      generate: (msgs: ChatMessage[], opts: Record<string, unknown>) => Promise<any>
      streamEvents?: (msgs: ChatMessage[], opts: Record<string, unknown>) => AsyncIterable<{ type: string, text?: string, result?: any }>
    }
    if (typeof client.streamEvents !== 'function') {
      const full = await this.ask(input)
      if (full.answer) onDelta(full.answer)
      return full
    }
    let content = ''
    let doneResult: { model?: string, finishReason?: string, usage?: { promptTokens?: number, completionTokens?: number, totalTokens?: number } } | undefined
    for await (const event of client.streamEvents(messages, { system, maxTokens: 1600, signal })) {
      if (event.type === 'text' && typeof event.text === 'string') {
        content += event.text
        onDelta(event.text)
      }
      else if (event.type === 'done' && event.result) {
        doneResult = event.result
      }
    }
    const finishReason = doneResult?.finishReason
    const truncated = finishReason === 'max_tokens' || finishReason === 'length'
    return {
      answer: content,
      code: extractCode(content),
      ...(doneResult?.model ? { model: doneResult.model } : {}),
      ...(finishReason ? { finishReason } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(doneResult?.usage ? { usage: doneResult.usage } : {}),
    }
  }
}
