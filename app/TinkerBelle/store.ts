import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

/**
 * What TinkerBelle remembers on this machine: what was run, saved snippets, and
 * the projects opened. One SQLite file under the user's home.
 *
 * Kept behind this small class on purpose. The agent is not yet a booted
 * Stacks app, so these are not models; when it is, the tables move to models
 * and this file is the only one that changes.
 */

export interface HistoryEntry {
  id: number
  connection: string
  code: string
  ok: boolean
  durationMs: number | null
  createdAt: string
}

export interface Snippet {
  id: number
  title: string
  code: string
  /** The project a snippet belongs to, or null for one available everywhere. */
  connection: string | null
  tags?: string[]
  createdAt: string
  updatedAt: string
}

export interface RecentConnection {
  key: string
  kind: string
  label: string
  path: string | null
  /** Where a remote one runs. */
  where: string | null
  /** Last observed environment name (e.g. `production`, `staging`). */
  environment?: string | null
  /** Everything needed to open it again. Never a secret: keys stay in the SSH agent. */
  spec: unknown
  lastUsedAt: string
}

const HISTORY_LIMIT = 2000
const CONNECTIONS_LIMIT = 200
const MAX_CODE_CHARS = 200_000
const MAX_TITLE_CHARS = 200

export function canonicalProjectPath(root: string): string {
  let canonical = resolve(root)
  try {
    canonical = realpathSync.native ? realpathSync.native(canonical) : realpathSync(canonical)
  }
  catch {
    // Directory may not exist yet or be unreadable; fall back to lexical resolve.
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

export function defaultStorePath(): string {
  return join(homedir(), '.tinkerbelle', 'tinkerbelle.sqlite')
}

export class Store {
  private db: Database
  private closed = false

  constructor(private readonly filePath: string = defaultStorePath()) {
    if (filePath !== ':memory:') {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') {
        try {
          chmodSync(dirname(filePath), 0o700)
        }
        catch {
          // Ignore chmod errors on non-standard filesystems.
        }
      }
    }
    this.db = new Database(filePath)
    // Set busy_timeout BEFORE journal_mode = WAL so concurrent startups wait instead of immediately failing with SQLITE_BUSY.
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        connection TEXT NOT NULL,
        code TEXT NOT NULL,
        ok INTEGER NOT NULL,
        duration_ms REAL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS history_connection ON history (connection, id);
      CREATE INDEX IF NOT EXISTS history_connection_recent ON history (connection, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS history_recent ON history (created_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS snippets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        code TEXT NOT NULL,
        connection TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS snippets_connection_updated ON snippets (connection, updated_at DESC);
      CREATE TABLE IF NOT EXISTS connections (
        key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        path TEXT,
        last_used_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sql_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        connection TEXT NOT NULL,
        query TEXT NOT NULL,
        params TEXT,
        ok INTEGER NOT NULL,
        duration_ms REAL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sql_history_connection_recent ON sql_history (connection, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS sql_history_recent ON sql_history (created_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS chat_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        connection TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        code TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chat_history_connection ON chat_history (connection, id);
      CREATE TABLE IF NOT EXISTS mcp_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tool TEXT NOT NULL,
        connection TEXT,
        ok INTEGER NOT NULL,
        duration_ms REAL,
        summary TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mcp_audit_recent ON mcp_audit (created_at DESC, id DESC);
    `)
    this.migrate()
    this.hardenPermissions()
  }

  private hardenPermissions(): void {
    if (this.filePath === ':memory:' || process.platform === 'win32')
      return
    for (const candidate of [this.filePath, `${this.filePath}-wal`, `${this.filePath}-shm`]) {
      try {
        chmodSync(candidate, 0o600)
      }
      catch {
        // Sidecar may not exist yet.
      }
    }
  }

  private migrate(): void {
    const run = this.db.transaction(() => {
      const columns = (this.db.query('PRAGMA table_info(connections)').all() as Array<{ name: string }>).map(column => column.name)
      if (!columns.includes('spec'))
        this.db.exec('ALTER TABLE connections ADD COLUMN spec TEXT')
      if (!columns.includes('location'))
        this.db.exec('ALTER TABLE connections ADD COLUMN location TEXT')
      if (!columns.includes('environment'))
        this.db.exec('ALTER TABLE connections ADD COLUMN environment TEXT')
      const snippetCols = (this.db.query('PRAGMA table_info(snippets)').all() as Array<{ name: string }>).map(column => column.name)
      if (!snippetCols.includes('tags'))
        this.db.exec('ALTER TABLE snippets ADD COLUMN tags TEXT')
    })
    run.immediate()
  }

  private walHardened = false

  private ensureWalPermissions(): void {
    if (this.walHardened)
      return
    this.walHardened = true
    this.hardenPermissions()
  }

  /** Record a run. Running the same code again moves it to the top instead of repeating it. */
  recordRun(connection: string, code: string, ok: boolean, durationMs: number | null): void {
    if (this.closed)
      return
    const trimmed = code.trim()
    if (!trimmed)
      return
    const boundedCode = code.slice(0, MAX_CODE_CHARS)
    const now = new Date().toISOString()
    const tx = this.db.transaction(() => {
      const last = this.db.query('SELECT id, code FROM history WHERE connection = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(connection) as { id: number, code: string } | null
      if (last && last.code === boundedCode)
        this.db.query('UPDATE history SET ok = ?, duration_ms = ?, created_at = ? WHERE id = ?').run(ok ? 1 : 0, durationMs, now, last.id)
      else
        this.db.query('INSERT INTO history (connection, code, ok, duration_ms, created_at) VALUES (?, ?, ?, ?, ?)').run(connection, boundedCode, ok ? 1 : 0, durationMs, now)
      // Prune by recency `(created_at DESC, id DESC)` so recently re-run deduplicated entries are never dropped.
      this.db.query('DELETE FROM history WHERE id NOT IN (SELECT id FROM history ORDER BY created_at DESC, id DESC LIMIT ?)').run(HISTORY_LIMIT)
    })
    tx.immediate()
    this.ensureWalPermissions()
  }

  history(options: { connection?: string, search?: string, limit?: number } = {}): HistoryEntry[] {
    if (this.closed)
      return []
    const where: string[] = []
    const params: Array<string | number> = []
    if (options.connection) {
      where.push('connection = ?')
      params.push(options.connection)
    }
    if (options.search) {
      where.push('code LIKE ? ESCAPE \'\\\'')
      params.push(`%${options.search.replace(/[\\%_]/g, match => `\\${match}`)}%`)
    }
    params.push(Math.min(Math.max(options.limit ?? 100, 1), 500))
    const rows = this.db.query(`SELECT id, connection, code, ok, duration_ms, created_at FROM history ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...params) as Array<Record<string, unknown>>
    return rows.map(row => ({
      id: row.id as number,
      connection: row.connection as string,
      code: row.code as string,
      ok: row.ok === 1,
      durationMs: row.duration_ms as number | null,
      createdAt: row.created_at as string,
    }))
  }

  clearHistory(connection?: string): void {
    if (this.closed)
      return
    if (connection)
      this.db.query('DELETE FROM history WHERE connection = ?').run(connection)
    else
      this.db.exec('DELETE FROM history')
  }

  deleteHistoryEntry(id: number): boolean {
    if (this.closed)
      return false
    const res = this.db.query('DELETE FROM history WHERE id = ?').run(id)
    return res.changes > 0
  }

  saveSnippet(input: { id?: number, title: string, code: string, connection?: string | null, tags?: string[] }): Snippet | undefined {
    if (this.closed)
      return undefined
    const now = new Date().toISOString()
    const title = (input.title.trim() || 'Untitled').slice(0, MAX_TITLE_CHARS)
    const code = input.code.slice(0, MAX_CODE_CHARS)
    const normalizedTags = Array.isArray(input.tags)
      ? [...new Set(input.tags.map(t => String(t).trim()).filter(Boolean))].slice(0, 20)
      : undefined
    const tagsJson = normalizedTags !== undefined ? JSON.stringify(normalizedTags) : null
    const tx = this.db.transaction(() => {
      if (input.id !== undefined) {
        const existing = this.snippet(input.id)
        if (!existing)
          return undefined
        const nextTags = normalizedTags !== undefined ? tagsJson : (existing.tags?.length ? JSON.stringify(existing.tags) : null)
        const nextConnection = input.connection === undefined ? existing.connection : input.connection
        this.db.query('UPDATE snippets SET title = ?, code = ?, connection = ?, tags = ?, updated_at = ? WHERE id = ?').run(title, code, nextConnection, nextTags, now, input.id)
        return this.snippet(input.id)
      }
      const created = this.db.query('INSERT INTO snippets (title, code, connection, tags, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id').get(title, code, input.connection ?? null, tagsJson, now, now) as { id: number }
      return this.snippet(created.id)!
    })
    return tx.immediate()
  }

  private snippet(id: number): Snippet | undefined {
    const row = this.db.query('SELECT * FROM snippets WHERE id = ?').get(id) as Record<string, unknown> | null
    return row ? this.toSnippet(row) : undefined
  }

  private toSnippet(row: Record<string, unknown>): Snippet {
    let tags: string[] | undefined
    if (typeof row.tags === 'string' && row.tags) {
      try {
        const parsed = JSON.parse(row.tags)
        if (Array.isArray(parsed))
          tags = parsed.map(String).filter(Boolean)
      }
      catch {
        tags = undefined
      }
    }
    return {
      id: row.id as number,
      title: row.title as string,
      code: row.code as string,
      connection: (row.connection as string | null) ?? null,
      ...(tags && tags.length ? { tags } : {}),
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    }
  }

  /** Snippets for a project, with the ones available everywhere after them. */
  snippets(connection?: string, limit = 500): Snippet[] {
    if (this.closed)
      return []
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 1000)
    const rows = connection
      ? this.db.query('SELECT * FROM snippets WHERE connection = ? OR connection IS NULL ORDER BY connection IS NULL, updated_at DESC LIMIT ?').all(connection, safeLimit)
      : this.db.query('SELECT * FROM snippets ORDER BY updated_at DESC LIMIT ?').all(safeLimit)
    return (rows as Array<Record<string, unknown>>).map(row => this.toSnippet(row))
  }

  deleteSnippet(id: number): boolean {
    if (this.closed)
      return false
    const res = this.db.query('DELETE FROM snippets WHERE id = ?').run(id)
    return res.changes > 0
  }

  private toRecentConnection(row: Record<string, unknown>): RecentConnection {
    let spec: unknown = null
    try {
      spec = row.spec ? JSON.parse(row.spec as string) : null
    }
    catch {
      spec = null
    }
    return {
      key: row.key as string,
      kind: row.kind as string,
      label: row.label as string,
      path: (row.path as string | null) ?? null,
      where: (row.location as string | null) ?? null,
      ...(row.environment ? { environment: row.environment as string } : {}),
      spec,
      lastUsedAt: row.last_used_at as string,
    }
  }

  touchConnection(connection: { key: string, kind: string, label: string, path?: string | null, where?: string | null, environment?: string | null, spec?: unknown }): void {
    if (this.closed)
      return
    const tx = this.db.transaction(() => {
      this.db.query(`
        INSERT INTO connections (key, kind, label, path, location, environment, spec, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (key) DO UPDATE SET kind = excluded.kind, label = excluded.label, path = excluded.path, location = excluded.location, environment = COALESCE(excluded.environment, connections.environment), spec = excluded.spec, last_used_at = excluded.last_used_at
      `).run(
        connection.key,
        connection.kind,
        connection.label,
        connection.path ?? null,
        connection.where ?? null,
        connection.environment ?? null,
        connection.spec === undefined ? null : JSON.stringify(connection.spec),
        new Date().toISOString(),
      )
      this.db.query('DELETE FROM connections WHERE key NOT IN (SELECT key FROM connections ORDER BY last_used_at DESC LIMIT ?)').run(CONNECTIONS_LIMIT)
    })
    tx.immediate()
    this.ensureWalPermissions()
  }

  connectionByKey(key: string): RecentConnection | undefined {
    if (this.closed)
      return undefined
    const row = this.db.query('SELECT key, kind, label, path, location, environment, spec, last_used_at FROM connections WHERE key = ?').get(key) as Record<string, unknown> | null
    return row ? this.toRecentConnection(row) : undefined
  }

  recentConnections(limit = 12): RecentConnection[] {
    if (this.closed)
      return []
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), CONNECTIONS_LIMIT)
    const rows = this.db.query('SELECT key, kind, label, path, location, environment, spec, last_used_at FROM connections ORDER BY last_used_at DESC LIMIT ?').all(safeLimit) as Array<Record<string, unknown>>
    return rows.map(row => this.toRecentConnection(row))
  }

  forgetConnection(key: string): void {
    if (this.closed)
      return
    this.db.query('DELETE FROM connections WHERE key = ?').run(key)
  }

  setting<T>(key: string, fallback: T): T {
    if (this.closed)
      return fallback
    const row = this.db.query('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | null
    if (!row)
      return fallback
    try {
      return JSON.parse(row.value) as T
    }
    catch {
      return fallback
    }
  }

  setSetting(key: string, value: unknown): void {
    if (this.closed)
      return
    if (value === undefined) {
      this.db.query('DELETE FROM settings WHERE key = ?').run(key)
      return
    }
    this.db.query('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value))
  }

  recordSqlRun(connection: string, query: string, params: unknown[] | undefined, ok: boolean, durationMs: number | null): void {
    if (this.closed)
      return
    const trimmed = query.trim()
    if (!trimmed)
      return
    const bounded = query.slice(0, MAX_CODE_CHARS)
    let paramsJson: string | null = null
    if (params?.length) {
      try {
        const serialized = JSON.stringify(params, (_k, v) => typeof v === 'bigint' ? v.toString() : v)
        if (serialized.length <= 16_000) {
          paramsJson = serialized
        }
        else {
          // Keep valid JSON when params exceed 16 KB instead of slicing mid-JSON.
          const trimmedParams: unknown[] = []
          let size = 2
          for (const item of params) {
            const itemJson = JSON.stringify(item, (_k, v) => typeof v === 'bigint' ? v.toString() : v) ?? 'null'
            if (size + itemJson.length + 1 > 15_900)
              break
            trimmedParams.push(typeof item === 'bigint' ? item.toString() : item)
            size += itemJson.length + 1
          }
          paramsJson = JSON.stringify(trimmedParams)
        }
      }
      catch {
        paramsJson = null
      }
    }
    const now = new Date().toISOString()
    const tx = this.db.transaction(() => {
      const last = this.db.query('SELECT id, query, params FROM sql_history WHERE connection = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(connection) as { id: number, query: string, params: string | null } | null
      if (last && last.query === bounded && last.params === paramsJson)
        this.db.query('UPDATE sql_history SET ok = ?, duration_ms = ?, created_at = ? WHERE id = ?').run(ok ? 1 : 0, durationMs, now, last.id)
      else
        this.db.query('INSERT INTO sql_history (connection, query, params, ok, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(connection, bounded, paramsJson, ok ? 1 : 0, durationMs, now)
      this.db.query('DELETE FROM sql_history WHERE id NOT IN (SELECT id FROM sql_history ORDER BY created_at DESC, id DESC LIMIT 500)').run()
    })
    tx.immediate()
    this.ensureWalPermissions()
  }

  sqlHistory(connection?: string, limit = 50): Array<{ id: number, connection: string, query: string, params: unknown[], ok: boolean, durationMs: number | null, createdAt: string }> {
    if (this.closed)
      return []
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 200)
    const rows = (connection
      ? this.db.query('SELECT id, connection, query, params, ok, duration_ms, created_at FROM sql_history WHERE connection = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(connection, safeLimit)
      : this.db.query('SELECT id, connection, query, params, ok, duration_ms, created_at FROM sql_history ORDER BY created_at DESC, id DESC LIMIT ?').all(safeLimit)) as Array<Record<string, unknown>>
    return rows.map((row) => {
      let parsedParams: unknown[] = []
      if (typeof row.params === 'string' && row.params) {
        try {
          const val = JSON.parse(row.params)
          if (Array.isArray(val)) parsedParams = val
        }
        catch {}
      }
      return {
        id: row.id as number,
        connection: row.connection as string,
        query: row.query as string,
        params: parsedParams,
        ok: row.ok === 1,
        durationMs: row.duration_ms as number | null,
        createdAt: row.created_at as string,
      }
    })
  }

  chatMessages(connection: string, limit = 50): Array<{ id: number, role: 'user' | 'assistant', content: string, code: string | null, createdAt: string }> {
    if (this.closed)
      return []
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 200)
    const rows = this.db.query('SELECT id, role, content, code, created_at FROM chat_history WHERE connection = ? ORDER BY id DESC LIMIT ?').all(connection, safeLimit) as Array<Record<string, unknown>>
    return rows.reverse().map(row => ({
      id: row.id as number,
      role: row.role === 'assistant' ? 'assistant' : 'user',
      content: String(row.content ?? ''),
      code: typeof row.code === 'string' ? row.code : null,
      createdAt: String(row.created_at ?? ''),
    }))
  }

  appendChatMessages(connection: string, entries: Array<{ role: 'user' | 'assistant', content: string, code?: string | null }>): void {
    if (this.closed || !entries.length)
      return
    const now = new Date().toISOString()
    const tx = this.db.transaction(() => {
      for (const entry of entries) {
        this.db.query('INSERT INTO chat_history (connection, role, content, code, created_at) VALUES (?, ?, ?, ?, ?)').run(
          connection,
          entry.role,
          entry.content.slice(0, MAX_CODE_CHARS),
          entry.code ? entry.code.slice(0, MAX_CODE_CHARS) : null,
          now,
        )
      }
      this.db.query('DELETE FROM chat_history WHERE connection = ? AND id NOT IN (SELECT id FROM chat_history WHERE connection = ? ORDER BY id DESC LIMIT 100)').run(connection, connection)
    })
    tx.immediate()
  }

  clearChatMessages(connection: string): void {
    if (this.closed)
      return
    this.db.query('DELETE FROM chat_history WHERE connection = ?').run(connection)
  }

  recordMcpAudit(entry: { tool: string, connection?: string | null, ok: boolean, durationMs?: number | null, summary?: string }): void {
    if (this.closed)
      return
    const now = new Date().toISOString()
    const tx = this.db.transaction(() => {
      this.db.query('INSERT INTO mcp_audit (tool, connection, ok, duration_ms, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        entry.tool.slice(0, 128),
        entry.connection ? entry.connection.slice(0, 256) : null,
        entry.ok ? 1 : 0,
        entry.durationMs ?? null,
        entry.summary ? entry.summary.slice(0, 500) : null,
        now,
      )
      this.db.query('DELETE FROM mcp_audit WHERE id NOT IN (SELECT id FROM mcp_audit ORDER BY created_at DESC, id DESC LIMIT 500)').run()
    })
    tx.immediate()
  }

  mcpAuditLog(limit = 50): Array<{ id: number, tool: string, connection: string | null, ok: boolean, durationMs: number | null, summary: string | null, createdAt: string }> {
    if (this.closed)
      return []
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 200)
    const rows = this.db.query('SELECT id, tool, connection, ok, duration_ms, summary, created_at FROM mcp_audit ORDER BY created_at DESC, id DESC LIMIT ?').all(safeLimit) as Array<Record<string, unknown>>
    return rows.map(row => ({
      id: row.id as number,
      tool: String(row.tool ?? ''),
      connection: typeof row.connection === 'string' ? row.connection : null,
      ok: row.ok === 1,
      durationMs: row.duration_ms as number | null,
      summary: typeof row.summary === 'string' ? row.summary : null,
      createdAt: String(row.created_at ?? ''),
    }))
  }

  trustedProjects(): string[] {
    const stored = this.setting<unknown>('trusted.projects', [])
    return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === 'string' && Boolean(item)) : []
  }

  isProjectTrusted(root: string): boolean {
    const canonical = canonicalProjectPath(root)
    return this.trustedProjects().includes(canonical)
  }

  trustProject(root: string): string[] {
    if (this.closed)
      return []
    const canonical = canonicalProjectPath(root)
    const tx = this.db.transaction(() => {
      const next = [...new Set([...this.trustedProjects(), canonical])]
      this.setSetting('trusted.projects', next)
      return next
    })
    return tx.immediate()
  }

  untrustProject(root: string): string[] {
    if (this.closed)
      return []
    const canonical = canonicalProjectPath(root)
    const lexical = resolve(root)
    const tx = this.db.transaction(() => {
      const next = this.trustedProjects().filter(item => item !== canonical && item !== lexical)
      this.setSetting('trusted.projects', next)
      return next
    })
    return tx.immediate()
  }

  close(): void {
    if (this.closed)
      return
    this.closed = true
    try {
      if (this.filePath !== ':memory:')
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    }
    catch {
      // Best-effort checkpoint on close.
    }
    this.db.close()
  }
}
