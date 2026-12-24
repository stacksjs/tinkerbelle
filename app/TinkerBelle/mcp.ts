import type {
  RunnerFrame,
  RunOptions,
  TinkerCacheInspection,
  TinkerCacheOptions,
  TinkerCompletionItem,
  TinkerExplainResult,
  TinkerFeatureFlag,
  TinkerQueueStatus,
  TinkerRouteSummary,
  TinkerSqlOptions,
  TinkerSqlResult,
  TinkerTableSummary,
} from './runner'
import type { Store } from './store'
import type { Connection } from './targets'
import { createHash, timingSafeEqual } from 'node:crypto'
import { PRODUCTION_PATTERN, redactUrlCredentials } from './protocol'
import { summarize } from './targets'

const MAX_MCP_STREAM_BYTES = 56_000
const MAX_MCP_JSON_BYTES = 58_000

/**
 * TinkerBelle as an MCP server: an AI tool can run code where TinkerBelle can.
 *
 * Mounted on the agent, so it exists while TinkerBelle is open and reaches the
 * same connections, snippets and guard. An assistant gets a bearer token of
 * its own, separate from the window's session. Code that would run on a
 * production target is refused unless the call says, in so many words, that
 * production is intended: an assistant must not get there by default.
 */

export interface McpHost {
  /** The connection the window has open, if any. */
  current: () => { connection: Connection, environment: string, running?: boolean } | undefined
  /** Open a connection from the recent list by its key, or the sandbox. */
  open: (key: string) => Promise<{ environment: string }>
  disconnect?: () => Promise<void>
  run: (code: string, onFrame: (frame: RunnerFrame) => void, options?: RunOptions) => Promise<void>
  models: () => unknown[]
  routes?: () => Promise<TinkerRouteSummary[]>
  schema?: (table?: string) => Promise<TinkerTableSummary[]>
  config?: (section?: string) => Promise<unknown>
  sql?: (query: string, params?: unknown[], options?: TinkerSqlOptions) => Promise<TinkerSqlResult>
  explain?: (query: string, params?: unknown[]) => Promise<TinkerExplainResult>
  queue?: (limit?: number) => Promise<TinkerQueueStatus>
  cache?: (options?: TinkerCacheOptions) => Promise<TinkerCacheInspection>
  features?: () => Promise<TinkerFeatureFlag[]>
  complete?: (code: string, cursor?: number) => Promise<TinkerCompletionItem[]>
  panels?: () => Promise<Array<{ title: string, sections: Array<{ title?: string, rows: Array<[string, string]> }> }>>
  reset?: () => Promise<{ ok: boolean, restarted?: boolean }>
  cancel?: (id?: string) => Promise<{ cancelled: boolean, supported: boolean }>
}

export const PRODUCTION = PRODUCTION_PATTERN

function isProductionContext(environment: string, connection?: Connection): boolean {
  if (PRODUCTION.test(environment))
    return true
  if (!connection || connection.kind === 'sandbox')
    return false
  const s = summarize(connection)
  return PRODUCTION.test(`${s.key} ${s.label} ${s.where ?? ''}`)
}

/** Serialize JSON safely within `MAX_MCP_JSON_BYTES` (UTF-8 bytes) so MCP clients always receive valid JSON. */
function boundedJsonString(payload: unknown, maxBytes = MAX_MCP_JSON_BYTES): string {
  const full = JSON.stringify(payload, null, 2)
  if (Buffer.byteLength(full, 'utf8') <= maxBytes)
    return full
  if (Array.isArray(payload)) {
    const kept: unknown[] = []
    let size = 40
    for (const item of payload) {
      const piece = JSON.stringify(item)
      const pieceBytes = Buffer.byteLength(piece, 'utf8')
      if (size + pieceBytes + 4 > maxBytes && kept.length > 0)
        break
      kept.push(item)
      size += pieceBytes + 4
    }
    return JSON.stringify({ items: kept, total: payload.length, truncated: true }, null, 2)
  }
  if (payload && typeof payload === 'object') {
    const rec = { ...(payload as Record<string, unknown>) }
    for (const key of ['rows', 'entries', 'recentFailed', 'items', 'plan']) {
      if (Array.isArray(rec[key]) && (rec[key] as unknown[]).length > 0) {
        const orig = rec[key] as unknown[]
        let lo = 0
        let hi = orig.length
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1
          const candidate = { ...rec, [key]: orig.slice(0, mid), truncated: true, total: orig.length }
          if (Buffer.byteLength(JSON.stringify(candidate, null, 2), 'utf8') <= maxBytes)
            lo = mid
          else
            hi = mid - 1
        }
        return JSON.stringify({ ...rec, [key]: orig.slice(0, lo), truncated: true, total: orig.length }, null, 2)
      }
    }
  }
  const preview = Buffer.from(full, 'utf8').subarray(0, Math.max(0, maxBytes - 80)).toString('utf8').replace(/\uFFFD+$/, '')
  return JSON.stringify({ truncated: true, preview: `${preview}...[truncated]` }, null, 2)
}

/** Serialize JSON safely within `MAX_MCP_JSON_BYTES` so MCP clients always receive valid JSON (never mid-token slices). */
function boundedJsonResult(payload: unknown, structured?: Record<string, unknown>, maxBytes = MAX_MCP_JSON_BYTES): ToolResult {
  const full = JSON.stringify(payload, null, 2)
  if (Buffer.byteLength(full, 'utf8') <= maxBytes)
    return text(full, structured)
  if (Array.isArray(payload)) {
    const kept: unknown[] = []
    let size = 40
    for (const item of payload) {
      const piece = JSON.stringify(item)
      const pieceBytes = Buffer.byteLength(piece, 'utf8')
      if (size + pieceBytes + 4 > maxBytes && kept.length > 0)
        break
      kept.push(item)
      size += pieceBytes + 4
    }
    const summary = { items: kept, total: payload.length, truncated: true }
    // Replace any unbounded array inside `structured` with the bounded `kept` slice.
    const boundedStructured: Record<string, unknown> = {}
    if (structured) {
      for (const [k, v] of Object.entries(structured))
        boundedStructured[k] = Array.isArray(v) && v.length === payload.length ? kept : v
    }
    else {
      boundedStructured.items = kept
    }
    return text(JSON.stringify(summary, null, 2), { ...boundedStructured, truncated: true, total: payload.length })
  }
  if (payload && typeof payload === 'object') {
    const rec = { ...(payload as Record<string, unknown>) }
    for (const key of ['rows', 'entries', 'recentFailed', 'items', 'plan']) {
      if (Array.isArray(rec[key]) && (rec[key] as unknown[]).length > 0) {
        const orig = rec[key] as unknown[]
        let lo = 0
        let hi = orig.length
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1
          const candidate = { ...rec, [key]: orig.slice(0, mid), truncated: true, total: orig.length }
          if (Buffer.byteLength(JSON.stringify(candidate, null, 2), 'utf8') <= maxBytes)
            lo = mid
          else
            hi = mid - 1
        }
        const bounded = { ...rec, [key]: orig.slice(0, lo), truncated: true, total: orig.length }
        return text(JSON.stringify(bounded, null, 2), bounded)
      }
    }
  }
  const preview = `${Buffer.from(full, 'utf8').subarray(0, Math.max(0, maxBytes - 80)).toString('utf8').replace(/\uFFFD+$/, '')}...[truncated]`
  return text(JSON.stringify({ truncated: true, preview }, null, 2), { truncated: true })
}

interface ToolResult {
  content: Array<{ type: 'text', text: string }>
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

function text(body: string, structured?: Record<string, unknown>, isError = false): ToolResult {
  return { content: [{ type: 'text', text: body }], ...(structured ? { structuredContent: structured } : {}), ...(isError ? { isError: true } : {}) }
}

/** What a run produced, as an assistant can read it: output, probes, then the result or the error. */
export function summarizeFrames(frames: RunnerFrame[], render: (value: any) => string): { ok: boolean, text: string, sandboxed?: boolean, rolledBack?: boolean, readOnly?: boolean } {
  const streamLines: string[] = []
  const terminalLines: string[] = []
  let ok = false
  let sandboxed = false
  let rolledBack = false
  let readOnly = false
  for (const frame of frames as any[]) {
    if (frame.sandboxed)
      sandboxed = true
    if (frame.rolledBack)
      rolledBack = true
    if (frame.readOnly)
      readOnly = true
    if (frame.type === 'stdout' || frame.type === 'stderr' || frame.type === 'stray')
      streamLines.push(frame.text.replace(/\n$/, ''))
    else if (frame.type === 'log')
      streamLines.push(`[${frame.level ?? 'info'}] ${frame.message ?? ''}`)
    else if (frame.type === 'dump')
      streamLines.push(render(frame.value))
    else if (frame.type === 'probe')
      streamLines.push(`line ${typeof frame.line === 'number' ? frame.line + 1 : '?'}: ${frame.kind === 'time' ? `${frame.ms ?? '?'} ms` : render(frame.value)}`)
    else if (frame.type === 'query')
      streamLines.push(`query (${frame.durationMs ?? '?'} ms): ${frame.sql}`)
    else if (frame.type === 'result')
      terminalLines.push(`result (${frame.durationMs ?? '?'} ms)${frame.sandboxed ? (frame.rolledBack ? ' [sandbox: rolled back]' : ' [sandbox]') : ''}${frame.readOnly ? ' [read-only]' : ''}:\n${render(frame.value)}`)
    else if (frame.type === 'error')
      terminalLines.push(`error${frame.sandboxed ? (frame.rolledBack ? ' [sandbox: rolled back]' : ' [sandbox]') : ''}${frame.readOnly ? ' [read-only]' : ''}:\n${render(frame.error)}`)
    else if (frame.type === 'cancelled')
      terminalLines.push('cancelled')
    else if (frame.type === 'done')
      ok = frame.ok === true
  }
  const MAX_SUMMARY = 60_000
  const rawTerminal = terminalLines.join('\n')
  const terminalBlock = rawTerminal.length > 20_000
    ? `${rawTerminal.slice(0, 19_978)}\n...[result truncated]`
    : rawTerminal
  const streamBudget = Math.max(0, MAX_SUMMARY - terminalBlock.length - (terminalBlock ? 1 : 0))
  const streamBlock = streamLines.join('\n')
  const clippedStream = streamBlock.length > streamBudget
    ? `${streamBlock.slice(0, Math.max(0, streamBudget - 22))}\n...[output truncated]`
    : streamBlock
  const combined = [clippedStream, terminalBlock].filter(Boolean).join('\n')
  return {
    ok,
    text: combined,
    ...(sandboxed ? { sandboxed: true, rolledBack } : {}),
    ...(readOnly ? { readOnly: true } : {}),
  }
}

export function tokenMatches(header: string | null, token: string): boolean {
  if (!token || !header)
    return false
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  if (!match)
    return false
  const givenDigest = createHash('sha256').update(match[1]!).digest()
  const wantedDigest = createHash('sha256').update(token).digest()
  return timingSafeEqual(givenDigest, wantedDigest)
}

export function mcpTools(host: McpHost, store: Store, render: (value: any) => string) {
  const connectionKey = (): string | undefined => {
    const current = host.current()
    return current ? summarize(current.connection).key : undefined
  }

  // Serialize connection-scoped MCP tool invocations so concurrent calls cannot race on `host.open()`.
  let mcpLockTail: Promise<void> = Promise.resolve()
  const withMcpLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = mcpLockTail
    let release!: () => void
    mcpLockTail = new Promise<void>((resolve) => {
      release = resolve
    })
    await prev
    try {
      return await fn()
    }
    finally {
      release()
    }
  }
  const NON_SERIALIZED_TOOLS = new Set(['list_connections', 'get_history', 'get_snippets', 'add_snippet', 'cancel_evaluation'])

  const rawTools = [
    {
      name: 'list_connections',
      description: 'List the places TinkerBelle can run code: the connection open in the window and the recent ones (local projects, servers, containers, pods). Use a key from here with evaluate.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: () => {
        const current = host.current()
        const open = current ? { key: connectionKey() ?? null, environment: current.environment, ...(current.running !== undefined ? { running: current.running } : {}) } : null
        const recent = store.recentConnections(30).map(item => ({ key: item.key, kind: item.kind, label: item.label, where: item.where ?? item.path ?? '', ...(item.environment ? { environment: item.environment } : {}) }))
        return text(JSON.stringify({ open, recent }, null, 2), { open, recent })
      },
    },
    {
      name: 'evaluate',
      description: 'Run TypeScript in a connected app, or in the sandbox, and get its output and result. The app is booted: its models, config and helpers are globals, top-level await works, and the last expression is the result. Declarations persist between calls on the same connection. Without a connection key the window\'s open connection is used. Pass sandbox: true to wrap database work in an always-rollback transaction, or readOnly: true to prevent database writes.',
      inputSchema: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'The TypeScript to run.' },
          connection: { type: 'string', description: 'A key from list_connections, or "sandbox". Omit to use the open connection.' },
          confirm_production: { type: 'boolean', description: 'Must be true to run on a production target. Only set it when the person has asked for production explicitly.' },
          sandbox: { type: 'boolean', description: 'Wrap DB execution in a transaction that ALWAYS rolls back on completion or error.' },
          readOnly: { type: 'boolean', description: 'Enable read-only database enforcement for this evaluation.' },
          timeoutMs: { type: 'integer', description: 'Optional evaluation timeout in milliseconds (default 60000, max 300000).' },
        },
        required: ['code'],
        additionalProperties: false,
      },
      annotations: { destructiveHint: true, openWorldHint: true },
      execute: async (args: Record<string, unknown>) => {
        if (typeof args.code !== 'string' || !args.code.trim())
          return text('There is no code to run.', undefined, true)
        const code = args.code
        try {
          const prior = host.current()
          const priorKey = prior ? summarize(prior.connection).key : undefined
          let switchedConnection = false
          let environment = prior?.environment ?? ''
          if (typeof args.connection === 'string' && args.connection && args.connection !== connectionKey()) {
            // Check cached target metadata + last-seen environment before booting a production target without explicit confirmation.
            const candidate = store.connectionByKey(args.connection)
            if (candidate && args.confirm_production !== true && PRODUCTION.test(`${candidate.environment ?? ''} ${candidate.key} ${candidate.label} ${candidate.where ?? ''}`))
              return text(`Connection "${candidate.label}" looks like a production target. Nothing was opened or run. Ask the person whether they want this run on production, and only then call again with confirm_production set to true.`, { refused: 'production' }, true)
            environment = (await host.open(args.connection)).environment
            switchedConnection = true
          }
          else if (!host.current()) {
            return text('Nothing is connected. Call list_connections and pass a connection key, or "sandbox".', undefined, true)
          }

          const active = host.current()
          if (isProductionContext(environment, active?.connection) && args.confirm_production !== true) {
            if (switchedConnection) {
              // Restore the previous connection (or disconnect) so a refused prod eval never leaves the window pointed at prod.
              if (priorKey)
                await host.open(priorKey).catch(() => host.disconnect?.().catch(() => {}))
              else
                await host.disconnect?.().catch(() => {})
            }
            const label = environment || (active ? summarize(active.connection).label : 'production')
            return text(`This connection is ${label}. Nothing was run. Ask the person whether they want this run on production, and only then call again with confirm_production set to true.`, { refused: 'production' }, true)
          }

          const frames: RunnerFrame[] = []
          let bufferedBytes = 0
          let streamTruncated = false
          const requestedTimeout = typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
            ? Math.min(Math.max(1000, Math.floor(args.timeoutMs)), 300_000)
            : 60_000
          const runOpts: RunOptions = {
            timeoutMs: requestedTimeout,
            ...(args.sandbox === true ? { sandbox: true } : {}),
            ...(args.readOnly === true ? { readOnly: true } : {}),
          }
          await host.run(code, (frame) => {
            // Always keep terminal frames; cap streaming output/query/dump/probe frames while arriving.
            const isTerminal = frame.type === 'result' || frame.type === 'error' || frame.type === 'cancelled' || frame.type === 'done'
            if (isTerminal) {
              frames.push(frame)
              return
            }
            if (streamTruncated)
              return
            const frameText = 'text' in frame && typeof frame.text === 'string'
              ? frame.text
              : JSON.stringify(frame)
            const frameBytes = Buffer.byteLength(frameText, 'utf8')
            if (bufferedBytes + frameBytes > MAX_MCP_STREAM_BYTES) {
              streamTruncated = true
              const remaining = Math.max(0, MAX_MCP_STREAM_BYTES - bufferedBytes)
              if ('text' in frame && typeof frame.text === 'string' && remaining > 0) {
                const clipped = Buffer.from(frame.text, 'utf8').subarray(0, remaining).toString('utf8').replace(/\uFFFD+$/, '')
                frames.push({ ...frame, text: `${clipped}\n[output truncated]\n` })
              }
              else {
                frames.push({ type: 'stdout', id: 'id' in frame ? frame.id : '', text: '[output truncated]\n' })
              }
              return
            }
            bufferedBytes += frameBytes
            frames.push(frame)
          }, runOpts)
          const summary = summarizeFrames(frames, render)
          const stdoutParts: string[] = []
          const stderrParts: string[] = []
          const dumps: string[] = []
          const probes: Array<{ line: number, kind: string, value?: string, ms?: number }> = []
          const queries: Array<{ sql: string, durationMs?: number, error?: string }> = []
          let renderedResult: string | undefined
          let renderedError: string | undefined
          let durationMs: number | undefined
          for (const frame of frames as any[]) {
            if (frame.type === 'stdout') stdoutParts.push(String(frame.text ?? ''))
            else if (frame.type === 'stderr' || frame.type === 'stray') stderrParts.push(String(frame.text ?? ''))
            else if (frame.type === 'dump') dumps.push(render(frame.value))
            else if (frame.type === 'probe') probes.push({ line: Number(frame.line) || 0, kind: String(frame.kind ?? 'value'), ...(frame.kind === 'time' ? { ms: Number(frame.ms) } : { value: render(frame.value) }) })
            else if (frame.type === 'query') queries.push({ sql: String(frame.sql ?? ''), ...(typeof frame.durationMs === 'number' ? { durationMs: frame.durationMs } : {}), ...(frame.error ? { error: String(frame.error) } : {}) })
            else if (frame.type === 'result') { renderedResult = render(frame.value); if (typeof frame.durationMs === 'number') durationMs = frame.durationMs }
            else if (frame.type === 'error') { renderedError = render(frame.error); if (typeof frame.durationMs === 'number') durationMs = frame.durationMs }
          }
          return text(
            summary.text || '(no output)',
            {
              ok: summary.ok,
              environment,
              ...(renderedResult !== undefined ? { result: renderedResult.slice(0, 16_000) } : {}),
              ...(renderedError !== undefined ? { error: renderedError.slice(0, 8_000) } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
              ...(stdoutParts.length ? { stdout: stdoutParts.join('').slice(0, 16_000) } : {}),
              ...(stderrParts.length ? { stderr: stderrParts.join('').slice(0, 8_000) } : {}),
              ...(dumps.length ? { dumps: dumps.slice(0, 20) } : {}),
              ...(probes.length ? { probes: probes.slice(0, 30) } : {}),
              ...(queries.length ? { queries: queries.slice(0, 30) } : {}),
              ...(summary.sandboxed ? { sandboxed: true, rolledBack: summary.rolledBack } : {}),
              ...(summary.readOnly ? { readOnly: true } : {}),
              ...(streamTruncated ? { truncated: true } : {}),
            },
            !summary.ok,
          )
        }
        catch (error) {
          return text(error instanceof Error ? error.message : String(error), undefined, true)
        }
      },
    },
    {
      name: 'list_models',
      description: 'List the models of the connected app with their columns and relations. Names only, no data.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: () => {
        if (!host.current())
          return text('Nothing is connected. Open a connection first.', undefined, true)
        const models = host.models()
        return boundedJsonResult(models, { models })
      },
    },
    {
      name: 'get_panels',
      description: 'Read the overview and custom driver panels (app metadata, services, counts) from the connected app.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => {
        if (!host.current())
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.panels)
          return text('Panel inspection is not available on this host.', undefined, true)
        try {
          const panels = await host.panels()
          return boundedJsonResult(panels, { panels })
        }
        catch (error) {
          return text(error instanceof Error ? error.message : String(error), undefined, true)
        }
      },
    },
    {
      name: 'list_routes',
      description: 'List registered HTTP routes (method, path, name, middleware) from the connected app.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => {
        if (!host.current())
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.routes)
          return text('Route introspection is not available on this host.', undefined, true)
        try {
          const routes = await host.routes()
          return boundedJsonResult(routes, { routes })
        }
        catch (error) {
          return text(error instanceof Error ? error.message : String(error), undefined, true)
        }
      },
    },
    {
      name: 'get_schema',
      description: 'Inspect the live database schema (tables, columns, primary keys, nullability, row counts) of the connected app.',
      inputSchema: {
        type: 'object',
        properties: {
          table: { type: 'string', description: 'Optional table name to inspect instead of all tables.' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args: Record<string, unknown>) => {
        if (!host.current())
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.schema)
          return text('Schema introspection is not available on this host.', undefined, true)
        try {
          const table = typeof args.table === 'string' && args.table.trim() ? args.table.trim() : undefined
          const tables = await host.schema(table)
          return boundedJsonResult(tables, { tables })
        }
        catch (error) {
          return text(error instanceof Error ? error.message : String(error), undefined, true)
        }
      },
    },
    {
      name: 'get_config',
      description: 'Read a secret-redacted configuration snapshot or a dot-path section (for example "app" or "database.default") from the connected app.',
      inputSchema: {
        type: 'object',
        properties: {
          section: { type: 'string', description: 'Optional dot-path section such as "app" or "cache.driver".' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args: Record<string, unknown>) => {
        if (!host.current())
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.config)
          return text('Config inspection is not available on this host.', undefined, true)
        try {
          const section = typeof args.section === 'string' && args.section.trim() ? args.section.trim() : undefined
          const config = await host.config(section)
          return boundedJsonResult(config ?? null, { config })
        }
        catch (error) {
          return text(error instanceof Error ? error.message : String(error), undefined, true)
        }
      },
    },
    {
      name: 'run_sql',
      description: 'Execute a SQL query directly against the connected app\'s database and return rows, columns and duration. Refused on production unless confirm_production is true. Supports sandbox (always-rollback) and readOnly guards.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The SQL statement to execute.' },
          params: { type: 'array', description: 'Optional positional parameters for the query.' },
          confirm_production: { type: 'boolean', description: 'Must be true to run SQL on a production target.' },
          sandbox: { type: 'boolean', description: 'Wrap query in a transaction that ALWAYS rolls back.' },
          readOnly: { type: 'boolean', description: 'Reject non-read SQL statements and enforce read-only DB mode.' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      annotations: { destructiveHint: true, openWorldHint: true },
      execute: async (args: Record<string, unknown>) => {
        if (typeof args.query !== 'string' || !args.query.trim())
          return text('Send a SQL query to run.', undefined, true)
        const query = args.query
        const current = host.current()
        if (!current)
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.sql)
          return text('Direct SQL execution is not available on this host.', undefined, true)
        if (isProductionContext(current.environment, current.connection) && args.confirm_production !== true)
          return text(`This connection is ${current.environment || summarize(current.connection).label}. Nothing was run. Ask the person whether they want this SQL run on production, and only then call again with confirm_production set to true.`, { refused: 'production' }, true)
        try {
          const params = Array.isArray(args.params) ? args.params : undefined
          const sqlOpts: TinkerSqlOptions = {
            ...(args.sandbox === true ? { sandbox: true } : {}),
            ...(args.readOnly === true ? { readOnly: true } : {}),
          }
          const result = await host.sql(query, params, sqlOpts)
          return boundedJsonResult(result, { ...result })
        }
        catch (error) {
          return text(error instanceof Error ? error.message : String(error), undefined, true)
        }
      },
    },
    {
      name: 'explain_sql',
      description: 'Run read-only EXPLAIN QUERY PLAN (SQLite) or EXPLAIN (Postgres/MySQL) on a SQL query and return the structured query plan.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The read-only SQL query to explain.' },
          params: { type: 'array', description: 'Optional positional parameters.' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args: Record<string, unknown>) => {
        if (typeof args.query !== 'string' || !args.query.trim())
          return text('Send a SQL query to explain.', undefined, true)
        const query = args.query
        if (!host.current())
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.explain)
          return text('SQL explain is not available on this host.', undefined, true)
        try {
          const params = Array.isArray(args.params) ? args.params : undefined
          const result = await host.explain(query, params)
          return boundedJsonResult(result, { ...result })
        }
        catch (error) {
          return text(error instanceof Error ? error.message : String(error), undefined, true)
        }
      },
    },
    {
      name: 'inspect_queue',
      description: 'Inspect queue status (pending, failed, and dead-letter counts plus recent failed jobs with secret values redacted).',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Maximum recent failed jobs to return (default 20).' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args: Record<string, unknown>) => {
        if (!host.current())
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.queue)
          return text('Queue inspection is not available on this host.', undefined, true)
        try {
          const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined
          const status = await host.queue(limit)
          return boundedJsonResult(status, { status })
        }
        catch (error) {
          return text(error instanceof Error ? error.message : String(error), undefined, true)
        }
      },
    },
    {
      name: 'inspect_cache',
      description: 'Inspect cache entries by exact key or prefix scan, automatically redacting secret keys and values.',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Exact cache key to look up.' },
          prefix: { type: 'string', description: 'Key prefix to scan.' },
          limit: { type: 'number', description: 'Maximum entries to return (default 50).' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args: Record<string, unknown>) => {
        if (!host.current())
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.cache)
          return text('Cache inspection is not available on this host.', undefined, true)
        try {
          const result = await host.cache({
            ...(typeof args.key === 'string' && args.key ? { key: args.key } : {}),
            ...(typeof args.prefix === 'string' && args.prefix ? { prefix: args.prefix } : {}),
            ...(typeof args.limit === 'number' && Number.isFinite(args.limit) ? { limit: args.limit } : {}),
          })
          return boundedJsonResult(result, { result })
        }
        catch (error) {
          return text(error instanceof Error ? error.message : String(error), undefined, true)
        }
      },
    },
    {
      name: 'list_features',
      description: 'List active feature flags and runtime/database/config/env overrides in the connected app.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => {
        if (!host.current())
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.features)
          return text('Feature flag inspection is not available on this host.', undefined, true)
        try {
          const features = await host.features()
          return boundedJsonResult(features, { features })
        }
        catch (error) {
          return text(error instanceof Error ? error.message : String(error), undefined, true)
        }
      },
    },
    {
      name: 'complete',
      description: 'Return live autocompletion suggestions (models, ORM query methods, session variables, globals and object members) from the booted session at a cursor offset.',
      inputSchema: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'Code snippet to complete.' },
          cursor: { type: 'number', description: 'Optional 0-based character offset in code (defaults to end of code).' },
        },
        required: ['code'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args: Record<string, unknown>) => {
        if (typeof args.code !== 'string')
          return text('Send a code string to complete.', undefined, true)
        if (!host.current())
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.complete)
          return text('Live completion is not available on this host.', undefined, true)
        try {
          const cursor = typeof args.cursor === 'number' && Number.isFinite(args.cursor) ? args.cursor : undefined
          const items = await host.complete(args.code, cursor)
          return boundedJsonResult(items, { items })
        }
        catch (error) {
          return text(error instanceof Error ? error.message : String(error), undefined, true)
        }
      },
    },
    {
      name: 'reset_session',
      description: 'Clear user-declared variables from the current session without restarting the booted app.',
      inputSchema: {
        type: 'object',
        properties: {
          confirm_production: { type: 'boolean', description: 'Must be true to reset a production session.' },
        },
        additionalProperties: false,
      },
      annotations: { destructiveHint: true },
      execute: async (args: Record<string, unknown>) => {
        const current = host.current()
        if (!current)
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.reset)
          return text('Session reset is not available on this host.', undefined, true)
        if (isProductionContext(current.environment, current.connection) && args.confirm_production !== true)
          return text(`This connection is ${current.environment || summarize(current.connection).label}. Nothing was reset. Call again with confirm_production set to true if you want to reset this production session.`, { refused: 'production' }, true)
        try {
          const result = await host.reset()
          return text(result.restarted ? 'Session restarted.' : 'Session variables cleared.', { ...result })
        }
        catch (error) {
          return text(error instanceof Error ? error.message : String(error), undefined, true)
        }
      },
    },
    {
      name: 'cancel_evaluation',
      description: 'Cancel an in-flight evaluation without killing the session or losing declared variables.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Optional evaluation id to cancel (defaults to the active evaluation).' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      execute: async (args: Record<string, unknown>) => {
        if (!host.current())
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.cancel)
          return text('Evaluation cancellation is not available on this host.', undefined, true)
        try {
          const id = typeof args.id === 'string' && args.id ? args.id : undefined
          const result = await host.cancel(id)
          if (!result.supported)
            return text('Cancellation is not supported by this session.', { ...result }, true)
          return text(result.cancelled ? 'Evaluation cancelled.' : 'No evaluation was running to cancel.', { ...result }, false)
        }
        catch (error) {
          return text(error instanceof Error ? error.message : String(error), undefined, true)
        }
      },
    },
    {
      name: 'get_history',
      description: 'Search or list recent code runs stored in TinkerBelle history.',
      inputSchema: {
        type: 'object',
        properties: {
          search: { type: 'string', description: 'Optional substring filter.' },
          limit: { type: 'number', description: 'Maximum entries to return (default 30, max 100).' },
          all_connections: { type: 'boolean', description: 'Return history across all connections instead of only the active one.' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: (args: Record<string, unknown>) => {
        const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.min(Math.max(1, Math.floor(args.limit)), 100) : 30
        const search = typeof args.search === 'string' && args.search.trim() ? args.search.trim() : undefined
        const conn = args.all_connections === true ? undefined : connectionKey()
        const entries = store.history({ connection: conn, search, limit })
        return boundedJsonResult(entries, { entries })
      },
    },
    {
      name: 'get_snippets',
      description: 'Read the snippets saved in TinkerBelle.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: () => {
        const snippets = store.snippets(connectionKey()).map(snippet => ({ id: snippet.id, title: snippet.title, code: snippet.code, ...(snippet.tags?.length ? { tags: snippet.tags } : {}) }))
        return boundedJsonResult(snippets, { snippets })
      },
    },
    {
      name: 'add_snippet',
      description: 'Save or update a snippet in TinkerBelle, for the open project when there is one.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'Optional existing snippet id to update.' },
          title: { type: 'string' },
          code: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags for the snippet.' },
        },
        required: ['title', 'code'],
        additionalProperties: false,
      },
      annotations: { destructiveHint: false, idempotentHint: false },
      execute: (args: Record<string, unknown>) => {
        if (typeof args.title !== 'string' || !args.title.trim() || typeof args.code !== 'string' || !args.code.trim())
          return text('A snippet needs a non-empty title and code.', undefined, true)
        const current = host.current()
        const isUpdate = typeof args.id === 'number' && Number.isInteger(args.id)
        const snippet = store.saveSnippet({
          ...(isUpdate ? { id: args.id as number } : {}),
          title: args.title,
          code: args.code,
          // Preserve existing snippet scope on updates instead of silently re-scoping.
          ...(isUpdate ? {} : { connection: current && current.connection.kind !== 'sandbox' ? connectionKey() ?? null : null }),
          ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
        })
        if (!snippet)
          return text('Could not save snippet.', undefined, true)
        return text(`Saved snippet ${snippet.id}: ${snippet.title}`, { id: snippet.id })
      },
    },
  ]
  const auditSummaryFor = (toolName: string, args: Record<string, unknown>, res: ToolResult): string => {
    const flags: string[] = []
    if (args.sandbox === true) flags.push('sandbox')
    if (args.readOnly === true) flags.push('readOnly')
    if (args.confirm_production === true) flags.push('confirm_production')
    const flagStr = flags.length ? ` [${flags.join(', ')}]` : ''
    const outText = res.content[0]?.text ?? ''
    const bytes = Buffer.byteLength(outText, 'utf8')
    if (res.isError)
      return `error${flagStr}: ${redactUrlCredentials(outText).slice(0, 140)}`
    return `ok${flagStr} (${toolName}, ${bytes} B)`
  }

  return rawTools.map(tool => ({
    ...tool,
    annotations: tool.annotations?.readOnlyHint
      ? { destructiveHint: false, idempotentHint: true, openWorldHint: false, ...tool.annotations }
      : { openWorldHint: false, ...tool.annotations },
    execute: async (args: Record<string, unknown>) => {
      const runTool = async (): Promise<ToolResult> => {
        const started = performance.now()
        try {
          const res = await tool.execute(args)
          const durationMs = Math.round((performance.now() - started) * 100) / 100
          store.recordMcpAudit({
            tool: tool.name,
            connection: connectionKey() ?? null,
            ok: !res.isError,
            durationMs,
            summary: auditSummaryFor(tool.name, args, res),
          })
          return res
        }
        catch (error) {
          const durationMs = Math.round((performance.now() - started) * 100) / 100
          store.recordMcpAudit({
            tool: tool.name,
            connection: connectionKey() ?? null,
            ok: false,
            durationMs,
            summary: redactUrlCredentials(error instanceof Error ? error.message : String(error)).slice(0, 160),
          })
          throw error
        }
      }
      return NON_SERIALIZED_TOOLS.has(tool.name) ? runTool() : withMcpLock(runTool)
    },
  }))
}

export function mcpResources(host: McpHost, store: Store) {
  const connectionKey = (): string | undefined => {
    const current = host.current()
    return current ? summarize(current.connection).key : undefined
  }
  return [
    {
      uri: 'tinkerbelle://connection',
      name: 'Active Connection',
      description: 'The currently open TinkerBelle connection and environment.',
      mimeType: 'application/json',
      read: () => {
        const current = host.current()
        return boundedJsonString(current ? { ...summarize(current.connection), environment: current.environment, running: current.running !== false } : null)
      },
    },
    {
      uri: 'tinkerbelle://models',
      name: 'Application Models',
      description: 'Schema summary (columns and relations, no row data) for all models in the open app.',
      mimeType: 'application/json',
      read: () => boundedJsonString(host.current() ? host.models() : []),
    },
    {
      uri: 'tinkerbelle://schema',
      name: 'Database Schema',
      description: 'Live database tables, columns, and row counts for the open connection.',
      mimeType: 'application/json',
      read: async () => {
        if (!host.current() || !host.schema)
          return '[]'
        try {
          return boundedJsonString(await host.schema())
        }
        catch {
          return '[]'
        }
      },
    },
    {
      uri: 'tinkerbelle://routes',
      name: 'Registered Routes',
      description: 'HTTP routes registered in the open application.',
      mimeType: 'application/json',
      read: async () => {
        if (!host.current() || !host.routes)
          return '[]'
        try {
          return boundedJsonString(await host.routes())
        }
        catch {
          return '[]'
        }
      },
    },
    {
      uri: 'tinkerbelle://history/recent',
      name: 'Recent Run History',
      description: 'Most recent 30 evaluations for the open connection.',
      mimeType: 'application/json',
      read: () => {
        const entries = store.history({ connection: connectionKey(), limit: 30 }).map(e => ({
          ...e,
          code: redactUrlCredentials(e.code),
        }))
        return boundedJsonString(entries)
      },
    },
    {
      uri: 'tinkerbelle://snippets',
      name: 'Saved Snippets',
      description: 'Saved TinkerBelle snippets for the open connection and global scope.',
      mimeType: 'application/json',
      read: () => {
        const snippets = store.snippets(connectionKey()).map(s => ({
          ...s,
          code: redactUrlCredentials(s.code),
        }))
        return boundedJsonString(snippets)
      },
    },
  ]
}

export function mcpPrompts(host: McpHost) {
  return [
    {
      name: 'debug-last-error',
      description: 'Inspect the open connection, models, and recent runs to diagnose an error.',
      arguments: [{ name: 'error', description: 'Optional error message or stack trace to focus on.', required: false }],
      get: (args: Record<string, string>) => {
        const current = host.current()
        const target = current ? `${summarize(current.connection).label} (${current.environment || 'local'})` : 'no active connection'
        return {
          description: 'Debug an error in the active TinkerBelle session.',
          messages: [{
            role: 'user' as const,
            content: {
              type: 'text' as const,
              text: `Diagnose the issue on ${target}.${args.error ? `\n\nError:\n${args.error}` : ''}\n\nStart by checking list_models, get_history, and running read-only diagnostics (readOnly: true or sandbox: true).`,
            },
          }],
        }
      },
    },
    {
      name: 'inspect-n-plus-one',
      description: 'Check an ORM snippet for N+1 SQL queries and suggest eager loading.',
      arguments: [{ name: 'code', description: 'TypeScript snippet to profile.', required: true }],
      get: (args: Record<string, string>) => {
        const code = String(args.code ?? '')
        let maxRun = 2
        for (const match of code.match(/`+/g) ?? []) {
          if (match.length > maxRun)
            maxRun = match.length
        }
        const fence = '`'.repeat(maxRun + 1)
        return {
          description: 'Profile SQL queries emitted by a snippet.',
          messages: [{
            role: 'user' as const,
            content: {
              type: 'text' as const,
              text: `Run the following snippet with sandbox: true and readOnly: true using evaluate, inspect the captured SQL queries for N+1 patterns, and propose an optimized version using eager loading:\n\n${fence}ts\n${code}\n${fence}`,
            },
          }],
        }
      },
    },
    {
      name: 'audit-failed-jobs',
      description: 'Inspect queue status and summarize recent failed jobs.',
      arguments: [],
      get: () => ({
        description: 'Audit queue health and recent failures.',
        messages: [{
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: 'Call inspect_queue to list pending, delayed, and failed jobs, group recurring failure reasons, and recommend fixes without mutating production data.',
          },
        }],
      }),
    },
    {
      name: 'explore-model',
      description: 'Inspect a model schema, relations, row count, and sample structure.',
      arguments: [{ name: 'model', description: 'Model name to inspect (e.g. User).', required: true }],
      get: (args: Record<string, string>) => ({
        description: `Explore the ${args.model} model.`,
        messages: [{
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: `Inspect the "${args.model}" model using list_models and get_schema, then summarize its attributes, relations, and table row count.`,
          },
        }],
      }),
    },
    {
      name: 'safe-production-query',
      description: 'Draft and EXPLAIN a strictly read-only SQL query before executing it.',
      arguments: [{ name: 'question', description: 'What you want to check in the database.', required: true }],
      get: (args: Record<string, string>) => ({
        description: 'Run a safe read-only query with EXPLAIN first.',
        messages: [{
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: `Answer the following question safely without modifying any data: "${args.question}".\n1. Inspect get_schema first.\n2. Run explain_sql on your proposed SELECT query to verify index usage.\n3. Execute with run_sql using readOnly: true and a sensible LIMIT.`,
          },
        }],
      }),
    },
  ]
}
