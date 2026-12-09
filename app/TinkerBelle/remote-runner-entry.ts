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
import { createTinkerSession, encodeFrame, listModels, PROTOCOL_VERSION, serveTinker } from '@stacksjs/tinker'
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
      catch {
        raw = typeof stmt.run === 'function' ? (stmt.run(...params), []) : []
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
  sandboxed: boolean
  rolledBack: boolean
  readOnly: boolean
  cleanup: () => Promise<void>
}

async function enterDbGuards(handle: unknown, opts: { sandbox?: boolean, readOnly?: boolean }): Promise<DbGuardHandle> {
  const sandbox = opts.sandbox === true
  const readOnly = opts.readOnly === true
  const state: DbGuardHandle = { sandboxed: sandbox, rolledBack: false, readOnly, cleanup: async () => {} }
  if (!sandbox && !readOnly)
    return state
  if (!handle)
    return state

  let usedSavepoint = false
  let txStarted = false
  let sqliteQueryOnlyPrev: number | null = null
  let setSqliteQueryOnly = false
  if (readOnly) {
    try {
      const prevRows = await runRawSql(handle, 'PRAGMA query_only')
      const prevVal = prevRows[0] ? Number(Object.values(prevRows[0])[0] ?? 0) : 0
      sqliteQueryOnlyPrev = Number.isFinite(prevVal) ? prevVal : 0
      await execControlSql(handle, 'PRAGMA query_only = ON')
      setSqliteQueryOnly = true
    }
    catch {
      // Non-SQLite handle.
    }
  }
  if (readOnly && !setSqliteQueryOnly) {
    // PostgreSQL supports `BEGIN TRANSACTION READ ONLY`; MySQL requires `SET TRANSACTION READ ONLY` BEFORE `START TRANSACTION`.
    let readOnlyTxStarted = false
    try {
      await execControlSql(handle, 'BEGIN TRANSACTION READ ONLY')
      readOnlyTxStarted = true
      txStarted = true
    }
    catch {
      try {
        await execControlSql(handle, 'SET TRANSACTION READ ONLY')
        await execControlSql(handle, 'START TRANSACTION')
        readOnlyTxStarted = true
        txStarted = true
      }
      catch {
        // Fail closed below.
      }
    }
    if (!readOnlyTxStarted)
      throw new Error('Read-only mode could not start a read-only database transaction on this connection.')
  }
  else if (sandbox) {
    try {
      await execControlSql(handle, 'BEGIN')
      txStarted = true
    }
    catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (/transaction/i.test(msg)) {
        try {
          await execControlSql(handle, 'SAVEPOINT __tinker_sandbox')
          usedSavepoint = true
          txStarted = true
        }
        catch {
          // Fail closed below.
        }
      }
    }
    if (!txStarted)
      throw new Error('Sandbox mode could not start a rollback transaction on this connection.')
  }

  state.cleanup = async () => {
    if (txStarted) {
      try {
        if (usedSavepoint) {
          await execControlSql(handle, 'ROLLBACK TO SAVEPOINT __tinker_sandbox')
          await execControlSql(handle, 'RELEASE SAVEPOINT __tinker_sandbox')
        }
        else {
          await execControlSql(handle, 'ROLLBACK')
        }
        if (sandbox)
          state.rolledBack = true
      }
      catch {
        // Do not claim rollback succeeded if ROLLBACK threw (e.g. user committed manually).
      }
    }
    if (setSqliteQueryOnly) {
      try {
        await execControlSql(handle, sqliteQueryOnlyPrev ? 'PRAGMA query_only = ON' : 'PRAGMA query_only = OFF')
      }
      catch {
        // Best-effort restore.
      }
    }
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
    try {
      current = Reflect.get(Object(current) as Record<string, unknown>, segment)
    }
    catch {
      return undefined
    }
  }
  return current
}

async function serveTinkerCompat(options: ServeOptions = {}): Promise<{ ok: boolean, session: TinkerSession }> {
  const { input, write: writeOption, once, ...sessionOptions } = options
  const write = writeOption ?? ((text: string) => {
    writeSync(1, text)
  })
  const send = (frame: TinkerExtendedWireFrame): void => write(encodeFrame(frame as never))

  const cancelledIds = new Set<string>()
  const outputCaps = new Map<string, { bytes: number, truncated: boolean }>()
  const evalMetaById = new Map<string, { sandboxed?: boolean, rolledBack?: boolean, readOnly?: boolean }>()
  const deferredTerminalFrames = new Map<string, TinkerFrame[]>()
  const onFrame = (frame: TinkerFrame): void => {
    const id = 'id' in frame ? frame.id : undefined
    if (id && cancelledIds.has(id)) {
      if (frame.type === 'done')
        cancelledIds.delete(id)
      return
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
      if (frame.type === 'done')
        outputCaps.delete(id)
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
  const sessionVariables = new Set<string>()
  let cachedDriver: { driver: TinkerDriver, info: TinkerDriverInfo } | null | undefined

  send({ type: 'ready', session: session.info, protocol: Math.max(PROTOCOL_VERSION, 3) })

  let ok = true
  let stopped = false

  if (once !== undefined) {
    const evaluation = await session.evaluate(once)
    return { ok: evaluation.ok, session }
  }

  const decoder = new TextDecoder()
  let buffered = ''
  const source = input ?? (Bun.stdin.stream() as unknown as AsyncIterable<Uint8Array>)
  interface EvalEntry { id: string, controller: AbortController, promise: Promise<void>, cancelled: boolean }
  const pendingEvals = new Set<Promise<void>>()
  const activeEvals = new Map<string, EvalEntry>()
  let needsFreshSession = false
  let evalCounter = 0
  let driverReloadSeq = 0

  const drainPending = async (): Promise<void> => {
    while (pendingEvals.size > 0)
      await Promise.all([...pendingEvals])
  }

  const withId = (id?: string): { id?: string } => (id ? { id } : {})

  const recordNewSessionVariables = (before: Set<string>): void => {
    for (const key of Object.getOwnPropertyNames(globalThis)) {
      if (before.has(key) || baselineGlobals.has(key) || driverGlobals.has(key) || key.startsWith('__tinker'))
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
      for (const oldKey of driverGlobals) {
        delete globals[oldKey]
        baselineGlobals.delete(oldKey)
      }
      driverGlobals.clear()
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
    if (typeof driver.globals === 'function') {
      const provided = await driver.globals()
      if (provided && typeof provided === 'object') {
        for (const [key, value] of Object.entries(provided)) {
          globals[key] = value
          driverGlobals.add(key)
          baselineGlobals.add(key)
        }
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
    const tables: TinkerTableSchema[] = []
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
      for (const schemaExpr of ['current_schema()', 'DATABASE()']) {
        try {
          const colRows = await runRawSql(
            handle,
            `SELECT table_name AS tbl, column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS dflt FROM information_schema.columns WHERE table_schema = ${schemaExpr} ORDER BY table_name, ordinal_position`,
          )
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
            list.push({
              name: String(col.name ?? col.COLUMN_NAME ?? ''),
              type: String(col.type ?? col.DATA_TYPE ?? ''),
              nullable: String(col.nullable ?? col.IS_NULLABLE ?? 'YES').toUpperCase() === 'YES',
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
      return collectPropertyCompletions(target, chainMatch[2] ?? '')
    }
    const identMatch = /([A-Z_$][\w$]*)$/i.exec(before)
    const prefix = identMatch ? identMatch[1]! : ''
    const lowerPrefix = prefix.toLowerCase()
    const items = new Map<string, TinkerCompletionItem>()
    const add = (label: string, kind: TinkerCompletionKind, detail?: string): void => {
      if (label.startsWith('__tinker') || items.has(label))
        return
      if (prefix && !label.toLowerCase().startsWith(lowerPrefix))
        return
      items.set(label, { label, kind, ...(detail ? { detail } : {}) })
    }
    for (const model of listModels())
      add(model.name, 'model', model.table ? `model (${model.table})` : 'model')
    for (const variable of sessionVariables) {
      let detail: string | undefined
      try { detail = typeof globals[variable] }
      catch { detail = undefined }
      add(variable, 'variable', detail)
    }
    for (const name of Object.getOwnPropertyNames(globalThis)) {
      if (name.startsWith('__tinker') || items.has(name))
        continue
      let detail: string | undefined
      try {
        const val = globals[name]
        detail = typeof val === 'function' ? 'function' : typeof val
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
    })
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
    const dbGuard = await enterDbGuards(handle, sqlOptions)
    const started = performance.now()
    try {
      const rows = await runRawSql(handle, query, params)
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
        ...(dbGuard.sandboxed ? { sandboxed: true, rolledBack: dbGuard.rolledBack } : {}),
        ...(dbGuard.readOnly ? { readOnly: true } : {}),
      }
    }
    catch (error) {
      await dbGuard.cleanup()
      throw error
    }
  }

  const runExplain = async (query: string, params: unknown[] = []): Promise<TinkerExplainResult> => {
    if (typeof session.explain === 'function')
      return session.explain(query, params)
    const stripped = query.trim().replace(/^EXPLAIN(?:\s+QUERY\s+PLAN)?\s+/i, '').trim()
    assertReadOnlySql(stripped)
    const handle = await resolveDbHandle()
    const dbGuard = await enterDbGuards(handle, { readOnly: true })
    const started = performance.now()
    try {
      let dialect: TinkerExplainResult['dialect'] = 'unknown'
      let plan: Record<string, unknown>[]
      try {
        plan = await runRawSql(handle, `EXPLAIN QUERY PLAN ${stripped}`, params)
        dialect = 'sqlite'
      }
      catch {
        plan = await runRawSql(handle, `EXPLAIN ${stripped}`, params)
        const sample = plan[0] ?? {}
        if ('QUERY PLAN' in sample || 'query plan' in sample)
          dialect = 'postgres'
        else if ('select_type' in sample || 'access_type' in sample || 'possible_keys' in sample)
          dialect = 'mysql'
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
            ? stats.recentFailed.slice(0, safeLimit).map(item => ({ ...item, ...(item.payload !== undefined ? { payload: redactConfigValue(item.payload) } : {}) }))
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
          val = await (storeObj.get as (k: string) => unknown)(exactKey)
          found = val !== undefined && val !== null
        }
        else if (exactKey !== '__proto__' && exactKey !== 'prototype' && exactKey !== 'constructor' && Object.hasOwn(storeObj, exactKey)) {
          found = true
          val = storeObj[exactKey]
        }
        return { driver, key: exactKey, found, entries: found ? [redactEntry(exactKey, val)] : [] }
      }
      let keys: string[] = []
      if (storeObj instanceof Map)
        keys = [...storeObj.keys()].map(String)
      else if (typeof storeObj.keys === 'function') {
        const rawKeys = await (storeObj.keys as (pattern?: string) => unknown)(prefix ? `${prefix}*` : '*')
        keys = Array.isArray(rawKeys) ? rawKeys.map(String) : []
      }
      else if (storeObj.store instanceof Map)
        keys = [...(storeObj.store as Map<unknown, unknown>).keys()].map(String)
      else if (typeof storeObj.get !== 'function')
        keys = Object.keys(storeObj)
      const matched = keys.filter(k => !prefix || k.startsWith(prefix)).sort()
      const truncated = matched.length > safeLimit
      const entries: TinkerCacheEntry[] = []
      for (const k of matched.slice(0, safeLimit)) {
        const val = storeObj instanceof Map
          ? storeObj.get(k)
          : typeof storeObj.get === 'function'
            ? await (storeObj.get as (key: string) => unknown)(k)
            : storeObj.store instanceof Map
              ? (storeObj.store as Map<unknown, unknown>).get(k)
              : storeObj[k]
        entries.push(redactEntry(k, val))
      }
      return { driver, ...(prefix ? { prefix } : {}), entries, ...(truncated ? { truncated: true } : {}) }
    }
    const handle = await resolveDbHandle()
    if (handle) {
      try {
        if (exactKey) {
          let rows: Array<Record<string, unknown>>
          try {
            rows = await runRawSql(handle, 'SELECT key, value, expiration FROM cache WHERE key = ? LIMIT 1', [exactKey])
          }
          catch {
            rows = await runRawSql(handle, 'SELECT key, value, expiration FROM cache WHERE key = $1 LIMIT 1', [exactKey])
          }
          if (!rows.length)
            return { driver: 'database', key: exactKey, found: false, entries: [] }
          const row = rows[0]!
          let val: unknown = row.value
          if (typeof val === 'string') {
            try { val = JSON.parse(val) } catch { /* raw */ }
          }
          const ttl = typeof row.expiration === 'number' ? Math.max(0, row.expiration - Math.floor(Date.now() / 1000)) : null
          return { driver: 'database', key: exactKey, found: true, entries: [redactEntry(String(row.key), val, ttl)] }
        }
        const escapedPrefix = prefix.replace(/[\\%_]/g, ch => `\\${ch}`)
        let rows: Array<Record<string, unknown>>
        if (prefix) {
          try {
            rows = await runRawSql(handle, `SELECT key, value, expiration FROM cache WHERE key LIKE ? ESCAPE '\\' ORDER BY key LIMIT ${safeLimit + 1}`, [`${escapedPrefix}%`])
          }
          catch {
            rows = await runRawSql(handle, `SELECT key, value, expiration FROM cache WHERE key LIKE $1 ESCAPE '\\' ORDER BY key LIMIT ${safeLimit + 1}`, [`${escapedPrefix}%`])
          }
        }
        else {
          rows = await runRawSql(handle, `SELECT key, value, expiration FROM cache ORDER BY key LIMIT ${safeLimit + 1}`)
        }
        const truncated = rows.length > safeLimit
        const entries = rows.slice(0, safeLimit).map((row) => {
          let val: unknown = row.value
          if (typeof val === 'string') {
            try { val = JSON.parse(val) } catch { /* raw */ }
          }
          const ttl = typeof row.expiration === 'number' ? Math.max(0, row.expiration - Math.floor(Date.now() / 1000)) : null
          return redactEntry(String(row.key ?? ''), val, ttl)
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
          const rows = await runRawSql(handle, `SELECT * FROM ${table}`)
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
      pendingEvals.delete(target.promise)
      activeEvals.delete(target.id)
      deferredTerminalFrames.delete(target.id)
      evalMetaById.delete(target.id)
      send({ type: 'cancelled', id: target.id })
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
    let request: TinkerExtendedRequest
    try {
      request = JSON.parse(line) as TinkerExtendedRequest
    }
    catch {
      send({ type: 'protocol-error', message: 'request is not valid JSON' })
      return true
    }

    if (request.op === 'exit') {
      if (request.force) {
        cancelEval()
        await drainPending()
        return false
      }
      if (pendingEvals.size > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          drainPending(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 150)
            timer.unref?.()
          }),
        ])
        if (timer)
          clearTimeout(timer)
        const deadline = Date.now() + 250
        while (pendingEvals.size > 0 && Date.now() < deadline) {
          const cancelledAny = cancelEval()
          await Promise.race([
            drainPending(),
            new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 25)
              t.unref?.()
            }),
          ])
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
        send({ type: 'cancelled', ...withId(request.id) })
      return true
    }
    if (request.op === 'eval' && typeof request.code === 'string') {
      if (needsFreshSession && !hasNativeCancel) {
        session.dispose()
        session = await createTinkerSession({ ...sessionOptions, boot: false, onFrame }) as ExtendedTinkerSession
        needsFreshSession = false
      }
      const evalId = request.id ?? String(++evalCounter)
      const controller = new AbortController()
      const beforeKeys = new Set<string>(Object.getOwnPropertyNames(globalThis))
      if (!hasNativeCancel)
        globals.__tinkerAbortSignal = controller.signal

      const entry: EvalEntry = {
        id: evalId,
        controller,
        promise: Promise.resolve(),
        cancelled: false,
      }
      activeEvals.set(evalId, entry)

      const sandbox = request.sandbox === true
      const readOnly = request.readOnly === true
      const runEval = async (): Promise<void> => {
        if (hasNativeV3) {
          const evaluation = await (session.evaluate as (code: string, opts?: Record<string, unknown>) => Promise<{ ok: boolean }>)(request.code, {
            id: evalId,
            ...(typeof request.settle === 'boolean' ? { settle: request.settle } : {}),
            ...(sandbox ? { sandbox: true } : {}),
            ...(readOnly ? { readOnly: true } : {}),
          })
          recordNewSessionVariables(beforeKeys)
          if (!entry.cancelled && !evaluation.ok)
            ok = false
          return
        }

        // Compat sandbox/readOnly guard for older `@stacksjs/tinker` builds
        const handle = (sandbox || readOnly) ? await resolveDbHandle() : null
        const dbGuard = await enterDbGuards(handle, { sandbox, readOnly })
        if (sandbox)
          globals.__tinkerSandbox = true
        if (readOnly)
          globals.__tinkerReadOnly = true
        if (sandbox || readOnly) {
          evalMetaById.set(evalId, {
            ...(sandbox ? { sandboxed: true, rolledBack: false } : {}),
            ...(readOnly ? { readOnly: true } : {}),
          })
        }
        try {
          const evaluation = await session.evaluate(request.code, {
            id: evalId,
            ...(typeof request.settle === 'boolean' ? { settle: request.settle } : {}),
          })
          recordNewSessionVariables(beforeKeys)
          if (!entry.cancelled && !evaluation.ok)
            ok = false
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
                ...(sandbox ? { sandboxed: true, rolledBack: dbGuard.rolledBack } : {}),
                ...(readOnly ? { readOnly: true } : {}),
              } as TinkerExtendedWireFrame)
            }
          }
        }
      }

      const evalPromise = runEval().catch((error) => {
        if (!entry.cancelled) {
          ok = false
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
        pendingEvals.delete(evalPromise)
        activeEvals.delete(evalId)
        deferredTerminalFrames.delete(evalId)
        evalMetaById.delete(evalId)
        if (activeEvals.size === 0 && !hasNativeCancel)
          delete globals.__tinkerAbortSignal
      })
      entry.promise = evalPromise
      pendingEvals.add(evalPromise)
      return true
    }

    await drainPending()

    if (request.op === 'models') {
      send({ type: 'models', ...withId(request.id), models: session.models() })
      return true
    }
    if (request.op === 'driver') {
      try {
        const driver = await loadDriver(request.reload === true)
        send({ type: 'driver', ...withId(request.id), driver })
      }
      catch (error) {
        send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
      }
      return true
    }
    if (request.op === 'panels') {
      try {
        const panels = await getPanels()
        send({ type: 'panels', ...withId(request.id), panels })
      }
      catch (error) {
        send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
      }
      return true
    }
    if (request.op === 'routes') {
      try {
        const routes = await getRoutes()
        send({ type: 'routes', ...withId(request.id), routes })
      }
      catch (error) {
        send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
      }
      return true
    }
    if (request.op === 'schema') {
      try {
        const tables = await getSchema(request.table)
        send({ type: 'schema', ...withId(request.id), tables })
      }
      catch (error) {
        send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
      }
      return true
    }
    if (request.op === 'config') {
      try {
        const config = await getConfig(request.section)
        send({ type: 'config', ...withId(request.id), config })
      }
      catch (error) {
        send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
      }
      return true
    }
    if (request.op === 'complete' && typeof request.code === 'string') {
      const items = getCompletions(request.code, request.cursor)
      send({ type: 'completions', ...withId(request.id), items })
      return true
    }
    if (request.op === 'reset') {
      resetSession()
      send({ type: 'reset', ...withId(request.id), ok: true })
      return true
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
      return true
    }
    if (request.op === 'explain' && typeof request.query === 'string') {
      try {
        const result = await runExplain(request.query, request.params)
        send({ type: 'explain', ...withId(request.id), ...result })
      }
      catch (error) {
        send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
      }
      return true
    }
    if (request.op === 'queue') {
      try {
        const status = await inspectQueue(request.limit)
        send({ type: 'queue', ...withId(request.id), status })
      }
      catch (error) {
        send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
      }
      return true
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
      return true
    }
    if (request.op === 'features') {
      try {
        const features = await inspectFeatures()
        send({ type: 'features', ...withId(request.id), features })
      }
      catch (error) {
        send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
      }
      return true
    }

    const reqId = typeof (request as { id?: unknown }).id === 'string' ? (request as { id: string }).id : undefined
    send({ type: 'protocol-error', ...withId(reqId), message: `unknown request: ${String((request as { op?: unknown }).op)}` })
    return true
  }

  const MAX_STDIN_LINE_CHARS = 16 * 1024 * 1024
  outer: for await (const chunk of source) {
    buffered += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    let offset = 0
    let newline = buffered.indexOf('\n', offset)
    while (newline !== -1) {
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
    }
  }
  buffered += decoder.decode()
  if (!stopped && buffered.trim())
    await handle(buffered)

  await drainPending()
  return { ok, session }
}

// Keep a reference to serveTinker so bundling retains `@stacksjs/tinker` metadata cleanly.
void serveTinker

;(globalThis as { __tinkerbelleServe?: typeof serveTinkerCompat }).__tinkerbelleServe = serveTinkerCompat
