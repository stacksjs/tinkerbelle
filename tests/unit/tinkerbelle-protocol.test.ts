import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { mergeCompletions, offsetAtPosition } from '../../app/TinkerBelle/language'
import { Runner, RunnerExited, RunnerProtocolError, RunnerTimeoutError } from '../../app/TinkerBelle/runner'
import { commandFor } from '../../app/TinkerBelle/targets'

const STACKS_REPO = process.env.STACKS_REPO || join(homedir(), 'Code', 'stacks')
const STACKS_TINKER_PROTOCOL = join(STACKS_REPO, 'storage/framework/core/tinker/src/protocol.ts')
const HAS_STACKS_TINKER_CHECKOUT = existsSync(STACKS_TINKER_PROTOCOL)
  && existsSync(join(STACKS_REPO, 'node_modules/@babel/parser'))

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const runners: Runner[] = []
function track(runner: Runner): Runner {
  runners.push(runner)
  return runner
}

afterEach(() => {
  while (runners.length)
    runners.pop()?.stop()
})

async function collect(runner: Runner, code: string): Promise<any[]> {
  const frames: any[] = []
  await runner.run(code, frame => frames.push(frame))
  return frames
}

describe('upgraded @stacksjs/tinker protocol ops via bundled runner', () => {
  test('driver, reload, panels, routes, schema, config, complete, sql, reset and cancel all work natively', async () => {
    const project = tempDir('tinkerbelle-proto-')
    mkdirSync(join(project, '.tinkerbelle'))
    writeFileSync(join(project, 'package.json'), '{ "name": "proto-app" }')
    writeFileSync(join(project, '.tinkerbelle/driver.ts'), `
      export default {
        name: 'ProtoDriver',
        boot() { (globalThis as any).driverBooted = 1 },
        globals: () => ({ shopGlobal: { label: 'v1', count: 42 } }),
        panels: () => [{ title: 'Shop', sections: [{ title: 'Status', rows: [['Version', 'v1']] }] }],
      }
    `)

    const runner = track(new Runner(await commandFor({ kind: 'local', path: project })))
    await runner.ready

    // ping
    await expect(runner.ping()).resolves.toBeUndefined()

    // driver + panels
    const driver = await runner.loadDriver()
    expect(driver).toMatchObject({ name: 'ProtoDriver', hasPanels: true })
    expect(driver?.path).toEndWith('.tinkerbelle/driver.ts')

    const panels = await runner.panels()
    expect(panels.map(p => p.title)).toEqual(['Runtime', 'Shop'])
    expect(panels[1]?.sections[0]?.rows).toEqual([['Version', 'v1']])

    // driver reload picks up updated file
    writeFileSync(join(project, '.tinkerbelle/driver.ts'), `
      export default {
        name: 'ProtoDriverV2',
        globals: () => ({ shopGlobal: { label: 'v2', count: 99 } }),
        panels: () => [{ title: 'Shop', sections: [{ rows: [['Version', 'v2']] }] }],
      }
    `)
    const reloaded = await runner.loadDriver({ reload: true })
    expect(reloaded?.name).toBe('ProtoDriverV2')
    const updatedPanels = await runner.panels()
    expect(updatedPanels[1]?.sections[0]?.rows).toEqual([['Version', 'v2']])

    // Seed global routes, sqlite db, config with secrets, and a mock ORM model + user variable
    await collect(runner, `
      const { Database } = await import('bun:sqlite')
      const sqlite = new Database(':memory:')
      sqlite.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL, role TEXT)')
      sqlite.exec("INSERT INTO users (email, role) VALUES ('ada@example.com', 'admin'), ('grace@example.com', 'member')")
      globalThis.db = sqlite
      globalThis.route = {
        routes: [
          { method: 'get', path: '/api/users', name: 'users.index', middleware: ['auth'] },
          { methods: ['post'], url: '/api/orders', name: 'orders.store' },
        ],
      }
      globalThis.config = {
        app: { name: 'ProtoApp', env: 'staging', apiKey: 'sk-super-secret', primaryKey: 'id' },
        database: { url: 'postgres://admin:topsecret@db.internal:5432/app', password: 'pw' },
      }
      globalThis.Account = {
        getDefinition: () => ({ name: 'Account', table: 'accounts', primaryKey: 'id', attributes: { id: {}, email: {} } }),
        customStatic: () => 'ok',
      }
      const userSessionVar = { alpha: 1, beta: () => 2 }
      userSessionVar.alpha
    `)

    // routes
    const routes = await runner.routes()
    expect(routes).toEqual([
      { method: 'GET', path: '/api/users', name: 'users.index', middleware: ['auth'] },
      { method: 'POST', path: '/api/orders', name: 'orders.store' },
    ])

    // schema (all + single table)
    const tables = await runner.schema()
    expect(tables).toHaveLength(1)
    expect(tables[0]).toMatchObject({ name: 'users', rowCount: 2 })
    expect(tables[0]?.columns.map(c => c.name)).toEqual(['id', 'email', 'role'])
    expect(tables[0]?.columns[0]?.primaryKey).toBe(true)
    expect(await runner.schema('missing')).toEqual([])

    // config + secret redaction
    const fullConfig = await runner.config() as Record<string, any>
    expect(fullConfig.app.name).toBe('ProtoApp')
    expect(fullConfig.app.primaryKey).toBe('id')
    expect(fullConfig.app.apiKey).toBe('[REDACTED]')
    expect(fullConfig.database.password).toBe('[REDACTED]')
    expect(fullConfig.database.url).toBe('postgres://admin:[REDACTED]@db.internal:5432/app')
    expect(await runner.config('app.env')).toBe('staging')
    expect(await runner.config('app.apiKey')).toBe('[REDACTED]')

    // sql (parameterized + invalid error)
    const sqlRes = await runner.sql('SELECT id, email FROM users WHERE role = ?', ['admin'])
    expect(sqlRes.columns).toEqual(['id', 'email'])
    expect(sqlRes.rows).toEqual([{ id: 1, email: 'ada@example.com' }])
    expect(sqlRes.durationMs).toBeGreaterThanOrEqual(0)
    await expect(runner.sql('SELECT * FROM nonexistent_table_xyz')).rejects.toBeInstanceOf(RunnerProtocolError)

    // complete (models, ORM static methods, session variables, object properties)
    const modelCompletions = await runner.complete('Acc')
    expect(modelCompletions.some(item => item.label === 'Account' && item.kind === 'model')).toBe(true)

    const ormMethodCompletions = await runner.complete('Account.fi')
    expect(ormMethodCompletions.some(item => item.label === 'find' && item.kind === 'method')).toBe(true)

    const varCompletions = await runner.complete('userSession')
    expect(varCompletions.some(item => item.label === 'userSessionVar' && item.kind === 'variable')).toBe(true)

    const memberCompletions = await runner.complete('userSessionVar.')
    expect(memberCompletions.map(item => item.label)).toEqual(['alpha', 'beta'])

    // cancel in-flight evaluation without killing runner or losing state
    const cancelFrames: any[] = []
    const slowRun = runner.run('await new Promise(() => {})', frame => cancelFrames.push(frame))
    await Bun.sleep(40)
    const cancelled = await runner.cancel()
    expect(cancelled).toEqual({ cancelled: true, supported: true })
    await slowRun
    expect(cancelFrames.some(frame => frame.type === 'cancelled')).toBe(true)
    expect(cancelFrames.at(-1)).toMatchObject({ type: 'done', ok: false })
    expect(runner.running).toBe(true)
    // State survives cancellation
    const afterCancel = await collect(runner, 'userSessionVar.alpha + shopGlobal.count')
    expect(afterCancel.find(frame => frame.type === 'result')?.value).toEqual({ t: 'number', v: 100 })

    // reset clears user variables while keeping driver globals and process alive
    const resetRes = await runner.reset()
    expect(resetRes).toEqual({ ok: true, supported: true })
    expect(runner.running).toBe(true)
    const afterReset = await collect(runner, 'typeof userSessionVar')
    expect(afterReset.find(frame => frame.type === 'result')?.value).toEqual({ t: 'string', v: 'undefined' })
    const driverSurvived = await collect(runner, 'shopGlobal.label')
    expect(driverSurvived.find(frame => frame.type === 'result')?.value).toEqual({ t: 'string', v: 'v2' })
  }, 30_000)
})

describe.skipIf(!HAS_STACKS_TINKER_CHECKOUT)('native Stacks serveTinker v2+ wire compatibility', () => {
  test('speaks all new protocol ops directly against Stacks serveTinker', async () => {
    const script = `
      import { Database } from 'bun:sqlite'
      import { serveTinker } from ${JSON.stringify(STACKS_TINKER_PROTOCOL)}
      const db = new Database(':memory:')
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)')
      db.exec("INSERT INTO items (name) VALUES ('bell'), ('wand')")
      await serveTinker({
        boot: false,
        db,
        config: { app: { name: 'StacksLive', env: 'local', secretKey: 'shh' } },
        routes: [{ method: 'GET', path: '/health', name: 'health' }],
        globals: {
          Item: { getDefinition: () => ({ name: 'Item', table: 'items', attributes: { id: {}, name: {} } }) },
        },
      })
    `
    const runner = track(new Runner({ command: [process.execPath, '-e', script] }))
    await runner.ready

    expect(await runner.routes()).toEqual([{ method: 'GET', path: '/health', name: 'health' }])
    const tables = await runner.schema('items')
    expect(tables).toHaveLength(1)
    expect(tables[0]).toMatchObject({ name: 'items', rowCount: 2 })
    expect(await runner.config('app')).toEqual({ name: 'StacksLive', env: 'local', secretKey: '[REDACTED]' })
    expect((await runner.sql('SELECT name FROM items ORDER BY id')).rows).toEqual([{ name: 'bell' }, { name: 'wand' }])
    expect((await runner.panels()).map(p => p.title)).toEqual(['App', 'Runtime'])
    expect((await runner.complete('It')).some(i => i.label === 'Item' && i.kind === 'model')).toBe(true)

    await collect(runner, 'const ephemeral = 77; ephemeral')
    expect((await runner.complete('ephem')).some(i => i.label === 'ephemeral')).toBe(true)

    // Cancel a hung evaluation natively
    const frames: any[] = []
    const pending = runner.run('await new Promise(() => {})', f => frames.push(f))
    await Bun.sleep(40)
    expect(await runner.cancel()).toEqual({ cancelled: true, supported: true })
    await pending
    expect(frames.some(f => f.type === 'cancelled')).toBe(true)
    expect((await collect(runner, 'ephemeral')).find(f => f.type === 'result')?.value).toEqual({ t: 'number', v: 77 })

    // Reset clears user variable without restarting
    expect(await runner.reset()).toEqual({ ok: true, supported: true })
    expect((await collect(runner, 'typeof ephemeral')).find(f => f.type === 'result')?.value).toEqual({ t: 'string', v: 'undefined' })
  }, 30_000)
})

describe('graceful fallback against legacy @stacksjs/tinker targets', () => {
  test('falls back cleanly when target rejects unknown ops without request ids', async () => {
    const project = tempDir('tinkerbelle-legacy-')
    mkdirSync(join(project, '.tinkerbelle'))
    writeFileSync(join(project, '.tinkerbelle/driver.ts'), `
      export default {
        name: 'LegacyDriver',
        globals: () => ({ legacyFlag: true }),
        panels: () => [{ title: 'LegacyPanel', sections: [{ rows: [['Mode', 'fallback']] }] }],
      }
    `)

    // Spawn the raw 0.75.789 serveTinker which ONLY implements eval, ping, models, exit
    // and emits `{ type: 'protocol-error', message: 'unknown request: <op>' }` (no id).
    const legacyScript = `
      import { serveTinker } from '@stacksjs/tinker'
      await serveTinker({ boot: false, cwd: ${JSON.stringify(project)} })
    `
    const runner = track(new Runner({ command: [process.execPath, '-e', legacyScript], cwd: join(import.meta.dir, '../..') }))
    await runner.ready

    // driver falls back to DRIVER_BOOTSTRAP
    const driver = await runner.loadDriver()
    expect(driver).toMatchObject({ name: 'LegacyDriver', hasPanels: true })

    // panels falls back to PANELS_SNIPPET
    const panels = await runner.panels()
    expect(panels.map(p => p.title)).toEqual(['Runtime', 'LegacyPanel'])
    expect(panels[1]?.sections[0]?.rows).toEqual([['Mode', 'fallback']])

    // Seed global route/config/db for fallback introspection tests
    await collect(runner, `
      const { Database } = await import('bun:sqlite')
      const sqlite = new Database(':memory:')
      sqlite.exec('CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT)')
      sqlite.exec("INSERT INTO posts (title) VALUES ('hello')")
      globalThis.db = sqlite
      globalThis.route = { routes: [{ method: 'get', path: '/posts', name: 'posts.index' }] }
      globalThis.config = { app: { name: 'OldApp', secretToken: 'hide-me' } }
      1
    `)

    expect(await runner.routes()).toEqual([{ method: 'GET', path: '/posts', name: 'posts.index' }])
    expect((await runner.schema())[0]).toMatchObject({ name: 'posts', rowCount: 1 })
    expect(await runner.config('app')).toEqual({ name: 'OldApp', secretToken: '[REDACTED]' })
    expect((await runner.sql('SELECT title FROM posts')).rows).toEqual([{ title: 'hello' }])

    // Unsupported interactive ops degrade cleanly without crashing
    expect(await runner.complete('post')).toEqual([])
    expect(await runner.reset()).toEqual({ ok: false, supported: false })
    expect(await runner.cancel()).toEqual({ cancelled: false, supported: false })
  }, 30_000)
})

describe('pending request cleanup on crash and timeout', () => {
  test('all pending requests reject with RunnerExited instead of hanging when the target crashes', async () => {
    // A fake target that emits ready, then sleeps briefly and exits without answering requests.
    const crashScript = `
      import { writeSync } from 'node:fs'
      writeSync(1, '\\x1E' + JSON.stringify({ type: 'ready', session: { cwd: process.cwd(), booted: false, bun: Bun.version, warnings: [] }, protocol: 2 }) + '\\n')
      setTimeout(() => process.exit(42), 80)
      await new Promise(() => {})
    `
    const runner = track(new Runner({ command: [process.execPath, '-e', crashScript] }))
    await runner.ready

    const results = await Promise.allSettled([
      runner.models(5000),
      runner.panels(5000),
      runner.routes(5000),
      runner.schema(undefined, 5000),
      runner.config(undefined, 5000),
      runner.complete('x', 1, 5000),
      runner.reset(5000),
      runner.sql('SELECT 1', [], 5000),
      runner.loadDriver({ timeoutMs: 5000 }),
      runner.cancel(undefined, 5000),
    ])

    for (const outcome of results) {
      expect(outcome.status).toBe('rejected')
      if (outcome.status === 'rejected')
        expect(outcome.reason).toBeInstanceOf(RunnerExited)
    }

    // Subsequent calls on an already-exited runner also reject cleanly
    await expect(runner.models()).rejects.toBeInstanceOf(RunnerExited)
    await expect(runner.routes()).rejects.toBeInstanceOf(RunnerExited)
  }, 15_000)

  test('an unresponsive target rejects with RunnerTimeoutError', async () => {
    const silentScript = `
      import { writeSync } from 'node:fs'
      writeSync(1, '\\x1E' + JSON.stringify({ type: 'ready', session: { cwd: process.cwd(), booted: false, bun: Bun.version, warnings: [] }, protocol: 2 }) + '\\n')
      setInterval(() => {}, 60_000)
    `
    const runner = track(new Runner({ command: [process.execPath, '-e', silentScript] }))
    await runner.ready

    await expect(runner.routes(120)).rejects.toBeInstanceOf(RunnerTimeoutError)
    await expect(runner.complete('x', 1, 120)).rejects.toBeInstanceOf(RunnerTimeoutError)
  }, 10_000)
})

describe('completion helpers', () => {
  test('offsetAtPosition computes accurate 0-based cursor offsets across lines', () => {
    const text = 'const a = 1\nconst b = 2\nab'
    expect(offsetAtPosition(text, { line: 0, column: 5 })).toBe(5)
    expect(offsetAtPosition(text, { line: 1, column: 6 })).toBe(18)
    expect(offsetAtPosition(text, { line: 2, column: 2 })).toBe(26)
  })

  test('mergeCompletions prioritizes live session variables and models while deduplicating LSP entries', () => {
    const merged = mergeCompletions(
      [
        { label: 'User', kind: 'class', detail: 'typeof User' },
        { label: 'console', kind: 'variable', detail: 'Console' },
      ],
      [
        { label: 'myVar', kind: 'variable', detail: 'object' },
        { label: 'User', kind: 'model', detail: 'model (users)' },
        { label: 'Post', kind: 'model', detail: 'model (posts)' },
        { label: 'globalHelper', kind: 'global', detail: 'function' },
      ],
    )
    expect(merged.map(i => i.label)).toEqual(['myVar', 'Post', 'User', 'console', 'globalHelper'])
    // Existing LSP entry retains its rich TypeScript detail
    expect(merged.find(i => i.label === 'User')?.detail).toBe('typeof User')
  })
})
