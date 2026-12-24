import type { TinkerFrame, TinkerModelSummary, TinkerSessionInfo } from '@stacksjs/tinker'

/**
 * Wire protocol types and helpers matching `@stacksjs/tinker` (protocol v2+).
 *
 * Defined locally so TinkerBelle compiles cleanly against both `@stacksjs/tinker`
 * 0.75.789 (pre-extended ops) and 0.75.792+ (native extended ops) and degrades
 * gracefully when speaking to older targets.
 */

export interface TinkerPanelSection {
  title?: string
  rows: Array<[string, string]>
}

export interface TinkerPanel {
  title: string
  sections: TinkerPanelSection[]
}

export interface TinkerDriver {
  name?: string
  boot?: () => Promise<void> | void
  globals?: () => Promise<Record<string, unknown> | null | undefined> | Record<string, unknown> | null | undefined
  panels?: () => Promise<TinkerPanel[] | null | undefined> | TinkerPanel[] | null | undefined
}

export interface TinkerDriverInfo {
  name: string
  hasPanels: boolean
  path: string
}

export interface TinkerRouteInfo {
  method: string
  path: string
  name?: string
  middleware?: string[]
}

export type TinkerRouteSummary = TinkerRouteInfo

export interface TinkerTableColumn {
  name: string
  type: string
  nullable?: boolean
  primaryKey?: boolean
  defaultValue?: unknown
}

export interface TinkerTableSchema {
  name: string
  columns: TinkerTableColumn[]
  rowCount?: number
}

export type TinkerTableSummary = TinkerTableSchema

export type TinkerCompletionKind = 'global' | 'model' | 'method' | 'property' | 'variable' | 'keyword'

export interface TinkerCompletionItem {
  label: string
  kind: TinkerCompletionKind
  detail?: string
}

export interface TinkerSqlOptions {
  sandbox?: boolean
  readOnly?: boolean
}

export interface TinkerSqlResult {
  rows: Record<string, unknown>[]
  columns: string[]
  durationMs: number
  truncated?: boolean
  totalRows?: number
  sandboxed?: boolean
  rolledBack?: boolean
  readOnly?: boolean
}

export interface TinkerExplainResult {
  dialect: 'sqlite' | 'postgres' | 'mysql' | 'unknown'
  query: string
  plan: Record<string, unknown>[]
  durationMs: number
}

export interface TinkerFailedJob {
  id: string | number
  queue?: string
  name?: string
  payload?: unknown
  error?: string
  failedAt?: string
}

export interface TinkerQueueStatus {
  driver: string
  pending: number
  processing?: number
  delayed?: number
  failed: number
  deadLetter?: number
  queues: Array<{ name: string, pending: number, failed?: number }>
  recentFailed: TinkerFailedJob[]
}

export interface TinkerCacheEntry {
  key: string
  value?: unknown
  ttl?: number | null
  redacted?: boolean
}

export interface TinkerCacheOptions {
  key?: string
  prefix?: string
  limit?: number
}

export interface TinkerCacheInspection {
  driver: string
  key?: string
  prefix?: string
  found?: boolean
  entries: TinkerCacheEntry[]
  truncated?: boolean
}

export interface TinkerFeatureFlag {
  name: string
  enabled: boolean
  source: 'override' | 'config' | 'env' | 'runtime' | 'database'
  value?: unknown
  description?: string
}

export type TinkerExtendedFrame =
  | TinkerFrame
  | { type: 'cancelled', id: string, aborted?: boolean }

export type TinkerExtendedRequest =
  | { op: 'eval', id?: string, code: string, settle?: boolean, sandbox?: boolean, readOnly?: boolean }
  | { op: 'ping', id?: string }
  | { op: 'models', id?: string }
  | { op: 'driver', id?: string, reload?: boolean }
  | { op: 'panels', id?: string }
  | { op: 'routes', id?: string }
  | { op: 'schema', id?: string, table?: string }
  | { op: 'config', id?: string, section?: string }
  | { op: 'complete', id?: string, code: string, cursor?: number }
  | { op: 'reset', id?: string }
  | { op: 'sql', id?: string, query: string, params?: unknown[], sandbox?: boolean, readOnly?: boolean }
  | { op: 'explain', id?: string, query: string, params?: unknown[] }
  | { op: 'queue', id?: string, limit?: number }
  | { op: 'cache', id?: string, key?: string, prefix?: string, limit?: number }
  | { op: 'features', id?: string }
  | { op: 'cancel', id?: string }
  | { op: 'exit', force?: boolean }

export type TinkerExtendedWireFrame =
  | TinkerExtendedFrame
  | { type: 'ready', session: TinkerSessionInfo, protocol: number }
  | { type: 'pong', id?: string }
  | { type: 'models', id?: string, models: TinkerModelSummary[] }
  | { type: 'driver', id?: string, driver: TinkerDriverInfo | null }
  | { type: 'panels', id?: string, panels: TinkerPanel[] }
  | { type: 'routes', id?: string, routes: TinkerRouteInfo[] }
  | { type: 'schema', id?: string, tables: TinkerTableSchema[] }
  | { type: 'config', id?: string, config: unknown }
  | { type: 'completions', id?: string, items: TinkerCompletionItem[] }
  | { type: 'reset', id?: string, ok: true }
  | { type: 'sql', id?: string, rows: Record<string, unknown>[], columns: string[], durationMs: number, truncated?: boolean, totalRows?: number, sandboxed?: boolean, rolledBack?: boolean, readOnly?: boolean }
  | ({ type: 'explain', id?: string } & TinkerExplainResult)
  | { type: 'queue', id?: string, status: TinkerQueueStatus }
  | { type: 'cache', id?: string, result: TinkerCacheInspection }
  | { type: 'features', id?: string, features: TinkerFeatureFlag[] }
  | { type: 'cancelled', id?: string, aborted?: boolean }
  | { type: 'protocol-error', id?: string, message: string }

export const CONFIG_REDACTED = '[REDACTED]'

/** Shared word-bounded pattern for production environment/connection detection (including prod1/prod01/prd/live01). */
export const PRODUCTION_PATTERN = /(?:^|[\W_])(prod|prd|production|live)(?:\d+)?(?:$|[\W_])/i

const NON_SECRET_KEY_NAMES = new Set([
  'primarykey',
  'foreignkey',
  'publickey',
  'sortkey',
  'partitionkey',
  'cachekey',
  'routekey',
  'keyprefix',
  'hotkey',
])

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

export function isSecretKey(key: string): boolean {
  const lower = key.toLowerCase()
  if (NON_SECRET_KEY_NAMES.has(lower.replace(/[_-]/g, '')))
    return false
  if (lower === 'key' || lower === 'auth' || lower === 'secret' || lower === 'password' || lower === 'passwd' || lower === 'pwd' || lower === 'token' || lower === 'dsn' || lower === 'cookie' || lower === 'cookies' || lower === 'authorization' || lower === 'salt' || lower === 'otp' || lower === 'totp' || lower === 'mfa' || lower === 'pem' || lower === 'keystore')
    return true
  return /(?:secret|password|passwd|pwd|token|apikey|api_key|access_key|accesskey|private_key|privatekey|private|credential|signing_key|signingkey|encryption_key|encryptionkey|dsn|connection_string|connectionstring|bearer|jwt|cert|webhook_secret|passphrase|session_id|sessionid|authorization|cookie|keystore|totp|mfa)/i.test(key)
    || /(?:^|[_-])key$/i.test(key)
    || /[a-z]Key$/.test(key)
}

export function redactUrlCredentials(value: string): string {
  return value
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]*:)([^@\s/]+)(@)/gi, `$1${CONFIG_REDACTED}$3`)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${CONFIG_REDACTED}`)
    .replace(/(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, `$1${CONFIG_REDACTED}`)
    .replace(/([?&](?:token|api_?key|access_?token|refresh_?token|client_?secret|password|passwd|secret|auth|key|sig|signature|x-amz-security-token|x-amz-credential|x-amz-signature)=)([^&\s#]+)/gi, `$1${CONFIG_REDACTED}`)
    .replace(/\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/g, CONFIG_REDACTED)
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, CONFIG_REDACTED)
}

export function redactConfigValue(value: unknown, seen: WeakSet<object> = new WeakSet<object>(), depth = 0): unknown {
  if (depth > 16)
    return '[MaxDepth]'
  if (value === null || value === undefined)
    return value
  if (typeof value === 'string')
    return redactUrlCredentials(value)
  if (typeof value === 'number' || typeof value === 'boolean')
    return value
  if (typeof value === 'bigint')
    return value.toString()
  if (typeof value === 'function')
    return `[Function: ${value.name || 'anonymous'}]`
  if (typeof value !== 'object')
    return String(value)

  if (seen.has(value))
    return '[Circular]'
  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (value instanceof RegExp)
    return value.toString()
  if (value instanceof URL)
    return redactUrlCredentials(value.toString())
  if (ArrayBuffer.isView(value))
    return `[Bytes(${value.byteLength})]`
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactUrlCredentials(value.message),
    }
  }

  seen.add(value)
  try {
    if (Array.isArray(value))
      return value.map(item => redactConfigValue(item, seen, depth + 1))
    if (value instanceof Set)
      return [...value].map(item => redactConfigValue(item, seen, depth + 1))
    if (value instanceof Map) {
      const mapped: Record<string, unknown> = {}
      for (const [k, v] of value.entries()) {
        const key = String(k)
        if (FORBIDDEN_PATH_KEYS.has(key))
          continue
        mapped[key] = isSecretKey(key) ? CONFIG_REDACTED : redactConfigValue(v, seen, depth + 1)
      }
      return mapped
    }

    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (FORBIDDEN_PATH_KEYS.has(key))
        continue
      if (isSecretKey(key)) {
        out[key] = CONFIG_REDACTED
        continue
      }
      let child: unknown
      try {
        child = (value as Record<string, unknown>)[key]
      }
      catch {
        continue
      }
      out[key] = redactConfigValue(child, seen, depth + 1)
    }
    return out
  }
  finally {
    seen.delete(value)
  }
}

export function lookupConfigPath(root: Record<string, unknown>, section: string): { found: boolean, value: unknown, segments: string[] } {
  const segments = section.trim().replace(/^config\./, '').split('.').filter(Boolean)
  let current: unknown = root
  for (const segment of segments) {
    if (FORBIDDEN_PATH_KEYS.has(segment))
      return { found: false, value: undefined, segments }
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, segment))
      return { found: false, value: undefined, segments }
    current = (current as Record<string, unknown>)[segment]
  }
  return { found: true, value: current, segments }
}

const READ_ONLY_LEADING_VERBS = new Set([
  'SELECT',
  'WITH',
  'EXPLAIN',
  'SHOW',
  'DESCRIBE',
  'DESC',
  'VALUES',
  'TABLE',
  'PRAGMA',
])

const SQL_WRITE_VERBS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'MERGE',
  'UPSERT',
  'DROP',
  'ALTER',
  'CREATE',
  'TRUNCATE',
  'GRANT',
  'REVOKE',
  'ATTACH',
  'DETACH',
  'VACUUM',
  'REINDEX',
  'COPY',
  'CALL',
  'EXEC',
  'EXECUTE',
  'LOCK',
  'UNLOCK',
  'COMMIT',
  'ROLLBACK',
  'BEGIN',
  'SAVEPOINT',
  'RELEASE',
])

const READ_ONLY_PRAGMAS = new Set([
  'TABLE_INFO',
  'TABLE_XINFO',
  'TABLE_LIST',
  'INDEX_LIST',
  'INDEX_INFO',
  'INDEX_XINFO',
  'FOREIGN_KEY_LIST',
  'DATABASE_LIST',
  'COMPILE_OPTIONS',
  'COLLATION_LIST',
  'FUNCTION_LIST',
  'MODULE_LIST',
  'PRAGMA_LIST',
  'INTEGRITY_CHECK',
  'QUICK_CHECK',
  'FOREIGN_KEY_CHECK',
  'QUERY_ONLY',
])

const PRAGMAS_ALLOWING_TARGET_ARG = new Set([
  'TABLE_INFO',
  'TABLE_XINFO',
  'INDEX_LIST',
  'INDEX_INFO',
  'INDEX_XINFO',
  'FOREIGN_KEY_LIST',
  'FOREIGN_KEY_CHECK',
])

const MUTATING_SQL_FUNCTIONS = new Set([
  'SET_CONFIG',
  'PG_TERMINATE_BACKEND',
  'PG_CANCEL_BACKEND',
  'PG_RELOAD_CONF',
  'PG_ROTATE_LOGFILE',
  'PG_STAT_RESET',
  'PG_STAT_RESET_SHARED',
  'PG_STAT_RESET_SINGLE_TABLE_COUNTERS',
  'PG_STAT_RESET_SINGLE_FUNCTION_COUNTERS',
  'PG_SWITCH_WAL',
  'PG_CREATE_RESTORE_POINT',
  'PG_CREATE_PHYSICAL_REPLICATION_SLOT',
  'PG_CREATE_LOGICAL_REPLICATION_SLOT',
  'PG_COPY_LOGICAL_REPLICATION_SLOT',
  'PG_DROP_REPLICATION_SLOT',
  'PG_ADVISORY_LOCK',
  'PG_ADVISORY_UNLOCK',
  'PG_ADVISORY_XACT_LOCK',
  'PG_ADVISORY_UNLOCK_ALL',
  'PG_FILE_WRITE',
  'PG_FILE_UNLINK',
  'PG_FILE_RENAME',
  'PG_READ_FILE',
  'PG_READ_BINARY_FILE',
  'PG_LS_DIR',
  'PG_STAT_FILE',
  'LO_IMPORT',
  'LO_EXPORT',
  'LO_UNLINK',
  'LO_CREATE',
  'LO_FROM_BYTEA',
  'LO_PUT',
  'LO_TRUNCATE',
  'LO_TRUNCATE64',
  'NEXTVAL',
  'SETVAL',
  'LOAD_EXTENSION',
  'FTS3_TOKENIZER',
  'WRITEFILE',
  'EDIT',
  'SLEEP',
  'BENCHMARK',
  'GET_LOCK',
  'RELEASE_LOCK',
  'RELEASE_ALL_LOCKS',
])

interface SqlLexMode {
  hashComment: boolean
  backslashEscape: boolean
  nestedBlockComments: boolean
  dollarQuoting: boolean
}

interface SqlLexResult {
  tokens: string[]
  hasMultipleStatements: boolean
  hasAssignment: boolean
  hasExecutableComment: boolean
  unterminated: boolean
}

function tokenizeSqlForGuard(sql: string, mode: SqlLexMode): SqlLexResult {
  const tokens: string[] = []
  let hasMultipleStatements = false
  let hasAssignment = false
  let hasExecutableComment = false
  let unterminated = false
  let seenSemicolon = false
  let i = 0
  const len = sql.length

  while (i < len) {
    const ch = sql[i]!
    const next = sql[i + 1]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if ((ch === '-' && next === '-') || (mode.hashComment && ch === '#')) {
      i += ch === '#' ? 1 : 2
      while (i < len && sql[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      if (sql[i + 2] === '!')
        hasExecutableComment = true
      i += 2
      let depth = 1
      while (i < len && depth > 0) {
        if (mode.nestedBlockComments && sql[i] === '/' && sql[i + 1] === '*') {
          if (sql[i + 2] === '!')
            hasExecutableComment = true
          depth++
          i += 2
          continue
        }
        if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--
          i += 2
          continue
        }
        i++
      }
      if (depth > 0) {
        unterminated = true
        break
      }
      continue
    }
    if (ch === ';') {
      seenSemicolon = true
      i++
      continue
    }
    if (seenSemicolon)
      hasMultipleStatements = true
    if (mode.dollarQuoting && ch === '$') {
      const dollarMatch = /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(i))
      if (dollarMatch) {
        const tag = dollarMatch[0]!
        const endIdx = sql.indexOf(tag, i + tag.length)
        if (endIdx === -1) {
          unterminated = true
          break
        }
        i = endIdx + tag.length
        tokens.push('__STR__')
        continue
      }
    }
    if (ch === '\'') {
      i++
      let closed = false
      while (i < len) {
        if (mode.backslashEscape && sql[i] === '\\' && i + 1 < len) {
          i += 2
          continue
        }
        if (sql[i] === '\'' && sql[i + 1] === '\'') {
          i += 2
          continue
        }
        if (sql[i] === '\'') {
          i++
          closed = true
          break
        }
        i++
      }
      if (!closed) {
        unterminated = true
        break
      }
      tokens.push('__STR__')
      continue
    }
    if (ch === '"' || ch === '`') {
      const quote = ch
      const useBackslash = mode.backslashEscape && quote === '"'
      i++
      let closed = false
      let identText = ''
      while (i < len) {
        if (useBackslash && sql[i] === '\\' && i + 1 < len) {
          identText += sql[i + 1]!
          i += 2
          continue
        }
        if (sql[i] === quote && sql[i + 1] === quote) {
          identText += quote
          i += 2
          continue
        }
        if (sql[i] === quote) {
          i++
          closed = true
          break
        }
        identText += sql[i]!
        i++
      }
      if (!closed) {
        unterminated = true
        break
      }
      tokens.push(useBackslash ? '__STR__' : `__IDENT__:${identText.toUpperCase()}`)
      continue
    }
    if (ch === '=') {
      hasAssignment = true
      tokens.push('=')
      i++
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i
      while (i < len && /[\w$]/.test(sql[i]!)) i++
      tokens.push(sql.slice(start, i).toUpperCase())
      continue
    }
    tokens.push(ch)
    i++
  }
  return { tokens, hasMultipleStatements, hasAssignment, hasExecutableComment, unterminated }
}

const STATEMENT_CONTINUATION_KEYWORDS = new Set([
  'INTO',
  'TABLE',
  'SET',
  'DATABASE',
  'SCHEMA',
  'INDEX',
  'VIEW',
  'TRIGGER',
  'USER',
  'ROLE',
  'FUNCTION',
  'PROCEDURE',
  'SEQUENCE',
  'EXTENSION',
  'TRANSACTION',
  'WORK',
  'SAVEPOINT',
  'ALL',
  'OR',
  'IF',
  'TEMP',
  'TEMPORARY',
  'UNIQUE',
])

function isBenignWriteVerbToken(tokens: string[], index: number, firstIdx: number): boolean {
  if (index <= firstIdx)
    return false
  const tok = tokens[index]!
  const prev = tokens[index - 1]
  const next = tokens[index + 1]
  // `REPLACE(str, from, to)` is a standard read-only string function when called in an expression.
  if (tok === 'REPLACE' && next === '(' && prev !== 'OR' && prev !== '(')
    return true
  // Column or alias name after `.` or `AS` (e.g. `u.update AS release FROM users`) as long as it is not introducing a statement.
  if ((prev === '.' || prev === 'AS') && next !== '(' && !(tok === 'DELETE' && next === 'FROM') && (!next || !STATEMENT_CONTINUATION_KEYWORDS.has(next)))
    return true
  return false
}

function validateReadOnlyTokens(lexed: SqlLexResult): void {
  const { tokens, hasMultipleStatements, hasAssignment, hasExecutableComment, unterminated } = lexed
  if (unterminated)
    throw new Error('Read-only mode rejects SQL queries with unterminated strings, comments, or dollar-quoted literals.')
  if (hasExecutableComment)
    throw new Error('Read-only mode rejects executable SQL comments (/*! ... */).')
  if (!tokens.length)
    throw new Error('Read-only mode requires a non-empty SQL query.')
  if (hasMultipleStatements)
    throw new Error('Read-only mode rejects multi-statement SQL queries.')
  let firstIdx = 0
  while (firstIdx < tokens.length && tokens[firstIdx] === '(') firstIdx++
  const leading = tokens[firstIdx]
  if (!leading || !READ_ONLY_LEADING_VERBS.has(leading))
    throw new Error(`Read-only mode rejects non-read SQL statement: ${leading ?? 'UNKNOWN'}`)
  if (leading === 'PRAGMA') {
    let nameIdx = firstIdx + 1
    if (tokens[nameIdx + 1] === '.')
      nameIdx += 2
    const pragmaName = tokens[nameIdx]
    const hasParenArg = tokens[nameIdx + 1] === '('
    if (!pragmaName || !READ_ONLY_PRAGMAS.has(pragmaName))
      throw new Error(`Read-only mode rejects mutating or non-introspection PRAGMA: ${pragmaName ?? ''}`.trim())
    if (hasAssignment || (hasParenArg && !PRAGMAS_ALLOWING_TARGET_ARG.has(pragmaName)))
      throw new Error(`Read-only mode rejects mutating PRAGMA statement: ${pragmaName}`)
    return
  }
  for (let i = firstIdx; i < tokens.length; i++) {
    const tok = tokens[i]!
    const identName = tok.startsWith('__IDENT__:') ? tok.slice('__IDENT__:'.length) : tok
    if (SQL_WRITE_VERBS.has(tok) && !isBenignWriteVerbToken(tokens, i, firstIdx))
      throw new Error(`Read-only mode rejects mutating SQL verb: ${tok}`)
    if (MUTATING_SQL_FUNCTIONS.has(identName) && tokens[i + 1] === '(')
      throw new Error(`Read-only mode rejects mutating SQL function: ${identName}()`)
    if (leading === 'EXPLAIN' && tok === 'ANALYZE')
      throw new Error('Read-only mode rejects EXPLAIN ANALYZE because it executes the statement.')
    if (tok === 'INTO' && i > firstIdx && tokens[i - 1] !== 'INSERT')
      throw new Error('Read-only mode rejects SELECT ... INTO statements.')
    if (tok === 'FOR' && (tokens[i + 1] === 'UPDATE' || tokens[i + 1] === 'SHARE' || tokens[i + 1] === 'NO' || tokens[i + 1] === 'KEY'))
      throw new Error(`Read-only mode rejects locking SELECT ... FOR ${tokens[i + 1]} statements.`)
    if (tok === 'LOCK' && tokens[i + 1] === 'IN' && tokens[i + 2] === 'SHARE')
      throw new Error('Read-only mode rejects locking LOCK IN SHARE MODE statements.')
  }
}

const SQL_LEX_MODES: ReadonlyArray<SqlLexMode> = [
  // Standard / PostgreSQL (dollar-quoted strings + nested block comments)
  { hashComment: false, backslashEscape: false, nestedBlockComments: true, dollarQuoting: true },
  // SQLite / ANSI (flat block comments, dollar-quoted strings allowed)
  { hashComment: false, backslashEscape: false, nestedBlockComments: false, dollarQuoting: true },
  // PostgreSQL E'...' backslash strings
  { hashComment: false, backslashEscape: true, nestedBlockComments: true, dollarQuoting: true },
  // MySQL default (hash comments + backslash escapes)
  { hashComment: true, backslashEscape: true, nestedBlockComments: false, dollarQuoting: true },
]

export function assertReadOnlySql(query: string): void {
  // Always validate primary ANSI/Postgres lexing first; when dialect-sensitive syntax appears (`#`, `\`, `/*`, `$`),
  // validate across all dialect modes so dialect confusion cannot smuggle mutating SQL.
  validateReadOnlyTokens(tokenizeSqlForGuard(query, SQL_LEX_MODES[0]!))
  if (/[#\\$]/.test(query) || query.includes('/*')) {
    for (let i = 1; i < SQL_LEX_MODES.length; i++)
      validateReadOnlyTokens(tokenizeSqlForGuard(query, SQL_LEX_MODES[i]!))
  }
  // On SQLite/MySQL, `$tag$` is an identifier/parameter rather than a string delimiter (`SELECT $a$; DELETE FROM users -- $a$`).
  // Reject queries where disabling dollar-quoting exposes multiple statements, dangerous statement verbs, or mutating calls.
  if (query.includes('$')) {
    const noDollar = tokenizeSqlForGuard(query, { hashComment: false, backslashEscape: false, nestedBlockComments: false, dollarQuoting: false })
    const DOLLAR_DANGEROUS_STATEMENTS = new Set([
      'PRAGMA', 'SET', 'DO', 'PREPARE', 'COPY', 'CALL', 'EXEC', 'EXECUTE',
      'ATTACH', 'DETACH', 'GRANT', 'REVOKE', 'DROP', 'ALTER', 'CREATE', 'TRUNCATE',
    ])
    if (noDollar.hasMultipleStatements) {
      // Allow benign single-value dollar strings like `SELECT $$a;b$$ AS s`, while rejecting any statement verb or mutating call.
      for (let i = 0; i < noDollar.tokens.length; i++) {
        const tok = noDollar.tokens[i]!
        const identName = tok.startsWith('__IDENT__:') ? tok.slice('__IDENT__:'.length) : tok
        if (SQL_WRITE_VERBS.has(tok) && !isBenignWriteVerbToken(noDollar.tokens, i, 0))
          throw new Error(`Read-only mode rejects mutating SQL verb inside dollar-delimited text: ${tok}`)
        if (DOLLAR_DANGEROUS_STATEMENTS.has(tok))
          throw new Error(`Read-only mode rejects statement keyword inside dollar-delimited text: ${tok}`)
        if (MUTATING_SQL_FUNCTIONS.has(identName) && noDollar.tokens[i + 1] === '(')
          throw new Error(`Read-only mode rejects mutating SQL function inside dollar-delimited text: ${identName}()`)
      }
    }
    else {
      for (let i = 0; i < noDollar.tokens.length; i++) {
        const tok = noDollar.tokens[i]!
        const identName = tok.startsWith('__IDENT__:') ? tok.slice('__IDENT__:'.length) : tok
        if (MUTATING_SQL_FUNCTIONS.has(identName) && noDollar.tokens[i + 1] === '(')
          throw new Error(`Read-only mode rejects mutating SQL function inside dollar-delimited text: ${identName}()`)
      }
    }
  }
}

export function isSecretCacheKey(key: string): boolean {
  if (isSecretKey(key))
    return true
  const parts = key.split(/[:./\-_\s]+/).filter(Boolean)
  for (const part of parts) {
    if (isSecretKey(part))
      return true
    if (/^(?:session|sessions|cookie|cookies|otp|mfa|totp|oauth|refresh)$/i.test(part))
      return true
  }
  return false
}
