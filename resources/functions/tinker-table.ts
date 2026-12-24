/**
 * Table mode: a result that is a list of records, read as rows and columns.
 *
 * Works on the described value a session sends, so it is the same for models,
 * plain objects and query rows. A value that is not a list of records has no
 * table and the caller shows it as text.
 */

interface Described { t: string, [key: string]: unknown }

export interface ResultTable {
  columns: string[]
  /** One array per row, a display string per column. Empty string where a row has no such field. */
  rows: string[][]
  /** Rows the value holds beyond the ones listed, when the session cut the list. */
  more: number
}

const MAX_COLUMNS = 60

/** A cell as text: scalars as themselves, anything nested as a short summary. */
export function cellText(value: Described | undefined): string {
  if (!value || typeof value !== 'object')
    return ''
  switch (value.t) {
    case 'string':
    case 'number':
    case 'boolean':
    case 'bigint':
    case 'url':
    case 'regexp':
      return String(value.v)
    case 'null': return 'null'
    case 'undefined': return ''
    case 'date': return String(value.v ?? '')
    case 'array': return `[${value.length ?? 0} items]`
    case 'set': return `Set(${value.size ?? 0})`
    case 'map': return `Map(${value.size ?? 0})`
    case 'model': return `${value.model}${(value.key as Described | undefined) ? ` #${cellText(value.key as Described)}` : ''}`
    case 'object': return `{${Array.isArray(value.entries) ? value.entries.length : 0} fields}`
    case 'error': return `${value.name}: ${value.message}`
    default: return `[${value.t}]`
  }
}

function fieldsOf(item: Described | null | undefined): Array<[string, Described]> | undefined {
  if (!item || typeof item !== 'object')
    return undefined
  if (item.t === 'model' && Array.isArray(item.attributes)) {
    const attrs = item.attributes as Array<[string, Described]>
    const loaded = Array.isArray(item.loaded) ? (item.loaded as Array<[string, Described]>) : []
    return loaded.length ? [...attrs, ...loaded] : attrs
  }
  if (item.t === 'object' && Array.isArray(item.entries))
    return item.entries as Array<[string, Described]>
  return undefined
}

function extractRecords(value: Described | null | undefined): { columns: string[], maps: Map<string, Described>[], more: number } | null {
  if (!value || typeof value !== 'object' || (value.t !== 'array' && value.t !== 'set'))
    return null
  const items = Array.isArray(value.items) ? (value.items as Described[]) : []
  if (!items.length)
    return null

  const columns: string[] = []
  const seen = new Set<string>()
  const maps: Map<string, Described>[] = []
  for (const item of items) {
    const record = fieldsOf(item)
    if (!record)
      return null
    const map = new Map<string, Described>()
    for (const pair of record) {
      if (!Array.isArray(pair))
        continue
      const key = String(pair[0])
      map.set(key, pair[1] as Described)
      if (!seen.has(key) && columns.length < MAX_COLUMNS) {
        seen.add(key)
        columns.push(key)
      }
    }
    maps.push(map)
  }

  // Reject lists of empty objects (e.g. `[{}]`) that have zero columns to show.
  if (columns.length === 0)
    return null

  return { columns, maps, more: Number(value.more ?? 0) }
}

/** The table a described value makes, or null when it is not a list of records. */
export function tableOf(value: Described | null | undefined): ResultTable | null {
  const extracted = extractRecords(value)
  if (!extracted)
    return null
  const rows = extracted.maps.map(byKey => extracted.columns.map(column => cellText(byKey.get(column))))
  return { columns: extracted.columns, rows, more: extracted.more }
}

function csvField(text: string): string {
  // A leading =, +, - or @ makes a spreadsheet run the cell as a formula.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
}

export function tableToCsv(table: ResultTable): string {
  return [table.columns, ...table.rows].map(row => row.map(csvField).join(',')).join('\n')
}

export function tableToJson(table: ResultTable): string {
  return JSON.stringify(table.rows.map(row => Object.fromEntries(table.columns.map((column, index) => [column, row[index]]))), null, 2)
}

function isFiniteNumericCell(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed)
    return false
  return Number.isFinite(Number(trimmed))
}

/** Rows that contain the text in any cell, and sorted by one column when asked. */
export function viewRows(table: ResultTable, query: string, sort: { column: number, descending: boolean } | null): string[][] {
  const needle = query.trim().toLowerCase()
  let rows = needle ? table.rows.filter(row => row.some(cell => cell.toLowerCase().includes(needle))) : table.rows.slice()
  if (sort) {
    let sawNumber = false
    let allNumericOrEmpty = true
    for (const row of rows) {
      const cell = row[sort.column] ?? ''
      if (cell.trim() === '')
        continue
      if (isFiniteNumericCell(cell)) {
        sawNumber = true
      }
      else {
        allNumericOrEmpty = false
        break
      }
    }
    const numeric = sawNumber && allNumericOrEmpty
    rows = rows.sort((left, right) => {
      const a = left[sort.column] ?? ''
      const b = right[sort.column] ?? ''
      if (numeric) {
        const aEmpty = a.trim() === ''
        const bEmpty = b.trim() === ''
        if (aEmpty && bEmpty)
          return 0
        if (aEmpty)
          return 1
        if (bEmpty)
          return -1
        const order = Number(a) - Number(b)
        return sort.descending ? -order : order
      }
      const order = a.localeCompare(b)
      return sort.descending ? -order : order
    })
  }
  return rows
}

/** A cell as the grid wants it: a scalar as itself so the column sorts by type, anything nested as its summary. */
function cellValue(value: Described | undefined): unknown {
  if (!value || value.t === 'undefined')
    return undefined
  if (value.t === 'null')
    return null
  if (value.t === 'number') {
    if (value.v === '-0')
      return -0
    if (value.v === 'NaN')
      return Number.NaN
    if (value.v === 'Infinity')
      return Number.POSITIVE_INFINITY
    if (value.v === '-Infinity')
      return Number.NEGATIVE_INFINITY
    return typeof value.v === 'number' ? value.v : Number(value.v)
  }
  if (value.t === 'string' || value.t === 'boolean')
    return value.v
  return cellText(value)
}

export interface ResultGrid {
  columns: Array<{ key: string, label: string }>
  rows: Array<Record<string, unknown>>
  more: number
}

/** The same table, as records for a data grid (single-pass extraction). */
export function gridOf(value: Described | null | undefined): ResultGrid | null {
  const extracted = extractRecords(value)
  if (!extracted)
    return null
  const rows = extracted.maps.map((byKey) => {
    const rec: Record<string, unknown> = {}
    for (const column of extracted.columns) {
      Object.defineProperty(rec, column, {
        value: cellValue(byKey.get(column)),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return rec
  })
  return { columns: extracted.columns.map(column => ({ key: column, label: column })), rows, more: extracted.more }
}
