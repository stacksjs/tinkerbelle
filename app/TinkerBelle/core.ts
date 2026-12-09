import type { ChatMessage, ModelSummary, SecretStore } from './ai'
import type { LicensingOptions } from './license'
import type { McpHost } from './mcp'
import type { Preferences } from './preferences'
import type { TinkerDriverInfo } from './runner'
import type { Connection } from './targets'
import { timingSafeEqual } from 'node:crypto'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { renderValue } from '@stacksjs/tinker'
import { AiNotReady, Assistant, keychain } from './ai'
import { BoxesUnavailable, listBoxes } from './boxes'
import { VERSION } from './build'
import { findLanguageServer, LanguageService, mergeCompletions, offsetAtPosition } from './language'
import { Licensing, ProRequired } from './license'
import { followLog, logCommand } from './logs'
import { mcpTools, tokenMatches } from './mcp'
import { mergePreferences } from './preferences'
import { containerWorkdir, listContainers, listKubeContexts, listKubeNamespaces, listKubePods } from './remote'
import { Runner } from './runner'
import { Store } from './store'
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
  csrfToken: string
  store: Store
  stop: () => Promise<void>
}

function safeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function json(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extraHeaders },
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
  let openGeneration = 0
  let httpRunCounter = 0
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

  /** Enforce same-origin + Sec-Fetch-Site + custom anti-CSRF header + JSON Content-Type on every mutating `/__tinkerbelle/*` request. */
  const checkCsrf = (request: Request): Response | undefined => {
    if (request.method === 'GET' || request.method === 'HEAD')
      return undefined

    const allowed = allowedOrigins()
    const originHeader = request.headers.get('origin')
    if (!originHeader || !allowed.has(originHeader))
      return json({ error: 'Forbidden: cross-origin or missing Origin header.' }, 403)

    const fetchSite = request.headers.get('sec-fetch-site')
    if (fetchSite !== null && fetchSite !== 'same-origin')
      return json({ error: 'Forbidden: cross-site or cross-port request rejected.' }, 403)

    const givenToken = request.headers.get(CSRF_HEADER) ?? ''
    if (!givenToken || !safeEquals(givenToken, csrfToken))
      return json({ error: 'Forbidden: missing or invalid CSRF token.' }, 403)

    if (request.method === 'POST' || request.method === 'DELETE') {
      const contentType = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
      if (contentType !== 'application/json')
        return json({ error: 'Content-Type must be application/json.' }, 415)
    }

    return undefined
  }

  // Types come from the project the session is in; the sandbox has none of its own.
  function startLanguage(target: Connection): LanguageService | undefined {
    // A remote project's types are on the remote. Without a local checkout there is nothing to ask.
    if (target.kind !== 'local' && target.kind !== 'sandbox')
      return undefined
    const project = target.kind === 'local' ? target.path : sandboxDirectory()
    const binary = findLanguageServer(project, root)
    return binary ? new LanguageService(project, binary, target.kind === 'local' ? 'app/__tinkerbelle_scratch__.ts' : 'scratch.ts') : undefined
  }

  const keyOf = (target: Connection): string => summarize(target).key

  /** Start a session on a target and make it the one the window and the MCP tools use. */
  async function openConnection(
    target: Connection,
    openOpts: { trust?: boolean } = {},
  ): Promise<{ info: Awaited<Runner['ready']>, environment: string, trustRequired?: boolean, untrustedPath?: string, untrustedReasons?: string[] }> {
    const myGen = ++openGeneration

    let allowProjectHooks = true
    let untrustedInfo: { path: string, reasons: string[] } | null = null
    if (target.kind === 'local') {
      const canonicalPath = resolve(target.path)
      if (openOpts.trust === true)
        store.trustProject(canonicalPath)
      const hooks = projectLocalHooks(canonicalPath)
      const reasons: string[] = []
      if (hooks.hasPinnedBun)
        reasons.push('pantry/.bin/bun')
      if (hooks.hasDriver)
        reasons.push('.tinkerbelle/driver')
      if (requireProjectTrust && reasons.length > 0 && !store.isProjectTrusted(canonicalPath)) {
        allowProjectHooks = false
        untrustedInfo = { path: canonicalPath, reasons }
      }
    }

    const next = new Runner(await commandFor(target, { allowProjectBun: allowProjectHooks }))
    try {
      const info = await next.ready
      if (myGen !== openGeneration) {
        await next.stop()
        throw new Error('Connection superseded by a newer connect request.')
      }

      // Ask the session itself where it is: prefer native redacted config lookup, falling back to env vars.
      let environment = ''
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

      if (myGen !== openGeneration) {
        await next.stop()
        throw new Error('Connection superseded by a newer connect request.')
      }

      const nextModels = await next.models().catch(() => [])
      if (myGen !== openGeneration) {
        await next.stop()
        throw new Error('Connection superseded by a newer connect request.')
      }

      const previousRunner = runner
      const previousLanguage = language
      driverNote = driverError ? (allowProjectHooks ? `.tinkerbelle/driver could not be loaded: ${driverError}` : driverError) : ''
      driverName = driver?.name ?? ''
      pendingTrust = untrustedInfo
      runner = next
      connection = target
      language = startLanguage(target)
      const summary = summarize(target)
      store.touchConnection({ key: summary.key, kind: summary.kind, label: summary.label, path: summary.path, where: summary.where, spec: target })
      environmentOf = environment
      models = nextModels

      // Stop replaced runner & LSP cleanly after swapping active references.
      previousLanguage?.stop()
      if (previousRunner)
        void previousRunner.stop()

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
    if (res.supported)
      return { ok: res.ok, restarted: false }
    // Older target without `{ op: 'reset' }`: transparently reconnect to achieve a clean state.
    await openConnection(connection)
    return { ok: true, restarted: true }
  }

  // MCP: off until the person turns it on, and behind a token of its own.
  const mcpHost: McpHost = {
    current: () => connection ? { connection, environment: environmentOf } : undefined,
    open: async (key) => {
      if (key === 'sandbox')
        return openConnection({ kind: 'sandbox' })
      const known = store.recentConnections(50).find(item => item.key === key)
      if (!known?.spec)
        throw new ConnectionError(`No connection named ${key}. Call list_connections for the keys.`)
      if ((known.spec as Connection).kind !== 'local')
        await licensing.require('remote')
      return openConnection(known.spec as Connection)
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
        if (ran)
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
      return runner.sql(query, params, sqlOpts)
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
    reset: () => resetActiveSession(),
    cancel: async (id) => {
      if (!runner?.running)
        throw new Error('No session is open.')
      return runner.cancel(id)
    },
  }
  let mcpToken = store.setting('mcp.enabled', false) ? await secrets.get('mcp.token') : null
  // Lazily construct the MCP server so booting the desktop app doesn't import `@stacksjs/ai` unless MCP is actually used.
  let mcpServerPromise: Promise<{ handle: (request: Request) => Promise<Response> }> | undefined
  const getMcpServer = (): Promise<{ handle: (request: Request) => Promise<Response> }> => {
    mcpServerPromise ??= (async () => {
      const { createMCPServer } = await import('@stacksjs/ai')
      return createMCPServer({
        name: 'tinkerbelle',
        version: VERSION,
        instructions: 'Run TypeScript in the apps TinkerBelle is connected to. Call list_connections first. Never set confirm_production unless the person asked for production in so many words.',
        authenticate: request => mcpToken && tokenMatches(request.headers.get('authorization'), mcpToken) ? { tinkerbelle: true } : new Response('Unauthorized', { status: 401 }),
        tools: mcpTools(mcpHost, store, renderValue) as never,
      })
    })()
    return mcpServerPromise
  }

  async function api(request: Request, path: string): Promise<Response> {
    const csrfRejected = checkCsrf(request)
    if (csrfRejected)
      return csrfRejected

    if (path === '/__tinkerbelle/state' && request.method === 'GET') {
      return json({
        version: VERSION,
        connection: connection ? { ...summarize(connection), environment: environmentOf } : null,
        running: Boolean(runner?.running),
        activeRunId: runner?.activeRunId ?? null,
        platform: process.platform,
        recent: store.recentConnections(),
        // Said once: why the project named on the command line did not open.
        note: startupNote,
        csrfToken,
        pendingTrust,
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
        const body = await request.json().catch(() => null) as { path?: unknown, trusted?: unknown } | null
        if (!body || typeof body.path !== 'string' || !body.path.trim())
          return json({ error: 'Provide a project path.' }, 400)
        const canonical = resolve(body.path)
        const trustedList = body.trusted === false
          ? store.untrustProject(canonical)
          : store.trustProject(canonical)
        if (body.trusted !== false && pendingTrust?.path === canonical)
          pendingTrust = null
        return json({ ok: true, path: canonical, trusted: body.trusted !== false, trustedProjects: trustedList })
      }
    }

    if (path === '/__tinkerbelle/connect' && request.method === 'POST') {
      const body = await request.json().catch(() => null) as (Connection & { trust?: unknown }) | null
      if (!body || !['sandbox', 'local', 'ssh', 'docker', 'kube'].includes(body.kind) || (body.kind === 'local' && typeof body.path !== 'string'))
        return json({ error: 'Name a sandbox, a local project, or a remote target.' }, 400)
      try {
        if (body.kind !== 'sandbox' && body.kind !== 'local')
          await licensing.require('remote')
        const opened = await openConnection(body, { trust: body.trust === true })
        return json({
          connection: { ...summarize(body), environment: opened.environment },
          session: opened.info,
          ...(opened.trustRequired ? { trustRequired: true, untrustedPath: opened.untrustedPath, untrustedReasons: opened.untrustedReasons } : {}),
        })
      }
      catch (error) {
        if (error instanceof ProRequired)
          return json({ error: error.message, needsPro: error.feature }, 402)
        return json({ error: error instanceof Error ? error.message : String(error) }, error instanceof ConnectionError ? 422 : 502)
      }
    }

    if (path === '/__tinkerbelle/run' && request.method === 'POST') {
      const body = await request.json().catch(() => null) as { code?: unknown, settle?: unknown, sandbox?: unknown, readOnly?: unknown } | null
      if (!body || typeof body.code !== 'string')
        return json({ error: 'Send the code to run.' }, 400)
      if (!runner?.running)
        return json({ error: 'No session is open. Connect to a project or the sandbox first.' }, 409)

      const active = runner
      const runId = `http-${++httpRunCounter}`
      const settle = typeof body.settle === 'boolean' ? body.settle : undefined
      const sandbox = body.sandbox === true
      const readOnly = body.readOnly === true
      const encoder = new TextEncoder()
      // One JSON frame per line, flushed as each arrives, so output shows while the code is still running.
      let streamClosed = false
      let finished = false
      const onRequestAbort = (): void => {
        streamClosed = true
        if (!finished)
          void active.cancel(runId).catch(() => {})
      }
      request.signal?.addEventListener?.('abort', onRequestAbort, { once: true })
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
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
          })
            .then(() => {
              if (ran)
                store.recordRun(keyOf(ran), body.code as string, ok, durationMs)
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
      return new Response(stream, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' } })
    }

    if (path === '/__tinkerbelle/cancel' && request.method === 'POST') {
      if (!runner?.running)
        return json({ error: 'No session is open.' }, 409)
      const body = await request.json().catch(() => null) as { id?: unknown } | null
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
        return json({ error: 'Trust this project before loading its driver.', needsTrust: true, path: resolve(connection.path) }, 403)
      try {
        const driver = await runner.loadDriver({ reload: true })
        driverName = driver?.name ?? ''
        driverNote = ''
        models = await runner.models().catch(() => models)
        return json({ driver })
      }
      catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 502)
      }
    }

    if (path === '/__tinkerbelle/complete' && request.method === 'POST') {
      if (!runner?.running)
        return json({ error: 'No session is open.' }, 409)
      const body = await request.json().catch(() => null) as { code?: unknown, cursor?: unknown } | null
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

    if (path === '/__tinkerbelle/language' && request.method === 'POST') {
      const body = await request.json().catch(() => null) as { op?: string, text?: unknown, line?: unknown, column?: unknown } | null
      if (!body || typeof body.text !== 'string')
        return json({ error: 'Send the buffer text.' }, 400)
      const at = { line: Number(body.line) || 0, column: Number(body.column) || 0 }
      if (body.op === 'complete') {
        const cursor = offsetAtPosition(body.text, at)
        const [lspResult, runtimeResult] = await Promise.allSettled([
          language ? language.complete(body.text, at) : Promise.resolve([]),
          runner?.running ? runner.complete(body.text, cursor) : Promise.resolve([]),
        ])
        const lspItems = lspResult.status === 'fulfilled' ? lspResult.value : []
        const runtimeItems = runtimeResult.status === 'fulfilled' ? runtimeResult.value : []
        const available = Boolean(language || runner?.running)
        return json({ available, items: mergeCompletions(lspItems, runtimeItems) })
      }
      if (!language)
        return json({ available: false, items: [], diagnostics: [], hover: null })
      try {
        if (body.op === 'hover')
          return json({ available: true, hover: await language.hover(body.text, at) })
        if (body.op === 'signature')
          return json({ available: true, signature: await language.signature(body.text, at) })
        if (body.op === 'diagnostics')
          return json({ available: true, diagnostics: await language.diagnostics(body.text) })
        return json({ error: 'Unknown language request.' }, 400)
      }
      catch (error) {
        return json({ available: false, error: error instanceof Error ? error.message : String(error), items: [], diagnostics: [], hover: null })
      }
    }

    if (path === '/__tinkerbelle/boxes' && request.method === 'POST') {
      const body = await request.json().catch(() => null) as { environment?: unknown } | null
      // The project to ask: the one that is open, or the last Stacks project that was.
      const project = connection?.kind === 'local'
        ? connection.path
        : store.recentConnections(30).find(item => item.kind === 'local' && item.path)?.path
      if (!project)
        return json({ error: 'Open a Stacks project locally first. Its deploys are read from it.' }, 409)
      try {
        const listed = await listBoxes(project, typeof body?.environment === 'string' && body.environment ? body.environment : 'production')
        return json({ project, ...listed })
      }
      catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, error instanceof BoxesUnavailable ? 422 : 502)
      }
    }

    if (path === '/__tinkerbelle/discover' && request.method === 'POST') {
      const body = await request.json().catch(() => null) as { what?: string, ssh?: { host: string, user?: string, port?: number, identityFile?: string, jump?: string }, context?: string, namespace?: string, kubeconfig?: string, container?: string } | null
      if (!body)
        return json({ error: 'Say what to list.' }, 400)
      try {
        await licensing.require('remote')
        if (body.ssh)
          validate({ kind: 'ssh', directory: '/', ...body.ssh })
        if (body.what === 'containers')
          return json({ containers: await listContainers(body.ssh) })
        if (body.what === 'workdir' && body.container) {
          validate({ kind: 'docker', directory: '/', container: body.container })
          return json({ workdir: await containerWorkdir(body.container, body.ssh) ?? null })
        }
        const locator = { context: body.context, namespace: body.namespace, kubeconfig: body.kubeconfig }
        validate({ kind: 'kube', directory: '/', pod: 'x', ...locator })
        if (body.what === 'contexts')
          return json({ contexts: await listKubeContexts(body.kubeconfig, body.ssh) })
        if (body.what === 'namespaces')
          return json({ namespaces: await listKubeNamespaces(locator, body.ssh) })
        if (body.what === 'pods')
          return json({ pods: await listKubePods(locator, body.ssh) })
        return json({ error: 'Unknown list.' }, 400)
      }
      catch (error) {
        if (error instanceof ProRequired)
          return json({ error: error.message, needsPro: error.feature }, 402)
        return json({ error: error instanceof Error ? error.message : String(error) }, error instanceof ConnectionError ? 422 : 502)
      }
    }

    if (path === '/__tinkerbelle/mcp-settings') {
      const address = `${options.origin()}/__tinkerbelle/mcp`
      if (request.method === 'GET')
        return json({ enabled: Boolean(mcpToken), address })
      if (request.method === 'POST') {
        const body = await request.json().catch(() => null) as { enabled?: unknown } | null
        if (body?.enabled === true && !(await licensing.entitlements()).pro)
          return json({ error: new ProRequired('mcp').message, needsPro: 'mcp' }, 402)
        if (body?.enabled === true) {
          // A fresh token each time it is turned on: the old one stops working, and this one is shown once.
          mcpToken = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '')
          await secrets.set('mcp.token', mcpToken)
          store.setSetting('mcp.enabled', true)
          return json({ enabled: true, address, token: mcpToken })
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
      const body = await request.json().catch(() => null) as { query?: unknown, params?: unknown, sandbox?: unknown, readOnly?: unknown } | null
      if (!body || typeof body.query !== 'string' || !body.query.trim())
        return json({ error: 'Send a SQL query to run.' }, 400)
      const params = Array.isArray(body.params) ? body.params : undefined
      try {
        const result = await runner.sql(body.query, params, {
          ...(body.sandbox === true ? { sandbox: true } : {}),
          ...(body.readOnly === true ? { readOnly: true } : {}),
        })
        return json(result)
      }
      catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 422)
      }
    }

    if (path === '/__tinkerbelle/explain' && request.method === 'POST') {
      if (!runner?.running)
        return json({ error: 'Open a project first.' }, 409)
      const body = await request.json().catch(() => null) as { query?: unknown, params?: unknown } | null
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
        const body = await request.json().catch(() => null) as { tabs?: unknown, active?: unknown, ui?: unknown } | null
        if (!body)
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

    if (path === '/__tinkerbelle/preferences') {
      // What Settings changes. A window that was open before this build kept its look in the workspace, so that is where a first read starts.
      const stored = (): Preferences => mergePreferences(store.setting('workspace.ui', {}) as Partial<Preferences>, store.setting('preferences', {}))
      if (request.method === 'GET')
        return json(stored(), 200, { [CSRF_HEADER]: csrfToken })
      if (request.method === 'POST') {
        const body = await request.json().catch(() => null)
        if (!body || typeof body !== 'object')
          return json({ error: 'Nothing was sent.' }, 400)
        const next = mergePreferences(stored(), body)
        store.setSetting('preferences', next)
        return json(next)
      }
    }

    if (path === '/__tinkerbelle/license') {
      if (request.method === 'GET')
        return json(await licensing.entitlements(new URL(request.url).searchParams.get('fresh') === '1'))
      if (request.method === 'POST') {
        const body = await request.json().catch(() => null) as { key?: unknown } | null
        if (!body || typeof body.key !== 'string')
          return json({ error: 'Enter your license key.' }, 400)
        const result = await licensing.activate(body.key)
        return json(result, result.ok ? 200 : result.reason === 'device-limit' ? 409 : 422)
      }
      if (request.method === 'DELETE')
        return json(await licensing.release())
    }

    if (path === '/__tinkerbelle/models' && request.method === 'GET')
      return json({ models })

    if (path === '/__tinkerbelle/ai') {
      if (request.method === 'GET')
        return json(await assistant.status())
      if (request.method === 'POST') {
        const body = await request.json().catch(() => null) as Record<string, unknown> | null
        if (!body)
          return json({ error: 'Send the settings to change.' }, 400)
        return json(await assistant.update(body))
      }
    }

    if ((path === '/__tinkerbelle/ai/suggest' || path === '/__tinkerbelle/ai/ask') && request.method === 'POST') {
      const body = await request.json().catch(() => null) as { before?: unknown, after?: unknown, messages?: unknown, code?: unknown } | null
      if (!body)
        return json({ error: 'Nothing was sent.' }, 400)
      try {
        await licensing.require('ai')
        if (path.endsWith('/suggest')) {
          if (typeof body.before !== 'string')
            return json({ error: 'Send the text before the cursor.' }, 400)
          return json({ suggestion: await assistant.suggest({ before: body.before, after: typeof body.after === 'string' ? body.after : '', models, signal: request.signal }) })
        }
        if (!Array.isArray(body.messages) || !body.messages.every(item => item && typeof item === 'object' && typeof (item as ChatMessage).content === 'string'))
          return json({ error: 'Send the conversation.' }, 400)
        return json(await assistant.ask({ messages: body.messages as ChatMessage[], code: typeof body.code === 'string' ? body.code : '', models }))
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
      const from = new URL(request.url).searchParams.get('from') === 'runtime' ? 'runtime' : 'file'
      const command = logCommand(connection, { from, lines: 200 })
      if (!command)
        return json({ error: 'This target has no log to follow.' }, 422)
      const encoder = new TextEncoder()
      let follow: ReturnType<typeof followLog> | undefined
      const onLogAbort = (): void => {
        follow?.stop()
      }
      request.signal?.addEventListener?.('abort', onLogAbort, { once: true })
      // The response stays open for as long as the window reads it; closing the panel ends the follow.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (item: unknown): void => {
            try {
              controller.enqueue(encoder.encode(`${JSON.stringify(item)}\n`))
            }
            catch {
              follow?.stop()
            }
          }
          follow = followLog(command, send)
          follows.add(follow)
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
          request.signal?.removeEventListener?.('abort', onLogAbort)
          follow?.stop()
        },
      })
      return new Response(stream, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' } })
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
          const id = Number(rawId)
          if (!Number.isInteger(id))
            return json({ error: 'Name the history entry id to delete.' }, 400)
          const deleted = store.deleteHistoryEntry(id)
          if (!deleted)
            return json({ error: 'History entry not found.' }, 404)
          return json({ ok: true })
        }
        store.clearHistory(connection ? keyOf(connection) : undefined)
        return json({ ok: true })
      }
    }

    if (path === '/__tinkerbelle/snippets') {
      if (request.method === 'GET')
        return json({ snippets: store.snippets(connection ? keyOf(connection) : undefined) })
      if (request.method === 'POST') {
        const body = await request.json().catch(() => null) as { id?: unknown, title?: unknown, code?: unknown, scoped?: unknown, tags?: unknown } | null
        if (!body || typeof body.code !== 'string' || typeof body.title !== 'string')
          return json({ error: 'A snippet needs a title and code.' }, 400)
        const snippet = store.saveSnippet({
          id: typeof body.id === 'number' ? body.id : undefined,
          title: body.title,
          code: body.code,
          connection: body.scoped === true && connection ? keyOf(connection) : null,
          ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
        })
        if (!snippet)
          return json({ error: 'Snippet not found.' }, 404)
        return json({ snippet })
      }
      if (request.method === 'DELETE') {
        const id = Number(new URL(request.url).searchParams.get('id'))
        if (!Number.isInteger(id))
          return json({ error: 'Name the snippet to delete.' }, 400)
        store.deleteSnippet(id)
        return json({ ok: true })
      }
    }

    if (path === '/__tinkerbelle/disconnect' && request.method === 'POST') {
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
        await prevRunner.stop()
      return json({ ok: true })
    }

    return json({ error: 'Not found.' }, 404)
  }

  return {
    csrfToken,
    store,
    async handle(request) {
      const path = new URL(request.url).pathname
      if (path === '/__tinkerbelle/mcp') {
        // Strict Origin check on MCP: reject cross-origin browser requests while allowing non-browser CLI MCP clients (no Origin header).
        const mcpOrigin = request.headers.get('origin')
        if (mcpOrigin && !allowedOrigins().has(mcpOrigin))
          return new Response('Forbidden', { status: 403 })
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
      const prevRunner = runner
      runner = undefined
      language?.stop()
      for (const follow of follows)
        follow.stop()
      if (prevRunner)
        await prevRunner.stop()
      store.close()
    },
  }
}
