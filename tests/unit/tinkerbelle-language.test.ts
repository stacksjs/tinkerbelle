import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findLanguageServer, LanguageService, offsetAtPosition } from '../../app/TinkerBelle/language'
import { typeView } from '../../app/TinkerBelle/type-view'

const root = join(import.meta.dir, '../..')
const server = findLanguageServer(root, root)
let service: LanguageService | undefined
afterAll(() => service?.stop())

describe('Home LSP discovery and protocol hardening', () => {
  test('findLanguageServer resolves Home LSP via override, self-spawn, and respects allowProjectLsp trust gate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tb-home-lsp-'))
    try {
      const untrusted = join(dir, 'untrusted')
      const fallback = join(dir, 'fallback')
      const fakeExec = join(dir, 'bin', 'TinkerBelle')
      const overrideBin = join(dir, 'custom-home')
      mkdirSync(join(untrusted, 'node_modules', '.bin'), { recursive: true })
      mkdirSync(join(fallback, 'pantry', '.bin'), { recursive: true })
      mkdirSync(join(dir, 'bin'), { recursive: true })
      writeFileSync(join(untrusted, 'node_modules', '.bin', 'home'), '#!/bin/sh\n', { mode: 0o755 })
      writeFileSync(join(fallback, 'pantry', '.bin', 'home'), '#!/bin/sh\n', { mode: 0o755 })
      writeFileSync(fakeExec, '#!/bin/sh\n', { mode: 0o755 })
      writeFileSync(overrideBin, '#!/bin/sh\n', { mode: 0o755 })

      // 1. Explicit env override wins
      expect(findLanguageServer(untrusted, fallback, { env: { TINKERBELLE_LSP_BIN: overrideBin }, execPath: fakeExec }))
        .toEqual({ binary: overrideBin, args: ['lsp', '--stdio'] })

      // 2. Packaged unified home self-spawn sets HOME_BE_TOOL=1
      expect(findLanguageServer(untrusted, fallback, { env: { TINKERBELLE_HOME_SELF_LSP: '1' }, execPath: fakeExec }))
        .toEqual({ binary: fakeExec, args: ['lsp', '--stdio'], env: { HOME_BE_TOOL: '1' } })

      // 3. Trusted project home binary is preferred over fallback when allowProjectLsp is true
      expect(findLanguageServer(untrusted, fallback, { allowProjectLsp: true, env: {}, execPath: fakeExec }))
        .toEqual({ binary: join(untrusted, 'node_modules', '.bin', 'home'), args: ['lsp', '--stdio'] })

      // 4. Untrusted project home binary is skipped when allowProjectLsp is false
      expect(findLanguageServer(untrusted, fallback, { allowProjectLsp: false, env: {}, execPath: fakeExec }))
        .toEqual({ binary: join(fallback, 'pantry', '.bin', 'home'), args: ['lsp', '--stdio'] })
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('offsetAtPosition and typeView normalize CRLF cleanly', () => {
    expect(offsetAtPosition('abc\r\ndef', { line: 0, column: 99 })).toBe(3)
    expect(offsetAtPosition('abc\r\ndef', { line: 1, column: 2 })).toBe(7)
    const view = typeView('const x = fetch("https://example.com")\r\nx.status')
    expect(view.text).not.toContain('\r')
    expect(view.toSource(view.toView({ line: 1, column: 4 }))).toEqual({ line: 1, column: 4 })
  })

  test('LanguageService serializes concurrent calls, answers workspace/configuration, clamps EOF diagnostics, and sends shutdown/exit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tb-mock-lsp-'))
    const logPath = join(dir, 'lsp-log.jsonl')
    const mockScript = join(dir, 'mock-lsp.ts')
    writeFileSync(mockScript, `
      import { appendFileSync } from 'node:fs'
      const log = (entry: unknown) => appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(entry) + '\\n')
      log({ argv: process.argv.slice(2), homeBeTool: process.env.HOME_BE_TOOL ?? '' })
      let buf = Buffer.alloc(0)
      const send = (msg: Record<string, unknown>) => {
        const body = JSON.stringify({ jsonrpc: '2.0', ...msg })
        process.stdout.write(\`Content-Length: \${Buffer.byteLength(body)}\\r\\n\\r\\n\${body}\`)
      }
      process.stdin.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        for (;;) {
          const idx = buf.indexOf('\\r\\n\\r\\n')
          if (idx < 0) break
          const len = Number(/Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString())?.[1] ?? 'NaN')
          if (buf.length < idx + 4 + len) break
          const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString())
          buf = buf.subarray(idx + 4 + len)
          log({ method: msg.method ?? null, id: msg.id ?? null, result: msg.result ?? null })
          if (msg.method === 'initialize') {
            send({ id: msg.id, result: { capabilities: {} } })
            // Immediately ask client for workspace/configuration (2 items)
            send({ id: 9001, method: 'workspace/configuration', params: { items: [{ section: 'ts' }, { section: 'home' }] } })
          }
          else if (msg.method === 'textDocument/completion') {
            setTimeout(() => send({ id: msg.id, result: { items: [{ label: 'created_at', kind: 10 }] } }), 25)
          }
          else if (msg.method === 'textDocument/diagnostic') {
            // Report an EOF syntax error on the synthetic export {} line (line === 1 for a 1-line buffer)
            send({
              id: msg.id,
              result: {
                items: [
                  { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 6 } }, message: 'Expected ")"', severity: 1 },
                  { range: { start: { line: 4, character: 0 }, end: { line: 4, character: 5 } }, message: 'Should be ignored (in SESSION_GLOBALS)', severity: 1 },
                ],
              },
            })
          }
          else if (msg.method === 'shutdown') {
            send({ id: msg.id, result: null })
          }
          else if (msg.method === 'exit') {
            process.exit(0)
          }
        }
      })
    `)
    const mock = new LanguageService(dir, {
      binary: process.execPath,
      args: ['run', mockScript, 'lsp', '--stdio'],
      env: { HOME_BE_TOOL: '1' },
    })
    try {
      const [items, diags] = await Promise.all([
        mock.complete('const u = 1\nu.', { line: 1, column: 2 }),
        mock.diagnostics('foo('),
      ])
      expect(items.map(i => i.label)).toEqual(['created_at'])
      expect(diags).toEqual([
        { from: { line: 0, column: 4 }, to: { line: 0, column: 4 }, message: 'Expected ")"', severity: 'error' },
      ])
      mock.stop()
      await Bun.sleep(100)
      const entries = readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
      expect(entries[0]).toMatchObject({ argv: ['lsp', '--stdio'], homeBeTool: '1' })
      expect(entries.some((e: any) => e.id === 9001 && Array.isArray(e.result) && e.result.length === 2)).toBe(true)
      const compIdx = entries.findIndex((e: any) => e.method === 'textDocument/completion')
      const diagIdx = entries.findIndex((e: any) => e.method === 'textDocument/diagnostic')
      expect(compIdx).toBeGreaterThan(0)
      expect(diagIdx).toBeGreaterThan(compIdx)
      expect(entries.some((e: any) => e.method === 'shutdown')).toBe(true)
      expect(entries.some((e: any) => e.method === 'exit')).toBe(true)
    }
    finally {
      mock.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)
})

describe.skipIf(!server)('Home language service on this app', () => {
  test('completes a model instance with its columns and methods', async () => {
    service = new LanguageService(root, server!)
    const text = 'const user = await User.find(1)\nuser?.'
    const items = await service.complete(text, { line: 1, column: 6 })
    const labels = items.map(item => item.label)
    expect(labels).toContain('created_at')
    expect(labels).toContain('save')
  }, 30_000)

  test('reports a real type error on the right line, and not unused locals', async () => {
    const diagnostics = await service!.diagnostics('const name = config.app.name\nconst count: number = name\n')
    expect(diagnostics.map(item => [item.from.line, item.severity])).toEqual([[1, 'error']])
    expect(diagnostics[0]!.message).toContain('not assignable to type \'number\'')
  }, 30_000)

  test('handles JSON-like keys inside buffer strings without corrupting LSP parsing', async () => {
    const diagnostics = await service!.diagnostics('const payload = \'{ "uri": "file:///fake", "id": 999, "text": "x" }\'\nconst count: number = payload\n')
    expect(diagnostics.map(item => [item.from.line, item.severity])).toEqual([[1, 'error']])
  }, 30_000)

  test('names the parameter being typed inside a call', async () => {
    const text = 'function greet(name: string, times: number) {}\ngreet("Ada", '
    const help = await service!.signature(text, { line: 1, column: 13 })
    expect(help?.label).toContain('greet(name: string, times: number)')
    expect(help?.parameters.map(parameter => parameter.label)).toEqual(['name: string', 'times: number'])
    expect(help?.active).toBe(1)
  }, 30_000)

  test('hovers a global with its type', async () => {
    const hover = await service!.hover('User', { line: 0, column: 1 })
    expect(hover).toContain('User')
  }, 30_000)

  test('writes nothing into the project', () => {
    expect(existsSync(join(root, 'app/__tinkerbelle_scratch__.ts'))).toBe(false)
  })
})
