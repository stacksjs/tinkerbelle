import { Buffer } from 'node:buffer'
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { activationKeyFromUrl } from '../../app/Desktop/Agent'
import { deduplicateHtmlStyles, factorDuplicateScopedScripts, minifyCss, minifyInlineScripts, optimizeDesktopViews } from '../../app/Desktop/build-views'
import { createCompressedViewsHandler } from '../../app/Desktop/embedded-views'
import { startAgent } from '../../app/TinkerBelle/agent'
import { VERSION } from '../../app/TinkerBelle/build'
import { tokenMatches } from '../../app/TinkerBelle/mcp'
import { DEFAULT_PREFERENCES, mergePreferences } from '../../app/TinkerBelle/preferences'
import { assertReadOnlySql, lookupConfigPath, redactConfigValue, redactUrlCredentials } from '../../app/TinkerBelle/protocol'
import { Store } from '../../app/TinkerBelle/store'
import { isBunRuntimeExecutable, resolveBunExecutable, summarize } from '../../app/TinkerBelle/targets'
import { crc32, HOME_ASSETS, HOME_TAG, patchPeSubsystemGui, resolveHomeRuntime, sha256File, writeStandaloneHomeApp } from '../../bin/build-desktop-home'
import { exportResultAs, normalizeSqlFingerprint } from '../../resources/functions/power-tools'
import { viewRows } from '../../resources/functions/tinker-table'

function memorySecrets() {
  const bag = new Map<string, string>()
  return {
    get: async (name: string) => bag.get(name) ?? null,
    set: async (name: string, value: string) => { bag.set(name, value) },
    delete: async (name: string) => { bag.delete(name) },
  }
}

describe('desktop view optimizer and compressed asset handler', () => {
  test('deduplicateHtmlStyles strips repeated component style blocks while keeping order', () => {
    const html = '<style>body{color:red}</style><style>a{color:blue}</style><style>body{color:red}</style><p>hi</p>'
    expect(deduplicateHtmlStyles(html)).toBe('<style>body{color:red}</style><style>a{color:blue}</style><p>hi</p>')
  })

  test('optimizeDesktopViews drops redundant 404.html and deduplicates HTML styles', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tb-views-opt-'))
    try {
      const repeated = '<style>:root{--a:1}</style>'.repeat(10)
      writeFileSync(join(dir, 'index.html'), `<html>${repeated}<body>ok</body></html>`)
      writeFileSync(join(dir, '404.html'), '<html>duplicate 404</html>')
      const res = optimizeDesktopViews(dir)
      expect(res.removedFiles).toEqual(['404.html'])
      expect(res.savedBytes).toBeGreaterThan(150)
      expect(readFileSync(join(dir, 'index.html'), 'utf8')).toBe('<html><style>:root{--a:1}</style><body>ok</body></html>')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('createCompressedViewsHandler serves pre-gzipped bytes when accepted and gunzips otherwise', async () => {
    const html = '<!doctype html><h1>TinkerBelle</h1>'
    const handler = createCompressedViewsHandler({
      '/index.html': {
        contentType: 'text/html; charset=utf-8',
        gzipBase64: Buffer.from(gzipSync(Buffer.from(html))).toString('base64'),
      },
    })

    const gzRes = handler(new Request('http://127.0.0.1:9999/', { headers: { 'accept-encoding': 'gzip, deflate' } }))
    expect(gzRes?.status).toBe(200)
    expect(gzRes?.headers.get('content-encoding')).toBe('gzip')
    expect(gzRes?.headers.get('cache-control')).toBe('no-store')

    const plainRes = handler(new Request('http://127.0.0.1:9999/'))
    expect(plainRes?.status).toBe(200)
    expect(plainRes?.headers.get('content-encoding')).toBeNull()
    expect(await plainRes?.text()).toBe(html)
  })
})

describe('home runtime', () => {
  test('pins the single home release with a SHA-256 for every target', () => {
    for (const target of ['darwin-arm64', 'linux-x64', 'windows-x64'] as const) {
      const asset = HOME_ASSETS[target]
      expect(asset.url).toBe(`https://github.com/home-lang/home/releases/download/${HOME_TAG}/${asset.filename}`)
      expect(asset.filename).toStartWith(`home-${target}.`)
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  test('refuses a cached or downloaded archive that does not match its digest', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tb-home-cache-'))
    const cacheDir = join(root, 'storage/framework/cache/home', HOME_TAG)
    mkdirSync(cacheDir, { recursive: true })
    const archive = join(cacheDir, HOME_ASSETS['darwin-arm64'].filename)
    writeFileSync(archive, 'tampered')
    const realFetch = globalThis.fetch
    const requested: string[] = []
    globalThis.fetch = (async (url: string) => {
      requested.push(String(url))
      return new Response('also tampered')
    }) as unknown as typeof fetch
    try {
      await expect(resolveHomeRuntime('darwin-arm64', root)).rejects.toThrow('SHA-256 mismatch')
      expect(requested).toEqual([HOME_ASSETS['darwin-arm64'].url])
      expect(existsSync(archive)).toBe(false)
      expect(readdirSync(cacheDir)).toEqual([])
    }
    finally {
      globalThis.fetch = realFetch
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('unpacks the binary from both archive formats', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tb-home-unpack-'))
    const cacheDir = join(root, 'storage/framework/cache/home', HOME_TAG)
    mkdirSync(cacheDir, { recursive: true })
    const saved = { ...HOME_ASSETS }
    try {
      for (const target of ['darwin-arm64', 'windows-x64'] as const) {
        const asset = HOME_ASSETS[target]
        const source = mkdtempSync(join(root, 'source-'))
        writeFileSync(join(source, asset.binary), `binary for ${target}`)
        const archive = join(cacheDir, asset.filename)
        if (asset.filename.endsWith('.zip'))
          execFileSync('zip', ['-qj', archive, join(source, asset.binary)])
        else
          execFileSync('tar', ['-czf', archive, '-C', source, asset.binary])
        HOME_ASSETS[target] = { ...asset, sha256: sha256File(archive) }
        const binary = await resolveHomeRuntime(target, root)
        expect(binary).toEndWith(target === 'windows-x64' ? 'home-windows-x64.exe' : 'home-darwin-arm64')
        expect(readFileSync(binary, 'utf8')).toBe(`binary for ${target}`)
      }
    }
    finally {
      Object.assign(HOME_ASSETS, saved)
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('home standalone packer', () => {
  test('writeStandaloneHomeApp emits HOMEAPP2 gzip trailer and patches PE GUI subsystem', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tb-home-pack-'))
    try {
      const peOff = 0x80
      const pe = Buffer.alloc(peOff + 24 + 96)
      pe[0] = 0x4D
      pe[1] = 0x5A
      pe.writeUInt32LE(peOff, 0x3C)
      pe[peOff] = 0x50
      pe[peOff + 1] = 0x45
      pe.writeUInt16LE(0x20B, peOff + 24)
      pe.writeUInt16LE(3, peOff + 24 + 68)

      const runtime = join(dir, 'home.exe')
      const out = join(dir, 'TinkerBelle.exe')
      writeFileSync(runtime, pe)

      const bigJs = `console.log(${JSON.stringify('tinkerbelle-'.repeat(2000))});`
      const info = writeStandaloneHomeApp(runtime, bigJs, out, { windowsGui: true, compress: true })
      const packed = readFileSync(out)
      expect(packed.subarray(packed.length - 8).toString('ascii')).toBe('HOMEAPP2')
      expect(packed.readUInt16LE(peOff + 24 + 68)).toBe(2)
      expect(info.payloadBytes).toBeLessThan(info.bundleRawBytes / 10)

      const outZst = join(dir, 'TinkerBelle-zst.exe')
      const infoZst = writeStandaloneHomeApp(out, bigJs, outZst, { windowsGui: true, compress: 'zstd' })
      const packedZst = readFileSync(outZst)
      expect(packedZst.subarray(packedZst.length - 8).toString('ascii')).toBe('HOMEAPP3')
      expect(infoZst.payloadBytes).toBeLessThan(info.payloadBytes)
      expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xCBF43926)
      expect(patchPeSubsystemGui(Buffer.from('not-pe'))).toBe(false)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('TinkerBelle core improvements', () => {
  test('isBunRuntimeExecutable distinguishes Bun from the packaged home binary and resolves Bun', () => {
    expect(isBunRuntimeExecutable('/usr/local/bin/bun')).toBe(true)
    expect(isBunRuntimeExecutable('C:\\Users\\dev\\.bun\\bin\\bun.exe')).toBe(true)
    expect(isBunRuntimeExecutable('/Applications/TinkerBelle.app/Contents/MacOS/TinkerBelle')).toBe(false)
    expect(isBunRuntimeExecutable('/tmp/home')).toBe(false)
    expect(resolveBunExecutable().length).toBeGreaterThan(0)
  })

  test('summarize derives clean basename for local paths', () => {
    const info = summarize({ kind: 'local', path: '/tmp/my-stacks-app' })
    expect(info.label).toBe('my-stacks-app')
  })

  test('Store.deleteHistoryEntry deletes a single history row and returns false when missing', () => {
    const store = new Store(':memory:')
    try {
      store.recordRun('sandbox', '1 + 1', true, 2)
      store.recordRun('sandbox', '2 + 2', true, 3)
      const before = store.history({ connection: 'sandbox' })
      expect(before).toHaveLength(2)
      expect(store.deleteHistoryEntry(before[0]!.id)).toBe(true)
      expect(store.deleteHistoryEntry(999_999)).toBe(false)
      const after = store.history({ connection: 'sandbox' })
      expect(after).toHaveLength(1)
      expect(after[0]!.code).toBe('1 + 1')
    }
    finally {
      store.close()
    }
  })

  test('viewRows places empty cells after numbers when sorting numerically', () => {
    const table = {
      columns: ['name', 'age'],
      rows: [['Empty', ''], ['Young', '5'], ['Old', '30']],
      more: 0,
    }
    const asc = viewRows(table, '', { column: 1, descending: false })
    expect(asc.map(r => r[0])).toEqual(['Young', 'Old', 'Empty'])
    const desc = viewRows(table, '', { column: 1, descending: true })
    expect(desc.map(r => r[0])).toEqual(['Old', 'Young', 'Empty'])
  })

  test('normalizeSqlFingerprint groups IN lists and hex literals', () => {
    const a = normalizeSqlFingerprint('SELECT * FROM users WHERE id IN (1, 2, 3) AND mask = 0xff')
    const b = normalizeSqlFingerprint('SELECT * FROM users WHERE id IN (9, 10) AND mask = 0x10')
    expect(a).toBe(b)
    expect(a).toContain('IN (...)')
  })

  test('agent exposes version in state, DELETE /__tinkerbelle/recent, and single history delete', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tb-core-imp-'))
    const agent = await startAgent({
      storePath: join(dir, 'tinkerbelle.sqlite'),
      secrets: memorySecrets(),
    })
    try {
      const origin = `http://127.0.0.1:${agent.port}`
      const trade = await fetch(agent.url, { redirect: 'manual' })
      const cookie = (trade.headers.get('set-cookie') ?? '').split(';')[0]!
      const stateRes = await fetch(`${origin}/__tinkerbelle/state`, { headers: { cookie } })
      const stateJson = await stateRes.json() as { version: string, csrfToken: string }
      expect(stateJson.version).toBe(VERSION)

      const csrfHeaders = {
        cookie,
        'origin': origin,
        'content-type': 'application/json',
        'x-tinkerbelle-csrf': stateJson.csrfToken,
      }

      const forgetRes = await fetch(`${origin}/__tinkerbelle/recent?key=sandbox`, {
        method: 'DELETE',
        headers: csrfHeaders,
      })
      expect(forgetRes.status).toBe(200)
      expect((await forgetRes.json() as { ok: boolean }).ok).toBe(true)

      const missingHist = await fetch(`${origin}/__tinkerbelle/history?id=999999`, {
        method: 'DELETE',
        headers: csrfHeaders,
      })
      expect(missingHist.status).toBe(404)

      // Wave 2 security: SSH spread bypass on /__tinkerbelle/discover must be rejected
      const discoverInjection = await fetch(`${origin}/__tinkerbelle/discover`, {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({ target: 'containers', ssh: { kind: 'sandbox', host: '-oProxyCommand=id' } }),
      })
      expect(discoverInjection.status).toBe(422)

      // Wave 2 security: /__tinkerbelle/boxes requires project trust before spawning buddy
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'untrusted-demo' }))
      const connectLocal = await fetch(`${origin}/__tinkerbelle/connect`, {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({ kind: 'local', path: dir }),
      })
      expect(connectLocal.status).toBe(200)
      const untrustedBoxes = await fetch(`${origin}/__tinkerbelle/boxes`, {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({ environment: 'production' }),
      })
      expect(untrustedBoxes.status).toBe(403)
      expect((await untrustedBoxes.json() as { needsTrust?: boolean }).needsTrust).toBe(true)

      // Wave 2 security: empty/zero history & snippet deletes return 400
      const zeroHist = await fetch(`${origin}/__tinkerbelle/history?id=0`, {
        method: 'DELETE',
        headers: csrfHeaders,
      })
      expect(zeroHist.status).toBe(400)
    }
    finally {
      await agent.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('Wave 2 protocol & SQL read-only hardening blocks PRAGMA mutations, MySQL executable comments, and row locks', () => {
    expect(() => assertReadOnlySql('PRAGMA main.query_only(0)')).toThrow()
    expect(() => assertReadOnlySql('PRAGMA foreign_keys(0)')).toThrow()
    expect(() => assertReadOnlySql('SELECT 1 /*!50000 INTO OUTFILE \'/tmp/x\' */')).toThrow()
    expect(() => assertReadOnlySql('SELECT * FROM users FOR UPDATE')).toThrow()
    expect(() => assertReadOnlySql('SELECT * FROM users LOCK IN SHARE MODE')).toThrow()
    expect(() => assertReadOnlySql('PRAGMA table_info(\'users\')')).not.toThrow()
    expect(() => assertReadOnlySql('SELECT $$a;b$$ AS s')).not.toThrow()
  })

  test('Wave 2 redaction and config lookup prevent prototype traversal and password-only URL leaks', () => {
    expect(redactUrlCredentials('redis://:topsecret@127.0.0.1:6379/0')).toBe('redis://:[REDACTED]@127.0.0.1:6379/0')
    expect(redactUrlCredentials('Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig')).toBe('Bearer [REDACTED]')
    expect(redactUrlCredentials('https://api.example.com/v1?api_key=sk_live_123&ok=1')).toContain('api_key=[REDACTED]')
    expect(redactConfigValue(new Uint8Array([1, 2, 3]))).toBe('[Bytes(3)]')
    expect(redactConfigValue(new Map([['password', 'secret'], ['host', 'db']]))).toEqual({ password: '[REDACTED]', host: 'db' })
    expect(lookupConfigPath({ app: { name: 'demo' } }, 'toString')).toMatchObject({ found: false, value: undefined })
    expect(lookupConfigPath({ app: { name: 'demo' } }, 'app.constructor')).toMatchObject({ found: false, value: undefined })
    expect(lookupConfigPath({ app: { name: 'demo' } }, 'app.name')).toMatchObject({ found: true, value: 'demo' })
  })

  test('Wave 2 preferences, tokenMatches, power-tools, and view asset pruning', () => {
    const keepFont = mergePreferences({ ...DEFAULT_PREFERENCES, fontSize: 15 }, { fontSize: null as unknown as number })
    expect(keepFont.fontSize).toBe(15)
    expect(mergePreferences({ ...DEFAULT_PREFERENCES, fontSize: 15 }, { fontSize: '' as unknown as number }).fontSize).toBe(15)

    expect(tokenMatches('Bearer secret-token', 'secret-token')).toBe(true)
    expect(tokenMatches('secret-token', 'secret-token')).toBe(false)
    expect(tokenMatches('Bearer ', '')).toBe(false)

    expect(normalizeSqlFingerprint('SELECT * FROM t WHERE id IN (1)')).toBe(
      normalizeSqlFingerprint('SELECT * FROM t WHERE id IN (1, 2, 3)'),
    )

    const nestedSql = exportResultAs('sql', {
      value: { t: 'array', length: 1, items: [{ t: 'object', entries: [['id', { t: 'number', v: '1' }], ['meta', { t: 'object', entries: [['a', { t: 'number', v: '2' }]] }]] }] },
      table: null,
      code: '',
      queries: [],
      output: '',
      model: 'items',
    })
    expect(nestedSql).toContain('{"a":"2"}')

    const fencedReport = exportResultAs('report', {
      value: null,
      table: null,
      code: 'const x = "```"',
      queries: [],
      output: '```js\nalert(1)\n```',
    })
    expect(fencedReport).toContain('````')

    const dir = mkdtempSync(join(tmpdir(), 'tb-views-prune-'))
    try {
      mkdirSync(join(dir, 'assets', 'images'), { recursive: true })
      writeFileSync(join(dir, 'index.html'), '<html><body><img src="/assets/images/used.png"></body></html>')
      writeFileSync(join(dir, 'assets', 'images', 'used.png'), 'used-bytes')
      writeFileSync(join(dir, 'assets', 'images', 'unused.png'), 'unused-bytes-12345')
      const res = optimizeDesktopViews(dir)
      expect(res.removedFiles).toContain('assets/images/unused.png')
      expect(res.removedFiles).not.toContain('assets/images/used.png')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('desktop view minifier, embedded-views headers, Agent deep-link validation, and PE security dir clearing', async () => {
    // minifyCss must NEVER collapse descendant space before `:` or `::`, nor corrupt quoted strings / url()
    const css = `
      /* comment */
      [data-tinkerbelle-theme] :focus-visible { outline: 2px solid #fff; content: "a : b"; background: url(data:image/svg+xml,<svg> </svg>); width: calc(100% - 12px); }
      [data-tinkerbelle-theme] ::selection { background: #222; }
    `
    const min = minifyCss(css)
    expect(min).toContain('[data-tinkerbelle-theme] :focus-visible{')
    expect(min).toContain('[data-tinkerbelle-theme] ::selection{')
    expect(min).toContain('content:"a : b"')
    expect(min).toContain('calc(100% - 12px)')

    // minifyInlineScripts re-escapes `</script` (which Bun.Transpiler unescapes from `<\/script>`) and skips non-JS script types like importmap
    const htmlWithScripts = [
      `<script type="importmap">{ "imports": { "foo": "/foo.js" } }</script>`,
      `<script>function render() {\n  const closeTag = "<\\/script>";\n  const extra = "padding to exceed sixty four characters for minification";\n  return closeTag + extra;\n}</script>`,
    ].join('')
    const minHtml = minifyInlineScripts(htmlWithScripts)
    expect(minHtml).toContain('<script type="importmap">{ "imports": { "foo": "/foo.js" } }</script>')
    expect(minHtml).toContain('<\\/script>')
    expect(minHtml.length).toBeLessThan(htmlWithScripts.length)

    // factorDuplicateScopedScripts factors repeated STX IIFEs whose only difference is their embedded scopeId
    const bodyFor = (id: string) => `const el = document.querySelector("[data-stx-id=\\"${id}\\"]"); if (el) { el.dataset.ready = "${id}"; console.log("initialized component scope", "${id}"); }`
    const repeatedIife = `<script>(function(__scopeId){${bodyFor('stx_row_1')}})("stx_row_1");</script><script>(function(__scopeId){${bodyFor('stx_row_2')}})("stx_row_2");</script>`
    const factored = factorDuplicateScopedScripts(repeatedIife)
    expect(factored).toContain('window.__stxSharedSetup')
    expect(factored.length).toBeLessThan(repeatedIife.length)

    // embedded-views HEAD returns Content-Length + security headers + normalizes `//settings`
    const settingsHtml = '<!doctype html><h1>Settings</h1>'
    const handler = createCompressedViewsHandler({
      '/settings.html': {
        contentType: 'text/html; charset=utf-8',
        gzipBase64: Buffer.from(gzipSync(Buffer.from(settingsHtml))).toString('base64'),
      },
      '/assets/logo.svg': {
        contentType: 'image/svg+xml',
        gzipBase64: Buffer.from(gzipSync(Buffer.from('<svg/>'))).toString('base64'),
      },
    })
    const headRes = handler(new Request('http://127.0.0.1:9999//settings', { method: 'HEAD' }))
    expect(headRes?.status).toBe(200)
    expect(Number(headRes?.headers.get('content-length'))).toBe(settingsHtml.length)
    expect(headRes?.headers.get('x-frame-options')).toBe('DENY')
    expect(headRes?.headers.get('x-content-type-options')).toBe('nosniff')
    expect(headRes?.headers.get('referrer-policy')).toBe('no-referrer')
    const assetRes = handler(new Request('http://127.0.0.1:9999/assets/logo.svg'))
    expect(assetRes?.headers.get('cache-control')).toBe('public, max-age=86400')

    // Agent deep-link key validation
    expect(activationKeyFromUrl('tinkerbelle://activate?key=TB-PRO-12345678')).toBe('TB-PRO-12345678')
    expect(activationKeyFromUrl('tinkerbelle:///activate/?key=TB-PRO-12345678')).toBe('TB-PRO-12345678')
    expect(activationKeyFromUrl('tinkerbelle://activate?key=short')).toBeUndefined()
    expect(activationKeyFromUrl('tinkerbelle://activate?key=bad%20key%20chars!')).toBeUndefined()
    expect(activationKeyFromUrl('https://activate?key=TB-PRO-12345678')).toBeUndefined()

    // patchPeSubsystemGui clears PE32+ Security Directory (DataDirectory[4] at optOff + 144)
    const peOff = 0x80
    const pe = Buffer.alloc(peOff + 24 + 160)
    pe[0] = 0x4D
    pe[1] = 0x5A
    pe.writeUInt32LE(peOff, 0x3C)
    pe[peOff] = 0x50
    pe[peOff + 1] = 0x45
    pe.writeUInt16LE(0x20B, peOff + 24)
    pe.writeUInt16LE(3, peOff + 24 + 68)
    pe.writeUInt32LE(0x123456, peOff + 24 + 144)
    pe.writeUInt32LE(0x2000, peOff + 24 + 148)
    expect(patchPeSubsystemGui(pe)).toBe(true)
    expect(pe.readUInt32LE(peOff + 24 + 144)).toBe(0)
    expect(pe.readUInt32LE(peOff + 24 + 148)).toBe(0)
  })
})
