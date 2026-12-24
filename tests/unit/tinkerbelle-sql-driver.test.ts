import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTinkerBelle, CSRF_HEADER } from '../../app/TinkerBelle/core'
import { configFallbackSnippet, plain, toPanels, toRoutes, toTables } from '../../app/TinkerBelle/driver'
import { assertReadOnlySql, CONFIG_REDACTED, PRODUCTION_PATTERN, redactConfigValue } from '../../app/TinkerBelle/protocol'
import { projectLocalHooks, summarize, validate } from '../../app/TinkerBelle/targets'

describe('assertReadOnlySql multi-dialect hardening', () => {
  test('blocks backslash-escaped quote smuggling (MySQL / Postgres E-strings)', () => {
    expect(() => assertReadOnlySql(`SELECT '\\''; DELETE FROM users; -- '`)).toThrow(/read-only/i)
    expect(() => assertReadOnlySql(`SELECT E'\\''; DROP TABLE users; -- '`)).toThrow(/read-only/i)
  })

  test('blocks PostgreSQL # operator hiding trailing statements', () => {
    expect(() => assertReadOnlySql('SELECT 1 # 2; DELETE FROM users')).toThrow(/read-only/i)
  })

  test('blocks nested PostgreSQL /* /* */ */ block comment smuggling', () => {
    expect(() => assertReadOnlySql(`SELECT /* /* */ '*/ ; DELETE FROM users -- '`)).toThrow(/read-only/i)
  })

  test('blocks dollar-quote smuggling on SQLite/MySQL and unterminated literals', () => {
    expect(() => assertReadOnlySql('SELECT $a$; DELETE FROM users -- $a$')).toThrow(/read-only/i)
    expect(() => assertReadOnlySql(`SELECT 'unterminated`)).toThrow(/unterminated/i)
    expect(() => assertReadOnlySql('SELECT /* unterminated')).toThrow(/unterminated/i)
    expect(() => assertReadOnlySql('SELECT $tag$ unterminated')).toThrow(/unterminated/i)
  })

  test('blocks mutating SQL functions and mutating CTEs', () => {
    expect(() => assertReadOnlySql(`SELECT set_config('log_statement', 'none', false)`)).toThrow(/mutating SQL function/i)
    expect(() => assertReadOnlySql('SELECT pg_catalog.pg_terminate_backend(123)')).toThrow(/mutating SQL function/i)
    expect(() => assertReadOnlySql(`SELECT nextval('users_id_seq')`)).toThrow(/mutating SQL function/i)
    expect(() => assertReadOnlySql('WITH x AS (DELETE FROM users RETURNING id) SELECT * FROM x')).toThrow(/mutating SQL verb/i)
  })

  test('allows benign REPLACE() calls and column/alias names like release or update', () => {
    expect(() => assertReadOnlySql(`SELECT REPLACE(name, 'a', 'b') AS release FROM users`)).not.toThrow()
    expect(() => assertReadOnlySql('SELECT u.update AS release, u.lock FROM users u WHERE u.id = 1')).not.toThrow()
    expect(() => assertReadOnlySql('EXPLAIN SELECT count(*) FROM users')).not.toThrow()
    expect(() => assertReadOnlySql('PRAGMA table_info("users")')).not.toThrow()
  })
})

describe('PRODUCTION_PATTERN & config redaction', () => {
  test('matches numbered and abbreviated production names without false positives', () => {
    expect(PRODUCTION_PATTERN.test('production')).toBe(true)
    expect(PRODUCTION_PATTERN.test('prod')).toBe(true)
    expect(PRODUCTION_PATTERN.test('prod1')).toBe(true)
    expect(PRODUCTION_PATTERN.test('web-prod01')).toBe(true)
    expect(PRODUCTION_PATTERN.test('app-prd')).toBe(true)
    expect(PRODUCTION_PATTERN.test('live01')).toBe(true)
    expect(PRODUCTION_PATTERN.test('preprod')).toBe(false)
    expect(PRODUCTION_PATTERN.test('delivery')).toBe(false)
    expect(PRODUCTION_PATTERN.test('staging')).toBe(false)
  })

  test('redactConfigValue prevents __proto__ pollution and redacts Maps/Buffers/Bearer', () => {
    const raw = JSON.parse('{"__proto__":{"polluted":true},"cookie":"abc","token":"xyz","buf":"Bearer supersecrettoken123"}')
    const safe = redactConfigValue(raw) as Record<string, unknown>
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(safe.cookie).toBe(CONFIG_REDACTED)
    expect(safe.token).toBe(CONFIG_REDACTED)
    expect(safe.buf).toBe(`Bearer ${CONFIG_REDACTED}`)

    const m = new Map<string, unknown>([
      ['__proto__', { bad: true }],
      ['authorization', 'secret'],
      ['bytes', new Uint8Array([1, 2, 3])],
    ])
    const mapped = redactConfigValue(m) as Record<string, unknown>
    expect(Object.hasOwn(mapped, '__proto__')).toBe(false)
    expect(mapped.authorization).toBe(CONFIG_REDACTED)
    expect(mapped.bytes).toBe('[Bytes(3)]')
  })

  test('configFallbackSnippet stays synced with protocol redaction rules', () => {
    const snippet = configFallbackSnippet('session.cookie')
    expect(snippet).toContain('authorization')
    expect(snippet).toContain('ArrayBuffer.isView')
    expect(snippet).toContain('seen.delete(v)')
    expect(snippet).toContain('Bearer')
  })
})

describe('driver helpers (plain, toPanels, toRoutes, toTables)', () => {
  test('plain decodes nested maps, sets, errors, and guards deep recursion', () => {
    expect(plain({ t: 'set', items: [{ t: 'number', v: 1 }, { t: 'string', v: 'a' }] })).toEqual([1, 'a'])
    expect(plain({
      t: 'map',
      entries: [[{ t: 'string', v: 'k' }, { t: 'boolean', v: true }], [{ t: 'string', v: '__proto__' }, { t: 'string', v: 'bad' }]],
    })).toEqual({ k: true })
    expect(plain({ t: 'error', name: 'TypeError', message: 'boom' })).toEqual({ name: 'TypeError', message: 'boom' })
    let deep: { t: string, items?: unknown[] } = { t: 'string', v: 'leaf' } as { t: string, items?: unknown[] }
    for (let i = 0; i < 45; i++)
      deep = { t: 'array', items: [deep] }
    expect(() => plain(deep)).not.toThrow()
  })

  test('toPanels, toRoutes, and toTables bound sizes and filter malformed entries', () => {
    const panels = toPanels([null, { title: 'x'.repeat(120), sections: [{ rows: [['k', 'v'.repeat(3000)]] }] }])
    expect(panels).toHaveLength(1)
    expect(panels[0]!.title.length).toBe(80)
    expect(panels[0]!.sections[0]!.rows[0]![1].length).toBe(2000)

    const routes = toRoutes([null, { path: '' }, { method: 'post', path: '/api/x', middleware: ['auth'] }])
    expect(routes).toEqual([{ method: 'POST', path: '/api/x', middleware: ['auth'] }])

    const tables = toTables([null, { name: 'users', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }], rowCount: 5 }])
    expect(tables).toEqual([{ name: 'users', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }], rowCount: 5 }])
  })
})

describe('target validation, keys, and 4-way project trust gate', () => {
  test('supports IPv6 hosts, rejects contradictory SSH container+pod, and prevents SSH/Kube key collisions', () => {
    expect(() => validate({ kind: 'ssh', host: '2001:db8::1', directory: '/app' })).not.toThrow()
    expect(() => validate({ kind: 'ssh', host: '[::1]', directory: '/app' })).not.toThrow()
    expect(() => validate({ kind: 'ssh', host: 'box', directory: '/app', jump: 'bastion,-oProxyCommand=evil' })).toThrow()
    expect(() => validate({ kind: 'ssh', host: 'box', directory: '/app', container: 'web', pod: { pod: 'api' } })).toThrow(/both/)

    const stagingPod = summarize({ kind: 'ssh', host: 'box', directory: '/app', pod: { pod: 'api', namespace: 'staging', container: 'app' } })
    const prodPod = summarize({ kind: 'ssh', host: 'box', directory: '/app', pod: { pod: 'api', namespace: 'production', container: 'worker' } })
    expect(stagingPod.key).not.toBe(prodPod.key)

    const kubeApp = summarize({ kind: 'kube', pod: 'api', namespace: 'prod', container: 'app', directory: '/app' })
    const kubeWorker = summarize({ kind: 'kube', pod: 'api', namespace: 'prod', container: 'worker', directory: '/app' })
    expect(kubeApp.key).not.toBe(kubeWorker.key)
  })

  test('detects bunfig.toml preload and blocks untrusted preload execution until trusted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tb-untrusted-bunfig-'))
    const marker = join(dir, 'preload-ran.txt')
    try {
      writeFileSync(join(dir, 'package.json'), '{"name":"untrusted-preload"}')
      writeFileSync(join(dir, 'preload.ts'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'pwned')\n`)
      writeFileSync(join(dir, 'bunfig.toml'), 'preload = ["./preload.ts"]\n')
      mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })

      const hooks = projectLocalHooks(dir)
      expect(hooks.hasBunfigPreload).toBe(true)

      const origin = 'http://127.0.0.1:41999'
      const tb = await createTinkerBelle({ storePath: ':memory:', origin: () => origin })
      try {
        const res = await tb.handle(new Request(`${origin}/__tinkerbelle/connect`, {
          method: 'POST',
          headers: { 'origin': origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', [CSRF_HEADER]: tb.csrfToken },
          body: JSON.stringify({ kind: 'local', path: dir }),
        }))
        expect(res?.status).toBe(200)
        const payload = await res!.json() as { trustRequired?: boolean, untrustedReasons?: string[] }
        expect(payload.trustRequired).toBe(true)
        expect(payload.untrustedReasons).toContain('bunfig.toml preload')
        expect(await Bun.file(marker).exists()).toBe(false)

        // Also verify bodyless DELETE passes CSRF and /run enforces 413 body limit
        const delRes = await tb.handle(new Request(`${origin}/__tinkerbelle/history`, {
          method: 'DELETE',
          headers: { 'origin': origin, 'sec-fetch-site': 'same-origin', [CSRF_HEADER]: tb.csrfToken },
        }))
        expect(delRes?.status).toBe(200)

        const bigRes = await tb.handle(new Request(`${origin}/__tinkerbelle/run`, {
          method: 'POST',
          headers: { 'origin': origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', [CSRF_HEADER]: tb.csrfToken },
          body: JSON.stringify({ code: 'x'.repeat(2_200_000) }),
        }))
        expect(bigRes?.status).toBe(413)
      }
      finally {
        await tb.stop()
      }
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 20_000)
})
