import { gridOf } from './tinker-table'
import { renderTinkerValue } from './tinker-value'

export interface QueryEntry {
  sql: string
  params?: unknown
  kind?: string
  durationMs?: number
  rowCount?: number
  error?: string
}

export interface AnalyzedQuery extends QueryEntry {
  normalized: string
  duplicateCount: number
  isDuplicate: boolean
  isNPlusOne: boolean
}

export interface QueryAnalysis {
  totalCount: number
  totalDurationMs: number
  errorCount: number
  duplicateGroups: number
  nPlusOneGroups: number
  queries: AnalyzedQuery[]
}

/** Normalize SQL literals (including MySQL `\'` escapes), numbered/named params (`$1`, `:name`, `@name`), and IN-lists so repeated queries group together as duplicates / N+1. */
export function normalizeSqlFingerprint(sql: string): string {
  return String(sql || '')
    .replace(/\s+/g, ' ')
    .replace(/'(?:\\.|''|[^'\\])*'/g, '?')
    .replace(/\$\d+\b/g, '?')
    .replace(/(?<![:\w])[:@][A-Za-z_][\w]*\b/g, '?')
    .replace(/\b0x[0-9a-f]+\b/gi, '?')
    .replace(/(?<![\w$])-?\d+(?:\.\d+)?\b/g, '?')
    .replace(/\bIN\s*\(\s*\?(?:\s*,\s*\?)*\s*\)/gi, 'IN (...)')
    .trim()
}

/** Annotate per-eval queries with total time, duplicate counts, and N+1 warnings. */
export function analyzeQueries(queries: QueryEntry[]): QueryAnalysis {
  const counts = new Map<string, number>()
  let totalDurationMs = 0
  let errorCount = 0

  const fingerprints = queries.map((q) => {
    const fp = normalizeSqlFingerprint(q.sql)
    counts.set(fp, (counts.get(fp) ?? 0) + 1)
    totalDurationMs += typeof q.durationMs === 'number' && Number.isFinite(q.durationMs) ? q.durationMs : 0
    if (q.error)
      errorCount++
    return fp
  })

  let duplicateGroups = 0
  let nPlusOneGroups = 0
  for (const count of counts.values()) {
    if (count >= 2)
      duplicateGroups++
    if (count >= 3)
      nPlusOneGroups++
  }

  const annotated: AnalyzedQuery[] = queries.map((q, index) => {
    const normalized = fingerprints[index]!
    const duplicateCount = counts.get(normalized) ?? 1
    return {
      ...q,
      normalized,
      duplicateCount,
      isDuplicate: duplicateCount >= 2,
      isNPlusOne: duplicateCount >= 3,
    }
  })

  return {
    totalCount: queries.length,
    totalDurationMs: Math.round(totalDurationMs * 100) / 100,
    errorCount,
    duplicateGroups,
    nPlusOneGroups,
    queries: annotated,
  }
}

export interface DiffLine {
  kind: 'same' | 'add' | 'del'
  text: string
  oldLine?: number
  newLine?: number
}

export interface DiffResult {
  lines: DiffLine[]
  added: number
  removed: number
  unchanged: number
  unified: string
}

/** Compute an LCS line diff between two multi-line text snapshots (prefix/suffix trimmed, Int32Array DP). */
export function computeLineDiff(baselineText: string, currentText: string): DiffResult {
  const a = baselineText ? baselineText.split(/\r?\n/) : []
  const b = currentText ? currentText.split(/\r?\n/) : []

  // Trim identical prefix and suffix first so large diffs with small localized edits stay fast and exact.
  let prefix = 0
  const minLen = Math.min(a.length, b.length)
  while (prefix < minLen && a[prefix] === b[prefix])
    prefix++

  let suffix = 0
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix])
    suffix++

  const aMid = a.slice(prefix, a.length - suffix)
  const bMid = b.slice(prefix, b.length - suffix)
  const m = aMid.length
  const n = bMid.length

  const lines: DiffLine[] = []
  let added = 0
  let removed = 0
  let unchanged = 0

  for (let idx = 0; idx < prefix; idx++) {
    lines.push({ kind: 'same', text: a[idx]!, oldLine: idx + 1, newLine: idx + 1 })
    unchanged++
  }

  if (m * n > 1_000_000) {
    // Guard memory/time for massive diverging diffs (>1M cells).
    const max = Math.max(m, n)
    for (let i = 0; i < max; i++) {
      if (i < m && i < n && aMid[i] === bMid[i]) {
        lines.push({ kind: 'same', text: aMid[i]!, oldLine: prefix + i + 1, newLine: prefix + i + 1 })
        unchanged++
      }
      else {
        if (i < m) {
          lines.push({ kind: 'del', text: aMid[i]!, oldLine: prefix + i + 1 })
          removed++
        }
        if (i < n) {
          lines.push({ kind: 'add', text: bMid[i]!, newLine: prefix + i + 1 })
          added++
        }
      }
    }
  }
  else if (m > 0 || n > 0) {
    const cols = n + 1
    const dp = new Int32Array((m + 1) * cols)
    for (let i = m - 1; i >= 0; i--) {
      const row = i * cols
      const nextRow = (i + 1) * cols
      const aLine = aMid[i]!
      for (let j = n - 1; j >= 0; j--) {
        if (aLine === bMid[j])
          dp[row + j] = dp[nextRow + j + 1]! + 1
        else
          dp[row + j] = dp[nextRow + j]! >= dp[row + j + 1]! ? dp[nextRow + j]! : dp[row + j + 1]!
      }
    }

    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        lines.push({ kind: 'same', text: aMid[i]!, oldLine: prefix + i + 1, newLine: prefix + j + 1 })
        unchanged++
        i++
        j++
      }
      else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
        lines.push({ kind: 'del', text: aMid[i]!, oldLine: prefix + i + 1 })
        removed++
        i++
      }
      else {
        lines.push({ kind: 'add', text: bMid[j]!, newLine: prefix + j + 1 })
        added++
        j++
      }
    }
    while (i < m) {
      lines.push({ kind: 'del', text: aMid[i]!, oldLine: prefix + i + 1 })
      removed++
      i++
    }
    while (j < n) {
      lines.push({ kind: 'add', text: bMid[j]!, newLine: prefix + j + 1 })
      added++
      j++
    }
  }

  for (let idx = 0; idx < suffix; idx++) {
    const oldIdx = a.length - suffix + idx
    const newIdx = b.length - suffix + idx
    lines.push({ kind: 'same', text: a[oldIdx]!, oldLine: oldIdx + 1, newLine: newIdx + 1 })
    unchanged++
  }

  const unified = lines.map(l => `${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '} ${l.text}`).join('\n')
  return { lines, added, removed, unchanged, unified }
}

const MAX_PLAIN_DEPTH = 32

function defineSafeProp(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

/** Convert a serialized TinkerValue into plain JSON-serializable JavaScript values (prototype-safe & depth-bounded). */
export function tinkerValueToPlain(value: any, depth = 0): unknown {
  if (!value || typeof value !== 'object')
    return value
  if (depth >= MAX_PLAIN_DEPTH)
    return '[Max depth]'
  switch (value.t) {
    case 'undefined': return null
    case 'null': return null
    case 'number':
      if (value.v === '-0')
        return 0
      if (value.v === 'NaN' || value.v === 'Infinity' || value.v === '-Infinity')
        return null
      if (typeof value.v === 'number')
        return Number.isFinite(value.v) ? value.v : null
      return value.v
    case 'boolean':
    case 'string':
    case 'date':
    case 'regexp':
    case 'url':
      return value.v
    case 'bigint':
      return String(value.v)
    case 'array':
    case 'set':
      return Array.isArray(value.items) ? value.items.map((item: unknown) => tinkerValueToPlain(item, depth + 1)) : []
    case 'object': {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Array.isArray(value.entries) ? value.entries : [])
        defineSafeProp(out, String(k), tinkerValueToPlain(v, depth + 1))
      return out
    }
    case 'model': {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Array.isArray(value.attributes) ? value.attributes : [])
        defineSafeProp(out, String(k), tinkerValueToPlain(v, depth + 1))
      for (const [k, v] of Array.isArray(value.loaded) ? value.loaded : [])
        defineSafeProp(out, String(k), tinkerValueToPlain(v, depth + 1))
      return out
    }
    case 'map': {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Array.isArray(value.entries) ? value.entries : [])
        defineSafeProp(out, String(tinkerValueToPlain(k, depth + 1)), tinkerValueToPlain(v, depth + 1))
      return out
    }
    default:
      return renderTinkerValue(value)
  }
}

function sqlLiteral(val: unknown): string {
  if (val === null || val === undefined)
    return 'NULL'
  if (typeof val === 'bigint')
    return String(val)
  if (typeof val === 'number')
    return Number.isFinite(val) ? String(val) : 'NULL'
  if (typeof val === 'boolean')
    return val ? 'TRUE' : 'FALSE'
  if (typeof val === 'object') {
    try {
      return `'${JSON.stringify(val, (_k, v) => typeof v === 'bigint' ? String(v) : v).replaceAll('\'', '\'\'')}'`
    }
    catch {
      return `'${String(val).replaceAll('\'', '\'\'')}'`
    }
  }
  return `'${String(val).replaceAll('\'', '\'\'')}'`
}

function quoteIdent(ident: string): string {
  return `"${String(ident).replaceAll('"', '""')}"`
}

export interface ExportContext {
  code?: string
  output?: string
  resultText?: string
  failure?: string
  duration?: string
  value?: any
  rows?: Record<string, unknown>[]
  columns?: string[]
  tableName?: string
  queries?: QueryEntry[]
  sandboxed?: boolean
  readOnly?: boolean
}

function markdownFence(content: string, lang = ''): string {
  const matches = content.match(/`{3,}/g)
  const maxRun = matches ? Math.max(...matches.map(m => m.length)) : 2
  const fence = '`'.repeat(maxRun + 1)
  return `${fence}${lang}\n${content.trimEnd()}\n${fence}`
}

function markdownInlineCode(content: string): string {
  const flat = content.replace(/\r?\n/g, ' ')
  const matches = flat.match(/`+/g)
  const maxRun = matches ? Math.max(...matches.map(m => m.length)) : 0
  const ticks = '`'.repeat(maxRun + 1)
  const needsPad = flat.startsWith('`') || flat.endsWith('`') || (flat.startsWith(' ') && flat.endsWith(' '))
  return needsPad ? `${ticks} ${flat} ${ticks}` : `${ticks}${flat}${ticks}`
}

function extractRowsAndColumns(ctx: ExportContext): { columns: string[], rows: Record<string, unknown>[], tableName: string } | null {
  if (Array.isArray(ctx.rows) && ctx.rows.length > 0) {
    const columns = Array.isArray(ctx.columns) && ctx.columns.length > 0
      ? ctx.columns
      : [...new Set(ctx.rows.flatMap(r => Object.keys(r || {})))]
    return columns.length > 0 ? { columns, rows: ctx.rows, tableName: ctx.tableName || 'records' } : null
  }
  if (ctx.value) {
    const plainVal = tinkerValueToPlain(ctx.value)
    if (Array.isArray(plainVal) && plainVal.length > 0 && plainVal.every(item => item && typeof item === 'object' && !Array.isArray(item))) {
      const rows = plainVal as Record<string, unknown>[]
      const columns = [...new Set(rows.flatMap(r => Object.keys(r)))]
      let inferred = ctx.tableName || 'records'
      if (!ctx.tableName && ctx.value.t === 'array' && ctx.value.items?.[0]?.t === 'model') {
        const first = ctx.value.items[0]
        if (typeof first.table === 'string' && first.table.trim())
          inferred = first.table.trim()
        else if (first.model)
          inferred = `${String(first.model).toLowerCase()}s`
      }
      if (columns.length > 0)
        return { columns, rows, tableName: inferred }
    }
    const grid = gridOf(ctx.value)
    if (grid && grid.rows.length > 0) {
      const columns = grid.columns.map(c => c.key)
      let inferred = ctx.tableName || 'records'
      if (!ctx.tableName && ctx.value.t === 'array' && ctx.value.items?.[0]?.t === 'model') {
        const first = ctx.value.items[0]
        if (typeof first.table === 'string' && first.table.trim())
          inferred = first.table.trim()
        else if (first.model)
          inferred = `${String(first.model).toLowerCase()}s`
      }
      else if (!ctx.tableName && ctx.value.t === 'model') {
        if (typeof ctx.value.table === 'string' && ctx.value.table.trim())
          inferred = ctx.value.table.trim()
        else if (ctx.value.model)
          inferred = `${String(ctx.value.model).toLowerCase()}s`
      }
      return { columns, rows: grid.rows as Record<string, unknown>[], tableName: inferred }
    }
    if (plainVal && typeof plainVal === 'object' && !Array.isArray(plainVal)) {
      const rec = plainVal as Record<string, unknown>
      const columns = Object.keys(rec)
      let inferred = ctx.tableName || 'records'
      if (!ctx.tableName && ctx.value.t === 'model') {
        if (typeof ctx.value.table === 'string' && ctx.value.table.trim())
          inferred = ctx.value.table.trim()
        else if (ctx.value.model)
          inferred = `${String(ctx.value.model).toLowerCase()}s`
      }
      if (columns.length > 0)
        return { columns, rows: [rec], tableName: inferred }
    }
  }
  return null
}

/** Universal Export: JSON, Markdown Table, SQL INSERT statements, or complete Run Report. */
export function exportResultAs(format: 'json' | 'markdown' | 'sql' | 'report', ctx: ExportContext): string {
  if (format === 'json') {
    const replacer = (_k: string, v: unknown) => typeof v === 'bigint' ? String(v) : v
    if (ctx.rows)
      return JSON.stringify(ctx.rows, replacer, 2)
    if (ctx.value)
      return JSON.stringify(tinkerValueToPlain(ctx.value), replacer, 2)
    return JSON.stringify({ result: ctx.resultText || '', output: ctx.output || '', error: ctx.failure || null }, replacer, 2)
  }

  if (format === 'markdown') {
    const tabular = extractRowsAndColumns(ctx)
    if (!tabular || !tabular.columns.length)
      return ctx.resultText || ''
    const replacer = (_k: string, v: unknown) => typeof v === 'bigint' ? String(v) : v
    const esc = (v: unknown): string => {
      let text = ''
      if (v === null || v === undefined) {
        text = ''
      }
      else if (typeof v === 'object') {
        try {
          text = JSON.stringify(v, replacer)
        }
        catch {
          text = String(v)
        }
      }
      else {
        text = String(v)
      }
      return text.replaceAll('|', '\\|').replace(/\r?\n/g, ' ')
    }
    const header = `| ${tabular.columns.map(esc).join(' | ')} |`
    const sep = `| ${tabular.columns.map(() => '---').join(' | ')} |`
    const body = tabular.rows.map(row => `| ${tabular.columns.map(c => esc(row[c])).join(' | ')} |`)
    return [header, sep, ...body].join('\n')
  }

  if (format === 'sql') {
    const tabular = extractRowsAndColumns(ctx)
    if (!tabular || !tabular.columns.length)
      return '-- No tabular rows available to generate SQL INSERT statements.'
    const cols = tabular.columns.map(quoteIdent).join(', ')
    const table = quoteIdent(tabular.tableName)
    return tabular.rows
      .map(row => `INSERT INTO ${table} (${cols}) VALUES (${tabular.columns.map(c => sqlLiteral(row[c])).join(', ')});`)
      .join('\n')
  }

  // 'report' — full Markdown Run Report (code + stdout + result/error + SQL summary)
  const sections: string[] = ['# TinkerBelle Run Report']
  const meta: string[] = []
  if (ctx.duration)
    meta.push(`Duration: ${ctx.duration}`)
  if (ctx.sandboxed)
    meta.push('Mode: Sandbox (rolled back)')
  if (ctx.readOnly)
    meta.push('Guard: Read-only')
  if (meta.length)
    sections.push(meta.join(' · '))
  if (ctx.code)
    sections.push(`## Code\n${markdownFence(ctx.code, 'ts')}`)
  if (ctx.output)
    sections.push(`## Stdout\n${markdownFence(ctx.output)}`)
  if (ctx.failure)
    sections.push(`## Error\n${markdownFence(ctx.failure)}`)
  else if (ctx.resultText)
    sections.push(`## Result\n${markdownFence(ctx.resultText)}`)
  if (ctx.queries && ctx.queries.length) {
    const analysis = analyzeQueries(ctx.queries)
    const header = `## SQL Summary (${analysis.totalCount} queries · ${analysis.totalDurationMs} ms${analysis.nPlusOneGroups ? ` · ${analysis.nPlusOneGroups} N+1 warning${analysis.nPlusOneGroups === 1 ? '' : 's'}` : ''})`
    const list = analysis.queries.map((q, idx) => {
      const badges = [
        q.durationMs !== undefined ? `${q.durationMs}ms` : '',
        q.rowCount !== undefined ? `${q.rowCount} rows` : '',
        q.isNPlusOne ? `N+1 (${q.duplicateCount}x)` : q.isDuplicate ? `dup (${q.duplicateCount}x)` : '',
        q.error ? `ERROR: ${q.error}` : '',
      ].filter(Boolean).join(', ')
      return `${idx + 1}. ${markdownInlineCode(q.sql)}${badges ? ` (${badges})` : ''}`
    })
    sections.push(`${header}\n${list.join('\n')}`)
  }
  return sections.join('\n\n')
}

const TEMPLATE_VAR_RE = /\{\{\s*([A-Za-z_][\w.-]*)(?:\s*=\s*([^}]*))?\s*\}\}/g

export interface TemplateVarSpec {
  name: string
  defaultValue?: string
}

/** Extract unique `{{var}}` and `{{var=default}}` parameter specs from a snippet in appearance order. */
export function extractTemplateVarSpecs(code: string): TemplateVarSpec[] {
  const specs: TemplateVarSpec[] = []
  const byName = new Map<string, TemplateVarSpec>()
  for (const match of code.matchAll(TEMPLATE_VAR_RE)) {
    const name = match[1]!
    const defaultValue = match[2] !== undefined ? match[2].trim() : undefined
    const existing = byName.get(name)
    if (!existing) {
      const spec: TemplateVarSpec = defaultValue !== undefined ? { name, defaultValue } : { name }
      byName.set(name, spec)
      specs.push(spec)
    }
    else if (existing.defaultValue === undefined && defaultValue !== undefined) {
      existing.defaultValue = defaultValue
    }
  }
  return specs
}

/** Extract unique `{{var}}` parameter names from a snippet in appearance order. */
export function extractTemplateVars(code: string): string[] {
  return extractTemplateVarSpecs(code).map(s => s.name)
}

/** Substitute `{{var}}` and `{{var=default}}` placeholders in a snippet with user-supplied values. */
export function substituteTemplateVars(code: string, values: Record<string, string>): string {
  return code.replace(TEMPLATE_VAR_RE, (full, name: string, fallback?: string) => {
    if (Object.prototype.hasOwnProperty.call(values, name) && values[name] !== '')
      return values[name]!
    if (fallback !== undefined)
      return fallback.trim()
    if (Object.prototype.hasOwnProperty.call(values, name))
      return values[name]!
    return full
  })
}
