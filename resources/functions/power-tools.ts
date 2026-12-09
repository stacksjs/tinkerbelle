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

/** Normalize SQL literals and IN-lists so repeated queries with different IDs group together as duplicates / N+1. */
export function normalizeSqlFingerprint(sql: string): string {
  return String(sql || '')
    .replace(/\s+/g, ' ')
    .replace(/'(?:''|[^'])*'/g, '?')
    .replace(/\b0x[0-9a-f]+\b/gi, '?')
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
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

/** Compute an LCS line diff between two multi-line text snapshots (for pinning and comparing eval runs). */
export function computeLineDiff(baselineText: string, currentText: string): DiffResult {
  const a = baselineText ? baselineText.split('\n') : []
  const b = currentText ? currentText.split('\n') : []
  const m = a.length
  const n = b.length

  // Guard quadratic DP for very large outputs by falling back to prefix/suffix line comparison.
  if (m * n > 250_000) {
    const lines: DiffLine[] = []
    const max = Math.max(m, n)
    let added = 0
    let removed = 0
    let unchanged = 0
    for (let i = 0; i < max; i++) {
      if (i < m && i < n && a[i] === b[i]) {
        lines.push({ kind: 'same', text: a[i]!, oldLine: i + 1, newLine: i + 1 })
        unchanged++
      }
      else {
        if (i < m) {
          lines.push({ kind: 'del', text: a[i]!, oldLine: i + 1 })
          removed++
        }
        if (i < n) {
          lines.push({ kind: 'add', text: b[i]!, newLine: i + 1 })
          added++
        }
      }
    }
    const unified = lines.map(l => `${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '} ${l.text}`).join('\n')
    return { lines, added, removed, unchanged, unified }
  }

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j])
        dp[i]![j] = dp[i + 1]![j + 1]! + 1
      else
        dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }

  const lines: DiffLine[] = []
  let i = 0
  let j = 0
  let added = 0
  let removed = 0
  let unchanged = 0
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push({ kind: 'same', text: a[i]!, oldLine: i + 1, newLine: j + 1 })
      unchanged++
      i++
      j++
    }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      lines.push({ kind: 'del', text: a[i]!, oldLine: i + 1 })
      removed++
      i++
    }
    else {
      lines.push({ kind: 'add', text: b[j]!, newLine: j + 1 })
      added++
      j++
    }
  }
  while (i < m) {
    lines.push({ kind: 'del', text: a[i]!, oldLine: i + 1 })
    removed++
    i++
  }
  while (j < n) {
    lines.push({ kind: 'add', text: b[j]!, newLine: j + 1 })
    added++
    j++
  }

  const unified = lines.map(l => `${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '} ${l.text}`).join('\n')
  return { lines, added, removed, unchanged, unified }
}

/** Convert a serialized TinkerValue into plain JSON-serializable JavaScript values. */
export function tinkerValueToPlain(value: any): unknown {
  if (!value || typeof value !== 'object')
    return value
  switch (value.t) {
    case 'undefined': return null
    case 'null': return null
    case 'boolean':
    case 'number':
    case 'string':
    case 'date':
    case 'regexp':
    case 'url':
      return value.v
    case 'bigint':
      return String(value.v)
    case 'array':
    case 'set':
      return (value.items || []).map(tinkerValueToPlain)
    case 'object': {
      const out: Record<string, unknown> = {}
      for (const [k, v] of value.entries || [])
        out[String(k)] = tinkerValueToPlain(v)
      return out
    }
    case 'model': {
      const out: Record<string, unknown> = {}
      for (const [k, v] of value.attributes || [])
        out[String(k)] = tinkerValueToPlain(v)
      for (const [k, v] of value.loaded || [])
        out[String(k)] = tinkerValueToPlain(v)
      return out
    }
    case 'map': {
      const out: Record<string, unknown> = {}
      for (const [k, v] of value.entries || [])
        out[String(tinkerValueToPlain(k))] = tinkerValueToPlain(v)
      return out
    }
    default:
      return renderTinkerValue(value)
  }
}

function sqlLiteral(val: unknown): string {
  if (val === null || val === undefined)
    return 'NULL'
  if (typeof val === 'number')
    return Number.isFinite(val) ? String(val) : 'NULL'
  if (typeof val === 'boolean')
    return val ? 'TRUE' : 'FALSE'
  if (typeof val === 'object')
    return `'${JSON.stringify(val).replaceAll('\'', '\'\'')}'`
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

function extractRowsAndColumns(ctx: ExportContext): { columns: string[], rows: Record<string, unknown>[], tableName: string } | null {
  if (Array.isArray(ctx.rows) && ctx.rows.length > 0) {
    const columns = Array.isArray(ctx.columns) && ctx.columns.length > 0
      ? ctx.columns
      : [...new Set(ctx.rows.flatMap(r => Object.keys(r || {})))]
    return { columns, rows: ctx.rows, tableName: ctx.tableName || 'records' }
  }
  if (ctx.value) {
    const plainVal = tinkerValueToPlain(ctx.value)
    if (Array.isArray(plainVal) && plainVal.length > 0 && plainVal.every(item => item && typeof item === 'object' && !Array.isArray(item))) {
      const rows = plainVal as Record<string, unknown>[]
      const columns = [...new Set(rows.flatMap(r => Object.keys(r)))]
      let inferred = ctx.tableName || 'records'
      if (!ctx.tableName && ctx.value.t === 'array' && ctx.value.items?.[0]?.t === 'model' && ctx.value.items[0].model)
        inferred = `${String(ctx.value.items[0].model).toLowerCase()}s`
      if (columns.length > 0)
        return { columns, rows, tableName: inferred }
    }
    const grid = gridOf(ctx.value)
    if (grid && grid.rows.length > 0) {
      const columns = grid.columns.map(c => c.key)
      let inferred = ctx.tableName || 'records'
      if (!ctx.tableName && ctx.value.t === 'array' && ctx.value.items?.[0]?.t === 'model' && ctx.value.items[0].model)
        inferred = `${String(ctx.value.items[0].model).toLowerCase()}s`
      else if (!ctx.tableName && ctx.value.t === 'model' && ctx.value.model)
        inferred = `${String(ctx.value.model).toLowerCase()}s`
      return { columns, rows: grid.rows as Record<string, unknown>[], tableName: inferred }
    }
    if (plainVal && typeof plainVal === 'object' && !Array.isArray(plainVal)) {
      const rec = plainVal as Record<string, unknown>
      return { columns: Object.keys(rec), rows: [rec], tableName: ctx.tableName || 'records' }
    }
  }
  return null
}

/** Universal Export: JSON, Markdown Table, SQL INSERT statements, or complete Run Report. */
export function exportResultAs(format: 'json' | 'markdown' | 'sql' | 'report', ctx: ExportContext): string {
  if (format === 'json') {
    if (ctx.rows)
      return JSON.stringify(ctx.rows, null, 2)
    if (ctx.value)
      return JSON.stringify(tinkerValueToPlain(ctx.value), null, 2)
    return JSON.stringify({ result: ctx.resultText || '', output: ctx.output || '', error: ctx.failure || null }, null, 2)
  }

  if (format === 'markdown') {
    const tabular = extractRowsAndColumns(ctx)
    if (!tabular || !tabular.columns.length)
      return ctx.resultText || ''
    const esc = (v: unknown): string => String(v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : v).replaceAll('|', '\\|').replace(/\r?\n/g, ' ')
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
      return `${idx + 1}. \`${q.sql}\`${badges ? ` (${badges})` : ''}`
    })
    sections.push(`${header}\n${list.join('\n')}`)
  }
  return sections.join('\n\n')
}

const TEMPLATE_VAR_RE = /\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g

/** Extract unique `{{var}}` parameter names from a snippet in appearance order. */
export function extractTemplateVars(code: string): string[] {
  const vars: string[] = []
  const seen = new Set<string>()
  for (const match of code.matchAll(TEMPLATE_VAR_RE)) {
    const name = match[1]!
    if (!seen.has(name)) {
      seen.add(name)
      vars.push(name)
    }
  }
  return vars
}

/** Substitute `{{var}}` placeholders in a snippet with user-supplied values. */
export function substituteTemplateVars(code: string, values: Record<string, string>): string {
  return code.replace(TEMPLATE_VAR_RE, (full, name: string) => {
    return Object.prototype.hasOwnProperty.call(values, name) ? values[name]! : full
  })
}
