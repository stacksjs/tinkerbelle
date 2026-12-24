import type { TinkerDriverInfo, TinkerPanel, TinkerPanelSection, TinkerRouteSummary, TinkerTableSummary } from './protocol'

/**
 * Drivers and panels: how a project teaches TinkerBelle about itself.
 *
 * A project may add `.tinkerbelle/driver.ts`. Its default export can boot whatever
 * the project needs before code runs, put names on the global scope, and
 * describe panels: small read-only tables about the app (counts, versions,
 * which queue is in use). The file runs inside the session, on the target, so
 * it works the same for a local project, a server and a container.
 *
 * ```ts
 * // .tinkerbelle/driver.ts
 * export default {
 *   name: 'Shop',
 *   async boot() { await connectSearch() },
 *   globals: () => ({ shop: currentShop() }),
 *   panels: async () => [{
 *     title: 'Sales',
 *     sections: [{ title: 'Today', rows: [['Orders', await Order.count()]] }],
 *   }],
 * }
 * ```
 */

export type PanelSection = TinkerPanelSection
export type Panel = TinkerPanel
export type DriverInfo = TinkerDriverInfo

export function driverBootstrapSnippet(reload = false): string {
  return `
await (async () => {
  const { existsSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const file = ['.tinkerbelle/driver.ts', '.tinkerbelle/driver.js'].map(name => join(process.cwd(), name)).find(existsSync)
  if (!file) return null
  const href = ${reload ? `pathToFileURL(file).href + '?t=' + Date.now()` : `pathToFileURL(file).href`}
  const loaded = await import(href)
  const driver = loaded.default ?? loaded
  if (typeof driver.boot === 'function') await driver.boot()
  if (typeof driver.globals === 'function') Object.assign(globalThis, await driver.globals() ?? {})
  globalThis.__tinkerbelleDriver = driver
  return { name: typeof driver.name === 'string' ? driver.name : '', hasPanels: typeof driver.panels === 'function', panels: typeof driver.panels === 'function', path: file }
})()
`
}

/** Legacy eval fallback when talking to an older target without `{ op: 'driver' }`. */
export const DRIVER_BOOTSTRAP = driverBootstrapSnippet(false)

/**
 * Legacy eval fallback when talking to an older target without `{ op: 'panels' }`.
 * A Stacks app gets a panel from its own config without writing anything; a driver's
 * panels follow it. Every value is turned into a string in the session, so nothing
 * but text crosses the pipe.
 */
export const PANELS_SNIPPET = `
await (async () => {
  const panels = []
  const text = value => {
    if (value === undefined || value === null || value === '') return 'not set'
    if (typeof value !== 'object') return String(value)
    try { return JSON.stringify(value) } catch { return String(value) }
  }
  const app = globalThis.config?.app
  if (app) {
    const c = globalThis.config
    const rows = [['Name', app.name], ['Environment', app.env], ['URL', app.url], ['Debug', app.debug], ['Timezone', app.timezone]]
    const services = [
      ['Database', c.database?.default],
      ['Cache', c.cache?.driver ?? c.cache?.default],
      ['Queue', c.queue?.default ?? c.queue?.driver],
      ['Mail', c.email?.default ?? c.email?.driver],
      ['Search', c.searchEngine?.driver],
      ['Storage', c.storage?.driver ?? c.filesystems?.default],
    ].filter(row => row[1] !== undefined)
    panels.push({ title: 'App', sections: [{ title: 'Application', rows: rows.filter(row => row[1] !== undefined).map(row => [row[0], text(row[1])]) }, ...(services.length ? [{ title: 'Services', rows: services.map(row => [row[0], text(row[1])]) }] : [])] })
  }
  panels.push({ title: 'Runtime', sections: [{ rows: [['Bun', Bun.version], ['Platform', process.platform + ' ' + process.arch], ['Directory', process.cwd()], ['Process', String(process.pid)]] }] })
  const driver = globalThis.__tinkerbelleDriver
  if (driver && typeof driver.panels === 'function') {
    for (const panel of await driver.panels() ?? []) {
      panels.push({
        title: text(panel?.title ?? 'Panel'),
        sections: (panel?.sections ?? []).map(section => ({ ...(section?.title ? { title: text(section.title) } : {}), rows: (section?.rows ?? []).map(row => [text(row?.[0]), text(row?.[1])]) })),
      })
    }
  }
  return panels
})()
`

/** Legacy eval fallback when talking to an older target without `{ op: 'routes' }`. */
export const ROUTES_FALLBACK_SNIPPET = `
await (async () => {
  let raw = globalThis.route?.routes ?? (typeof globalThis.route?.getRoutes === 'function' ? globalThis.route.getRoutes() : undefined)
  if (!Array.isArray(raw)) {
    try {
      const m = '@stacksjs/router'
      const mod = await import(m)
      raw = mod.route?.routes ?? (typeof mod.route?.getRoutes === 'function' ? mod.route.getRoutes() : [])
    } catch { raw = [] }
  }
  if (!Array.isArray(raw)) return []
  return raw.filter(r => r && typeof r === 'object').map(r => ({
    method: typeof r.method === 'string' ? r.method.toUpperCase() : Array.isArray(r.methods) ? r.methods.map(x => String(x).toUpperCase()).join('|') : 'GET',
    path: typeof r.path === 'string' ? r.path : typeof r.url === 'string' ? r.url : '',
    ...(typeof r.name === 'string' && r.name ? { name: r.name } : {}),
    ...(Array.isArray(r.middleware) && r.middleware.length ? { middleware: r.middleware.map(x => typeof x === 'string' ? x : typeof x === 'function' ? (x.name || 'anonymous') : String(x)) } : {}),
  })).filter(r => r.path)
})()
`

/** Legacy eval fallback when talking to an older target without `{ op: 'config' }`. */
export function configFallbackSnippet(section?: string): string {
  const sec = section ? JSON.stringify(section) : 'undefined'
  return `
await (async () => {
  let cfg = globalThis.config
  if (!cfg || typeof cfg !== 'object') {
    try {
      const m = '@stacksjs/config'
      const mod = await import(m)
      if (mod.overridesReady) await mod.overridesReady
      cfg = mod.config
    } catch { cfg = null }
  }
  if (!cfg || typeof cfg !== 'object') return ${section ? 'undefined' : '{}'}
  const sec = ${sec}
  const redactKey = k => {
    const l = k.toLowerCase()
    const ok = ['primarykey','foreignkey','publickey','sortkey','partitionkey','cachekey','routekey','keyprefix','hotkey']
    if (ok.includes(l.replace(/[_-]/g, ''))) return false
    if (['key','auth','secret','password','passwd','pwd','token','dsn','cookie','cookies','authorization','salt','otp','totp','mfa','pem','keystore'].includes(l)) return true
    return /(?:secret|password|passwd|pwd|token|apikey|api_key|access_key|accesskey|private_key|privatekey|private|credential|signing_key|signingkey|encryption_key|encryptionkey|dsn|connection_string|connectionstring|bearer|jwt|cert|webhook_secret|passphrase|session_id|sessionid|authorization|cookie|keystore|totp|mfa)/i.test(k) || /(?:^|[_-])key$/i.test(k) || /[a-z]Key$/.test(k)
  }
  const redactText = s => s
    .replace(/([a-z][a-z0-9+.-]*:\\/\\/[^:\\s\\/@]*:)([^@\\s\\/]+)(@)/gi, '$1[REDACTED]$3')
    .replace(/(Bearer\\s+)[A-Za-z0-9._~+\\/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/([?&](?:token|api_?key|access_?token|password|passwd|secret|auth)=)([^&\\s#]+)/gi, '$1[REDACTED]')
  const forbidden = new Set(['__proto__', 'prototype', 'constructor'])
  const redact = (v, seen = new WeakSet(), d = 0) => {
    if (d > 16) return '[MaxDepth]'
    if (v === null || v === undefined || typeof v === 'number' || typeof v === 'boolean') return v
    if (typeof v === 'string') return redactText(v)
    if (typeof v === 'bigint') return v.toString()
    if (typeof v === 'function') return '[Function: ' + (v.name || 'anonymous') + ']'
    if (typeof v !== 'object') return String(v)
    if (seen.has(v)) return '[Circular]'
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString()
    if (v instanceof RegExp) return v.toString()
    if (v instanceof URL) return redactText(v.toString())
    if (ArrayBuffer.isView(v)) return '[Bytes(' + v.byteLength + ')]'
    if (v instanceof Error) return { name: v.name, message: redactText(v.message) }
    seen.add(v)
    try {
      if (Array.isArray(v)) return v.map(x => redact(x, seen, d + 1))
      if (v instanceof Set) return [...v].map(x => redact(x, seen, d + 1))
      if (v instanceof Map) {
        const m = {}
        for (const [mk, mv] of v.entries()) {
          const ks = String(mk)
          if (forbidden.has(ks)) continue
          m[ks] = redactKey(ks) ? '[REDACTED]' : redact(mv, seen, d + 1)
        }
        return m
      }
      const o = {}
      for (const k of Object.keys(v)) {
        if (forbidden.has(k)) continue
        if (redactKey(k)) { o[k] = '[REDACTED]'; continue }
        try { o[k] = redact(v[k], seen, d + 1) } catch {}
      }
      return o
    } finally {
      seen.delete(v)
    }
  }
  if (!sec) return redact(cfg)
  const segs = String(sec).trim().replace(/^config\\./, '').split('.').filter(Boolean)
  let cur = cfg
  for (const s of segs) {
    if (s === '__proto__' || s === 'prototype' || s === 'constructor') return undefined
    if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, s)) return undefined
    cur = cur[s]
  }
  if (segs.some(redactKey)) return '[REDACTED]'
  return redact(cur)
})()
`
}

/** Legacy eval fallback when talking to an older target without `{ op: 'schema' }`. */
export function schemaFallbackSnippet(table?: string): string {
  const filter = table ? JSON.stringify(table) : 'undefined'
  return `
await (async () => {
  let handle = globalThis.db
  if (!handle) {
    try { const m = '@stacksjs/database'; handle = (await import(m)).db } catch {}
  }
  if (!handle) return []
  const run = async (q, p = []) => {
    let raw
    if (typeof handle.unsafe === 'function') {
      const s = handle.unsafe(q, p)
      raw = s && typeof s === 'object' && typeof s.execute === 'function' && !(s instanceof Promise) ? await s.execute() : await s
    } else if (typeof handle.query === 'function') {
      const s = handle.query(q)
      raw = s && typeof s.all === 'function' ? s.all(...p) : await s
    } else if (typeof handle.execute === 'function') {
      raw = await handle.execute(q, p)
    } else return []
    return Array.isArray(raw) ? raw : Array.isArray(raw?.rows) ? raw.rows : []
  }
  const wanted = ${filter}
  try {
    const rows = await run("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    const names = rows.map(r => String(r.name ?? '')).filter(n => n && (!wanted || n === wanted))
    const tables = []
    for (const name of names) {
      const q = '"' + name.replace(/"/g, '""') + '"'
      const cols = (await run('PRAGMA table_info(' + q + ')')).map(c => ({
        name: String(c.name ?? ''),
        type: String(c.type ?? 'TEXT'),
        nullable: Number(c.notnull ?? 0) === 0,
        primaryKey: Number(c.pk ?? 0) > 0,
        ...(c.dflt_value !== undefined && c.dflt_value !== null ? { defaultValue: c.dflt_value } : {}),
      }))
      let rowCount
      try {
        const c = await run('SELECT COUNT(*) AS count FROM ' + q)
        const v = c[0]?.count ?? Object.values(c[0] ?? {})[0]
        if (v !== undefined) rowCount = Number(v)
      } catch {}
      tables.push({ name, columns: cols, ...(rowCount !== undefined && Number.isFinite(rowCount) ? { rowCount } : {}) })
    }
    return tables
  } catch { return [] }
})()
`
}

/** Legacy eval fallback when talking to an older target without `{ op: 'sql' }`. */
export function sqlFallbackSnippet(query: string, params: unknown[] = []): string {
  return `
await (async () => {
  let handle = globalThis.db
  if (!handle) {
    try { const m = '@stacksjs/database'; handle = (await import(m)).db } catch {}
  }
  if (!handle) throw new Error('No active database connection is available in this tinker session.')
  const started = performance.now()
  const q = ${JSON.stringify(query)}
  const p = ${JSON.stringify(params)}
  let raw
  if (typeof handle.unsafe === 'function') {
    const s = handle.unsafe(q, p)
    raw = s && typeof s === 'object' && typeof s.execute === 'function' && !(s instanceof Promise) ? await s.execute() : await s
  } else if (typeof handle.query === 'function') {
    const s = handle.query(q)
    if (s && typeof s.all === 'function') {
      try {
        raw = s.all(...p)
      } catch (allErr) {
        const msg = allErr instanceof Error ? allErr.message : String(allErr)
        if (typeof s.run === 'function' && /does not return|no rows|not a query|use run/i.test(msg)) {
          s.run(...p)
          raw = []
        } else {
          throw allErr
        }
      }
    } else raw = await s
  } else if (typeof handle.execute === 'function') {
    raw = await handle.execute(q, p)
  } else {
    throw new Error('Active database handle does not support raw SQL execution.')
  }
  const rows = (Array.isArray(raw) ? raw : Array.isArray(raw?.rows) ? raw.rows : []).map(r => r && typeof r === 'object' ? r : { value: r })
  const durationMs = Math.round((performance.now() - started) * 100) / 100
  const cols = []
  const seen = new Set()
  for (const r of rows) for (const k of Object.keys(r)) if (!seen.has(k)) { seen.add(k); cols.push(k) }
  return { rows, columns: cols, durationMs }
})()
`
}

interface Described { t: string, [key: string]: unknown }

/** A described value back into plain data. Only what a panel or JSON payload can hold: objects, arrays and scalars. */
export function plain(value: Described | null | undefined, depth = 0): unknown {
  if (!value || typeof value !== 'object' || depth > 32)
    return undefined
  switch (value.t) {
    case 'string':
    case 'boolean':
    case 'bigint':
    case 'date':
    case 'regexp':
    case 'url':
      return value.v
    case 'number':
      return typeof value.v === 'number' ? value.v : Number(value.v)
    case 'null':
      return null
    case 'undefined':
      return undefined
    case 'array':
      return Array.isArray(value.items) ? (value.items as Described[]).map(item => plain(item, depth + 1)) : []
    case 'set':
      return Array.isArray(value.items) ? (value.items as Described[]).map(item => plain(item, depth + 1)) : []
    case 'map':
      return Array.isArray(value.entries)
        ? Object.fromEntries(
            (value.entries as Array<[Described, Described]>)
              .map(([k, v]) => [String(plain(k, depth + 1) ?? ''), plain(v, depth + 1)] as const)
              .filter(([k]) => k !== '__proto__' && k !== 'prototype' && k !== 'constructor'),
          )
        : {}
    case 'error':
      return {
        name: typeof value.name === 'string' ? value.name : 'Error',
        message: typeof value.message === 'string' ? value.message : '',
      }
    case 'object':
      return Array.isArray(value.entries)
        ? Object.fromEntries(
            (value.entries as Array<[string, Described]>)
              .filter(([key]) => key !== '__proto__' && key !== 'prototype' && key !== 'constructor')
              .map(([key, item]) => [key, plain(item, depth + 1)]),
          )
        : {}
    default:
      return undefined
  }
}

/** Keep only well-formed panels: a driver is someone else's code and its output is shown as it comes. */
export function toPanels(value: unknown): Panel[] {
  if (!Array.isArray(value))
    return []
  const panels: Panel[] = []
  for (const item of value.slice(0, 20)) {
    if (!item || typeof item !== 'object' || typeof (item as Panel).title !== 'string' || !Array.isArray((item as Panel).sections))
      continue
    panels.push({
      title: (item as Panel).title.slice(0, 80),
      sections: (item as Panel).sections.slice(0, 20).map(section => ({
        ...(typeof section?.title === 'string' && section.title ? { title: section.title.slice(0, 80) } : {}),
        rows: (Array.isArray(section?.rows) ? section.rows : []).slice(0, 200)
          .filter(row => Array.isArray(row) && row.length >= 2)
          .map(row => [String(row[0]).slice(0, 120), String(row[1]).slice(0, 2000)] as [string, string]),
      })),
    })
  }
  return panels
}

/** Normalize route summaries returned from a session or legacy fallback. */
export function toRoutes(value: unknown): TinkerRouteSummary[] {
  if (!Array.isArray(value))
    return []
  const routes: TinkerRouteSummary[] = []
  for (const item of value.slice(0, 2000)) {
    if (!item || typeof item !== 'object')
      continue
    const record = item as Record<string, unknown>
    const path = typeof record.path === 'string' ? record.path.slice(0, 500) : ''
    if (!path)
      continue
    const method = typeof record.method === 'string' && record.method ? record.method.slice(0, 64).toUpperCase() : 'GET'
    const name = typeof record.name === 'string' && record.name ? record.name.slice(0, 200) : undefined
    const middleware = Array.isArray(record.middleware)
      ? record.middleware.slice(0, 50).map(m => String(m).slice(0, 120)).filter(Boolean)
      : undefined
    routes.push({
      method,
      path,
      ...(name ? { name } : {}),
      ...(middleware && middleware.length ? { middleware } : {}),
    })
  }
  return routes
}

/** Normalize table schemas returned from a session or legacy fallback. */
export function toTables(value: unknown): TinkerTableSummary[] {
  if (!Array.isArray(value))
    return []
  const tables: TinkerTableSummary[] = []
  for (const item of value.slice(0, 500)) {
    if (!item || typeof item !== 'object')
      continue
    const record = item as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name.slice(0, 200) : ''
    if (!name)
      continue
    const rawColumns = Array.isArray(record.columns) ? record.columns.slice(0, 250) : []
    const columns = rawColumns
      .filter((col): col is Record<string, unknown> => Boolean(col && typeof col === 'object'))
      .map(col => ({
        name: String(col.name ?? '').slice(0, 200),
        type: String(col.type ?? 'TEXT').slice(0, 120),
        ...(typeof col.nullable === 'boolean' ? { nullable: col.nullable } : {}),
        ...(typeof col.primaryKey === 'boolean' ? { primaryKey: col.primaryKey } : {}),
        ...(col.defaultValue !== undefined ? { defaultValue: col.defaultValue } : {}),
      }))
    const rowCount = typeof record.rowCount === 'number' && Number.isFinite(record.rowCount) ? record.rowCount : undefined
    tables.push({
      name,
      columns,
      ...(rowCount !== undefined ? { rowCount } : {}),
    })
  }
  return tables
}
