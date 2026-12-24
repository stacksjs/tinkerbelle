// What is bundled and sent to a target: the session engine, under a name the loader calls.
// Speaks all Stacks tinker protocol v2+ ops (driver, panels, routes, schema, config,
// complete, reset, sql, cancel) natively when `@stacksjs/tinker >= 0.75.792` is installed,
// and via an identical wire-compatible adapter when bundled with `@stacksjs/tinker@0.75.789`.
import type { ServeOptions, TinkerFrame, TinkerSession } from '@stacksjs/tinker'
import type {
  TinkerCacheEntry,
  TinkerCacheInspection,
  TinkerCacheOptions,
  TinkerCompletionItem,
  TinkerCompletionKind,
  TinkerDriver,
  TinkerDriverInfo,
  TinkerExplainResult,
  TinkerExtendedRequest,
  TinkerExtendedWireFrame,
  TinkerFeatureFlag,
  TinkerPanel,
  TinkerPanelSection,
  TinkerQueueStatus,
  TinkerRouteInfo,
  TinkerSqlOptions,
  TinkerSqlResult,
  TinkerTableColumn,
  TinkerTableSchema,
} from './protocol'
import { existsSync, writeSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { createTinkerSession, encodeFrame, listModels, PROTOCOL_VERSION, serialize, serveTinker } from '@stacksjs/tinker'
import { assertReadOnlySql, CONFIG_REDACTED, isSecretCacheKey, isSecretKey, lookupConfigPath, redactConfigValue, redactUrlCredentials } from './protocol'

interface ExtendedTinkerSession extends TinkerSession {
  loadDriver?: (options?: { reload?: boolean }) => Promise<TinkerDriverInfo | null>
  panels?: () => Promise<TinkerPanel[]>
  routes?: () => Promise<TinkerRouteInfo[]>
  schema?: (table?: string) => Promise<TinkerTableSchema[]>
  config?: (section?: string) => Promise<unknown>
  complete?: (code: string, cursor?: number) => TinkerCompletionItem[]
  reset?: () => void
  sql?: (query: string, params?: unknown[], options?: TinkerSqlOptions) => Promise<TinkerSqlResult>
  explain?: (query: string, params?: unknown[]) => Promise<TinkerExplainResult>
  queue?: (limit?: number) => Promise<TinkerQueueStatus>
  cache?: (options?: TinkerCacheOptions) => Promise<TinkerCacheInspection>
  features?: () => Promise<TinkerFeatureFlag[]>
  cancel?: (id?: string) => boolean
}

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const MODEL_STATIC_METHODS = [
  'all', 'find', 'findOrFail', 'findMany', 'first', 'firstOrFail',
  'where', 'whereIn', 'create', 'update', 'delete', 'count',
  'exists', 'paginate', 'orderBy', 'latest', 'oldest', 'limit', 'with', 'pluck',
] as const
const JS_KEYWORDS = [
  'await', 'async', 'const', 'let', 'var', 'function', 'class', 'return',
  'import', 'new', 'typeof', 'instanceof', 'true', 'false', 'null', 'undefined',
  'try', 'catch', 'finally', 'throw', 'if', 'else', 'for', 'while', 'switch',
] as const

function panelText(value: unknown): string {
  if (value === undefined || value === null || value === '')
    return 'not set'
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value)
    }
    catch {
      return String(value)
    }
  }
  return String(value)
}

function sanitizePanels(raw: unknown): TinkerPanel[] {
  if (!Array.isArray(raw))
    return []
  const panels: TinkerPanel[] = []
  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== 'object' || typeof (item as TinkerPanel).title !== 'string' || !Array.isArray((item as TinkerPanel).sections))
      continue
    panels.push({
      title: panelText((item as TinkerPanel).title).slice(0, 80),
      sections: (item as TinkerPanel).sections.slice(0, 20).map(section => ({
        ...(typeof section?.title === 'string' && section.title ? { title: panelText(section.title).slice(0, 80) } : {}),
        rows: (Array.isArray(section?.rows) ? section.rows : []).slice(0, 200)
          .filter(row => Array.isArray(row) && row.length >= 2)
          .map(row => [panelText(row[0]).slice(0, 120), panelText(row[1]).slice(0, 2000)] as [string, string]),
      })),
    })
  }
  return panels
}

async function resolveConfigObject(): Promise<Record<string, unknown> | null> {
  const globalCfg = (globalThis as Record<string, unknown>).config
  if (globalCfg && typeof globalCfg === 'object')
    return globalCfg as Record<string, unknown>
  try {
    const configModule = '@stacksjs/config'
    const mod = await import(configModule) as { config?: Record<string, unknown>, overridesReady?: Promise<unknown> }
    if (mod.overridesReady)
      await mod.overridesReady
    if (mod.config && typeof mod.config === 'object')
      return mod.config
  }
  catch {
    // Bare session without config package.
  }
  return null
}

async function resolveDbHandle(): Promise<unknown> {
  const globalDb = (globalThis as Record<string, unknown>).db
  if (globalDb)
    return globalDb
  try {
    const dbModule = '@stacksjs/database'
    const mod = await import(dbModule) as { db?: unknown }
    if (mod.db)
      return mod.db
  }
  catch {
    // Bare session without database package.
  }
  return null
}

async function runRawSql(handle: unknown, query: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  if (!handle || (typeof handle !== 'object' && typeof handle !== 'function'))
    throw new Error('No active database connection is available in this tinker session.')

  const candidate = handle as {
    unsafe?: (sql: string, values?: unknown[]) => unknown
    query?: (sql: string) => { all?: (...args: unknown[]) => unknown, run?: (...args: unknown[]) => unknown }
    execute?: (sql: string, values?: unknown[]) => unknown
  }

  let raw: unknown
  if (typeof candidate.unsafe === 'function') {
    const stmt = candidate.unsafe(query, params)
    if (stmt && typeof stmt === 'object' && typeof (stmt as { execute?: unknown }).execute === 'function' && !(stmt instanceof Promise))
      raw = await (stmt as { execute: () => Promise<unknown> | unknown }).execute()
    else
      raw = await stmt
  }
  else if (typeof candidate.query === 'function') {
    const stmt = candidate.query(query)
    if (stmt && typeof stmt === 'object' && typeof stmt.all === 'function') {
      try {
        raw = stmt.all(...params)
      }
      catch (allError) {
        const msg = allError instanceof Error ? allError.message : String(allError)
        // Only fall back to `stmt.run` when `stmt.all` rejected a non-row-returning statement,
        // preventing double-execution of DML statements on constraint/runtime errors.
        if (typeof stmt.run === 'function' && /does not return|no rows|not a query|use run/i.test(msg)) {
          stmt.run(...params)
          raw = []
        }
        else {
          throw allError
        }
      }
    }
    else {
      raw = await stmt
    }
  }
  else if (typeof candidate.execute === 'function') {
    raw = await candidate.execute(query, params)
  }
  else {
    throw new Error('Active database handle does not support raw SQL execution.')
  }

  if (Array.isArray(raw))
    return raw.map(row => (row && typeof row === 'object' ? row as Record<string, unknown> : { value: row }))
  if (raw && typeof raw === 'object' && Array.isArray((raw as { rows?: unknown }).rows))
    return ((raw as { rows: unknown[] }).rows).map(row => (row && typeof row === 'object' ? row as Record<string, unknown> : { value: row }))
  return []
}

async function execControlSql(handle: unknown, sql: string): Promise<void> {
  if (!handle || (typeof handle !== 'object' && typeof handle !== 'function'))
    return
  const candidate = handle as { exec?: (sql: string) => unknown }
  if (typeof candidate.exec === 'function') {
    await candidate.exec(sql)
    return
  }
  await runRawSql(handle, sql)
}

interface DbGuardHandle {
  handle: unknown
  sandboxed: boolean
  rolledBack: boolean
  readOnly: boolean
  txStarted: boolean
  cleanup: () => Promise<void>
}

async function enterDbGuards(handle: unknown, opts: { sandbox?: boolean, readOnly?: boolean, requireHandle?: boolean }): Promise<DbGuardHandle> {
  const sandbox = opts.sandbox === true
  const readOnly = opts.readOnly === true
  const state: DbGuardHandle = { handle, sandboxed: false, rolledBack: false, readOnly: false, txStarted: false, cleanup: async () => {} }
  if (!sandbox && !readOnly)
    return state
  if (!handle) {
    if (opts.requireHandle)
      throw new Error('Sandbox or read-only mode requires an active database handle.')
    return state
  }

  // If the handle looks like a connection pool exposing `reserve()`, pin a single connection for the guarded block
  // so `BEGIN`/`ROLLBACK` and user queries always hit the same backend connection. Fail closed if reserve() fails.
  const globals = globalThis as Record<string, unknown>
  let activeHandle = handle
  let reservedConn: { release?: () => void | Promise<void> } | null = null
  let prevGlobalDb: unknown
  let swappedGlobalDb = false
  const maybePool = handle as { reserve?: () => Promise<unknown> }
  if (typeof maybePool.reserve === 'function') {
    let reserved: unknown
    try {
      reserved = await maybePool.reserve()
    }
    catch (error) {
      throw new Error(`Could not reserve a dedicated database connection for guarded execution: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!reserved || (typeof reserved !== 'object' && typeof reserved !== 'function'))
      throw new Error('Database pool reserve() did not return a usable connection for guarded execution.')
    activeHandle = reserved
    reservedConn = reserved as { release?: () => void | Promise<void> }
    if (globals.db === handle) {
      prevGlobalDb = globals.db
      globals.db = reserved
      swappedGlobalDb = true
    }
  }

  state.handle = activeHandle
  state.sandboxed = sandbox
  state.readOnly = readOnly

  let usedSavepoint = false
  let txStarted = false
  let sqliteQueryOnlyPrev: number | null = null
  let setSqliteQueryOnly = false
  let isSqlite = false
  const releaseReserved = async (): Promise<void> => {
    if (swappedGlobalDb) {
      globals.db = prevGlobalDb
      swappedGlobalDb = false
    }
    if (reservedConn && typeof reservedConn.release === 'function') {
      try {
        await reservedConn.release()
      }
      catch {
        // Best-effort pool release.
      }
      reservedConn = null
    }
  }

  if (readOnly) {
    try {
      const prevRows = await runRawSql(activeHandle, 'PRAGMA query_only')
      const prevVal = prevRows[0] ? Number(Object.values(prevRows[0])[0] ?? 0) : 0
      sqliteQueryOnlyPrev = Number.isFinite(prevVal) ? prevVal : 0
      isSqlite = true
    }
    catch {
      isSqlite = false
    }
  }
  if (readOnly && !isSqlite) {
    // PostgreSQL supports `BEGIN TRANSACTION READ ONLY`; MySQL requires `SET TRANSACTION READ ONLY` BEFORE `START TRANSACTION`.
    let readOnlyTxStarted = false
    try {
      await execControlSql(activeHandle, 'BEGIN TRANSACTION READ ONLY')
      readOnlyTxStarted = true
      txStarted = true
    }
    catch {
      try {
        await execControlSql(activeHandle, 'SET TRANSACTION READ ONLY')
        await execControlSql(activeHandle, 'START TRANSACTION')
        readOnlyTxStarted = true
        txStarted = true
      }
      catch {
        // Fail closed below.
      }
    }
    if (!readOnlyTxStarted) {
      await releaseReserved()
      throw new Error('Read-only mode could not start a read-only database transaction on this connection.')
    }
  }
  else if (sandbox) {
    try {
      await execControlSql(activeHandle, 'BEGIN')
      txStarted = true
    }
    catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (/transaction/i.test(msg)) {
        try {
          await execControlSql(activeHandle, 'SAVEPOINT __tinker_sandbox')
          usedSavepoint = true
          txStarted = true
        }
        catch {
          // Fail closed below.
        }
      }
    }
    if (!txStarted) {
      await releaseReserved()
      throw new Error('Sandbox mode could not start a rollback transaction on this connection.')
    }
  }
  if (readOnly && isSqlite) {
    try {
      await execControlSql(activeHandle, 'PRAGMA query_only = ON')
      setSqliteQueryOnly = true
    }
    catch {
      if (txStarted) {
        await execControlSql(activeHandle, usedSavepoint ? 'ROLLBACK TO SAVEPOINT __tinker_sandbox' : 'ROLLBACK').catch(() => {})
      }
      await releaseReserved()
      throw new Error('Read-only mode could not enable SQLite PRAGMA query_only.')
    }
  }

  state.txStarted = txStarted
  state.cleanup = async () => {
    // Restore PRAGMA query_only BEFORE rolling back so SQLite rollback/savepoint release never hits query_only.
    if (setSqliteQueryOnly) {
      try {
        await execControlSql(activeHandle, sqliteQueryOnlyPrev ? 'PRAGMA query_only = ON' : 'PRAGMA query_only = OFF')
      }
      catch {
        // Best-effort restore.
      }
    }
    if (txStarted) {
      try {
        if (usedSavepoint) {
          await execControlSql(activeHandle, 'ROLLBACK TO SAVEPOINT __tinker_sandbox')
          await execControlSql(activeHandle, 'RELEASE SAVEPOINT __tinker_sandbox')
        }
        else {
          await execControlSql(activeHandle, 'ROLLBACK')
        }
        if (sandbox)
          state.rolledBack = true
      }
      catch {
        // Do not claim rollback succeeded if ROLLBACK threw (e.g. user committed manually).
      }
    }
    await releaseReserved()
  }
  return state
}

function quoteSqliteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`
}

function isModelLike(value: unknown): boolean {
  if (!value || (typeof value !== 'object' && typeof value !== 'function'))
    return false
  return typeof (value as { getDefinition?: unknown }).getDefinition === 'function'
}

function collectPropertyCompletions(target: unknown, memberPrefix: string): TinkerCompletionItem[] {
  if (target === null || target === undefined)
    return []
  const boxed = Object(target) as Record<string, unknown>
  const items = new Map<string, TinkerCompletionItem>()
  const lowerPrefix = memberPrefix.toLowerCase()
  const addKey = (key: string, kind: 'method' | 'property', detail?: string): void => {
    if (key.startsWith('__tinker') || key === '__proto__' || key === 'constructor' || items.has(key))
      return
    if (memberPrefix && !key.toLowerCase().startsWith(lowerPrefix))
      return
    items.set(key, { label: key, kind, ...(detail ? { detail } : {}) })
  }
  let current: object | null = boxed
  let depth = 0
  while (current && current !== Object.prototype && depth < 6) {
    for (const key of Object.getOwnPropertyNames(current)) {
      if (/^\d+$/.test(key))
        continue
      const desc = Object.getOwnPropertyDescriptor(current, key)
      if (!desc)
        continue
      let kind: 'method' | 'property' = 'property'
      let detail: string | undefined
      if ('value' in desc) {
        if (typeof desc.value === 'function') {
          kind = 'method'
          detail = 'method'
        }
        else {
          detail = typeof desc.value
        }
      }
      else if (desc.get) {
        detail = 'getter'
      }
      addKey(key, kind, detail)
    }
    current = Object.getPrototypeOf(current)
    depth++
  }
  if (isModelLike(target)) {
    for (const method of MODEL_STATIC_METHODS)
      addKey(method, 'method', 'model query')
  }
  return [...items.values()].sort((a, b) => {
    const aExact = memberPrefix ? (a.label.startsWith(memberPrefix) ? 0 : 1) : 0
    const bExact = memberPrefix ? (b.label.startsWith(memberPrefix) ? 0 : 1) : 0
    return (aExact - bExact) || a.label.localeCompare(b.label)
  })
}

function resolveSafeChain(segments: string[], root: Record<string, unknown>): unknown {
  let current: unknown = root
  for (const segment of segments) {
    if (current === null || current === undefined || FORBIDDEN_PATH_KEYS.has(segment))
      return undefined
    // Walk prototype chain via descriptors only so autocomplete never invokes arbitrary getters with side effects.
    let obj: object | null = Object(current)
    let found = false
    let depth = 0
    while (obj && depth < 8) {
      const desc = Object.getOwnPropertyDescriptor(obj, segment)
      if (desc) {
        if (!('value' in desc))
          return undefined
        current = desc.value
        found = true
        break
      }
      obj = Object.getPrototypeOf(obj)
      depth++
    }
    if (!found)
      return undefined
  }
  return current
}

function writeAllFd(fd: number, text: string): void {
  const buf = Buffer.from(text, 'utf8')
  let offset = 0
  let eagainWaitedMs = 0
  while (offset < buf.length) {
    try {
      const written = writeSync(fd, buf, offset, buf.length - offset)
      if (written <= 0)
        throw new Error('Failed to write frame bytes to stdout (zero bytes written).')
      offset += written
      eagainWaitedMs = 0
    }
    catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'EINTR')
        continue
      if (code === 'EAGAIN' && eagainWaitedMs < 5000) {
        const delay = eagainWaitedMs < 20 ? 2 : eagainWaitedMs < 200 ? 10 : 25
        eagainWaitedMs += delay
        Bun.sleepSync(delay)
        continue
      }
      throw error
    }
  }
}

const BUN_INTERNAL_GLOBAL_RE = /^(?:__tinker|__using_|__callDispose_|__decorateElement_|__decoratorStart_|__runInitializers_|__bun_temp_ref_|import_bun_wrap|_init\$|_dec\$)/
const MAX_NON_STDIO_FRAMES_PER_EVAL = 500

async function serveTinkerCompat(options: ServeOptions & { handleSignals?: boolean } = {}): Promise<{ ok: boolean, session: TinkerSession }> {
  const { input, write: writeOption, once, handleSignals, ...sessionOptions } = options
  const registerSignals = handleSignals ?? !input
  const write = writeOption ?? ((text: string) => {
    writeAllFd(1, text)
  })
  const send = (frame: TinkerExtendedWireFrame): void => write(encodeFrame(frame as never))

  const cancelledIds = new Set<string>()
  const outputCaps = new Map<string, { bytes: number, truncated: boolean }>()
  const nonStdioCaps = new Map<string, { count: number, truncated: boolean }>()
  const evalMetaById = new Map<string, { sandboxed?: boolean, rolledBack?: boolean, readOnly?: boolean }>()
  const deferredTerminalFrames = new Map<string, TinkerFrame[]>()
  const onFrame = (frame: TinkerFrame): void => {
    const id = 'id' in frame ? frame.id : undefined
    if (id && cancelledIds.has(id)) {
      if (frame.type === 'done') {
        cancelledIds.delete(id)
        outputCaps.delete(id)
        nonStdioCaps.delete(id)
      }
      return
    }
    if (id && (frame.type === 'dump' || frame.type === 'probe' || frame.type === 'query' || frame.type === 'log')) {
      let state = nonStdioCaps.get(id)
      if (!state) {
        state = { count: 0, truncated: false }
        nonStdioCaps.set(id, state)
      }
      if (state.truncated)
        return
      state.count++
      if (state.count > MAX_NON_STDIO_FRAMES_PER_EVAL) {
        state.truncated = true
        send({ type: 'stderr', id, text: `[${frame.type} frames exceeded ${MAX_NON_STDIO_FRAMES_PER_EVAL} limit and were truncated]\n` })
        return
      }
    }
    if (id && (frame.type === 'stdout' || frame.type === 'stderr')) {
      let state = outputCaps.get(id)
      if (!state) {
        state = { bytes: 0, truncated: false }
        outputCaps.set(id, state)
      }
      if (state.truncated)
        return
      const byteLen = Buffer.byteLength(frame.text, 'utf8')
      if (state.bytes + byteLen > MAX_OUTPUT_BYTES) {
        const remaining = Math.max(0, MAX_OUTPUT_BYTES - state.bytes)
        const clipped = remaining > 0
          ? Buffer.from(frame.text, 'utf8').subarray(0, remaining).toString('utf8').replace(/\uFFFD+$/, '')
          : ''
        state.bytes = MAX_OUTPUT_BYTES
        state.truncated = true
        send({ ...frame, text: `${clipped}${clipped && !clipped.endsWith('\n') ? '\n' : ''}[output truncated]\n` })
        return
      }
      state.bytes += byteLen
    }
    if (id && (frame.type === 'result' || frame.type === 'error' || frame.type === 'done')) {
      const meta = evalMetaById.get(id)
      if (frame.type === 'done') {
        outputCaps.delete(id)
        nonStdioCaps.delete(id)
      }
      if (meta) {
        const queued = deferredTerminalFrames.get(id) ?? []
        queued.push(frame)
        deferredTerminalFrames.set(id, queued)
        return
      }
    }
    send(frame)
  }

  let session = await createTinkerSession({ ...sessionOptions, onFrame }) as ExtendedTinkerSession

  const hasNativeCancel = typeof session.cancel === 'function'
  const hasNativeV3 = typeof session.explain === 'function'
  const cwd = session.info.cwd
  const globals = globalThis as Record<string, unknown>
  const baselineGlobals = new Set<string>(Object.getOwnPropertyNames(globalThis))
  const driverGlobals = new Set<string>()
  const driverShadowedDescriptors = new Map<string, PropertyDescriptor | undefined>()
  const sessionVariables = new Set<string>()
  let cachedDriver: { driver: TinkerDriver, info: TinkerDriverInfo } | null | undefined

  send({ type: 'ready', session: session.info, protocol: Math.max(PROTOCOL_VERSION, 3) })

  let stopped = false

  if (once !== undefined) {
    const evaluation = await session.evaluate(once)
    return { ok: evaluation.ok, session }
  }

  const decoder = new TextDecoder()
  let buffered = ''
  let discardingUntilNewline = false
  const source = input ?? (Bun.stdin.stream() as unknown as AsyncIterable<Uint8Array>)
  interface EvalEntry { id: string, controller: AbortController, promise: Promise<void>, cancelled: boolean }
  const activeEvals = new Map<string, EvalEntry>()
  let needsFreshSession = false
  let sessionRecreatePromise: Promise<void> | undefined
  // Single FIFO queue serializing evals and stateful/DB operations in exact arrival order,
  // while keeping `ping`, `cancel`, and `exit` immediate and non-blocking.
  let workTail: Promise<void> = Promise.resolve()
  let workCount = 0
  let evalCounter = 0
  let driverReloadSeq = 0
  const wasEverBooted = session.info.booted
  const reattachedDisposers: Array<() => void> = []

  const disposeReattached = (): void => {
    while (reattachedDisposers.length > 0) {
      try {
        reattachedDisposers.pop()?.()
      }
      catch {
        // Ignore hook disposal errors.
      }
    }
  }

  const enqueueWork = <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = workTail
    let release!: () => void
    workTail = new Promise<void>((resolve) => {
      release = resolve
    })
    workCount++
    const run = async (): Promise<T> => {
      await prev
      try {
        return await fn()
      }
      finally {
        workCount--
        release()
      }
    }
    return run()
  }

  const ensureFreshSession = async (): Promise<void> => {
    if (!needsFreshSession || hasNativeCancel)
      return
    if (!sessionRecreatePromise) {
      sessionRecreatePromise = (async () => {
        disposeReattached()
        session.dispose()
        // Recreate with `boot: false` when previously booted so `@stacksjs/tinker` does not
        // re-run full app boot while we cleanly re-attach query and log hooks.
        session = await createTinkerSession({
          ...sessionOptions,
          boot: false,
          onFrame,
        }) as ExtendedTinkerSession
        if (wasEverBooted) {
          try {
            const qbMod = '@stacksjs/query-builder'
            const qb = await import(qbMod) as {
              registerPersistentQueryHooks?: (hooks: {
                onQueryEnd?: (entry: { sql: string, params?: unknown[], kind?: string, durationMs: number, rowCount?: number }) => void
                onQueryError?: (entry: { sql: string, params?: unknown[], kind?: string, durationMs: number, error: unknown }) => void
              }) => (() => void) | void
            }
            if (typeof qb.registerPersistentQueryHooks === 'function') {
              const disposeQb = qb.registerPersistentQueryHooks({
                onQueryEnd: (entry) => {
                  const head = [...activeEvals.keys()][0]
                  if (!head || !entry.sql)
                    return
                  onFrame({
                    type: 'query',
                    id: head,
                    sql: entry.sql,
                    ...(entry.params?.length ? { params: serialize(entry.params) } : {}),
                    ...(entry.kind ? { kind: entry.kind } : {}),
                    durationMs: entry.durationMs,
                    ...(entry.rowCount !== undefined ? { rowCount: entry.rowCount } : {}),
                  } as unknown as TinkerFrame)
                },
                onQueryError: (entry) => {
                  const head = [...activeEvals.keys()][0]
                  if (!head || !entry.sql)
                    return
                  onFrame({
                    type: 'query',
                    id: head,
                    sql: entry.sql,
                    ...(entry.params?.length ? { params: serialize(entry.params) } : {}),
                    ...(entry.kind ? { kind: entry.kind } : {}),
                    durationMs: entry.durationMs,
                    error: entry.error instanceof Error ? entry.error.message : String(entry.error),
                  } as unknown as TinkerFrame)
                },
              })
              if (typeof disposeQb === 'function')
                reattachedDisposers.push(disposeQb)
            }
          }
          catch {
            // Query builder absent in plain Bun projects.
          }
          try {
            const logMod = '@stacksjs/logging'
            const logging = await import(logMod) as {
              registerTransport?: (transport: { name: string, log: (record: { level: string, message: string, timestamp: string, context?: unknown }) => void }) => (() => void) | void
            }
            if (typeof logging.registerTransport === 'function') {
              const disposeLog = logging.registerTransport({
                name: 'tinker',
                log(record) {
                  const head = [...activeEvals.keys()][0]
                  if (!head)
                    return
                  onFrame({
                    type: 'log',
                    id: head,
                    level: record.level,
                    message: record.message,
                    timestamp: record.timestamp,
                    ...(record.context ? { context: serialize(record.context) } : {}),
                  } as unknown as TinkerFrame)
                },
              })
              if (typeof disposeLog === 'function')
                reattachedDisposers.push(disposeLog)
            }
          }
          catch {
            // Logging package absent in plain Bun projects.
          }
        }
        needsFreshSession = false
      })().finally(() => {
        sessionRecreatePromise = undefined
      })
    }
    await sessionRecreatePromise
  }

  const drainPending = async (timeoutMs?: number): Promise<void> => {
    const tail = workTail
    if (!timeoutMs) {
      await tail
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      tail,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      }),
    ])
    if (timer)
      clearTimeout(timer)
  }

  const withId = (id?: string): { id?: string } => (id ? { id } : {})

  const recordNewSessionVariables = (before: Set<string>): void => {
    for (const key of Object.getOwnPropertyNames(globalThis)) {
      if (before.has(key) || baselineGlobals.has(key) || driverGlobals.has(key) || BUN_INTERNAL_GLOBAL_RE.test(key))
        continue
      sessionVariables.add(key)
    }
  }

  const loadDriver = async (reload = false): Promise<TinkerDriverInfo | null> => {
    if (typeof session.loadDriver === 'function')
      return session.loadDriver({ reload })
    if (!reload && cachedDriver !== undefined)
      return cachedDriver ? cachedDriver.info : null

    const filePath = ['.tinkerbelle/driver.ts', '.tinkerbelle/driver.js']
      .map(rel => join(cwd, rel))
      .find(candidate => existsSync(candidate))
    if (!filePath) {
      cachedDriver = null
      return null
    }

    if (reload) {
      try {
        const req = createRequire(filePath)
        delete req.cache[filePath]
      }
      catch {
        // Ignore if module cache cannot be cleared.
      }
    }
    const specifier = reload ? `${pathToFileURL(filePath).href}?t=${Date.now()}_${++driverReloadSeq}` : pathToFileURL(filePath).href
    const loaded = await import(specifier) as { default?: TinkerDriver } & TinkerDriver
    const driver = (loaded.default ?? loaded) as TinkerDriver
    if (typeof driver.boot === 'function')
      await driver.boot()
    const provided = typeof driver.globals === 'function' ? await driver.globals() : null

    // Restore previously shadowed globals ONLY after the new driver compiled and booted cleanly.
    if (reload) {
      for (const oldKey of driverGlobals) {
        const prevDesc = driverShadowedDescriptors.get(oldKey)
        if (prevDesc) {
          Object.defineProperty(globalThis, oldKey, prevDesc)
        }
        else {
          delete globals[oldKey]
          baselineGlobals.delete(oldKey)
        }
      }
      driverGlobals.clear()
      driverShadowedDescriptors.clear()
    }

    if (provided && typeof provided === 'object') {
      for (const [key, value] of Object.entries(provided)) {
        if (!driverShadowedDescriptors.has(key))
          driverShadowedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
        globals[key] = value
        driverGlobals.add(key)
        baselineGlobals.add(key)
      }
    }
    globals.__tinkerbelleDriver = driver
    baselineGlobals.add('__tinkerbelleDriver')
    const info: TinkerDriverInfo = {
      name: typeof driver.name === 'string' ? driver.name : '',
      hasPanels: typeof driver.panels === 'function',
      path: filePath,
    }
    cachedDriver = { driver, info }
    return info
  }

  const getPanels = async (): Promise<TinkerPanel[]> => {
    if (typeof session.panels === 'function')
      return session.panels()
    const result: TinkerPanel[] = []
    const cfg = await resolveConfigObject()
    const app = cfg?.app as Record<string, unknown> | undefined
    if (app && typeof app === 'object') {
      const appRows: Array<[string, unknown]> = [
        ['Name', app.name],
        ['Environment', app.env],
        ['URL', app.url],
        ['Debug', app.debug],
        ['Timezone', app.timezone],
      ]
      const dbCfg = cfg?.database as Record<string, unknown> | undefined
      const cacheCfg = cfg?.cache as Record<string, unknown> | undefined
      const queueCfg = cfg?.queue as Record<string, unknown> | undefined
      const emailCfg = cfg?.email as Record<string, unknown> | undefined
      const searchCfg = cfg?.searchEngine as Record<string, unknown> | undefined
      const storageCfg = cfg?.storage as Record<string, unknown> | undefined
      const filesystemsCfg = cfg?.filesystems as Record<string, unknown> | undefined
      const services = ([
        ['Database', dbCfg?.default],
        ['Cache', cacheCfg?.driver ?? cacheCfg?.default],
        ['Queue', queueCfg?.default ?? queueCfg?.driver],
        ['Mail', emailCfg?.default ?? emailCfg?.driver],
        ['Search', searchCfg?.driver],
        ['Storage', storageCfg?.driver ?? filesystemsCfg?.default],
      ] as Array<[string, unknown]>).filter(row => row[1] !== undefined)
      const sections: TinkerPanelSection[] = [{
        title: 'Application',
        rows: appRows.filter(row => row[1] !== undefined).map(row => [row[0], panelText(row[1])] as [string, string]),
      }]
      if (services.length > 0) {
        sections.push({
          title: 'Services',
          rows: services.map(row => [row[0], panelText(row[1])] as [string, string]),
        })
      }
      result.push({ title: 'App', sections })
    }
    result.push({
      title: 'Runtime',
      sections: [{
        rows: [
          ['Bun', Bun.version],
          ['Platform', `${process.platform} ${process.arch}`],
          ['Directory', cwd],
          ['Process', String(process.pid)],
        ],
      }],
    })
    const driver = cachedDriver?.driver ?? (globals.__tinkerbelleDriver as TinkerDriver | undefined)
    if (driver && typeof driver.panels === 'function') {
      for (const panel of sanitizePanels(await driver.panels()))
        result.push(panel)
    }
    return result
  }

  const getRoutes = async (): Promise<TinkerRouteInfo[]> => {
    if (typeof session.routes === 'function')
      return session.routes()
    let rawRoutes: unknown[] | undefined
    const globalRoute = globals.route as { routes?: unknown[], getRoutes?: () => unknown[] } | undefined
    if (globalRoute && Array.isArray(globalRoute.routes))
      rawRoutes = globalRoute.routes
    else if (globalRoute && typeof globalRoute.getRoutes === 'function')
      rawRoutes = globalRoute.getRoutes()
    else {
      try {
        const routerModule = '@stacksjs/router'
        const mod = await import(routerModule) as { route?: { routes?: unknown[], getRoutes?: () => unknown[] } }
        if (mod.route && Array.isArray(mod.route.routes))
          rawRoutes = mod.route.routes
        else if (mod.route && typeof mod.route.getRoutes === 'function')
          rawRoutes = mod.route.getRoutes()
      }
      catch {
        return []
      }
    }
    if (!Array.isArray(rawRoutes))
      return []
    const normalized: TinkerRouteInfo[] = []
    for (const entry of rawRoutes) {
      if (!entry || typeof entry !== 'object')
        continue
      const record = entry as Record<string, unknown>
      const method = typeof record.method === 'string'
        ? record.method.toUpperCase()
        : Array.isArray(record.methods)
          ? record.methods.map(m => String(m).toUpperCase()).join('|')
          : 'GET'
      const path = typeof record.path === 'string' ? record.path : typeof record.url === 'string' ? record.url : ''
      if (!path)
        continue
      const name = typeof record.name === 'string' && record.name ? record.name : undefined
      const rawMw = record.middleware
      const middleware = Array.isArray(rawMw)
        ? rawMw.map(m => typeof m === 'string' ? m : (typeof m === 'function' ? (m.name || 'anonymous') : String(m))).filter(Boolean)
        : undefined
      normalized.push({ method, path, ...(name ? { name } : {}), ...(middleware && middleware.length ? { middleware } : {}) })
    }
    return normalized
  }

  const getSchema = async (tableFilter?: string): Promise<TinkerTableSchema[]> => {
    if (typeof session.schema === 'function')
      return session.schema(tableFilter)
    const handle = await resolveDbHandle()
    if (!handle)
      return []
    const cfg = await resolveConfigObject()
    const configuredDriver = String((cfg?.database as Record<string, unknown> | undefined)?.default ?? '').toLowerCase()
    const preferNonSqlite = configuredDriver.includes('postgres') || configuredDriver.includes('pg') || configuredDriver.includes('mysql') || configuredDriver.includes('maria')
    const tables: TinkerTableSchema[] = []
    const introspectInfoSchema = async (): Promise<TinkerTableSchema[]> => {
      const dialectQueries: Array<{ schemaExpr: string, param: string }> = configuredDriver.includes('mysql') || configuredDriver.includes('maria')
        ? [{ schemaExpr: 'DATABASE()', param: '?' }, { schemaExpr: 'current_schema()', param: '$1' }]
        : [{ schemaExpr: 'current_schema()', param: '$1' }, { schemaExpr: 'DATABASE()', param: '?' }]
      for (const { schemaExpr, param } of dialectQueries) {
        try {
          const whereClause = tableFilter ? `WHERE table_schema = ${schemaExpr} AND table_name = ${param}` : `WHERE table_schema = ${schemaExpr}`
          const params = tableFilter ? [tableFilter] : []
          const colRows = await runRawSql(
            handle,
            `SELECT table_name AS tbl, column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS dflt FROM information_schema.columns ${whereClause} ORDER BY table_name, ordinal_position`,
            params,
          )
          const pkSet = new Set<string>()
          try {
            const pkRows = await runRawSql(
              handle,
              `SELECT kcu.table_name AS tbl, kcu.column_name AS col FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema AND tc.table_name = kcu.table_name WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = ${schemaExpr}${tableFilter ? ` AND tc.table_name = ${param}` : ''}`,
              params,
            )
            for (const row of pkRows)
              pkSet.add(`${String(row.tbl ?? row.TABLE_NAME ?? '')}\0${String(row.col ?? row.COLUMN_NAME ?? '')}`)
          }
          catch {
            // Ignore if PK introspection is unavailable.
          }
          const grouped = new Map<string, TinkerTableColumn[]>()
          for (const col of colRows) {
            const tbl = String(col.tbl ?? col.TBL ?? col.table_name ?? col.TABLE_NAME ?? '')
            if (!tbl || (tableFilter && tbl !== tableFilter))
              continue
            let list = grouped.get(tbl)
            if (!list) {
              list = []
              grouped.set(tbl, list)
            }
            const colName = String(col.name ?? col.COLUMN_NAME ?? '')
            list.push({
              name: colName,
              type: String(col.type ?? col.DATA_TYPE ?? ''),
              nullable: String(col.nullable ?? col.IS_NULLABLE ?? 'YES').toUpperCase() === 'YES',
              ...(pkSet.has(`${tbl}\0${colName}`) ? { primaryKey: true } : {}),
              ...(col.dflt !== undefined && col.dflt !== null ? { defaultValue: col.dflt } : {}),
            })
          }
          for (const [name, columns] of grouped)
            tables.push({ name, columns })
          return tables
        }
        catch {
          // Try next dialect.
        }
      }
      return []
    }
    if (preferNonSqlite)
      return introspectInfoSchema()
    try {
      const tableRows = await runRawSql(handle, `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      const tableNames = tableRows.map(row => String(row.name ?? '')).filter(name => Boolean(name) && (!tableFilter || name === tableFilter))
      for (const name of tableNames) {
        const quoted = quoteSqliteIdent(name)
        const pragmaRows = await runRawSql(handle, `PRAGMA table_info(${quoted})`)
        const columns: TinkerTableColumn[] = pragmaRows.map(col => ({
          name: String(col.name ?? ''),
          type: String(col.type ?? 'TEXT'),
          nullable: Number(col.notnull ?? 0) === 0,
          primaryKey: Number(col.pk ?? 0) > 0,
          ...(col.dflt_value !== undefined && col.dflt_value !== null ? { defaultValue: col.dflt_value } : {}),
        }))
        let rowCount: number | undefined
        if (tableFilter || tableNames.length <= 25) {
          try {
            const countRows = await runRawSql(handle, `SELECT COUNT(*) AS count FROM ${quoted}`)
            const rawCount = countRows[0]?.count ?? Object.values(countRows[0] ?? {})[0]
            if (rawCount !== undefined)
              rowCount = Number(rawCount)
          }
          catch {
            // Ignore restricted tables.
          }
        }
        tables.push({ name, columns, ...(rowCount !== undefined && Number.isFinite(rowCount) ? { rowCount } : {}) })
      }
      return tables
    }
    catch {
      return introspectInfoSchema()
    }
  }

  const getConfig = async (section?: string): Promise<unknown> => {
    if (typeof session.config === 'function')
      return session.config(section)
    const cfg = await resolveConfigObject()
    if (!cfg)
      return section ? undefined : {}
    if (!section || !section.trim())
      return redactConfigValue(cfg)
    const lookup = lookupConfigPath(cfg, section)
    if (!lookup.found)
      return undefined
    if (lookup.segments.some(isSecretKey))
      return CONFIG_REDACTED
    return redactConfigValue(lookup.value)
  }

  const getCompletions = (code: string, cursor?: number): TinkerCompletionItem[] => {
    if (typeof session.complete === 'function')
      return session.complete(code, cursor)
    const end = cursor === undefined ? code.length : Math.max(0, Math.min(code.length, cursor))
    const before = code.slice(0, end)
    const chainMatch = /([A-Z_$][\w$]*(?:\.[A-Z_$][\w$]*)*)\.([A-Z_$][\w$]*)?$/i.exec(before)
    if (chainMatch) {
      const target = resolveSafeChain(chainMatch[1]!.split('.'), globals)
      return collectPropertyCompletions(target, chainMatch[2] ?? '').slice(0, 400)
    }
    const identMatch = /([A-Z_$][\w$]*)$/i.exec(before)
    const prefix = identMatch ? identMatch[1]! : ''
    const lowerPrefix = prefix.toLowerCase()
    const items = new Map<string, TinkerCompletionItem>()
    const add = (label: string, kind: TinkerCompletionKind, detail?: string): void => {
      if (BUN_INTERNAL_GLOBAL_RE.test(label) || items.has(label))
        return
      if (prefix && !label.toLowerCase().startsWith(lowerPrefix))
        return
      items.set(label, { label, kind, ...(detail ? { detail } : {}) })
    }
    for (const model of listModels())
      add(model.name, 'model', model.table ? `model (${model.table})` : 'model')
    for (const variable of sessionVariables) {
      let detail: string | undefined
      try {
        const desc = Object.getOwnPropertyDescriptor(globalThis, variable)
        detail = desc ? ('value' in desc ? typeof desc.value : 'getter') : undefined
      }
      catch { detail = undefined }
      add(variable, 'variable', detail)
    }
    for (const name of Object.getOwnPropertyNames(globalThis)) {
      if (BUN_INTERNAL_GLOBAL_RE.test(name) || items.has(name))
        continue
      let detail: string | undefined
      try {
        const desc = Object.getOwnPropertyDescriptor(globalThis, name)
        if (!desc)
          continue
        detail = 'value' in desc ? (typeof desc.value === 'function' ? 'function' : typeof desc.value) : 'getter'
      }
      catch { continue }
      add(name, 'global', detail)
    }
    for (const keyword of JS_KEYWORDS)
      add(keyword, 'keyword')
    const kindRank: Record<TinkerCompletionKind, number> = { model: 0, variable: 1, global: 2, method: 3, property: 4, keyword: 5 }
    return [...items.values()].sort((a, b) => {
      const aExact = prefix ? (a.label.startsWith(prefix) ? 0 : 1) : 0
      const bExact = prefix ? (b.label.startsWith(prefix) ? 0 : 1) : 0
      return (aExact - bExact) || (kindRank[a.kind] - kindRank[b.kind]) || a.label.localeCompare(b.label)
    }).slice(0, 400)
  }

  const resetSession = (): void => {
    if (typeof session.reset === 'function') {
      session.reset()
      return
    }
    const keysToDelete = new Set<string>(sessionVariables)
    for (const key of Object.getOwnPropertyNames(globalThis)) {
      if (!baselineGlobals.has(key) && !driverGlobals.has(key) && !key.startsWith('__tinker'))
        keysToDelete.add(key)
    }
    for (const key of keysToDelete) {
      try {
        delete globals[key]
      }
      catch {
        // Ignore non-configurable properties.
      }
    }
    sessionVariables.clear()
  }

  const runSql = async (query: string, params: unknown[] = [], sqlOptions: TinkerSqlOptions = {}): Promise<TinkerSqlResult> => {
    if (hasNativeV3 && typeof session.sql === 'function')
      return session.sql(query, params, sqlOptions)
    if (sqlOptions.readOnly)
      assertReadOnlySql(query)
    const handle = await resolveDbHandle()
    const dbGuard = await enterDbGuards(handle, { ...sqlOptions, requireHandle: true })
    const started = performance.now()
    try {
      const allRows = await runRawSql(dbGuard.handle, query, params)
      const MAX_SQL_ROWS = 5_000
      const MAX_SQL_BYTES = 8 * 1024 * 1024
      const rows: Record<string, unknown>[] = []
      let totalBytes = 0
      let truncated = false
      const limit = Math.min(allRows.length, MAX_SQL_ROWS)
      for (let i = 0; i < limit; i++) {
        const row = allRows[i]!
        let rowBytes = 256
        try {
          rowBytes = Buffer.byteLength(JSON.stringify(row, (_k, v) => typeof v === 'bigint' ? v.toString() : v), 'utf8')
        }
        catch {
          // Use conservative estimate when a row cannot be JSON-stringified directly.
        }
        if (rows.length > 0 && totalBytes + rowBytes > MAX_SQL_BYTES) {
          truncated = true
          break
        }
        rows.push(row)
        totalBytes += rowBytes
      }
      if (allRows.length > rows.length)
        truncated = true
      const durationMs = Math.round((performance.now() - started) * 100) / 100
      const columnSet = new Set<string>()
      for (const row of rows) {
        for (const key of Object.keys(row))
          columnSet.add(key)
      }
      await dbGuard.cleanup()
      return {
        rows,
        columns: [...columnSet],
        durationMs,
        ...(truncated ? { truncated: true, totalRows: allRows.length } : {}),
        ...(dbGuard.sandboxed ? { sandboxed: true, rolledBack: dbGuard.rolledBack } : {}),
        ...(dbGuard.readOnly ? { readOnly: true } : {}),
      }
    }
    catch (error) {
      await dbGuard.cleanup()
      throw error
    }
  }

  const stripLeadingSqlComments = (sql: string): string => {
    let s = sql.trimStart()
    for (;;) {
      if (s.startsWith('--') || s.startsWith('#')) {
        const nl = s.indexOf('\n')
        s = nl === -1 ? '' : s.slice(nl + 1).trimStart()
      }
      else if (s.startsWith('/*')) {
        let depth = 1
        let idx = 2
        while (idx < s.length && depth > 0) {
          if (s[idx] === '/' && s[idx + 1] === '*') {
            depth++
            idx += 2
          }
          else if (s[idx] === '*' && s[idx + 1] === '/') {
            depth--
            idx += 2
          }
          else {
            idx++
          }
        }
        if (depth > 0)
          break
        s = s.slice(idx).trimStart()
      }
      else {
        break
      }
    }
    return s
  }

  const runExplain = async (query: string, params: unknown[] = []): Promise<TinkerExplainResult> => {
    if (typeof session.explain === 'function')
      return session.explain(query, params)
    const stripped = stripLeadingSqlComments(query).replace(/^EXPLAIN(?:\s+QUERY\s+PLAN)?\s+/i, '').trim()
    assertReadOnlySql(stripped)
    const handle = await resolveDbHandle()
    const cfg = await resolveConfigObject()
    const configuredDriver = String((cfg?.database as Record<string, unknown> | undefined)?.default ?? '').toLowerCase()
    const preferNonSqlite = configuredDriver.includes('postgres') || configuredDriver.includes('pg') || configuredDriver.includes('mysql') || configuredDriver.includes('maria')
    const dbGuard = await enterDbGuards(handle, { readOnly: true, requireHandle: true })
    const started = performance.now()
    try {
      let dialect: TinkerExplainResult['dialect'] = 'unknown'
      let plan: Record<string, unknown>[]
      const runStandardExplain = async (): Promise<Record<string, unknown>[]> => {
        const rows = await runRawSql(dbGuard.handle, `EXPLAIN ${stripped}`, params)
        const sample = rows[0] ?? {}
        if ('QUERY PLAN' in sample || 'query plan' in sample)
          dialect = 'postgres'
        else if ('select_type' in sample || 'access_type' in sample || 'possible_keys' in sample)
          dialect = 'mysql'
        return rows
      }
      if (preferNonSqlite) {
        plan = await runStandardExplain()
      }
      else {
        // Wrap the SQLite `EXPLAIN QUERY PLAN` probe in a SAVEPOINT ONLY when an outer transaction is active
        // (e.g. Postgres read-only tx), never on SQLite with `PRAGMA query_only = ON` where SAVEPOINT fails.
        let savepointActive = false
        if (dbGuard.txStarted) {
          try {
            await execControlSql(dbGuard.handle, 'SAVEPOINT __tinker_explain')
            savepointActive = true
          }
          catch {
            // Standalone connection outside a transaction.
          }
        }
        try {
          plan = await runRawSql(dbGuard.handle, `EXPLAIN QUERY PLAN ${stripped}`, params)
          dialect = 'sqlite'
          if (savepointActive)
            await execControlSql(dbGuard.handle, 'RELEASE SAVEPOINT __tinker_explain').catch(() => {})
        }
        catch {
          if (savepointActive) {
            await execControlSql(dbGuard.handle, 'ROLLBACK TO SAVEPOINT __tinker_explain').catch(() => {})
            await execControlSql(dbGuard.handle, 'RELEASE SAVEPOINT __tinker_explain').catch(() => {})
          }
          plan = await runStandardExplain()
        }
      }
      const durationMs = Math.round((performance.now() - started) * 100) / 100
      await dbGuard.cleanup()
      return { dialect, query: stripped, plan, durationMs }
    }
    catch (error) {
      await dbGuard.cleanup()
      throw error
    }
  }

  const inspectQueue = async (limit = 20): Promise<TinkerQueueStatus> => {
    if (typeof session.queue === 'function')
      return session.queue(limit)
    const safeLimit = Math.min(Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 20), 200)
    const cfg = await resolveConfigObject()
    const queueCfg = cfg?.queue as Record<string, unknown> | undefined
    const driver = String(queueCfg?.default ?? queueCfg?.driver ?? 'unknown')
    const status: TinkerQueueStatus = { driver, pending: 0, failed: 0, deadLetter: 0, queues: [], recentFailed: [] }
    const runtimeQueue = globals.queue as Record<string, unknown> | undefined
    if (runtimeQueue && typeof runtimeQueue.status === 'function') {
      const stats = await (runtimeQueue.status as (n?: number) => Promise<TinkerQueueStatus> | TinkerQueueStatus)(safeLimit)
      if (stats && typeof stats === 'object') {
        return {
          driver: stats.driver || driver,
          pending: Number(stats.pending ?? 0),
          ...(stats.processing !== undefined ? { processing: Number(stats.processing) } : {}),
          ...(stats.delayed !== undefined ? { delayed: Number(stats.delayed) } : {}),
          failed: Number(stats.failed ?? 0),
          ...(stats.deadLetter !== undefined ? { deadLetter: Number(stats.deadLetter) } : {}),
          queues: Array.isArray(stats.queues) ? stats.queues : [],
          recentFailed: Array.isArray(stats.recentFailed)
            ? stats.recentFailed.slice(0, safeLimit).map(item => ({
                ...item,
                ...(item.payload !== undefined ? { payload: redactConfigValue(item.payload) } : {}),
                ...(typeof item.error === 'string' ? { error: redactUrlCredentials(item.error).slice(0, 1000) } : {}),
              }))
            : [],
        }
      }
    }
    const handle = await resolveDbHandle()
    if (!handle)
      return status
    const queuesMap = new Map<string, { name: string, pending: number, failed: number }>()
    const ensureQueue = (name: string) => {
      const key = name || 'default'
      let item = queuesMap.get(key)
      if (!item) {
        item = { name: key, pending: 0, failed: 0 }
        queuesMap.set(key, item)
      }
      return item
    }
    try {
      const grouped = await runRawSql(handle, 'SELECT queue, COUNT(*) AS count FROM jobs GROUP BY queue')
      for (const row of grouped) {
        const count = Number(row.count ?? 0)
        status.pending += count
        ensureQueue(String(row.queue ?? 'default')).pending += count
      }
    }
    catch {
      try {
        const countRows = await runRawSql(handle, 'SELECT COUNT(*) AS count FROM jobs')
        status.pending = Number(countRows[0]?.count ?? 0)
      }
      catch { /* no jobs table */ }
    }
    try {
      const failedGrouped = await runRawSql(handle, 'SELECT queue, COUNT(*) AS count FROM failed_jobs GROUP BY queue')
      for (const row of failedGrouped) {
        const count = Number(row.count ?? 0)
        status.failed += count
        ensureQueue(String(row.queue ?? 'default')).failed += count
      }
    }
    catch {
      try {
        const countRows = await runRawSql(handle, 'SELECT COUNT(*) AS count FROM failed_jobs')
        status.failed = Number(countRows[0]?.count ?? 0)
      }
      catch { /* no failed_jobs table */ }
    }
    try {
      const recentRows = await runRawSql(handle, `SELECT * FROM failed_jobs ORDER BY id DESC LIMIT ${safeLimit}`)
      for (const row of recentRows) {
        let payload: unknown = row.payload
        if (typeof payload === 'string') {
          try { payload = JSON.parse(payload) } catch { /* raw */ }
        }
        status.recentFailed.push({
          id: (row.id as string | number) ?? '',
          ...(row.queue !== undefined ? { queue: String(row.queue) } : {}),
          ...(row.name !== undefined ? { name: String(row.name) } : {}),
          ...(payload !== undefined ? { payload: redactConfigValue(payload) } : {}),
          ...(row.exception !== undefined ? { error: redactUrlCredentials(String(row.exception)).slice(0, 1000) } : row.error !== undefined ? { error: redactUrlCredentials(String(row.error)).slice(0, 1000) } : {}),
          ...(row.failed_at !== undefined ? { failedAt: String(row.failed_at) } : {}),
        })
      }
    }
    catch { /* no failed_jobs */ }
    for (const dlqTable of ['dead_letter_jobs', 'dlq_jobs']) {
      try {
        const dlqRows = await runRawSql(handle, `SELECT COUNT(*) AS count FROM ${dlqTable}`)
        status.deadLetter = Number(dlqRows[0]?.count ?? 0)
        break
      }
      catch { /* absent */ }
    }
    status.queues = [...queuesMap.values()].sort((a, b) => a.name.localeCompare(b.name))
    return status
  }

  const inspectCache = async (cacheOptions: TinkerCacheOptions = {}): Promise<TinkerCacheInspection> => {
    if (typeof session.cache === 'function')
      return session.cache(cacheOptions)
    const safeLimit = Math.min(Math.max(1, Number.isFinite(cacheOptions.limit) ? Math.floor(cacheOptions.limit!) : 50), 200)
    const redactEntry = (key: string, value: unknown, ttl?: number | null): TinkerCacheEntry => {
      if (isSecretCacheKey(key))
        return { key, value: CONFIG_REDACTED, ...(ttl !== undefined ? { ttl } : {}), redacted: true }
      return { key, value: redactConfigValue(value), ...(ttl !== undefined ? { ttl } : {}) }
    }
    const cfg = await resolveConfigObject()
    const cacheCfg = cfg?.cache as Record<string, unknown> | undefined
    const driver = String(cacheCfg?.driver ?? cacheCfg?.default ?? 'memory')
    const storeObj = globals.cache as Record<string, unknown> | undefined
    const exactKey = cacheOptions.key?.trim() || undefined
    const prefix = cacheOptions.prefix ?? ''
    if (storeObj) {
      if (exactKey) {
        let val: unknown
        let found = false
        if (storeObj instanceof Map) {
          found = storeObj.has(exactKey)
          val = storeObj.get(exactKey)
        }
        else if (typeof storeObj.get === 'function') {
          const hasExplicit = typeof storeObj.has === 'function' ? Boolean(await (storeObj.has as (k: string) => unknown)(exactKey)) : undefined
          val = await (storeObj.get as (k: string) => unknown)(exactKey)
          found = hasExplicit !== undefined ? hasExplicit : val !== undefined
        }
        else if (exactKey !== '__proto__' && exactKey !== 'prototype' && exactKey !== 'constructor' && Object.hasOwn(storeObj, exactKey)) {
          found = true
          val = storeObj[exactKey]
        }
        return { driver, key: exactKey, found, entries: found ? [redactEntry(exactKey, val)] : [] }
      }
      const escapeGlob = (s: string): string => s.replace(/[\\*?[\]]/g, ch => `\\${ch}`)
      const globPattern = prefix ? `${escapeGlob(prefix)}*` : '*'
      let keys: string[] = []
      let truncatedFromScan = false
      if (storeObj instanceof Map) {
        keys = [...storeObj.keys()].map(String)
      }
      else if (typeof storeObj.scanIterator === 'function') {
        const iter = (storeObj.scanIterator as (opts: { MATCH: string, COUNT: number }) => AsyncIterable<string | string[]>)({ MATCH: globPattern, COUNT: Math.min(safeLimit * 2, 200) })
        for await (const item of iter) {
          const batch = Array.isArray(item) ? item : [item]
          for (const k of batch) {
            keys.push(String(k))
            if (keys.length > safeLimit) {
              truncatedFromScan = true
              break
            }
          }
          if (truncatedFromScan)
            break
        }
      }
      else if (typeof storeObj.scan === 'function') {
        let cursor = '0'
        let useNodeRedisStyle = false
        for (let rounds = 0; rounds < 10 && keys.length <= safeLimit; rounds++) {
          let reply: unknown
          const count = Math.min(safeLimit * 2, 200)
          if (!useNodeRedisStyle) {
            try {
              reply = await (storeObj.scan as (c: string, match: string, p: string, count: string, n: number) => Promise<unknown>)(cursor, 'MATCH', globPattern, 'COUNT', count)
            }
            catch {
              useNodeRedisStyle = true
              reply = await (storeObj.scan as (c: string, opts: { MATCH: string, COUNT: number }) => Promise<unknown>)(cursor, { MATCH: globPattern, COUNT: count })
            }
          }
          else {
            reply = await (storeObj.scan as (c: string, opts: { MATCH: string, COUNT: number }) => Promise<unknown>)(cursor, { MATCH: globPattern, COUNT: count })
          }
          const nextCursor = Array.isArray(reply) ? String(reply[0] ?? '0') : String((reply as { cursor?: unknown })?.cursor ?? '0')
          const batch = Array.isArray(reply) ? (Array.isArray(reply[1]) ? reply[1] : []) : (Array.isArray((reply as { keys?: unknown[] })?.keys) ? (reply as { keys: unknown[] }).keys : [])
          for (const k of batch) {
            keys.push(String(k))
            if (keys.length > safeLimit) {
              truncatedFromScan = true
              break
            }
          }
          cursor = nextCursor
          if (cursor === '0')
            break
        }
      }
      else if (typeof storeObj.keys === 'function') {
        const rawKeys = await (storeObj.keys as (pattern?: string) => unknown)(globPattern)
        if (Array.isArray(rawKeys))
          keys = rawKeys.map(String)
        else if (rawKeys && typeof (rawKeys as Iterable<unknown>)[Symbol.iterator] === 'function')
          keys = [...(rawKeys as Iterable<unknown>)].map(String)
      }
      else if (storeObj.store instanceof Map) {
        keys = [...(storeObj.store as Map<unknown, unknown>).keys()].map(String)
      }
      else if (typeof storeObj.get !== 'function') {
        keys = Object.keys(storeObj)
      }
      const matched = keys.filter(k => !prefix || k.startsWith(prefix)).sort()
      const truncated = truncatedFromScan || matched.length > safeLimit
      const slice = matched.slice(0, safeLimit)
      const entries: TinkerCacheEntry[] = []
      if (storeObj instanceof Map) {
        for (const k of slice)
          entries.push(redactEntry(k, storeObj.get(k)))
      }
      else if (typeof storeObj.get === 'function') {
        const CHUNK = 16
        for (let i = 0; i < slice.length; i += CHUNK) {
          const part = slice.slice(i, i + CHUNK)
          const settled = await Promise.allSettled(part.map(k => Promise.resolve((storeObj.get as (key: string) => unknown)(k))))
          for (let j = 0; j < part.length; j++) {
            const res = settled[j]!
            entries.push(redactEntry(part[j]!, res.status === 'fulfilled' ? res.value : '[Unavailable]'))
          }
        }
      }
      else if (storeObj.store instanceof Map) {
        const backing = storeObj.store as Map<unknown, unknown>
        for (const k of slice)
          entries.push(redactEntry(k, backing.get(k)))
      }
      else {
        for (const k of slice)
          entries.push(redactEntry(k, storeObj[k]))
      }
      return { driver, ...(prefix ? { prefix } : {}), entries, ...(truncated ? { truncated: true } : {}) }
    }
    const parseExpiration = (raw: unknown): number | null => {
      if (raw === null || raw === undefined)
        return null
      const num = typeof raw === 'bigint' ? Number(raw) : Number(raw)
      if (!Number.isFinite(num))
        return null
      const epochSeconds = num > 1e12 ? Math.floor(num / 1000) : num
      return Math.max(0, epochSeconds - Math.floor(Date.now() / 1000))
    }
    const handle = await resolveDbHandle()
    if (handle) {
      try {
        if (exactKey) {
          let rows: Array<Record<string, unknown>>
          try {
            rows = await runRawSql(handle, 'SELECT "key", value, expiration FROM cache WHERE "key" = ? LIMIT 1', [exactKey])
          }
          catch {
            try {
              rows = await runRawSql(handle, 'SELECT "key", value, expiration FROM cache WHERE "key" = $1 LIMIT 1', [exactKey])
            }
            catch {
              rows = await runRawSql(handle, 'SELECT `key`, value, expiration FROM cache WHERE `key` = ? LIMIT 1', [exactKey])
            }
          }
          if (!rows.length)
            return { driver: 'database', key: exactKey, found: false, entries: [] }
          const row = rows[0]!
          let val: unknown = row.value
          if (typeof val === 'string') {
            try { val = JSON.parse(val) } catch { /* raw */ }
          }
          return { driver: 'database', key: exactKey, found: true, entries: [redactEntry(String(row.key), val, parseExpiration(row.expiration))] }
        }
        const escapedPrefix = prefix.replace(/[\\%_]/g, ch => `\\${ch}`)
        let rows: Array<Record<string, unknown>>
        if (prefix) {
          try {
            rows = await runRawSql(handle, `SELECT "key", value, expiration FROM cache WHERE "key" LIKE ? ESCAPE '\\' ORDER BY "key" LIMIT ${safeLimit + 1}`, [`${escapedPrefix}%`])
          }
          catch {
            try {
              rows = await runRawSql(handle, `SELECT "key", value, expiration FROM cache WHERE "key" LIKE $1 ESCAPE '\\' ORDER BY "key" LIMIT ${safeLimit + 1}`, [`${escapedPrefix}%`])
            }
            catch {
              rows = await runRawSql(handle, `SELECT \`key\`, value, expiration FROM cache WHERE \`key\` LIKE ? ESCAPE '\\\\' ORDER BY \`key\` LIMIT ${safeLimit + 1}`, [`${escapedPrefix}%`])
            }
          }
        }
        else {
          try {
            rows = await runRawSql(handle, `SELECT "key", value, expiration FROM cache ORDER BY "key" LIMIT ${safeLimit + 1}`)
          }
          catch {
            rows = await runRawSql(handle, `SELECT \`key\`, value, expiration FROM cache ORDER BY \`key\` LIMIT ${safeLimit + 1}`)
          }
        }
        const truncated = rows.length > safeLimit
        const entries = rows.slice(0, safeLimit).map((row) => {
          let val: unknown = row.value
          if (typeof val === 'string') {
            try { val = JSON.parse(val) } catch { /* raw */ }
          }
          return redactEntry(String(row.key ?? ''), val, parseExpiration(row.expiration))
        })
        return { driver: 'database', ...(prefix ? { prefix } : {}), entries, ...(truncated ? { truncated: true } : {}) }
      }
      catch { /* no cache table */ }
    }
    return { driver, ...(exactKey ? { key: exactKey, found: false } : {}), ...(prefix ? { prefix } : {}), entries: [] }
  }

  const inspectFeatures = async (): Promise<TinkerFeatureFlag[]> => {
    if (typeof session.features === 'function')
      return session.features()
    const flags = new Map<string, TinkerFeatureFlag>()
    for (const [envKey, rawVal] of Object.entries(process.env)) {
      if (!/^(?:FEATURE|FLAG)_/.test(envKey) || rawVal === undefined)
        continue
      const name = envKey.replace(/^(?:FEATURE|FLAG)_/, '').toLowerCase().replace(/_/g, '-')
      const normalized = rawVal.trim().toLowerCase()
      const safeVal = isSecretKey(envKey) ? CONFIG_REDACTED : redactUrlCredentials(rawVal)
      flags.set(name, { name, enabled: normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on', source: 'env', value: safeVal })
    }
    const cfg = await resolveConfigObject()
    const cfgFeatures = (cfg?.features ?? (cfg?.app as Record<string, unknown> | undefined)?.features) as Record<string, unknown> | undefined
    if (cfgFeatures && typeof cfgFeatures === 'object' && !Array.isArray(cfgFeatures)) {
      for (const [name, raw] of Object.entries(cfgFeatures)) {
        if (typeof raw === 'boolean')
          flags.set(name, { name, enabled: raw, source: 'config' })
        else if (raw && typeof raw === 'object') {
          const rec = raw as Record<string, unknown>
          flags.set(name, { name, enabled: Boolean(rec.enabled ?? rec.active ?? rec.value), source: 'config', ...(typeof rec.description === 'string' ? { description: rec.description } : {}) })
        }
      }
    }
    const handle = await resolveDbHandle()
    if (handle) {
      for (const table of ['feature_flags', 'features']) {
        try {
          const rows = await runRawSql(handle, `SELECT * FROM ${table} LIMIT 500`)
          for (const row of rows) {
            const name = String(row.name ?? row.key ?? '').trim()
            if (!name) continue
            const rawEnabled = row.enabled ?? row.active ?? row.value
            const enabled = typeof rawEnabled === 'boolean' ? rawEnabled : typeof rawEnabled === 'number' ? rawEnabled !== 0 : String(rawEnabled ?? '').toLowerCase() === 'true' || String(rawEnabled ?? '') === '1'
            flags.set(name, { name, enabled, source: 'database', ...(row.description ? { description: String(row.description) } : {}) })
          }
          break
        }
        catch { /* absent */ }
      }
    }
    const runtime = (globals.features ?? globals.featureFlags ?? globals.Feature) as Record<string, unknown> | undefined
    if (runtime && typeof runtime === 'object') {
      if (typeof runtime.all === 'function') {
        const all = await (runtime.all as () => unknown)()
        if (all && typeof all === 'object' && !Array.isArray(all)) {
          for (const [name, val] of Object.entries(all as Record<string, unknown>))
            flags.set(name, { name, enabled: Boolean(val), source: 'runtime' })
        }
      }
      if (runtime.overrides && typeof runtime.overrides === 'object' && !Array.isArray(runtime.overrides)) {
        for (const [name, val] of Object.entries(runtime.overrides as Record<string, unknown>))
          flags.set(name, { name, enabled: Boolean(val), source: 'override' })
      }
      else if (typeof runtime.all !== 'function') {
        for (const [name, val] of Object.entries(runtime)) {
          if (typeof val !== 'function')
            flags.set(name, { name, enabled: Boolean(val), source: 'override' })
        }
      }
    }
    return [...flags.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  const cancelEval = (id?: string): boolean => {
    if (hasNativeCancel)
      return session.cancel!(id)
    const targets = id !== undefined
      ? (activeEvals.has(id) ? [activeEvals.get(id)!] : [])
      : [...activeEvals.values()]
    if (!targets.length)
      return false
    for (const target of targets) {
      target.cancelled = true
      cancelledIds.add(target.id)
      if (cancelledIds.size > 200) {
        const oldest = cancelledIds.values().next().value as string | undefined
        if (oldest)
          cancelledIds.delete(oldest)
      }
      target.controller.abort(new Error('Evaluation cancelled'))
      activeEvals.delete(target.id)
      outputCaps.delete(target.id)
      nonStdioCaps.delete(target.id)
      deferredTerminalFrames.delete(target.id)
      evalMetaById.delete(target.id)
      send({ type: 'cancelled', id: target.id, aborted: true })
      send({ type: 'done', id: target.id, ok: false })
    }
    if (activeEvals.size === 0)
      delete globals.__tinkerAbortSignal
    needsFreshSession = true
    return true
  }

  const handle = async (line: string): Promise<boolean> => {
    if (!line.trim())
      return true
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    }
    catch {
      send({ type: 'protocol-error', message: 'request is not valid JSON' })
      return true
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      send({ type: 'protocol-error', message: 'request must be a JSON object' })
      return true
    }
    const request = parsed as TinkerExtendedRequest

    if (request.op === 'exit') {
      if (request.force) {
        cancelEval()
        await drainPending(250)
        return false
      }
      if (workCount > 0) {
        await drainPending(150)
        const deadline = Date.now() + 250
        while (workCount > 0 && Date.now() < deadline) {
          const cancelledAny = cancelEval()
          await drainPending(25)
          if (!cancelledAny)
            break
        }
      }
      return false
    }
    if (request.op === 'ping') {
      send({ type: 'pong', ...withId(request.id) })
      return true
    }
    if (request.op === 'cancel') {
      const aborted = cancelEval(request.id)
      if (!aborted)
        send({ type: 'cancelled', ...withId(request.id), aborted: false })
      return true
    }
    if (request.op === 'eval' && typeof request.code === 'string') {
      const evalId = request.id ?? String(++evalCounter)
      const controller = new AbortController()
      const entry: EvalEntry = {
        id: evalId,
        controller,
        promise: Promise.resolve(),
        cancelled: false,
      }
      activeEvals.set(evalId, entry)

      const sandbox = request.sandbox === true
      const readOnly = request.readOnly === true
      const runEvalBody = async (): Promise<void> => {
        if (entry.cancelled || controller.signal.aborted)
          return
        await ensureFreshSession()
        if (entry.cancelled || controller.signal.aborted)
          return
        // Snapshot globals & attach abort signal inside the FIFO slot so queued evals
        // observe the exact state after any preceding `reset` or eval completes.
        const beforeKeys = new Set<string>(Object.getOwnPropertyNames(globalThis))
        if (!hasNativeCancel)
          globals.__tinkerAbortSignal = controller.signal

        const abortRace = new Promise<never>((_resolve, reject) => {
          if (controller.signal.aborted) {
            reject(new Error('Evaluation cancelled'))
            return
          }
          controller.signal.addEventListener('abort', () => reject(new Error('Evaluation cancelled')), { once: true })
        })
        abortRace.catch(() => {})

        if (hasNativeV3) {
          const evalP = (session.evaluate as (code: string, opts?: Record<string, unknown>) => Promise<{ ok: boolean }>)(request.code, {
            id: evalId,
            ...(typeof request.settle === 'boolean' ? { settle: request.settle } : {}),
            ...(sandbox ? { sandbox: true } : {}),
            ...(readOnly ? { readOnly: true } : {}),
          })
          evalP.catch(() => {})
          await Promise.race([evalP, abortRace])
          recordNewSessionVariables(beforeKeys)
          return
        }

        // Compat sandbox/readOnly guard for older `@stacksjs/tinker` builds
        const handle = (sandbox || readOnly) ? await resolveDbHandle() : null
        const dbGuard = await enterDbGuards(handle, { sandbox, readOnly })
        if (sandbox && dbGuard.sandboxed)
          globals.__tinkerSandbox = true
        if (readOnly && dbGuard.readOnly)
          globals.__tinkerReadOnly = true
        if (dbGuard.sandboxed || dbGuard.readOnly) {
          evalMetaById.set(evalId, {
            ...(dbGuard.sandboxed ? { sandboxed: true, rolledBack: false } : {}),
            ...(dbGuard.readOnly ? { readOnly: true } : {}),
          })
        }
        try {
          const evalP = session.evaluate(request.code, {
            id: evalId,
            ...(typeof request.settle === 'boolean' ? { settle: request.settle } : {}),
          })
          evalP.catch(() => {})
          await Promise.race([evalP, abortRace])
          recordNewSessionVariables(beforeKeys)
        }
        finally {
          await dbGuard.cleanup()
          delete globals.__tinkerSandbox
          delete globals.__tinkerReadOnly
          const deferred = deferredTerminalFrames.get(evalId)
          deferredTerminalFrames.delete(evalId)
          evalMetaById.delete(evalId)
          if (deferred && !entry.cancelled) {
            for (const frame of deferred) {
              send({
                ...frame,
                ...(dbGuard.sandboxed ? { sandboxed: true, rolledBack: dbGuard.rolledBack } : {}),
                ...(dbGuard.readOnly ? { readOnly: true } : {}),
              } as TinkerExtendedWireFrame)
            }
          }
        }
      }

      const evalPromise = enqueueWork(runEvalBody).catch((error) => {
        if (!entry.cancelled) {
          const message = error instanceof Error ? error.message : String(error)
          const name = error instanceof Error ? error.name : 'Error'
          send({
            type: 'error',
            id: evalId,
            error: { name, message },
            ...(sandbox ? { sandboxed: true, rolledBack: false } : {}),
            ...(readOnly ? { readOnly: true } : {}),
          } as TinkerExtendedWireFrame)
          send({
            type: 'done',
            id: evalId,
            ok: false,
            ...(sandbox ? { sandboxed: true, rolledBack: false } : {}),
            ...(readOnly ? { readOnly: true } : {}),
          } as TinkerExtendedWireFrame)
        }
      }).finally(() => {
        activeEvals.delete(evalId)
        outputCaps.delete(evalId)
        nonStdioCaps.delete(evalId)
        deferredTerminalFrames.delete(evalId)
        evalMetaById.delete(evalId)
        if (activeEvals.size === 0 && !hasNativeCancel)
          delete globals.__tinkerAbortSignal
      })
      entry.promise = evalPromise
      return true
    }

    // Queue all non-eval requests onto the same FIFO `workTail` so `eval -> reset -> eval`
    // and `eval -> sql -> eval` always execute in strict wire arrival order without blocking `cancel`/`ping`/`exit`.
    const dispatchNonEval = async (): Promise<void> => {
      if (request.op === 'models') {
        send({ type: 'models', ...withId(request.id), models: session.models() })
        return
      }
      if (request.op === 'driver') {
        try {
          const driver = await loadDriver(request.reload === true)
          send({ type: 'driver', ...withId(request.id), driver })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (request.op === 'panels') {
        try {
          const panels = await getPanels()
          send({ type: 'panels', ...withId(request.id), panels })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (request.op === 'routes') {
        try {
          const routes = await getRoutes()
          send({ type: 'routes', ...withId(request.id), routes })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (request.op === 'schema') {
        try {
          const tables = await getSchema(request.table)
          send({ type: 'schema', ...withId(request.id), tables })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (request.op === 'config') {
        try {
          const config = await getConfig(request.section)
          send({ type: 'config', ...withId(request.id), config })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (request.op === 'complete' && typeof request.code === 'string') {
        const items = getCompletions(request.code, request.cursor)
        send({ type: 'completions', ...withId(request.id), items })
        return
      }
      if (request.op === 'reset') {
        resetSession()
        send({ type: 'reset', ...withId(request.id), ok: true })
        return
      }
      if (request.op === 'sql' && typeof request.query === 'string') {
        try {
          const result = await runSql(request.query, request.params, {
            ...(request.sandbox === true ? { sandbox: true } : {}),
            ...(request.readOnly === true ? { readOnly: true } : {}),
          })
          send({ type: 'sql', ...withId(request.id), ...result })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (request.op === 'explain' && typeof request.query === 'string') {
        try {
          const result = await runExplain(request.query, request.params)
          send({ type: 'explain', ...withId(request.id), ...result })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (request.op === 'queue') {
        try {
          const status = await inspectQueue(request.limit)
          send({ type: 'queue', ...withId(request.id), status })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (request.op === 'cache') {
        try {
          const result = await inspectCache({
            ...(typeof request.key === 'string' ? { key: request.key } : {}),
            ...(typeof request.prefix === 'string' ? { prefix: request.prefix } : {}),
            ...(typeof request.limit === 'number' ? { limit: request.limit } : {}),
          })
          send({ type: 'cache', ...withId(request.id), result })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (request.op === 'features') {
        try {
          const features = await inspectFeatures()
          send({ type: 'features', ...withId(request.id), features })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }
        return
      }

      const reqId = typeof (request as { id?: unknown }).id === 'string' ? (request as { id: string }).id : undefined
      send({ type: 'protocol-error', ...withId(reqId), message: `unknown request: ${String((request as { op?: unknown }).op)}` })
    }
    void enqueueWork(dispatchNonEval).catch(() => {})
    return true
  }

  let shuttingDown = false
  const onSignal = (): void => {
    if (shuttingDown)
      return
    shuttingDown = true
    stopped = true
    cancelEval()
    void drainPending(300).finally(() => {
      disposeReattached()
      try {
        session.dispose()
      }
      catch {}
      process.exit(0)
    })
  }
  if (registerSignals) {
    process.on('SIGTERM', onSignal)
    process.on('SIGINT', onSignal)
  }

  const MAX_STDIN_LINE_CHARS = 16 * 1024 * 1024
  try {
    outer: for await (const chunk of source) {
      const piece = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
      let text = piece
      if (discardingUntilNewline) {
        const nl = text.indexOf('\n')
        if (nl === -1)
          continue
        discardingUntilNewline = false
        text = text.slice(nl + 1)
      }
      buffered += text
      let offset = 0
      let newline = buffered.indexOf('\n', offset)
      while (newline !== -1) {
        const lineLen = newline - offset
        if (lineLen > MAX_STDIN_LINE_CHARS) {
          send({ type: 'protocol-error', message: 'request line exceeds 16 MiB limit' })
          offset = newline + 1
          newline = buffered.indexOf('\n', offset)
          continue
        }
        const line = buffered.slice(offset, newline)
        offset = newline + 1
        if (!(await handle(line))) {
          stopped = true
          break outer
        }
        newline = buffered.indexOf('\n', offset)
      }
      if (offset > 0)
        buffered = buffered.slice(offset)
      if (buffered.length > MAX_STDIN_LINE_CHARS) {
        send({ type: 'protocol-error', message: 'request line exceeds 16 MiB limit' })
        buffered = ''
        discardingUntilNewline = true
      }
    }
    if (!discardingUntilNewline) {
      buffered += decoder.decode()
      if (!stopped && buffered.trim()) {
        if (buffered.length > MAX_STDIN_LINE_CHARS)
          send({ type: 'protocol-error', message: 'request line exceeds 16 MiB limit' })
        else
          await handle(buffered)
      }
    }
  }
  finally {
    if (registerSignals) {
      process.off('SIGTERM', onSignal)
      process.off('SIGINT', onSignal)
    }
  }

  await drainPending(250)
  disposeReattached()
  try {
    session.dispose()
  }
  catch {
    // Ignore dispose errors on exit.
  }
  return { ok: true, session }
}

// Keep a reference to serveTinker so bundling retains `@stacksjs/tinker` metadata cleanly.
void serveTinker

;(globalThis as { __tinkerbelleServe?: typeof serveTinkerCompat }).__tinkerbelleServe = serveTinkerCompat
