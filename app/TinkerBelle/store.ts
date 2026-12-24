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
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec('PRAGMA synchronous = NORMAL')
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

  /** Record a run. Running the same code again moves it to the top instead of repeating it. */
  recordRun(connection: string, code: string, ok: boolean, durationMs: number | null): void {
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
  }

  history(options: { connection?: string, search?: string, limit?: number } = {}): HistoryEntry[] {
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
    if (connection)
      this.db.query('DELETE FROM history WHERE connection = ?').run(connection)
    else
      this.db.exec('DELETE FROM history')
  }

  deleteHistoryEntry(id: number): boolean {
    const res = this.db.query('DELETE FROM history WHERE id = ?').run(id)
    return res.changes > 0
  }

  saveSnippet(input: { id?: number, title: string, code: string, connection?: string | null, tags?: string[] }): Snippet | undefined {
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
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 1000)
    const rows = connection
      ? this.db.query('SELECT * FROM snippets WHERE connection = ? OR connection IS NULL ORDER BY connection IS NULL, updated_at DESC LIMIT ?').all(connection, safeLimit)
      : this.db.query('SELECT * FROM snippets ORDER BY updated_at DESC LIMIT ?').all(safeLimit)
    return (rows as Array<Record<string, unknown>>).map(row => this.toSnippet(row))
  }

  deleteSnippet(id: number): boolean {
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
  }

  connectionByKey(key: string): RecentConnection | undefined {
    const row = this.db.query('SELECT key, kind, label, path, location, environment, spec, last_used_at FROM connections WHERE key = ?').get(key) as Record<string, unknown> | null
    return row ? this.toRecentConnection(row) : undefined
  }

  recentConnections(limit = 12): RecentConnection[] {
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), CONNECTIONS_LIMIT)
    const rows = this.db.query('SELECT key, kind, label, path, location, environment, spec, last_used_at FROM connections ORDER BY last_used_at DESC LIMIT ?').all(safeLimit) as Array<Record<string, unknown>>
    return rows.map(row => this.toRecentConnection(row))
  }

  forgetConnection(key: string): void {
    this.db.query('DELETE FROM connections WHERE key = ?').run(key)
  }

  setting<T>(key: string, fallback: T): T {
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
    if (value === undefined) {
      this.db.query('DELETE FROM settings WHERE key = ?').run(key)
      return
    }
    this.db.query('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value))
  }

  trustedProjects(): string[] {
    const stored = this.setting<unknown>('trusted.projects', [])
    return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === 'string' && Boolean(item)) : []
  }

  isProjectTrusted(root: string): boolean {
    const canonical = canonicalProjectPath(root)
    const lexical = resolve(root)
    const list = this.trustedProjects()
    return list.includes(canonical) || list.includes(lexical)
  }

  trustProject(root: string): string[] {
    const canonical = canonicalProjectPath(root)
    const tx = this.db.transaction(() => {
      const next = [...new Set([...this.trustedProjects(), canonical])]
      this.setSetting('trusted.projects', next)
      return next
    })
    return tx.immediate()
  }

  untrustProject(root: string): string[] {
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
