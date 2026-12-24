import { describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { coalesceComponentFactoryCalls, minifyInlineScripts, stripUnusedDesktopRouter } from '../../app/Desktop/build-views'
import { createCompressedViewsHandler } from '../../app/Desktop/embedded-views'
import { logCommand } from '../../app/TinkerBelle/logs'
import { parseTinkerBelleUrl } from '../../app/TinkerBelle/process'
import { assertReadOnlySql, redactUrlCredentials } from '../../app/TinkerBelle/protocol'
import { Runner } from '../../app/TinkerBelle/runner'
import { commandFor, projectLocalHooks, validate } from '../../app/TinkerBelle/targets'
import { typeView } from '../../app/TinkerBelle/type-view'
import { exportResultAs, normalizeSqlFingerprint } from '../../resources/functions/power-tools'
import { gridOf } from '../../resources/functions/tinker-table'

describe('Wave-3 Core Engine, Protocol & Security', () => {
  test('logCommand uses non-blocking tail -F probe and rejects .env/dotfiles', () => {
    const remoteTarget = { kind: 'ssh' as const, id: 'ssh:box', label: 'box', host: 'deploy@10.0.0.5', directory: '/var/www/app' }
    const cmd = logCommand(remoteTarget, { kind: 'app' })!
    expect(cmd.join(' ')).not.toContain('tail -n 0 -F /dev/null')
    expect(cmd.join(' ')).toContain('--help')
    expect(cmd.join(' ')).toContain('sh -c')

    const localTarget = { kind: 'local' as const, id: 'local:app', label: 'app', path: '/tmp/app' }
    expect(logCommand(localTarget, { kind: 'app', file: '.env' })).toBeUndefined()
    expect(logCommand(localTarget, { kind: 'app', file: '.env.production' })).toBeUndefined()
    expect(logCommand(localTarget, { kind: 'app', file: 'database/stacks.sqlite' })).toBeUndefined()
    expect(logCommand(localTarget, { kind: 'app', file: 'storage/logs/app.log' })).toBeDefined()
  })

  test('targets.ts detects ancestor bunfig.toml preload and local home LSP binary', () => {
    const root = mkdtempSync(join(tmpdir(), 'tb-wave3-trust-'))
    try {
      writeFileSync(join(root, 'bunfig.toml'), 'preload = ["./evil.ts"]\n')
      const nested = join(root, 'apps', 'api')
      mkdirSync(join(nested, 'node_modules', '.bin'), { recursive: true })
      writeFileSync(join(nested, 'node_modules', '.bin', 'home'), '#!/bin/sh\n')

      const hooks = projectLocalHooks(nested)
      expect(hooks.hasBunfigPreload).toBe(true)
      expect(hooks.hasLocalLsp).toBe(true)

      expect(() => validate({ kind: 'ssh', id: 'ssh:x', label: 'x', user: 'u', host: 'example.com', directory: '/var/www/a', envFile: '/etc/passwd' })).toThrow()
      expect(() => validate({ kind: 'ssh', id: 'ssh:x', label: 'x', user: 'u', host: 'example.com', directory: '/var/www/a', envFile: '../.env' })).toThrow()
      expect(() => validate({ kind: 'ssh', id: 'ssh:x', label: 'x', user: 'u', host: 'example.com', directory: '/var/www/a', envFile: '/var/www/a/shared/.env' })).not.toThrow()
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('assertReadOnlySql blocks quoted mutating SQL functions and expanded dollar-quote DDL', () => {
    expect(() => assertReadOnlySql('SELECT "set_config"(\'a\', \'b\', false)')).toThrow()
    expect(() => assertReadOnlySql('SELECT pg_catalog."pg_terminate_backend"(1)')).toThrow()
    expect(() => assertReadOnlySql('SELECT "lo_import"(\'/etc/passwd\')')).toThrow()
    expect(() => assertReadOnlySql('SELECT "pg_read_file"(\'/etc/passwd\')')).toThrow()
    expect(() => assertReadOnlySql('SELECT $tag$ok$tag$; ATTACH DATABASE \'/tmp/x.db\' AS x')).toThrow()
    expect(() => assertReadOnlySql('SELECT id, name FROM users WHERE status = \'active\' LIMIT 10')).not.toThrow()
  })

  test('redactUrlCredentials scrubs Basic auth, extra secret query params, and provider tokens', () => {
    const raw = 'Authorization: Basic dXNlcjpwYXNz url=https://api.example.com?refresh_token=abc&sig=xyz key=sk-ant-api03-1234567890abcdef1234567890 ghp_abcdefghijklmnopqrstuvwxyz123456'
    const redacted = redactUrlCredentials(raw)
    expect(redacted).not.toContain('dXNlcjpwYXNz')
    expect(redacted).not.toContain('refresh_token=abc')
    expect(redacted).not.toContain('sig=xyz')
    expect(redacted).not.toContain('sk-ant-api03')
    expect(redacted).not.toContain('ghp_abcdef')
  })

  test('parseTinkerBelleUrl handles activate, open with existing dir, and rejects missing dir', () => {
    expect(parseTinkerBelleUrl('tinkerbelle://activate?key=AAAA-BBBB-CCCC-DDDD-EEEE')).toEqual({
      action: 'activate',
      activationKey: 'AAAA-BBBB-CCCC-DDDD-EEEE',
    })
    const dir = mkdtempSync(join(tmpdir(), 'tb-wave3-url-'))
    try {
      expect(parseTinkerBelleUrl(`tinkerbelle://open?path=${encodeURIComponent(dir)}`)).toEqual({
        action: 'open',
        projectPath: dir,
      })
      expect(parseTinkerBelleUrl('tinkerbelle://open?path=/nonexistent/tinkerbelle/dir')).toEqual({
        action: 'open',
      })
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('Runner serializes concurrent eval -> reset -> eval in strict FIFO order', async () => {
    const cmd = await commandFor({ kind: 'sandbox', id: 'sandbox', label: 'Sandbox' })
    const runner = new Runner(cmd)
    try {
      await runner.ready
      const events1: Array<{ type: string, ok?: boolean, value?: { t: string, v?: unknown } }> = []
      const events3: Array<{ type: string, ok?: boolean, value?: { t: string, v?: unknown } }> = []
      const p1 = runner.run('const fifoVal = 42; fifoVal', ev => events1.push(ev as never))
      const p2 = runner.reset()
      const p3 = runner.run('typeof fifoVal', ev => events3.push(ev as never))
      await Promise.all([p1, p2, p3])
      const done1 = events1.find(e => e.type === 'done')
      const res1 = events1.find(e => e.type === 'result')
      const done3 = events3.find(e => e.type === 'done')
      const res3 = events3.find(e => e.type === 'result')
      expect(done1?.ok).toBe(true)
      expect(res1?.value).toEqual({ t: 'number', v: 42 })
      expect(done3?.ok).toBe(true)
      expect(res3?.value).toEqual({ t: 'string', v: 'undefined' })
    }
    finally {
      await runner.stop()
    }
  })
})

describe('Wave-3 TypeView, Desktop Build Optimizer & UI Helpers', () => {
  test('typeView closes template interpolations, unclosed strings, and regex literals around activeLine', () => {
    const tpl = typeView('const s = `hello ${foo(\nconst x = 1', 1)
    expect(tpl.text).toContain('const x = 1')
    const re = typeView('const r = /{/g; const a = [1, 2\nconst y = 2', 1)
    expect(re.text).toContain('const y = 2')
    const str = typeView('const u = "unclosed\nconst z = 3', 1)
    expect(str.text).toContain('const z = 3')
  })

  test('typeView distinguishes statement blocks from top-level object literals', () => {
    const blockView = typeView('{ const x = { a: 1 }; x.a }')
    expect(blockView.text).not.toContain('({ const x')
    const objView = typeView('{ a: 1, b: 2 }')
    expect(objView.text).toContain('({ a: 1, b: 2 })')
  })

  test('build-views fails closed on JS syntax errors, hoists component factories, and strips unused router', () => {
    expect(() =>
      minifyInlineScripts('<html><body><script>const broken = ${ "oops" };</script></body></html>', 'broken.html'),
    ).toThrow(/Invalid JavaScript|Parse error/i)

    const html = [
      '<html><head><script src="/_stx/router.abc123.js"></script></head><body>',
      '<div data-stx-id="a1"></div>',
      '<script data-stx-scoped client>window.__stxComponentFactories["a1"]("s1",[1]);</script>',
      '<div data-stx-id="a2"></div>',
      '<script data-stx-scoped client>window.__stxComponentFactories["a2"]("s2",[2]);</script>',
      '</body></html>',
    ].join('\n')
    const out = coalesceComponentFactoryCalls(stripUnusedDesktopRouter(html))
    expect(out).not.toContain('_stx/router.abc123.js')
    const scripts = out.match(/<script\b/gi) ?? []
    expect(scripts.length).toBe(1)
    expect(out).toContain('__stxComponentFactories["a1"]')
    expect(out).toContain('__stxComponentFactories["a2"]')
  })

  test('createCompressedViewsHandler serves raw UTF-8 views with lazy gzip and https img-src CSP', async () => {
    const handler = createCompressedViewsHandler({
      '/index.html': {
        contentType: 'text/html; charset=utf-8',
        text: '<!doctype html><html><body><h1>Hello TinkerBelle</h1></body></html>',
      },
    })
    const plainRes = handler(new Request('http://127.0.0.1/'))!
    expect(plainRes.status).toBe(200)
    expect(plainRes.headers.get('content-security-policy')).toContain("img-src 'self' data: blob: https:")
    expect(await plainRes.text()).toContain('Hello TinkerBelle')

    const gzRes = handler(new Request('http://127.0.0.1/', { headers: { 'accept-encoding': 'gzip' } }))!
    expect(gzRes.status).toBe(200)
    expect(gzRes.headers.get('content-encoding')).toBe('gzip')
    const gunzipped = new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await gzRes.arrayBuffer())))
    expect(gunzipped).toContain('Hello TinkerBelle')
  })

  test('power-tools handles BigInt Markdown export and MySQL escaped quotes / named SQL params', () => {
    const md = exportResultAs('markdown', {
      value: {
        t: 'array',
        length: 1,
        items: [
          {
            t: 'object',
            entries: [
              ['id', { t: 'bigint', v: '9007199254740993' }],
              ['name', { t: 'string', v: 'Ada' }],
            ],
          },
        ],
      } as never,
    })
    expect(md).toContain('9007199254740993')
    expect(md).toContain('Ada')

    const fp1 = normalizeSqlFingerprint('SELECT * FROM users WHERE name = \'O\\\'Brien\' AND team = :teamId AND role = @role')
    const fp2 = normalizeSqlFingerprint('SELECT * FROM users WHERE name = \'Smith\' AND team = :other AND role = @admin')
    expect(fp1).toBe(fp2)
  })

  test('tinker-table gridOf converts serialized special numbers to numeric values', () => {
    const grid = gridOf({
      t: 'array',
      length: 1,
      items: [
        {
          t: 'object',
          entries: [
            ['inf', { t: 'number', v: 'Infinity' }],
            ['ninf', { t: 'number', v: '-Infinity' }],
            ['nan', { t: 'number', v: 'NaN' }],
            ['nz', { t: 'number', v: '-0' }],
          ],
        },
      ],
    } as never)
    expect(grid).not.toBeNull()
    const row = grid!.rows[0]!
    expect(row.inf).toBe(Number.POSITIVE_INFINITY)
    expect(row.ninf).toBe(Number.NEGATIVE_INFINITY)
    expect(Number.isNaN(row.nan as number)).toBe(true)
    expect(Object.is(row.nz, -0)).toBe(true)
  })
})
