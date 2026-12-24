import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { handleCheckoutRequest } from '../../app/Actions/Billing/CheckoutAction'
import { buildPurchaseCookie, matchesPurchaseCookie } from '../../app/Billing/checkout'
import {
  coalesceComponentFactoryCalls,
  factorDuplicateScopedScripts,
  minifyHtmlWhitespace,
} from '../../app/Desktop/build-views'
import { createCompressedViewsHandler } from '../../app/Desktop/embedded-views'
import { AI_MODEL_PRESETS, Assistant, normalizeChatMessages } from '../../app/TinkerBelle/ai'
import { Licensing } from '../../app/TinkerBelle/license'
import { mcpPrompts, mcpResources } from '../../app/TinkerBelle/mcp'
import { assertReadOnlySql } from '../../app/TinkerBelle/protocol'
import { Store } from '../../app/TinkerBelle/store'
import { typeView } from '../../app/TinkerBelle/type-view'
import { exportResultAs, tinkerValueToPlain } from '../../resources/functions/power-tools'
import { gridOf, tableOf } from '../../resources/functions/tinker-table'

function isReadOnlySql(query: string): boolean {
  try {
    assertReadOnlySql(query)
    return true
  }
  catch {
    return false
  }
}

describe('Wave-2 SQL read-only guard hardening', () => {
  test('blocks MySQL backslash-escaped double quote smuggling', () => {
    expect(isReadOnlySql('SELECT "\\"; DROP TABLE users; --"')).toBe(false)
    expect(isReadOnlySql('SELECT "\\\\"; DROP TABLE users')).toBe(false)
  })

  test('blocks Postgres row-locking clauses (FOR UPDATE, FOR NO KEY UPDATE, FOR KEY SHARE, FOR SHARE)', () => {
    expect(isReadOnlySql('SELECT id FROM users WHERE id = 1 FOR KEY SHARE')).toBe(false)
    expect(isReadOnlySql('SELECT id FROM users WHERE id = 1 FOR UPDATE')).toBe(false)
    expect(isReadOnlySql('SELECT id FROM users WHERE id = 1 FOR NO KEY UPDATE')).toBe(false)
    expect(isReadOnlySql('SELECT id FROM users WHERE id = 1')).toBe(true)
  })

  test('blocks multi-statement PRAGMA/SET/DO/PREPARE/COPY inside or after dollar-quoted strings', () => {
    expect(isReadOnlySql('SELECT $tag$hello$tag$; PRAGMA query_only = OFF')).toBe(false)
    expect(isReadOnlySql('SELECT $tag$hello$tag$; SET role admin')).toBe(false)
    expect(isReadOnlySql('SELECT $$hello$$; DO $$ BEGIN END $$')).toBe(false)
    expect(isReadOnlySql('SELECT $$safe$$')).toBe(true)
  })
})

describe('Wave-2 TypeView offset mapping & unclosed delimiters', () => {
  test('wraps leading object literal cleanly and preserves source offsets', () => {
    const src = '{ count: 1, name: "ada" }'
    const view = typeView(src)
    expect(view.text).toContain('({ count: 1, name: "ada" })')
    const col = src.indexOf('name')
    const mapped = view.toView({ line: 0, column: col })
    expect(view.text.slice(mapped.column, mapped.column + 4)).toBe('name')
    expect(view.toSource(mapped)).toEqual({ line: 0, column: col })
  })

  test('settles declarations above activeLine even inside an unclosed block', () => {
    const src = 'const u = fetchUser()\nif (u) {\n  u.\n'
    const view = typeView(src, 2)
    expect(view.text).toContain('__tinkerSettled(fetchUser())')
    expect(view.text).toContain('  u.')
  })
})

describe('Wave-2 AI presets, message normalization, and host rejection flag', () => {
  test('exposes curated model presets for hosted providers', () => {
    expect(AI_MODEL_PRESETS.anthropic.length).toBeGreaterThan(0)
    expect(AI_MODEL_PRESETS.openai.length).toBeGreaterThan(0)
    expect(Array.isArray(AI_MODEL_PRESETS.ollama)).toBe(true)
  })

  test('coalesces consecutive same-role messages and skips leading assistant turns', () => {
    const out = normalizeChatMessages([
      { role: 'assistant', content: 'orphan' },
      { role: 'user', content: 'first' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: 'reply 1' },
      { role: 'assistant', content: 'reply 2' },
    ])
    expect(out).toEqual([
      { role: 'user', content: 'first\n\nsecond' },
      { role: 'assistant', content: 'reply 1\n\nreply 2' },
    ])
  })

  test('flags rejected Ollama hosts without throwing', async () => {
    const store = new Store(':memory:')
    const bag = new Map<string, string>()
    const secrets = {
      get: async (k: string) => bag.get(k) ?? null,
      set: async (k: string, v: string) => { bag.set(k, v) },
      delete: async (k: string) => { bag.delete(k) },
    }
    const assistant = new Assistant(store, secrets)
    const updated = await assistant.update({ provider: 'ollama', host: 'http://169.254.169.254/latest' })
    expect(updated.hostRejected).toBe(true)
    expect(updated.host).toBe('http://127.0.0.1:11434')
    store.close()
  })
})

describe('Wave-2 MCP resources, prompts, and Store audit/history tables', () => {
  test('exposes MCP resources and prompts catalogs', () => {
    const store = new Store(':memory:')
    const host = {
      current: () => null,
      models: () => [],
      panels: async () => [],
      run: async () => [],
      logs: async () => [],
      schema: async () => [],
      routes: async () => [],
    }
    const resources = mcpResources(host as never, store)
    expect(resources.map(r => r.uri)).toContain('tinkerbelle://connection')
    expect(resources.map(r => r.uri)).toContain('tinkerbelle://schema')
    expect(resources.map(r => r.uri)).toContain('tinkerbelle://history/recent')

    const prompts = mcpPrompts(host as never)
    expect(prompts.map(p => p.name)).toContain('debug-last-error')
    expect(prompts.length).toBeGreaterThanOrEqual(5)
    store.close()
  })

  test('persists SQL history, AI chat history, and MCP audit log', () => {
    const store = new Store(':memory:')
    store.recordSqlRun('local:/app', 'SELECT 1', [42], true, 3)
    const sqlHist = store.sqlHistory('local:/app', 10)
    expect(sqlHist).toHaveLength(1)
    expect(sqlHist[0]?.params).toEqual([42])

    store.appendChatMessages('local:/app', [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello', code: '1 + 1' },
    ])
    expect(store.chatMessages('local:/app')).toHaveLength(2)
    store.clearChatMessages('local:/app')
    expect(store.chatMessages('local:/app')).toHaveLength(0)

    store.recordMcpAudit({ tool: 'evaluate', connection: 'local:/app', ok: true, durationMs: 12, summary: '1+1' })
    expect(store.mcpAuditLog(10)[0]?.tool).toBe('evaluate')
    store.close()
  })
})

describe('Wave-2 Licensing release error handling', () => {
  test('surfaces server error on release() unless localOnly is requested', async () => {
    const store = new Store(':memory:')
    const bag = new Map<string, string>()
    const secrets = {
      get: async (k: string) => bag.get(k) ?? null,
      set: async (k: string, v: string) => { bag.set(k, v) },
      delete: async (k: string) => { bag.delete(k) },
    }
    const calls: Array<{ localOnly?: boolean } | undefined> = []
    const licensing = new Licensing(store, secrets, {
      openBeta: false,
      publicKeys: { main: 'test-key' },
      createClient: () => ({
        activate: async () => ({ ok: false, reason: 'invalid', message: 'invalid' }),
        standing: async () => ({ licensed: false, pro: false, tier: null, reason: 'none', updatesUntil: null, expiresAt: null, lastCheckedAt: null, offline: false }),
        release: async (opts) => {
          calls.push(opts)
          if (opts?.localOnly)
            return { ok: true, message: 'Removed locally.' }
          return { ok: false, message: 'License server unreachable.' }
        },
      }),
    })

    const failed = await licensing.release()
    expect(failed.error).toContain('unreachable')
    const local = await licensing.release({ localOnly: true })
    expect(local.error).toBeUndefined()
    expect(calls[1]).toEqual({ localOnly: true })
    store.close()
  })
})

describe('Wave-2 Power Tools & Table helpers', () => {
  test('sanitizes special serialized numbers and uses model.table for SQL export', () => {
    expect(tinkerValueToPlain({ t: 'number', v: 'NaN' })).toBeNull()
    expect(tinkerValueToPlain({ t: 'number', v: 'Infinity' })).toBeNull()
    expect(tinkerValueToPlain({ t: 'number', v: '-0' })).toBe(0)

    const sql = exportResultAs('sql', {
      value: {
        t: 'array',
        length: 1,
        items: [{
          t: 'model',
          model: 'Person',
          table: 'people',
          attributes: [['id', { t: 'number', v: 1 }], ['score', { t: 'number', v: 'NaN' }]],
        }],
      },
    })
    expect(sql).toContain('INSERT INTO "people"')
    expect(sql).toContain('VALUES (1, NULL)')
  })

  test('includes eager-loaded relations in tableOf and gridOf', () => {
    const model = {
      t: 'model',
      model: 'User',
      attributes: [['id', { t: 'number', v: 1 }]],
      loaded: [['team', { t: 'model', model: 'Team', key: { t: 'number', v: 5 } }]],
    }
    const table = tableOf({ t: 'array', length: 1, items: [model] })!
    expect(table.columns).toEqual(['id', 'team'])
    expect(table.rows[0]).toEqual(['1', 'Team #5'])
    const grid = gridOf({ t: 'array', length: 1, items: [model] })!
    expect(grid.rows[0]?.team).toBe('Team #5')
  })
})

describe('Wave-2 Desktop View Optimizer & Embedded Views Handler', () => {
  test('factors 2-argument STX scoped IIFEs and coalesces component factory scripts', () => {
    const body = 'var __stxValues=arguments[1];const el=document.querySelector("[data-stx-id=\\"__ID__\\"]");if(el){el.dataset.ready="1";el.dataset.v=String(__stxValues[0]||"");}console.log("ok","__ID__");'
    const html = [
      `<script client>(function(__scopeId){${body.replaceAll('__ID__', 'stx_a')}})("stx_a",[1]);</script>`,
      `<script client>(function(__scopeId){${body.replaceAll('__ID__', 'stx_b')}})("stx_b",[2]);</script>`,
      `<script data-stx-scoped client>window.__stxComponentFactories["abc"]("s1",[1]);</script>`,
      `<script data-stx-scoped client>window.__stxComponentFactories["def"]("s2",[2]);</script>`,
    ].join('\n')

    const factored = factorDuplicateScopedScripts(html)
    expect(factored).toContain('window.__stxSharedSetup')
    expect(factored).toContain('("stx_a",[1])')
    expect(factored).toContain('("stx_b",[2])')

    const coalesced = coalesceComponentFactoryCalls(factored)
    expect(coalesced.match(/<script\b/g)?.length).toBe(3)
  })

  test('minifies inter-tag HTML newlines while preserving <pre> whitespace', () => {
    const input = '<div>\n  <span>a</span> <span>b</span>\n  <pre>\n    keep   me\n  </pre>\n</div>'
    const out = minifyHtmlWhitespace(input)
    expect(out).toContain('<span>a</span> <span>b</span>')
    expect(out).toContain('<pre>\n    keep   me\n  </pre>')
    expect(out).not.toContain('<div>\n')
  })

  test('sets CSP on HTML and serves 304 on matching ETag for static assets', () => {
    const htmlGz = gzipSync(Buffer.from('<html><body>ok</body></html>')).toString('base64')
    const jsGz = gzipSync(Buffer.from('console.log(1)')).toString('base64')
    const handler = createCompressedViewsHandler({
      '/index.html': { contentType: 'text/html; charset=utf-8', gzipBase64: htmlGz },
      '/_stx/runtime.abc.js': { contentType: 'text/javascript; charset=utf-8', gzipBase64: jsGz },
    })

    const htmlRes = handler(new Request('http://127.0.0.1:4000/'))!
    expect(htmlRes.headers.get('content-security-policy')).toContain("default-src 'self'")
    expect(htmlRes.headers.get('etag')).toBeTruthy()

    const jsRes = handler(new Request('http://127.0.0.1:4000/_stx/runtime.abc.js'))!
    const etag = jsRes.headers.get('etag')!
    const notMod = handler(new Request('http://127.0.0.1:4000/_stx/runtime.abc.js', { headers: { 'if-none-match': etag } }))!
    expect(notMod.status).toBe(304)
  })
})

describe('Wave-2 Checkout & Thanks security', () => {
  test('matchesPurchaseCookie enforces exact timing-safe cookie match', () => {
    const cookie = buildPurchaseCookie('ref-123', true)
    expect(cookie).toContain('Secure')
    expect(matchesPurchaseCookie('ref-123', cookie)).toBe(true)
    expect(matchesPurchaseCookie('ref-456', cookie)).toBe(false)
    expect(matchesPurchaseCookie('ref-123', null)).toBe(false)
  })

  test('thanks.stx verifies matchesPurchaseCookie before calling thanksFor', () => {
    const source = readFileSync(join(import.meta.dir, '../../resources/views/thanks.stx'), 'utf8')
    expect(source).toContain('matchesPurchaseCookie')
    expect(source).not.toContain("copyLicenseKey('{{ licenseKey }}')")
  })

  test('handleCheckoutRequest rejects cross-origin POSTs', async () => {
    const res = await handleCheckoutRequest(new Request('https://tinkerbelle.app/api/checkout', {
      method: 'POST',
      headers: { 'origin': 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ plan: 'standard' }),
    }))
    expect(res.status).toBe(403)
  })
})
