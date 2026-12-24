import type { ChatMessage, ModelSummary, SecretStore } from './ai'
import type { LicensingOptions } from './license'
import type { McpHost } from './mcp'
import type { Preferences } from './preferences'
import type { TinkerDriverInfo } from './runner'
import type { Connection } from './targets'
import { timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { renderValue } from '@stacksjs/tinker'
import { AiNotReady, Assistant, keychain } from './ai'
import { BoxesUnavailable, listBoxes } from './boxes'
import { VERSION } from './build'
import { findLanguageServer, LanguageService, mergeCompletions, offsetAtPosition } from './language'
import { Licensing, ProRequired } from './license'
import { followLog, logCommand } from './logs'
import { mcpPrompts, mcpResources, mcpTools, tokenMatches } from './mcp'
import { DEFAULT_PREFERENCES, mergePreferences } from './preferences'
import { containerWorkdir, listContainers, listKubeContexts, listKubeNamespaces, listKubePods } from './remote'
import { Runner } from './runner'
import { canonicalProjectPath, Store } from './store'
import { commandFor, ConnectionError, projectLocalHooks, sandboxDirectory, summarize, validate } from './targets'

/**
 * Everything TinkerBelle does, as one request handler with no server of its own.
 *
 * It answers `/__tinkerbelle/*`: sessions on targets, language intelligence,
 * logs, history, the assistant, licensing, and the MCP endpoint. Whoever
 * hosts it (the framework's desktop launcher in the app, a plain server in
 * development and in tests) owns the port, the window's session cookie and
 * the Host check. This file owns none of that, which is what lets one body of
 * code run in both.
 *
 * The one path with its own credential is `/__tinkerbelle/mcp`: a host must let
 * it through without the window's cookie, and it authenticates by bearer token.
 */

const root = join(import.meta.dir, '../..')

/** Paths a host must not put behind the window's cookie. */
export const PUBLIC_PATHS = ['/__tinkerbelle/mcp']

export const CSRF_HEADER = 'x-tinkerbelle-csrf'

export interface TinkerBelleOptions {
  storePath?: string
  secrets?: SecretStore
  licensing?: LicensingOptions
  /** The origin the host is serving on, such as `http://127.0.0.1:59273`. Asked for when needed, so it may be set after the host binds. */
  origin: () => string
  /** Optional per-boot anti-CSRF token (defaults to a freshly generated 256-bit token). */
  csrfToken?: string
  /** Require explicit persisted trust before executing project-local `pantry/.bin/bun` or `.tinkerbelle/driver.{ts,js}`. Default: `true`. */
  requireProjectTrust?: boolean
}

export interface TinkerBelle {
  /** Answer a request, or return undefined for a path that is not TinkerBelle's (a page, an asset). */
  handle: (request: Request) => Promise<Response | undefined>
  /** Open a connection before the window asks, as `tinkerbelle <path>` does. Resolves with what went wrong, or an empty string. */
  open: (connection: Connection) => Promise<string>
  /** Hold a license key delivered by a `tinkerbelle://activate?key=...` deep link for the UI to consume once. */
  setPendingActivationKey: (key: string) => void
  csrfToken: string
  store: Store
  stop: () => Promise<void>
}

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024
const MAX_CONCURRENT_LOG_FOLLOWS = 4
const ACTIVATION_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/

async function readJsonBody<T>(request: Request, maxBytes = MAX_JSON_BODY_BYTES): Promise<{ ok: true, value: T } | { ok: false, status: number, error: string }> {
  const contentLength = Number(request.headers.get('content-length') ?? '')
  if (Number.isFinite(contentLength) && contentLength > maxBytes)
    return { ok: false, status: 413, error: 'Request payload is too large.' }
  let raw: string
  try {
    if (request.body) {
      const reader = request.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done)
            break
          if (!value)
            continue
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel().catch(() => {})
            return { ok: false, status: 413, error: 'Request payload is too large.' }
          }
          chunks.push(value)
        }
      }
      finally {
        try {
          reader.releaseLock()
        }
        catch {
          // Ignore.
        }
      }
      const merged = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
      }
      raw = new TextDecoder().decode(merged)
    }
    else {
      raw = await request.text()
    }
  }
  catch {
    return { ok: false, status: 400, error: 'Could not read request body.' }
  }
  if (Buffer.byteLength(raw, 'utf8') > maxBytes)
    return { ok: false, status: 413, error: 'Request payload is too large.' }
  if (!raw.trim())
    return { ok: true, value: {} as T }
  try {
    return { ok: true, value: JSON.parse(raw) as T }
  }
  catch {
    return { ok: false, status: 400, error: 'Invalid JSON body.' }
  }
}

function sanitizeConnection(raw: Record<string, unknown>): Connection | null {
  const kind = raw.kind
  if (kind === 'sandbox')
    return { kind: 'sandbox' }
  if (kind === 'local') {
    if (typeof raw.path !== 'string')
      return null
    return { kind: 'local', path: raw.path }
  }
  if (kind === 'ssh') {
    const podRaw = raw.pod && typeof raw.pod === 'object' ? raw.pod as Record<string, unknown> : undefined
    return {
      kind: 'ssh',
      host: raw.host as string,
      directory: raw.directory as string,
      ...(raw.user !== undefined ? { user: raw.user as string } : {}),
      ...(raw.port !== undefined ? { port: raw.port as number } : {}),
      ...(raw.identityFile !== undefined ? { identityFile: raw.identityFile as string } : {}),
      ...(raw.jump !== undefined ? { jump: raw.jump as string } : {}),
      ...(raw.envFile !== undefined ? { envFile: raw.envFile as string } : {}),
      ...(typeof raw.boot === 'boolean' ? { boot: raw.boot } : {}),
      ...(raw.container !== undefined ? { container: raw.container as string } : {}),
      ...(podRaw
        ? {
            pod: {
              pod: podRaw.pod as string,
              ...(podRaw.namespace !== undefined ? { namespace: podRaw.namespace as string } : {}),
              ...(podRaw.container !== undefined ? { container: podRaw.container as string } : {}),
              ...(podRaw.context !== undefined ? { context: podRaw.context as string } : {}),
              ...(podRaw.kubeconfig !== undefined ? { kubeconfig: podRaw.kubeconfig as string } : {}),
            },
          }
        : {}),
    }
  }
  if (kind === 'docker') {
    return {
      kind: 'docker',
      container: raw.container as string,
      directory: raw.directory as string,
      ...(raw.envFile !== undefined ? { envFile: raw.envFile as string } : {}),
      ...(typeof raw.boot === 'boolean' ? { boot: raw.boot } : {}),
    }
  }
  if (kind === 'kube') {
    return {
      kind: 'kube',
      pod: raw.pod as string,
      directory: raw.directory as string,
      ...(raw.namespace !== undefined ? { namespace: raw.namespace as string } : {}),
      ...(raw.container !== undefined ? { container: raw.container as string } : {}),
      ...(raw.context !== undefined ? { context: raw.context as string } : {}),
      ...(raw.kubeconfig !== undefined ? { kubeconfig: raw.kubeconfig as string } : {}),
      ...(raw.envFile !== undefined ? { envFile: raw.envFile as string } : {}),
      ...(typeof raw.boot === 'boolean' ? { boot: raw.boot } : {}),
    }
  }
  return null
}

function sanitizeSshLocator(raw: unknown): { host: string, user?: string, port?: number, identityFile?: string, jump?: string } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return null
  const r = raw as Record<string, unknown>
  return {
    host: r.host as string,
    ...(r.user !== undefined ? { user: r.user as string } : {}),
    ...(r.port !== undefined ? { port: r.port as number } : {}),
    ...(r.identityFile !== undefined ? { identityFile: r.identityFile as string } : {}),
    ...(r.jump !== undefined ? { jump: r.jump as string } : {}),
  }
}

function safeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

const BASE_SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

function json(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...BASE_SECURITY_HEADERS, ...extraHeaders },
  })
}

export async function createTinkerBelle(options: TinkerBelleOptions): Promise<TinkerBelle> {
  const store = new Store(options.storePath)
  const secrets = options.secrets ?? keychain
  const assistant = new Assistant(store, secrets)
  const licensing = new Licensing(store, secrets, options.licensing)
  const csrfToken = options.csrfToken ?? (crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', ''))
  const requireProjectTrust = options.requireProjectTrust !== false
  // Log follows are child processes with no end of their own. Whatever is still open when the app stops is stopped with it.
  const follows = new Set<{ stop: () => void }>()

  let runner: Runner | undefined
  let connection: Connection | undefined
  let language: LanguageService | undefined
  let environmentOf = ''
  let driverNote = ''
  let startupNote = ''
  let driverName = ''
  let pendingTrust: { path: string, reasons: string[] } | null = null
  let pendingActivationKey: string | null = null
  let openGeneration = 0
  let httpRunCounter = 0
  let stopped = false
  let lastLanguageRestartAt = 0
  let mcpAuthFailures: number[] = []
  // The connected app's models, asked for once per connection: names for the assistant, never rows.
  let models: ModelSummary[] = []

  const allowedOrigins = (): Set<string> => {
    const base = options.origin()
    const set = new Set<string>([base])
    if (base.includes('://127.0.0.1:'))
      set.add(base.replace('://127.0.0.1:', '://localhost:'))
    else if (base.includes('://localhost:'))
      set.add(base.replace('://localhost:', '://127.0.0.1:'))
    return set
  }

  /** Enforce Sec-Fetch-Site on all requests and same-origin + anti-CSRF header + JSON Content-Type on mutating requests. */
  const checkCsrf = (request: Request): Response | undefined => {
    const fetchSite = request.headers.get('sec-fetch-site')
    if (fetchSite !== null && fetchSite !== 'same-origin')
      return json({ error: 'Forbidden: cross-site or cross-port request rejected.' }, 403)

    if (request.method === 'GET' || request.method === 'HEAD')
      return undefined

    const allowed = allowedOrigins()
    const originHeader = request.headers.get('origin')
    if (!originHeader || !allowed.has(originHeader))
      return json({ error: 'Forbidden: cross-origin or missing Origin header.' }, 403)

    const givenToken = request.headers.get(CSRF_HEADER) ?? ''
    if (!givenToken || !safeEquals(givenToken, csrfToken))
      return json({ error: 'Forbidden: missing or invalid CSRF token.' }, 403)

    if (request.method === 'POST') {
      const contentType = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
      if (contentType !== 'application/json')
        return json({ error: 'Content-Type must be application/json.' }, 415)
    }
    else if (request.method === 'DELETE') {
      const rawCt = request.headers.get('content-type')
      const contentLength = Number(request.headers.get('content-length') ?? '0')
      if ((rawCt && rawCt.split(';')[0]!.trim().toLowerCase() !== 'application/json') || (contentLength > 0 && !rawCt))
        return json({ error: 'Content-Type must be application/json.' }, 415)
    }

    return undefined
  }

  const missingLanguageRoots = new Map<string, number>()
  const MISSING_LSP_TTL_MS = 30_000

  // Types come from the project the session is in; the sandbox has none of its own.
  function startLanguage(target: Connection, allowProjectLsp = true): LanguageService | undefined {
    // A remote project's types are on the remote. Without a local checkout there is nothing to ask.
    if (target.kind !== 'local' && target.kind !== 'sandbox')
      return undefined
    const project = target.kind === 'local' ? target.path : sandboxDirectory()
    const cacheKey = `${project}\0${allowProjectLsp ? '1' : '0'}`
    const missedAt = missingLanguageRoots.get(cacheKey)
    if (missedAt !== undefined && Date.now() - missedAt < MISSING_LSP_TTL_MS)
      return undefined
    const server = findLanguageServer(project, root, { allowProjectLsp })
    if (!server) {
      missingLanguageRoots.set(cacheKey, Date.now())
      return undefined
    }
    missingLanguageRoots.delete(cacheKey)
    const docRel = target.kind === 'local'
      ? (existsSync(join(project, 'app')) ? 'app/__tinkerbelle_scratch__.ts' : '__tinkerbelle_scratch__.ts')
      : 'scratch.ts'
    return new LanguageService(project, server, docRel)
  }

  const keyOf = (target: Connection): string => summarize(target).key

  const refreshSessionDeclarations = (activeRunner: Runner | undefined, activeLang: LanguageService | undefined, gen: number): void => {
    if (!activeRunner?.running || !activeLang?.running)
      return
    void activeRunner.complete('', 0, 2000).then((items) => {
      if (stopped || gen !== openGeneration || !activeLang.running)
        return
      const decls = items
        .filter(item => item.kind === 'variable' && /^[A-Za-z_$][\w$]*$/.test(item.label))
        .slice(0, 100)
        .map((item) => {
          const t = item.detail === 'string' || item.detail === 'number' || item.detail === 'boolean' || item.detail === 'bigint'
            ? item.detail
            : 'any'
          return `var ${item.label}: ${t};`
        })
        .join('\n')
      activeLang.setSessionDeclarations(decls)
    }).catch(() => {})
  }

  /** Start a session on a target and make it the one the window and the MCP tools use. */
  async function openConnection(
    target: Connection,
    openOpts: { trust?: boolean } = {},
  ): Promise<{ info: Awaited<Runner['ready']>, environment: string, trustRequired?: boolean, untrustedPath?: string, untrustedReasons?: string[] }> {
    const myGen = ++openGeneration
    validate(target)

    let allowProjectHooks = true
    let allowProjectLsp = true
    let isUntrustedLocal = false
    let untrustedInfo: { path: string, reasons: string[] } | null = null
    let pendingTrustToPersist: string | null = null
    if (target.kind === 'local') {
      const canonicalPath = canonicalProjectPath(target.path)
      if (openOpts.trust === true)
        pendingTrustToPersist = canonicalPath
      const hooks = projectLocalHooks(canonicalPath)
      const reasons: string[] = []
      if (hooks.hasPinnedBun)
        reasons.push('pantry/.bin/bun')
      if (hooks.hasLocalLsp)
        reasons.push('project-local home LSP binary')
      if (hooks.hasDriver)
        reasons.push('.tinkerbelle/driver')
      if (hooks.hasBunfigPreload)
        reasons.push('bunfig.toml preload')
      if (hooks.isStacks)
        reasons.push('Stacks app boot')
      const trustedNow = pendingTrustToPersist !== null || store.isProjectTrusted(canonicalPath)
      allowProjectLsp = !requireProjectTrust || trustedNow
      isUntrustedLocal = requireProjectTrust && !trustedNow
      if (requireProjectTrust && reasons.length > 0 && !trustedNow) {
        allowProjectHooks = false
        untrustedInfo = { path: canonicalPath, reasons }
      }
    }

    const command = await commandFor(target, {
      allowProjectBun: allowProjectHooks,
      allowProjectBoot: allowProjectHooks,
      isolateBunConfig: target.kind === 'local' && isUntrustedLocal,
    })
    if (pendingTrustToPersist)
      store.trustProject(pendingTrustToPersist)
    const next = new Runner(command)
    try {
      const info = await next.ready
      if (stopped || myGen !== openGeneration) {
        await next.stop()
        throw new Error('Connection superseded by a newer connect request.')
      }

      // Ask the session itself where it is: prefer native redacted config lookup (skipped for untrusted projects so
      // `@stacksjs/config` is never imported from untrusted `node_modules` before explicit user approval).
      let environment = ''
      if (allowProjectHooks) {
        const fromConfig = await next.config('app.env').catch(() => undefined)
        if (typeof fromConfig === 'string' && fromConfig) {
          environment = fromConfig
        }
        else {
          await next.run('(globalThis.config?.app?.env ?? process.env.APP_ENV ?? process.env.NODE_ENV ?? "")', (frame) => {
            const seen = frame as { type?: string, value?: { t?: string, v?: unknown } }
            if (seen.type === 'result' && seen.value?.t === 'string')
              environment = String(seen.value.v)
          }).catch(() => {})
        }
      }

      // The project's own driver, if it has one and the project is trusted.
      let driver: TinkerDriverInfo | null = null
      let driverError = ''
      if (allowProjectHooks) {
        try {
          driver = await next.loadDriver()
        }
        catch (error) {
          driverError = error instanceof Error ? error.message : 'The driver failed.'
        }
      }
      else if (untrustedInfo) {
        driverError = `Project not trusted yet (skipped ${untrustedInfo.reasons.join(' and ')}). Trust this project to enable them.`
      }

      if (stopped || myGen !== openGeneration) {
        await next.stop()
        throw new Error('Connection superseded by a newer connect request.')
      }

      const nextModels = allowProjectHooks ? await next.models().catch(() => []) : []
      if (stopped || myGen !== openGeneration) {
        await next.stop()
        throw new Error('Connection superseded by a newer connect request.')
      }

      const summary = summarize(target)
      try {
        store.touchConnection({
          key: summary.key,
          kind: summary.kind,
          label: summary.label,
          path: summary.path,
          where: summary.where,
          ...(environment ? { environment } : {}),
          spec: target,
        })
      }
      catch {
        // Do not tear down a healthy connection if recent-history persistence hits a transient SQLite error.
      }

      const previousRunner = runner
      const previousLanguage = language
      driverNote = driverError ? (allowProjectHooks ? `.tinkerbelle/driver could not be loaded: ${driverError}` : driverError) : ''
      driverName = driver?.name ?? ''
      startupNote = ''
      pendingTrust = untrustedInfo
      runner = next
      connection = target
      language = startLanguage(target, allowProjectLsp)
      lastLanguageRestartAt = Date.now()
      environmentOf = environment
      models = nextModels

      // Stop replaced runner & LSP cleanly after swapping active references.
      previousLanguage?.stop()
      if (previousRunner)
        await previousRunner.stop().catch(() => {})

      if (driverNote)
        info.warnings = [...info.warnings, driverNote]
      return {
        info,
        environment,
        ...(untrustedInfo ? { trustRequired: true, untrustedPath: untrustedInfo.path, untrustedReasons: untrustedInfo.reasons } : {}),
      }
    }
    catch (error) {
      await next.stop()
      throw error
    }
  }

  async function resetActiveSession(): Promise<{ ok: boolean, restarted: boolean }> {
    if (!runner?.running || !connection)
      throw new Error('No session is open.')
    const res = await runner.reset()
    if (res.supported) {
      language?.setSessionDeclarations('')
      return { ok: res.ok, restarted: false }
    }
    // Older target without `{ op: 'reset' }`: transparently reconnect to achieve a clean state.
    await openConnection(connection)
    return { ok: true, restarted: true }
  }

  // MCP: off until the person turns it on, and behind a token of its own.
  const mcpHost: McpHost = {
    current: () => connection ? { connection, environment: environmentOf, running: Boolean(runner?.running) } : undefined,
    open: async (key) => {
      if (key === 'sandbox')
        return openConnection({ kind: 'sandbox' })
      const known = store.connectionByKey(key)
      if (!known?.spec)
        throw new ConnectionError(`No connection named ${key}. Call list_connections for the keys.`)
      if ((known.spec as Connection).kind !== 'local')
        await licensing.require('remote')
      return openConnection(known.spec as Connection)
    },
    disconnect: async () => {
      openGeneration++
      const prevRunner = runner
      language?.stop()
      language = undefined
      runner = undefined
      connection = undefined
      models = []
      driverName = ''
      driverNote = ''
      environmentOf = ''
      pendingTrust = null
      if (prevRunner)
        await prevRunner.stop().catch(() => {})
    },
    run: (code, onFrame, runOpts) => {
      if (!runner?.running)
        return Promise.reject(new Error('No session is open.'))
      const ran = connection
      let ok = false
      let durationMs: number | null = null
      return runner.run(code, (frame) => {
        const seen = frame as { type?: string, ok?: boolean, durationMs?: number }
        if (seen.type === 'done')
          ok = seen.ok === true
        if (seen.type === 'result' || seen.type === 'error')
          durationMs = seen.durationMs ?? null
        onFrame(frame)
      }, runOpts).then(() => {
        if (!stopped && ran)
          store.recordRun(keyOf(ran), code, ok, durationMs)
      })
    },
    models: () => models,
    routes: async () => {
      if (!runner?.running)
        throw new Error('No session is open.')
      return runner.routes()
    },
    schema: async (table) => {
      if (!runner?.running)
        throw new Error('No session is open.')
      return runner.schema(table)
    },
    config: async (section) => {
      if (!runner?.running)
        throw new Error('No session is open.')
      return runner.config(section)
    },
    sql: async (query, params, sqlOpts) => {
      if (!runner?.running)
        throw new Error('No session is open.')
      const activeRunner = runner
      const activeConn = connection
      try {
        const result = await activeRunner.sql(query, params, sqlOpts)
        if (!stopped && activeConn)
          store.recordSqlRun(keyOf(activeConn), query, params, true, result.durationMs ?? null)
        return result
      }
      catch (error) {
        if (!stopped && activeConn)
          store.recordSqlRun(keyOf(activeConn), query, params, false, null)
        throw error
      }
    },
    explain: async (query, params) => {
      if (!runner?.running)
        throw new Error('No session is open.')
      return runner.explain(query, params)
    },
    queue: async (limit) => {
      if (!runner?.running)
        throw new Error('No session is open.')
      return runner.queue(limit)
    },
    cache: async (cacheOpts) => {
      if (!runner?.running)
        throw new Error('No session is open.')
      return runner.cache(cacheOpts)
    },
    features: async () => {
      if (!runner?.running)
        throw new Error('No session is open.')
      return runner.features()
    },
    complete: async (code, cursor) => {
      if (!runner?.running)
        throw new Error('No session is open.')
      return runner.complete(code, cursor)
    },
    panels: async () => {
      if (!runner?.running)
        throw new Error('No session is open.')
      return runner.panels()
    },
    reset: () => resetActiveSession(),
    cancel: async (id) => {
      if (!runner?.running)
        throw new Error('No session is open.')
      return runner.cancel(id)
    },
  }
  let mcpToken: string | null = null
  if (store.setting('mcp.enabled', false)) {
    try {
      mcpToken = await secrets.get('mcp.token')
    }
    catch {
      mcpToken = null
    }
  }
  // Lazily construct the MCP server from subpath `@stacksjs/ai/mcp-server` so we never pull the full `@stacksjs/ai` barrel.
  let mcpServerPromise: Promise<{ handle: (request: Request) => Promise<Response> }> | undefined
  const getMcpServer = (): Promise<{ handle: (request: Request) => Promise<Response> }> => {
    if (!mcpServerPromise) {
      const pending = (async () => {
        const { createMCPServer } = await import('@stacksjs/ai/mcp-server')
        return createMCPServer({
          name: 'tinkerbelle',
          version: VERSION,
          allowedOrigins: [...allowedOrigins()],
          instructions: 'Run TypeScript in the apps TinkerBelle is connected to. Call list_connections first. Never set confirm_production unless the person asked for production in so many words.',
          authenticate: (request) => {
            const now = Date.now()
            mcpAuthFailures = mcpAuthFailures.filter(ts => now - ts < 60_000)
            // Enforce rate-limit BEFORE verifying token so brute-force floods are throttled immediately.
            if (mcpAuthFailures.length >= 20)
              return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '60' } })
            if (mcpToken && tokenMatches(request.headers.get('authorization'), mcpToken))
              return { tinkerbelle: true }
            mcpAuthFailures.push(now)
            return new Response('Unauthorized', { status: 401 })
          },
          tools: mcpTools(mcpHost, store, renderValue) as never,
          resources: mcpResources(mcpHost, store) as never,
          prompts: mcpPrompts(mcpHost) as never,
        })
      })()
      pending.catch(() => {
        if (mcpServerPromise === pending)
          mcpServerPromise = undefined
      })
      mcpServerPromise = pending
    }
    return mcpServerPromise
  }

  async function api(request: Request, path: string): Promise<Response> {
    const csrfRejected = checkCsrf(request)
    if (csrfRejected)
      return csrfRejected

    if (path === '/__tinkerbelle/state' && request.method === 'GET') {
      const activationKey = pendingActivationKey
      const note = startupNote
      startupNote = ''
      return json({
        version: VERSION,
        connection: connection ? { ...summarize(connection), environment: environmentOf } : null,
        running: Boolean(runner?.running),
        activeRunId: runner?.activeRunId ?? null,
        platform: process.platform,
        recent: store.recentConnections(),
        // Said once: why the project named on the command line did not open.
        note,
        csrfToken,
        pendingTrust,
        ...(activationKey ? { pendingActivationKey: activationKey } : {}),
      }, 200, { [CSRF_HEADER]: csrfToken })
    }

    if (path === '/__tinkerbelle/recent' && request.method === 'DELETE') {
      const key = new URL(request.url).searchParams.get('key')
      if (!key)
        return json({ error: 'Name the recent connection key to remove.' }, 400)
      store.forgetConnection(key)
      return json({ ok: true, recent: store.recentConnections() })
    }

    if (path === '/__tinkerbelle/trust') {
      if (request.method === 'GET') {
        const queryPath = new URL(request.url).searchParams.get('path')
        return json({
          trusted: store.trustedProjects(),
          pendingTrust,
          ...(queryPath ? { isTrusted: store.isProjectTrusted(queryPath) } : {}),
        })
      }
      if (request.method === 'POST') {
        const parsed = await readJsonBody<{ path?: unknown, trusted?: unknown }>(request)
        if (!parsed.ok)
          return json({ error: parsed.error }, parsed.status)
        const body = parsed.value
        if (!body || typeof body.path !== 'string' || !body.path.trim())
          return json({ error: 'Provide a project path.' }, 400)
        const canonical = canonicalProjectPath(body.path)
        if (body.trusted !== false && !existsSync(canonical))
          return json({ error: 'Project directory does not exist.' }, 400)
        const trustedList = body.trusted === false
          ? store.untrustProject(canonical)
          : store.trustProject(canonical)
        if (body.trusted !== false && pendingTrust?.path === canonical)
          pendingTrust = null
        return json({ ok: true, path: canonical, trusted: body.trusted !== false, trustedProjects: trustedList })
      }
    }

    if (path === '/__tinkerbelle/connect' && request.method === 'POST') {
      const parsed = await readJsonBody<Record<string, unknown>>(request)
      if (!parsed.ok)
        return json({ error: parsed.error }, parsed.status)
      const body = parsed.value
      const sanitized = body && typeof body === 'object' ? sanitizeConnection(body) : null
      if (!sanitized)
        return json({ error: 'Name a sandbox, a local project, or a remote target.' }, 400)
      try {
        if (sanitized.kind !== 'sandbox' && sanitized.kind !== 'local')
          await licensing.require('remote')
        const opened = await openConnection(sanitized, { trust: body.trust === true })
        return json({
          connection: { ...summarize(sanitized), environment: opened.environment },
          session: opened.info,
          recent: store.recentConnections(),
          ...(opened.trustRequired ? { trustRequired: true, untrustedPath: opened.untrustedPath, untrustedReasons: opened.untrustedReasons } : {}),
        })
      }
      catch (error) {
        if (error instanceof ProRequired)
          return json({ error: error.message, needsPro: error.feature }, 402)
        return json({ error: error instanceof Error ? error.message : String(error) }, error instanceof ConnectionError ? 422 : 502)
      }
    }

    if (path === '/__tinkerbelle/ping' && request.method === 'GET') {
      if (!runner?.running)
        return json({ ok: false, running: false }, 409)
      try {
        await runner.ping(4000)
        return json({ ok: true, running: true })
      }
      catch (error) {
        return json({ ok: false, running: false, error: error instanceof Error ? error.message : String(error) }, 502)
      }
    }

    if (path === '/__tinkerbelle/reconnect' && request.method === 'POST') {
      if (!connection)
        return json({ error: 'No connection is open to reconnect.' }, 409)
      const target = connection
      try {
        const opened = await openConnection(target)
        return json({
          connection: { ...summarize(target), environment: opened.environment },
          session: opened.info,
          recent: store.recentConnections(),
        })
      }
      catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, error instanceof ConnectionError ? 422 : 502)
      }
    }

    if (path === '/__tinkerbelle/run' && request.method === 'POST') {
      const parsed = await readJsonBody<{ code?: unknown, settle?: unknown, sandbox?: unknown, readOnly?: unknown, timeoutMs?: unknown }>(request)
      if (!parsed.ok)
        return json({ error: parsed.error }, parsed.status)
      const body = parsed.value
      if (!body || typeof body.code !== 'string')
        return json({ error: 'Send the code to run.' }, 400)
      if (!runner?.running)
        return json({ error: 'No session is open. Connect to a project or the sandbox first.' }, 409)

      const active = runner
      const activeLang = language
      const myGen = openGeneration
      const runId = `http-${++httpRunCounter}`
      const settle = typeof body.settle === 'boolean' ? body.settle : undefined
      const sandbox = body.sandbox === true
      const readOnly = body.readOnly === true
      const rawTimeout = typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs) ? Math.floor(body.timeoutMs) : undefined
      const timeoutMs = rawTimeout !== undefined ? Math.min(Math.max(1000, rawTimeout), 300_000) : undefined
      const encoder = new TextEncoder()
      // One JSON frame per line, flushed as each arrives, so output shows while the code is still running.
      let streamClosed = Boolean(request.signal?.aborted)
      let finished = streamClosed
      const onRequestAbort = (): void => {
        streamClosed = true
        if (!finished)
          void active.cancel(runId).catch(() => {})
      }
      if (!streamClosed)
        request.signal?.addEventListener?.('abort', onRequestAbort, { once: true })
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (streamClosed) {
            try {
              controller.close()
            }
            catch {
              // Already closed.
            }
            return
          }
          let ok = false
          let durationMs: number | null = null
          const send = (frame: unknown): void => {
            const seen = frame as { type?: string, ok?: boolean, durationMs?: number }
            if (seen.type === 'done')
              ok = seen.ok === true
            if (seen.type === 'result' || seen.type === 'error')
              durationMs = seen.durationMs ?? null
            if (streamClosed)
              return
            try {
              controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`))
            }
            catch {
              streamClosed = true
            }
          }
          const ran = connection
          active.run(body.code as string, send, {
            id: runId,
            ...(settle !== undefined ? { settle } : {}),
            ...(sandbox ? { sandbox: true } : {}),
            ...(readOnly ? { readOnly: true } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          })
            .then(() => {
              if (!stopped && ran)
                store.recordRun(keyOf(ran), body.code as string, ok, durationMs)
              if (!stopped && ok)
                refreshSessionDeclarations(active, activeLang, myGen)
            })
            .catch(error => send({ type: 'agent-error', message: error instanceof Error ? error.message : String(error) }))
            .finally(() => {
              finished = true
              request.signal?.removeEventListener?.('abort', onRequestAbort)
              if (!streamClosed) {
                streamClosed = true
                try {
                  controller.close()
                }
                catch {
                  // Stream already closed by client abort.
                }
              }
            })
        },
        cancel() {
          streamClosed = true
          request.signal?.removeEventListener?.('abort', onRequestAbort)
          if (!finished)
            void active.cancel(runId).catch(() => {})
        },
      })
      return new Response(stream, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', ...BASE_SECURITY_HEADERS } })
    }

    if (path === '/__tinkerbelle/cancel' && request.method === 'POST') {
      if (!runner?.running)
        return json({ error: 'No session is open.' }, 409)
      const parsed = await readJsonBody<{ id?: unknown }>(request)
      if (!parsed.ok)
        return json({ error: parsed.error }, parsed.status)
      const body = parsed.value
      const id = typeof body?.id === 'string' && body.id ? body.id : undefined
      try {
        const result = await runner.cancel(id)
        return json(result)
      }
      catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 502)
      }
    }

    if (path === '/__tinkerbelle/reset' && request.method === 'POST') {
      if (!runner?.running || !connection)
        return json({ error: 'No session is open.' }, 409)
      try {
        const result = await resetActiveSession()
        return json(result)
      }
      catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 502)
      }
    }

    if (path === '/__tinkerbelle/driver/reload' && request.method === 'POST') {
      if (!runner?.running)
        return json({ error: 'No session is open.' }, 409)
      if (connection?.kind === 'local' && requireProjectTrust && !store.isProjectTrusted(connection.path))
        return json({ error: 'Trust this project before loading its driver.', needsTrust: true, path: canonicalProjectPath(connection.path) }, 403)
      const activeRunner = runner
      const myGen = openGeneration
      try {
        const driver = await activeRunner.loadDriver({ reload: true })
        const nextModels = await activeRunner.models().catch(() => null)
        if (myGen === openGeneration) {
          driverName = driver?.name ?? ''
          driverNote = ''
          if (nextModels)
            models = nextModels
        }
        return json({ driver })
      }
      catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 502)
      }
    }

    if (path === '/__tinkerbelle/complete' && request.method === 'POST') {
      if (!runner?.running)
        return json({ error: 'No session is open.' }, 409)
      const parsed = await readJsonBody<{ code?: unknown, cursor?: unknown }>(request)
      if (!parsed.ok)
        return json({ error: parsed.error }, parsed.status)
      const body = parsed.value
      if (!body || typeof body.code !== 'string')
        return json({ error: 'Send the code to complete.' }, 400)
      const cursor = typeof body.cursor === 'number' && Number.isFinite(body.cursor) ? body.cursor : undefined
      try {
        const items = await runner.complete(body.code, cursor)
        return json({ items })
      }
      catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error), items: [] }, 502)
      }
    }

    if (path === '/__tinkerbelle/language/restart' && request.method === 'POST') {
      missingLanguageRoots.clear()
      language?.stop()
      language = undefined
      if (connection) {
        const allowProjectLsp = connection.kind !== 'local' || !requireProjectTrust || store.isProjectTrusted(connection.path)
        language = startLanguage(connection, allowProjectLsp)
        lastLanguageRestartAt = Date.now()
      }
      return json({ ok: true, available: Boolean(language?.running) })
    }

    if (path === '/__tinkerbelle/language' && request.method === 'POST') {
      const parsed = await readJsonBody<{ op?: string, text?: unknown, line?: unknown, column?: unknown, endLine?: unknown, endColumn?: unknown, newName?: unknown, tabSize?: unknown, insertSpaces?: unknown }>(request)
      if (!parsed.ok)
        return json({ error: parsed.error }, parsed.status)
      const body = parsed.value
      if (!body || typeof body.text !== 'string')
        return json({ error: 'Send the buffer text.' }, 400)
      // Automatically restart the language server if it crashed (bounded to once per 5 seconds).
      if (connection && (!language || !language.running) && Date.now() - lastLanguageRestartAt > 5_000) {
        lastLanguageRestartAt = Date.now()
        const allowProjectLsp = connection.kind !== 'local' || !requireProjectTrust || store.isProjectTrusted(connection.path)
        language = startLanguage(connection, allowProjectLsp)
      }
      const at = { line: Number(body.line) || 0, column: Number(body.column) || 0 }
      if (body.op === 'complete') {
        const cursor = offsetAtPosition(body.text, at)
        const [lspResult, runtimeResult] = await Promise.allSettled([
          language?.running ? language.complete(body.text, at, request.signal) : Promise.resolve([]),
          runner?.running ? runner.complete(body.text, cursor) : Promise.resolve([]),
        ])
        const lspItems = lspResult.status === 'fulfilled' ? lspResult.value : []
        const runtimeItems = runtimeResult.status === 'fulfilled' ? runtimeResult.value : []
        const available = Boolean(language?.running || runner?.running)
        return json({ available, items: mergeCompletions(lspItems, runtimeItems) })
      }
      if (!language?.running)
        return json({ available: false, items: [], diagnostics: [], hover: null })
      try {
        if (body.op === 'hover')
          return json({ available: true, hover: await language.hover(body.text, at, request.signal) })
        if (body.op === 'signature')
          return json({ available: true, signature: await language.signature(body.text, at, request.signal) })
        if (body.op === 'diagnostics')
          return json({ available: true, diagnostics: await language.diagnostics(body.text, request.signal) })
        if (body.op === 'formatting')
          return json({ available: true, edits: await language.formatting(body.text, { tabSize: Number(body.tabSize) || 2, insertSpaces: body.insertSpaces !== false }, request.signal) })
        if (body.op === 'definition')
          return json({ available: true, locations: await language.definition(body.text, at, request.signal) })
        if (body.op === 'codeAction')
          return json({ available: true, actions: await language.codeActions(body.text, at, { line: Number(body.endLine ?? at.line) || 0, column: Number(body.endColumn ?? at.column) || 0 }, request.signal) })
        if (body.op === 'inlayHints')
          return json({ available: true, hints: await language.inlayHints(body.text, request.signal) })
        if (body.op === 'documentSymbols')
          return json({ available: true, symbols: await language.documentSymbols(body.text, request.signal) })
        if (body.op === 'rename' && typeof body.newName === 'string' && body.newName.trim())
          return json({ available: true, edits: await language.rename(body.text, at, body.newName.trim(), request.signal) })
        return json({ error: 'Unknown language request.' }, 400)
      }
      catch (error) {
        return json({ available: false, error: error instanceof Error ? error.message : String(error), items: [], diagnostics: [], hover: null })
      }
    }

    if (path === '/__tinkerbelle/boxes' && request.method === 'POST') {
      const parsed = await readJsonBody<{ environment?: unknown }>(request)
      if (!parsed.ok)
        return json({ error: parsed.error }, parsed.status)
      const body = parsed.value
      // The project to ask: the one that is open, or the last Stacks project that was.
      const project = connection?.kind === 'local'
        ? connection.path
        : store.recentConnections(30).find(item => item.kind === 'local' && item.path)?.path
      if (!project)
        return json({ error: 'Open a Stacks project locally first. Its deploys are read from it.' }, 409)
      if (requireProjectTrust && !store.isProjectTrusted(project)) {
        const canonical = canonicalProjectPath(project)
        return json({ error: 'Trust this project before listing its deploys.', needsTrust: true, path: canonical }, 403)
      }
      try {
        const listed = await listBoxes(project, typeof body?.environment === 'string' && body.environment ? body.environment : 'production', 30_000, request.signal)
        return json({ project, ...listed })
      }
      catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, error instanceof BoxesUnavailable ? 422 : 502)
      }
    }

    if (path === '/__tinkerbelle/discover' && request.method === 'POST') {
      const parsed = await readJsonBody<{ what?: string, ssh?: unknown, context?: string, namespace?: string, kubeconfig?: string, container?: string }>(request)
      if (!parsed.ok)
        return json({ error: parsed.error }, parsed.status)
      const body = parsed.value
      if (!body || typeof body !== 'object')
        return json({ error: 'Say what to list.' }, 400)
      try {
        await licensing.require('remote')
        let sshTarget: { host: string, user?: string, port?: number, identityFile?: string, jump?: string } | undefined
        if (body.ssh !== undefined && body.ssh !== null) {
          const clean = sanitizeSshLocator(body.ssh)
          if (!clean)
            throw new ConnectionError('The SSH target is not valid.')
          validate({ ...clean, kind: 'ssh', directory: '/' })
          sshTarget = clean
        }
        if (body.what === 'containers')
          return json({ containers: await listContainers(sshTarget, request.signal) })
        if (body.what === 'workdir' && body.container) {
          validate({ kind: 'docker', directory: '/', container: body.container })
          return json({ workdir: await containerWorkdir(body.container, sshTarget, request.signal) ?? null })
        }
        const locator = { context: body.context, namespace: body.namespace, kubeconfig: body.kubeconfig }
        if (sshTarget)
          validate({ ...sshTarget, kind: 'ssh', directory: '/', pod: { pod: 'x', ...locator } })
        else
          validate({ kind: 'kube', directory: '/', pod: 'x', ...locator })
        if (body.what === 'contexts')
          return json({ contexts: await listKubeContexts(body.kubeconfig, sshTarget, request.signal) })
        if (body.what === 'namespaces')
          return json({ namespaces: await listKubeNamespaces(locator, sshTarget, request.signal) })
        if (body.what === 'pods')
          return json({ pods: await listKubePods(locator, sshTarget, request.signal) })
        return json({ error: 'Unknown list.' }, 400)
      }
      catch (error) {
        if (error instanceof ProRequired)
          return json({ error: error.message, needsPro: error.feature }, 402)
        return json({ error: error instanceof Error ? error.message : String(error) }, error instanceof ConnectionError ? 422 : 502)
      }
    }

    if (path === '/__tinkerbelle/mcp-settings/rotate' && request.method === 'POST') {
      const address = `${options.origin()}/__tinkerbelle/mcp`
      if (!mcpToken)
        return json({ error: 'Enable MCP before rotating its bearer token.' }, 409)
      if (!(await licensing.entitlements()).pro)
        return json({ error: new ProRequired('mcp').message, needsPro: 'mcp' }, 402)
      const nextToken = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '')
      try {
        await secrets.set('mcp.token', nextToken)
      }
      catch (error) {
        return json({ error: `Could not save the MCP token in the OS keychain: ${error instanceof Error ? error.message : String(error)}` }, 502)
      }
      mcpToken = nextToken
      store.setSetting('mcp.enabled', true)
      return json({ enabled: true, address, token: nextToken })
    }

    if (path === '/__tinkerbelle/mcp-audit' && request.method === 'GET') {
      const limit = Number(new URL(request.url).searchParams.get('limit') ?? 50)
      return json({ entries: store.mcpAuditLog(Number.isFinite(limit) ? limit : 50) })
    }

    if (path === '/__tinkerbelle/mcp-settings') {
      const address = `${options.origin()}/__tinkerbelle/mcp`
      if (request.method === 'GET')
        return json({ enabled: Boolean(mcpToken), address })
      if (request.method === 'POST') {
        const parsed = await readJsonBody<{ enabled?: unknown }>(request)
        if (!parsed.ok)
          return json({ error: parsed.error }, parsed.status)
        const body = parsed.value
        if (!body || typeof body.enabled !== 'boolean')
          return json({ error: 'Send { "enabled": true | false }.' }, 400)
        if (body.enabled === true && !(await licensing.entitlements()).pro)
          return json({ error: new ProRequired('mcp').message, needsPro: 'mcp' }, 402)
        if (body.enabled === true) {
          // A fresh token each time it is turned on: write to keychain BEFORE flipping in-memory state.
          const nextToken = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '')
          try {
            await secrets.set('mcp.token', nextToken)
          }
          catch (error) {
            return json({ error: `Could not save the MCP token in the OS keychain: ${error instanceof Error ? error.message : String(error)}` }, 502)
          }
          mcpToken = nextToken
          store.setSetting('mcp.enabled', true)
          return json({ enabled: true, address, token: nextToken })
        }
        mcpToken = null
        await secrets.delete('mcp.token').catch(() => {})
        store.setSetting('mcp.enabled', false)
        return json({ enabled: false, address })
      }
    }

    if (path === '/__tinkerbelle/panels' && request.method === 'GET') {
      if (!runner?.running)
        return json({ error: 'Open a project first.' }, 409)
      try {
        const panels = await runner.panels()
        return json({ panels, driver: driverName })
      }
      catch (error) {
        return json({ panels: [], driver: driverName, error: error instanceof Error ? error.message : String(error) })
      }
    }

    if (path === '/__tinkerbelle/routes' && request.method === 'GET') {
      if (!runner?.running)
        return json({ error: 'Open a project first.' }, 409)
      try {
        const routes = await runner.routes()
        return json({ routes })
      }
      catch (error) {
        return json({ routes: [], error: error instanceof Error ? error.message : String(error) }, 502)
      }
    }

    if (path === '/__tinkerbelle/schema' && request.method === 'GET') {
      if (!runner?.running)
        return json({ error: 'Open a project first.' }, 409)
      const table = new URL(request.url).searchParams.get('table') || undefined
      try {
        const tables = await runner.schema(table)
        return json({ tables })
      }
      catch (error) {
        return json({ tables: [], error: error instanceof Error ? error.message : String(error) }, 502)
      }
    }

    if (path === '/__tinkerbelle/config' && request.method === 'GET') {
      if (!runner?.running)
        return json({ error: 'Open a project first.' }, 409)
      const section = new URL(request.url).searchParams.get('section') || undefined
      try {
        const config = await runner.config(section)
        return json({ config: config ?? null, ...(section ? { section } : {}) })
      }
      catch (error) {
        return json({ config: null, error: error instanceof Error ? error.message : String(error) }, 502)
      }
    }

    if (path === '/__tinkerbelle/sql' && request.method === 'POST') {
      if (!runner?.running)
        return json({ error: 'Open a project first.' }, 409)
      const parsed = await readJsonBody<{ query?: unknown, params?: unknown, sandbox?: unknown, readOnly?: unknown, timeoutMs?: unknown }>(request)
      if (!parsed.ok)
        return json({ error: parsed.error }, parsed.status)
      const body = parsed.value
      if (!body || typeof body.query !== 'string' || !body.query.trim())
        return json({ error: 'Send a SQL query to run.' }, 400)
      const params = Array.isArray(body.params) ? body.params : undefined
      const rawTimeout = typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs) ? Math.floor(body.timeoutMs) : undefined
      const timeoutMs = rawTimeout !== undefined ? Math.min(Math.max(1000, rawTimeout), 300_000) : undefined
      const activeRunner = runner
      const activeConn = connection
      try {
        const result = await activeRunner.sql(body.query, params, {
          ...(body.sandbox === true ? { sandbox: true } : {}),
          ...(body.readOnly === true ? { readOnly: true } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        })
        if (!stopped && activeConn)
          store.recordSqlRun(keyOf(activeConn), body.query, params, true, result.durationMs ?? null)
        return json(result)
      }
      catch (error) {
        if (!stopped && activeConn)
          store.recordSqlRun(keyOf(activeConn), body.query, params, false, null)
        return json({ error: error instanceof Error ? error.message : String(error) }, 422)
      }
    }

    if (path === '/__tinkerbelle/explain' && request.method === 'POST') {
      if (!runner?.running)
        return json({ error: 'Open a project first.' }, 409)
      const parsed = await readJsonBody<{ query?: unknown, params?: unknown }>(request)
      if (!parsed.ok)
        return json({ error: parsed.error }, parsed.status)
      const body = parsed.value
      if (!body || typeof body.query !== 'string' || !body.query.trim())
        return json({ error: 'Send a SQL query to explain.' }, 400)
      const params = Array.isArray(body.params) ? body.params : undefined
      try {
        const result = await runner.explain(body.query, params)
        return json(result)
      }
      catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 422)
      }
    }

    if (path === '/__tinkerbelle/queue' && request.method === 'GET') {
      if (!runner?.running)
        return json({ error: 'Open a project first.' }, 409)
      const rawLimit = Number(new URL(request.url).searchParams.get('limit'))
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 20
      try {
        const status = await runner.queue(limit)
        return json({ status })
      }
      catch (error) {
        return json({ status: null, error: error instanceof Error ? error.message : String(error) }, 502)
      }
    }

    if (path === '/__tinkerbelle/cache' && request.method === 'GET') {
      if (!runner?.running)
        return json({ error: 'Open a project first.' }, 409)
      const sp = new URL(request.url).searchParams
      const key = sp.get('key') || undefined
      const prefix = sp.get('prefix') || undefined
      const rawLimit = Number(sp.get('limit'))
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50
      try {
        const result = await runner.cache({ key, prefix, limit })
        return json({ result })
      }
      catch (error) {
        return json({ result: null, error: error instanceof Error ? error.message : String(error) }, 502)
      }
    }

    if (path === '/__tinkerbelle/features' && request.method === 'GET') {
      if (!runner?.running)
        return json({ error: 'Open a project first.' }, 409)
      try {
        const features = await runner.features()
        return json({ features })
      }
      catch (error) {
        return json({ features: [], error: error instanceof Error ? error.message : String(error) }, 502)
      }
    }

    if (path === '/__tinkerbelle/workspace') {
      // What the window keeps between launches: its open buffers and how it looks.
      if (request.method === 'GET')
        return json({ tabs: store.setting('workspace.tabs', null), active: store.setting('workspace.active', null), ui: store.setting('workspace.ui', {}) })
      if (request.method === 'POST') {
        const parsed = await readJsonBody<{ tabs?: unknown, active?: unknown, ui?: unknown }>(request)
        if (!parsed.ok)
          return json({ error: parsed.error }, parsed.status)
        const body = parsed.value
        if (!body || typeof body !== 'object')
          return json({ error: 'Nothing was sent.' }, 400)
        if (Array.isArray(body.tabs)) {
          const tabs = body.tabs.slice(0, 40)
            .filter(tab => tab && typeof tab === 'object' && typeof (tab as { code?: unknown }).code === 'string')
            .map(tab => ({ id: String((tab as { id?: unknown }).id ?? '').slice(0, 40), title: String((tab as { title?: unknown }).title ?? '').slice(0, 80), code: ((tab as { code: string }).code).slice(0, 400_000) }))
          store.setSetting('workspace.tabs', tabs)
        }
        if (typeof body.active === 'string')
          store.setSetting('workspace.active', body.active.slice(0, 40))
        if (body.ui && typeof body.ui === 'object') {
          const ui = body.ui as { theme?: unknown, fontSize?: unknown }
          store.setSetting('workspace.ui', {
            theme: ui.theme === 'light' || ui.theme === 'dark' ? ui.theme : 'system',
            fontSize: Math.min(22, Math.max(10, Number(ui.fontSize) || 13)),
          })
        }
        return json({ ok: true })
      }
    }

    if (path === '/__tinkerbelle/preferences/reset' && request.method === 'POST') {
      store.setSetting('preferences', DEFAULT_PREFERENCES)
      store.setSetting('workspace.ui', { theme: DEFAULT_PREFERENCES.theme, fontSize: DEFAULT_PREFERENCES.fontSize })
      return json(DEFAULT_PREFERENCES)
    }

    if (path === '/__tinkerbelle/preferences') {
      // What Settings changes. A window that was open before this build kept its look in the workspace, so that is where a first read starts.
      const stored = (): Preferences => mergePreferences(store.setting('workspace.ui', {}) as Partial<Preferences>, store.setting('preferences', {}))
      if (request.method === 'GET')
        return json(stored(), 200, { [CSRF_HEADER]: csrfToken })
      if (request.method === 'POST') {
        const parsed = await readJsonBody<unknown>(request)
        if (!parsed.ok)
          return json({ error: parsed.error }, parsed.status)
        const body = parsed.value
        if (!body || typeof body !== 'object' || Array.isArray(body))
          return json({ error: 'Nothing was sent.' }, 400)
        const next = mergePreferences(stored(), body)
        store.setSetting('preferences', next)
        store.setSetting('workspace.ui', { theme: next.theme, fontSize: next.fontSize })
        return json(next)
      }
    }

    if (path === '/__tinkerbelle/license/consume' && request.method === 'POST') {
      const pendingKey = pendingActivationKey
      pendingActivationKey = null
      return json({ pendingActivationKey: pendingKey })
    }

    if (path === '/__tinkerbelle/license') {
      if (request.method === 'GET') {
        const entitlements = await licensing.entitlements(new URL(request.url).searchParams.get('fresh') === '1')
        const consume = new URL(request.url).searchParams.get('consume') === '1'
        const pendingKey = pendingActivationKey
        if (consume)
          pendingActivationKey = null
        return json({ ...entitlements, ...(pendingKey ? { pendingActivationKey: pendingKey } : {}) })
      }
      if (request.method === 'POST') {
        const parsed = await readJsonBody<{ key?: unknown, email?: unknown }>(request)
        if (!parsed.ok)
          return json({ error: parsed.error }, parsed.status)
        const body = parsed.value
        if (!body || typeof body.key !== 'string')
          return json({ error: 'Enter your license key.' }, 400)
        const email = typeof body.email === 'string' && body.email.trim() ? body.email.trim() : undefined
        const result = await licensing.activate(body.key, email)
        if (result.ok)
          pendingActivationKey = null
        return json(result, result.ok ? 200 : result.reason === 'device-limit' ? 409 : 422)
      }
      if (request.method === 'DELETE') {
        const localOnly = new URL(request.url).searchParams.get('localOnly') === '1'
        const released = await licensing.release({ localOnly })
        return json(released, released.error ? 502 : 200)
      }
    }

    if (path === '/__tinkerbelle/sql/history' && request.method === 'GET') {
      const url = new URL(request.url)
      const all = url.searchParams.get('scope') === 'all'
      const limit = Number(url.searchParams.get('limit') ?? 50)
      return json({ entries: store.sqlHistory(all ? undefined : (connection ? keyOf(connection) : undefined), Number.isFinite(limit) ? limit : 50) })
    }

    if (path === '/__tinkerbelle/ai/models' && request.method === 'GET') {
      const rawProvider = new URL(request.url).searchParams.get('provider')
      const provider = rawProvider === 'anthropic' || rawProvider === 'openai' || rawProvider === 'ollama' ? rawProvider : undefined
      return json(await assistant.listModels(provider))
    }

    if (path === '/__tinkerbelle/ai/history') {
      const connKey = connection ? keyOf(connection) : 'sandbox'
      if (request.method === 'GET')
        return json({ messages: store.chatMessages(connKey) })
      if (request.method === 'DELETE') {
        store.clearChatMessages(connKey)
        return json({ ok: true })
      }
    }

    if (path === '/__tinkerbelle/models' && request.method === 'GET') {
      if (new URL(request.url).searchParams.get('refresh') === '1' && runner?.running) {
        const activeRunner = runner
        const myGen = openGeneration
        const refreshed = await activeRunner.models().catch(() => null)
        if (refreshed && myGen === openGeneration)
          models = refreshed
      }
      return json({ models })
    }

    if (path === '/__tinkerbelle/ai') {
      if (request.method === 'GET')
        return json(await assistant.status())
      if (request.method === 'POST') {
        const parsed = await readJsonBody<Record<string, unknown>>(request)
        if (!parsed.ok)
          return json({ error: parsed.error }, parsed.status)
        const body = parsed.value
        if (!body || typeof body !== 'object' || Array.isArray(body))
          return json({ error: 'Send the settings to change.' }, 400)
        try {
          return json(await assistant.update(body))
        }
        catch (error) {
          return json({ error: `Could not update AI settings: ${error instanceof Error ? error.message : String(error)}` }, 400)
        }
      }
    }

    if ((path === '/__tinkerbelle/ai/suggest' || path === '/__tinkerbelle/ai/ask') && request.method === 'POST') {
      const parsed = await readJsonBody<{ before?: unknown, after?: unknown, messages?: unknown, code?: unknown, selection?: unknown, errorContext?: unknown, schemaContext?: unknown, lastOutput?: unknown, stream?: unknown }>(request)
      if (!parsed.ok)
        return json({ error: parsed.error }, parsed.status)
      const body = parsed.value
      if (!body)
        return json({ error: 'Nothing was sent.' }, 400)
      try {
        await licensing.require('ai')
        const connKey = connection ? keyOf(connection) : 'sandbox'
        if (path.endsWith('/suggest')) {
          if (typeof body.before !== 'string')
            return json({ error: 'Send the text before the cursor.' }, 400)
          return json({
            suggestion: await assistant.suggest({
              before: body.before,
              after: typeof body.after === 'string' ? body.after : '',
              models,
              cacheScope: connKey,
              signal: request.signal,
            }),
          })
        }
        if (!Array.isArray(body.messages) || !body.messages.every(item => item && typeof item === 'object' && typeof (item as ChatMessage).content === 'string'))
          return json({ error: 'Send the conversation.' }, 400)
        const askInput = {
          messages: body.messages as ChatMessage[],
          code: typeof body.code === 'string' ? body.code : '',
          ...(typeof body.selection === 'string' && body.selection.trim() ? { selection: body.selection } : {}),
          ...(typeof body.errorContext === 'string' && body.errorContext.trim() ? { errorContext: body.errorContext } : {}),
          ...(typeof body.schemaContext === 'string' && body.schemaContext.trim() ? { schemaContext: body.schemaContext } : {}),
          ...(typeof body.lastOutput === 'string' && body.lastOutput.trim() ? { lastOutput: body.lastOutput } : {}),
          ...(environmentOf ? { environment: environmentOf } : {}),
          models,
          signal: request.signal,
        }
        const wantsStream = body.stream === true || (request.headers.get('accept') ?? '').includes('application/x-ndjson')
        const lastUserMsg = [...(body.messages as ChatMessage[])].reverse().find(m => m.role === 'user')
        const recordChatTurn = (res: { answer: string, code: string | null }): void => {
          if (stopped)
            return
          const existing = store.chatMessages(connKey, 2)
          const lastStored = existing.at(-1)
          const skipUserDup = Boolean(lastUserMsg && lastStored?.role === 'user' && lastStored.content === lastUserMsg.content)
          store.appendChatMessages(connKey, [
            ...(lastUserMsg && !skipUserDup ? [{ role: 'user' as const, content: lastUserMsg.content }] : []),
            { role: 'assistant' as const, content: res.answer, code: res.code },
          ])
        }
        if (wantsStream) {
          // Validate AI readiness (enabled + API key present) BEFORE returning streaming HTTP 200
          // so `AiNotReady` cleanly returns HTTP 409 `{ notReady: true }` instead of 200 NDJSON error.
          await assistant.prepare()
          const encoder = new TextEncoder()
          const streamAbort = new AbortController()
          const onReqAbort = (): void => streamAbort.abort(request.signal?.reason)
          if (request.signal?.aborted)
            streamAbort.abort(request.signal.reason)
          else
            request.signal?.addEventListener?.('abort', onReqAbort, { once: true })
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              const push = (obj: unknown): void => {
                if (streamAbort.signal.aborted)
                  return
                try {
                  controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`))
                }
                catch {
                  streamAbort.abort()
                }
              }
              try {
                const res = await assistant.askStream({ ...askInput, signal: streamAbort.signal }, delta => push({ type: 'delta', text: delta }))
                if (!streamAbort.signal.aborted) {
                  recordChatTurn(res)
                  push({ type: 'done', ...res })
                }
              }
              catch (err) {
                if (!streamAbort.signal.aborted)
                  push({ type: 'error', error: err instanceof Error ? err.message : String(err) })
              }
              finally {
                request.signal?.removeEventListener?.('abort', onReqAbort)
                try { controller.close() } catch {}
              }
            },
            cancel() {
              streamAbort.abort()
              request.signal?.removeEventListener?.('abort', onReqAbort)
            },
          })
          return new Response(stream, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', ...BASE_SECURITY_HEADERS } })
        }
        const res = await assistant.ask(askInput)
        if (!request.signal?.aborted)
          recordChatTurn(res)
        return json(res)
      }
      catch (error) {
        if (error instanceof ProRequired)
          return json({ error: error.message, needsPro: error.feature }, 402)
        if (error instanceof AiNotReady)
          return json({ error: error.message, notReady: true }, 409)
        return json({ error: error instanceof Error ? error.message : String(error) }, 502)
      }
    }

    if (path === '/__tinkerbelle/logs' && request.method === 'GET') {
      if (!connection)
        return json({ error: 'Open a project first.' }, 409)
      if (follows.size >= MAX_CONCURRENT_LOG_FOLLOWS) {
        const oldest = follows.values().next().value
        if (oldest) {
          follows.delete(oldest)
          try {
            oldest.stop()
          }
          catch {
            // Already stopped.
          }
        }
      }
      const logUrl = new URL(request.url)
      const from = logUrl.searchParams.get('from') === 'runtime' ? 'runtime' : 'file'
      const rawFile = logUrl.searchParams.get('file') || undefined
      const rawLines = Number(logUrl.searchParams.get('lines') ?? '200')
      const lines = Number.isFinite(rawLines) ? Math.min(Math.max(10, Math.floor(rawLines)), 2000) : 200
      const command = logCommand(connection, { from, ...(rawFile ? { file: rawFile } : {}), lines })
      if (!command)
        return json({ error: 'This target has no log to follow.' }, 422)
      const encoder = new TextEncoder()
      let follow: ReturnType<typeof followLog> | undefined
      let aborted = Boolean(request.signal?.aborted)
      const onLogAbort = (): void => {
        aborted = true
        follow?.stop()
      }
      request.signal?.addEventListener?.('abort', onLogAbort, { once: true })
      // The response stays open for as long as the window reads it; closing the panel ends the follow.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (aborted) {
            try {
              controller.close()
            }
            catch {
              // Already closed.
            }
            return
          }
          const send = (item: unknown): void => {
            try {
              controller.enqueue(encoder.encode(`${JSON.stringify(item)}\n`))
            }
            catch {
              follow?.stop()
            }
          }
          follow = followLog(command, send, { isRuntimeLogs: from === 'runtime' })
          follows.add(follow)
          if (aborted)
            follow.stop()
          void follow.ended.then(() => {
            follows.delete(follow!)
            request.signal?.removeEventListener?.('abort', onLogAbort)
          })
          void follow.ended.then((ended) => {
            if (ended.error)
              send({ level: 'error', message: ended.error, raw: ended.error, ended: true })
            try {
              controller.close()
            }
            catch {
              // Already closed by the reader.
            }
          })
        },
        cancel() {
          aborted = true
          request.signal?.removeEventListener?.('abort', onLogAbort)
          follow?.stop()
        },
      })
      return new Response(stream, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', ...BASE_SECURITY_HEADERS } })
    }

    if (path === '/__tinkerbelle/history') {
      const url = new URL(request.url)
      if (request.method === 'GET') {
        const everywhere = url.searchParams.get('scope') === 'all'
        return json({ entries: store.history({ connection: everywhere || !connection ? undefined : keyOf(connection), search: url.searchParams.get('search') ?? undefined, limit: 200 }) })
      }
      if (request.method === 'DELETE') {
        const rawId = url.searchParams.get('id')
        if (rawId !== null) {
          const id = rawId.trim() ? Number(rawId) : Number.NaN
          if (!Number.isInteger(id) || id <= 0)
            return json({ error: 'Name the history entry id to delete.' }, 400)
          const deleted = store.deleteHistoryEntry(id)
          if (!deleted)
            return json({ error: 'History entry not found.' }, 404)
          return json({ ok: true })
        }
        const scope = url.searchParams.get('scope')
        store.clearHistory(scope === 'all' ? undefined : connection ? keyOf(connection) : undefined)
        return json({ ok: true })
      }
    }

    if (path === '/__tinkerbelle/snippets') {
      if (request.method === 'GET')
        return json({ snippets: store.snippets(connection ? keyOf(connection) : undefined) })
      if (request.method === 'POST') {
        const parsed = await readJsonBody<{ id?: unknown, title?: unknown, code?: unknown, scoped?: unknown, tags?: unknown }>(request)
        if (!parsed.ok)
          return json({ error: parsed.error }, parsed.status)
        const body = parsed.value
        if (!body || typeof body.code !== 'string' || typeof body.title !== 'string')
          return json({ error: 'A snippet needs a title and code.' }, 400)
        if (body.id !== undefined && (typeof body.id !== 'number' || !Number.isInteger(body.id) || body.id <= 0))
          return json({ error: 'Snippet id must be a positive integer.' }, 400)
        const isUpdate = typeof body.id === 'number'
        const connectionScope = isUpdate && body.scoped === undefined
          ? undefined
          : (body.scoped === true && connection ? keyOf(connection) : null)
        const snippet = store.saveSnippet({
          id: isUpdate ? body.id as number : undefined,
          title: body.title,
          code: body.code,
          connection: connectionScope,
          ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
        })
        if (!snippet)
          return json({ error: 'Snippet not found.' }, 404)
        return json({ snippet })
      }
      if (request.method === 'DELETE') {
        const rawId = new URL(request.url).searchParams.get('id')
        const id = rawId?.trim() ? Number(rawId) : Number.NaN
        if (!Number.isInteger(id) || id <= 0)
          return json({ error: 'Name the snippet to delete.' }, 400)
        store.deleteSnippet(id)
        return json({ ok: true })
      }
    }

    if (path === '/__tinkerbelle/disconnect' && request.method === 'POST') {
      openGeneration++
      const prevRunner = runner
      language?.stop()
      language = undefined
      runner = undefined
      connection = undefined
      models = []
      driverName = ''
      driverNote = ''
      environmentOf = ''
      pendingTrust = null
      for (const activeFollow of follows) {
        try {
          activeFollow.stop()
        }
        catch {
          // Process may have already exited.
        }
      }
      follows.clear()
      if (prevRunner)
        await prevRunner.stop()
      return json({ ok: true })
    }

    return json({ error: 'Not found.' }, 404)
  }

  return {
    csrfToken,
    store,
    setPendingActivationKey(key: string) {
      const trimmed = key.trim()
      if (ACTIVATION_KEY_RE.test(trimmed))
        pendingActivationKey = trimmed
    },
    async handle(request) {
      const path = new URL(request.url).pathname
      if (path === '/__tinkerbelle/mcp') {
        // Strict Origin check on MCP: reject cross-origin browser requests while allowing non-browser CLI MCP clients (no Origin header).
        const mcpOrigin = request.headers.get('origin')
        if (mcpOrigin && !allowedOrigins().has(mcpOrigin))
          return new Response('Forbidden', { status: 403 })
        const contentLen = Number(request.headers.get('content-length') ?? '')
        if (Number.isFinite(contentLen) && contentLen > MAX_JSON_BODY_BYTES)
          return json({ error: 'MCP request payload exceeds 2 MiB limit.' }, 413)
        return mcpToken ? (await getMcpServer()).handle(request) : new Response('Not found', { status: 404 })
      }
      if (path.startsWith('/__tinkerbelle/'))
        return api(request, path)
      return undefined
    },
    async open(target) {
      let failure = ''
      await openConnection(target).catch((error) => {
        failure = error instanceof Error ? error.message : String(error)
      })
      startupNote = failure
      return failure
    },
    async stop() {
      stopped = true
      openGeneration++
      const prevRunner = runner
      runner = undefined
      language?.stop()
      language = undefined
      for (const follow of follows) {
        try {
          follow.stop()
        }
        catch {
          // Process may have already exited.
        }
      }
      follows.clear()
      if (prevRunner)
        await prevRunner.stop().catch(() => {})
      store.close()
    },
  }
}
