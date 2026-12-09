import { Buffer } from 'node:buffer'
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { deduplicateHtmlStyles, optimizeDesktopViews } from '../../app/Desktop/build-views'
import { createCompressedViewsHandler } from '../../app/Desktop/embedded-views'
import { startAgent } from '../../app/TinkerBelle/agent'
import { VERSION } from '../../app/TinkerBelle/build'
import { Store } from '../../app/TinkerBelle/store'
import { isBunRuntimeExecutable, resolveBunExecutable, summarize } from '../../app/TinkerBelle/targets'
import { crc32, patchPeSubsystemGui, writeStandaloneHomeApp } from '../../bin/build-desktop-home'
import { normalizeSqlFingerprint } from '../../resources/functions/power-tools'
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

describe('home-app standalone packer', () => {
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

      const runtime = join(dir, 'home-app.exe')
      const out = join(dir, 'TinkerBelle.exe')
      writeFileSync(runtime, pe)

      const bigJs = `console.log(${JSON.stringify('tinkerbelle-'.repeat(2000))});`
      const info = writeStandaloneHomeApp(runtime, bigJs, out, { windowsGui: true, compress: true })
      const packed = readFileSync(out)
      expect(packed.subarray(packed.length - 8).toString('ascii')).toBe('HOMEAPP2')
      expect(packed.readUInt16LE(peOff + 24 + 68)).toBe(2)
      expect(info.payloadBytes).toBeLessThan(info.bundleRawBytes / 10)
      expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xCBF43926)
      expect(patchPeSubsystemGui(Buffer.from('not-pe'))).toBe(false)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('TinkerBelle core improvements', () => {
  test('isBunRuntimeExecutable distinguishes Bun from packaged home-app binaries and resolves Bun', () => {
    expect(isBunRuntimeExecutable('/usr/local/bin/bun')).toBe(true)
    expect(isBunRuntimeExecutable('C:\\Users\\dev\\.bun\\bin\\bun.exe')).toBe(true)
    expect(isBunRuntimeExecutable('/Applications/TinkerBelle.app/Contents/MacOS/TinkerBelle')).toBe(false)
    expect(isBunRuntimeExecutable('/tmp/home-app')).toBe(false)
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
    }
    finally {
      await agent.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
