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
import { timingSafeEqual } from 'node:crypto'

const MAX_MCP_STREAM_BYTES = 56_000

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
  current: () => { connection: Connection, environment: string } | undefined
  /** Open a connection from the recent list by its key, or the sandbox. */
  open: (key: string) => Promise<{ environment: string }>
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
  reset?: () => Promise<{ ok: boolean, restarted?: boolean }>
  cancel?: (id?: string) => Promise<{ cancelled: boolean, supported: boolean }>
}

export const PRODUCTION = /prod|live/i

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
  const lines: string[] = []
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
      lines.push(frame.text.replace(/\n$/, ''))
    else if (frame.type === 'dump')
      lines.push(render(frame.value))
    else if (frame.type === 'probe')
      lines.push(`line ${frame.line + 1}: ${frame.kind === 'time' ? `${frame.ms} ms` : render(frame.value)}`)
    else if (frame.type === 'query')
      lines.push(`query (${frame.durationMs ?? '?'} ms): ${frame.sql}`)
    else if (frame.type === 'result')
      lines.push(`result (${frame.durationMs} ms)${frame.sandboxed ? ' [sandbox: rolled back]' : ''}${frame.readOnly ? ' [read-only]' : ''}:\n${render(frame.value)}`)
    else if (frame.type === 'error')
      lines.push(`error${frame.sandboxed ? ' [sandbox: rolled back]' : ''}${frame.readOnly ? ' [read-only]' : ''}:\n${render(frame.error)}`)
    else if (frame.type === 'cancelled')
      lines.push('cancelled')
    else if (frame.type === 'done')
      ok = frame.ok === true
  }
  return {
    ok,
    text: lines.join('\n').slice(0, 60_000),
    ...(sandboxed ? { sandboxed: true, rolledBack } : {}),
    ...(readOnly ? { readOnly: true } : {}),
  }
}

export function tokenMatches(header: string | null, token: string): boolean {
  const given = Buffer.from((header ?? '').replace(/^Bearer\s+/i, ''))
  const wanted = Buffer.from(token)
  return given.length === wanted.length && timingSafeEqual(given, wanted)
}

export function mcpTools(host: McpHost, store: Store, render: (value: any) => string) {
  const connectionKey = (): string | undefined => {
    const current = host.current()
    if (!current)
      return undefined
    return store.recentConnections(50).find(item => JSON.stringify(item.spec) === JSON.stringify(current.connection))?.key
  }

  return [
    {
      name: 'list_connections',
      description: 'List the places TinkerBelle can run code: the connection open in the window and the recent ones (local projects, servers, containers, pods). Use a key from here with evaluate.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: () => {
        const current = host.current()
        const recent = store.recentConnections(30).map(item => ({ key: item.key, kind: item.kind, label: item.label, where: item.where ?? item.path ?? '' }))
        return text(JSON.stringify({ open: current ? { key: connectionKey() ?? null, environment: current.environment } : null, recent }, null, 2), { recent })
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
        },
        required: ['code'],
        additionalProperties: false,
      },
      annotations: { destructiveHint: true, openWorldHint: true },
      execute: async (args: Record<string, unknown>) => {
        const code = String(args.code ?? '')
        if (!code.trim())
          return text('There is no code to run.', undefined, true)
        try {
          let environment = host.current()?.environment ?? ''
          if (typeof args.connection === 'string' && args.connection && args.connection !== connectionKey())
            environment = (await host.open(args.connection)).environment
          else if (!host.current())
            return text('Nothing is connected. Call list_connections and pass a connection key, or "sandbox".', undefined, true)

          if (PRODUCTION.test(environment) && args.confirm_production !== true)
            return text(`This connection is ${environment}. Nothing was run. Ask the person whether they want this run on production, and only then call again with confirm_production set to true.`, { refused: 'production' }, true)

          const frames: RunnerFrame[] = []
          let bufferedBytes = 0
          let streamTruncated = false
          const runOpts: RunOptions = {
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
          return text(
            summary.text || '(no output)',
            {
              ok: summary.ok,
              environment,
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
      execute: () => text(JSON.stringify(host.models(), null, 2)),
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
          return text(JSON.stringify(routes, null, 2), { routes })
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
          return text(JSON.stringify(tables, null, 2), { tables })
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
          return text(JSON.stringify(config ?? null, null, 2), { config })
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
        const query = String(args.query ?? '')
        if (!query.trim())
          return text('Send a SQL query to run.', undefined, true)
        const current = host.current()
        if (!current)
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.sql)
          return text('Direct SQL execution is not available on this host.', undefined, true)
        if (PRODUCTION.test(current.environment) && args.confirm_production !== true)
          return text(`This connection is ${current.environment}. Nothing was run. Ask the person whether they want this SQL run on production, and only then call again with confirm_production set to true.`, { refused: 'production' }, true)
        try {
          const params = Array.isArray(args.params) ? args.params : undefined
          const sqlOpts: TinkerSqlOptions = {
            ...(args.sandbox === true ? { sandbox: true } : {}),
            ...(args.readOnly === true ? { readOnly: true } : {}),
          }
          const result = await host.sql(query, params, sqlOpts)
          return text(JSON.stringify(result, null, 2).slice(0, 60_000), { ...result })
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
        const query = String(args.query ?? '')
        if (!query.trim())
          return text('Send a SQL query to explain.', undefined, true)
        if (!host.current())
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.explain)
          return text('SQL explain is not available on this host.', undefined, true)
        try {
          const params = Array.isArray(args.params) ? args.params : undefined
          const result = await host.explain(query, params)
          return text(JSON.stringify(result, null, 2).slice(0, 60_000), { ...result })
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
          return text(JSON.stringify(status, null, 2).slice(0, 60_000), { status })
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
          return text(JSON.stringify(result, null, 2).slice(0, 60_000), { result })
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
          return text(JSON.stringify(features, null, 2).slice(0, 60_000), { features })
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
        if (!host.current())
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.complete)
          return text('Live completion is not available on this host.', undefined, true)
        try {
          const code = String(args.code ?? '')
          const cursor = typeof args.cursor === 'number' && Number.isFinite(args.cursor) ? args.cursor : undefined
          const items = await host.complete(code, cursor)
          return text(JSON.stringify(items, null, 2), { items })
        }
        catch (error) {
          return text(error instanceof Error ? error.message : String(error), undefined, true)
        }
      },
    },
    {
      name: 'reset_session',
      description: 'Clear user-declared variables from the current session without restarting the booted app.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        if (!host.current())
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.reset)
          return text('Session reset is not available on this host.', undefined, true)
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
      execute: async (args: Record<string, unknown>) => {
        if (!host.current())
          return text('Nothing is connected. Open a connection first.', undefined, true)
        if (!host.cancel)
          return text('Evaluation cancellation is not available on this host.', undefined, true)
        try {
          const id = typeof args.id === 'string' && args.id ? args.id : undefined
          const result = await host.cancel(id)
          return text(result.cancelled ? 'Evaluation cancelled.' : 'Cancellation is not supported by this session.', { ...result }, !result.cancelled)
        }
        catch (error) {
          return text(error instanceof Error ? error.message : String(error), undefined, true)
        }
      },
    },
    {
      name: 'get_snippets',
      description: 'Read the snippets saved in TinkerBelle.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: () => text(JSON.stringify(store.snippets(connectionKey()).map(snippet => ({ id: snippet.id, title: snippet.title, code: snippet.code })), null, 2)),
    },
    {
      name: 'add_snippet',
      description: 'Save code as a snippet in TinkerBelle, for the open project when there is one.',
      inputSchema: {
        type: 'object',
        properties: { title: { type: 'string' }, code: { type: 'string' } },
        required: ['title', 'code'],
        additionalProperties: false,
      },
      execute: (args: Record<string, unknown>) => {
        const current = host.current()
        const snippet = store.saveSnippet({ title: String(args.title ?? ''), code: String(args.code ?? ''), connection: current && current.connection.kind !== 'sandbox' ? connectionKey() ?? null : null })
        if (!snippet)
          return text('Could not save snippet.', undefined, true)
        return text(`Saved snippet ${snippet.id}: ${snippet.title}`, { id: snippet.id })
      },
    },
  ]
}
