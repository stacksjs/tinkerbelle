import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Assistant, extractCode } from '../../app/TinkerBelle/ai'
import { Licensing } from '../../app/TinkerBelle/license'
import { logCommand, parseLogLine } from '../../app/TinkerBelle/logs'
import { mcpTools } from '../../app/TinkerBelle/mcp'
import { editorStyle, mergePreferences } from '../../app/TinkerBelle/preferences'
import { Store } from '../../app/TinkerBelle/store'

describe('service hardening regressions', () => {
  test('Store protects DB/WAL permissions and handles undefined settings & idempotent close', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tb-store-perm-'))
    const dbPath = join(dir, 'tinkerbelle.sqlite')
    try {
      const store = new Store(dbPath)
      store.setSetting('temp.key', 'value')
      expect(store.setting('temp.key', '')).toBe('value')
      store.setSetting('temp.key', undefined)
      expect(store.setting('temp.key', 'fallback')).toBe('fallback')
      if (process.platform !== 'win32')
        expect(statSync(dbPath).mode & 0o777).toBe(0o600)
      store.close()
      expect(() => store.close()).not.toThrow()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('logs.ts blocks non-existent files inside symlinked directories and parses Pino numeric levels', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tb-logs-symlink-'))
    const outside = mkdtempSync(join(tmpdir(), 'tb-logs-outside-'))
    try {
      mkdirSync(join(dir, 'storage'), { recursive: true })
      symlinkSync(outside, join(dir, 'storage', 'logs'))
      // Target file does not exist yet, but its parent is a symlink escaping root!
      expect(logCommand({ kind: 'local', path: dir }, { from: 'file', file: 'storage/logs/future.log' })).toBeUndefined()
      // Broken symlink directly pointing outside root must also be rejected.
      symlinkSync(join(outside, 'missing.log'), join(dir, 'broken.log'))
      expect(logCommand({ kind: 'local', path: dir }, { from: 'file', file: 'broken.log' })).toBeUndefined()

      const pinoErr = parseLogLine('{"level":50,"msg":"db crashed","time":1700000000000}')
      expect(pinoErr.level).toBe('error')
      expect(pinoErr.message).toBe('db crashed')

      const spaced = parseLogLine('[2026-11-11 21:38:50+00:00] app.INFO: hello\x1B]0;title\x07')
      expect(spaced.channel).toBe('app')
      expect(spaced.message).toBe('hello')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test('Licensing prevents stale entitlements overwriting fresh activate and preserves offline grace on transient error', async () => {
    const store = new Store(':memory:')
    const kept = new Map<string, string>()
    const secrets = {
      get: async (name: string) => kept.get(name) ?? null,
      set: async (name: string, value: string) => { kept.set(name, value) },
      delete: async (name: string) => { kept.delete(name) },
    }
    let standingCalls = 0
    const licensing = new Licensing(store, secrets, {
      openBeta: false,
      publicKeys: { k1: 'pub' },
      createClient: () => ({
        activate: async () => ({
          ok: true as const,
          standing: { licensed: true, pro: true, tier: 'standard', reason: 'ok', updatesUntil: null, expiresAt: null, lastCheckedAt: null, offline: false },
        }),
        standing: async () => {
          standingCalls++
          if (standingCalls === 1)
            return { licensed: true, pro: true, tier: 'standard', reason: 'ok', updatesUntil: null, expiresAt: null, lastCheckedAt: null, offline: false }
          throw new Error('temporary network outage')
        },
        release: async () => { throw new Error('offline') },
      }),
    })
    try {
      const first = await licensing.entitlements(true)
      expect(first.pro).toBe(true)
      const second = await licensing.entitlements(true)
      expect(second.pro).toBe(true)
      expect(second.standing?.offline).toBe(true)
      expect(second.error).toContain('temporary network outage')
      const released = await licensing.release()
      expect(released.error).toContain('offline')
    }
    finally {
      store.close()
    }
  })

  test('Assistant blocks cloud metadata SSRF, resets model on provider switch, strips leading assistant turns, and uses dynamic fences', async () => {
    const store = new Store(':memory:')
    const kept = new Map<string, string>()
    const secrets = {
      get: async (name: string) => kept.get(name) ?? null,
      set: async (name: string, value: string) => { kept.set(name, value) },
      delete: async (name: string) => { kept.delete(name) },
    }
    let lastCall: { messages: unknown[], system: string } | undefined
    const assistant = new Assistant(store, secrets, async () => ({
      complete: async () => ({ completion: '' }),
      createAIClient: () => ({
        generate: async (messages: any[], options: any) => {
          lastCall = { messages, system: options.system }
          return { content: '~~~ts\nconst x = 1\n~~~' }
        },
      }),
    }))
    try {
      const blocked = await assistant.update({ provider: 'ollama', host: 'http://169.254.169.254' })
      expect(blocked.host).toBe('http://127.0.0.1:11434')
      const blockedMeta = await assistant.update({ host: 'http://metadata.google.internal' })
      expect(blockedMeta.host).toBe('http://127.0.0.1:11434')

      await assistant.update({ enabled: true, provider: 'anthropic', model: 'claude-3-5-haiku', key: 'sk-1' })
      const switched = await assistant.update({ provider: 'openai', key: 'sk-2' })
      expect(switched.model).toBe('')

      const reply = await assistant.ask({
        messages: [
          { role: 'assistant', content: 'stale intro' },
          { role: 'user', content: '   ' },
          { role: 'user', content: 'help me' },
        ],
        code: 'const fence = "```";',
      })
      expect(lastCall?.messages).toHaveLength(1)
      expect(lastCall?.messages[0]?.role).toBe('user')
      expect(lastCall?.messages[0]?.content).toContain('<context>')
      expect(lastCall?.messages[0]?.content).toContain('````ts')
      expect(lastCall?.messages[0]?.content).toContain('help me')
      expect(lastCall?.system).not.toContain('const fence')
      expect(reply.code).toBe('const x = 1')
      expect(extractCode('```ts title="x"\nconst a = 1\n')).toBe('const a = 1')
    }
    finally {
      store.close()
    }
  })

  test('preferences guard null/NaN fontSize and MCP refuses numbered prod targets & empty cancel cleanly', async () => {
    expect(mergePreferences({ fontSize: null as unknown as number }, {}).fontSize).toBe(13)
    expect(editorStyle({ fontSize: Number.NaN, codeFont: 'default', lineHeight: 'normal' })).toContain('--tb-code-size: 13px')

    const store = new Store(':memory:')
    try {
      const tools = mcpTools({
        current: () => ({ connection: { kind: 'ssh', host: 'web-prod01.example.com', directory: '/app' }, environment: '' }),
        open: async () => ({ environment: '' }),
        run: async () => {},
        models: () => [],
        cancel: async () => ({ cancelled: false, supported: true }),
      }, store, String)
      const evalTool = tools.find(t => t.name === 'evaluate')!
      const refused = await evalTool.execute({ code: '1+1' })
      expect(refused.isError).toBe(true)
      expect(refused.content[0]!.text).toContain('Nothing was run')

      const cancelTool = tools.find(t => t.name === 'cancel_evaluation')!
      const noRun = await cancelTool.execute({})
      expect(noRun.isError).toBeFalsy()
      expect(noRun.content[0]!.text).toContain('No evaluation was running')
    }
    finally {
      store.close()
    }
  })
})
