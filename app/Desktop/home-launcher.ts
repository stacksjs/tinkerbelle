import type { WebviewAgentModule } from '@stacksjs/desktop-build'
import type { EmbeddedGzipAsset } from './embedded-views'
import { existsSync } from 'node:fs'
import process from 'node:process'
import {
  acquireWebviewInstance,
  applyWidenedPath,
  craftWindowCommand,
  createDesktopUpdater,
  createWebviewGate,
  desktopAppPaths,
  forwardToInstance,
  INSTANCE_PATH,
  logToFileWhenDetached,
  parseLaunchArguments,
  publishInstancePort,
  releaseWebviewInstance,
  resolveWebviewRuntime,
  showFailureWindow,
  updateRequestHandler,
  WAIT_PID_FLAG,
} from '@stacksjs/desktop-build'
import { createCompressedViewsHandler } from './embedded-views'

export interface HomeWebviewManifest {
  appName: string
  appId: string
  version: string
  runtime: 'beside' | string
  window: {
    title: string
    width: number
    height: number
    darkMode?: boolean
    devtools?: boolean
    titlebarHidden?: boolean
    arguments?: string[]
  }
  port?: number
  startPath?: string
  publicPaths?: string[]
  urlSchemes?: string[]
  updates?: {
    feedUrl: string
    publicKeys: Record<string, string>
    channel?: string
    checkEveryHours?: number
  }
  runtimeFlags?: string[]
  sourceRevision?: string
}

export interface RunHomeWebviewOptions {
  manifest: HomeWebviewManifest
  views: Record<string, EmbeddedGzipAsset>
  module: WebviewAgentModule
}

async function readSecondInstance(request: Request): Promise<{ args: string[], cwd: string, url?: string } | null> {
  const body = await request.json().catch(() => null) as { args?: unknown, cwd?: unknown, url?: unknown } | null
  if (!body || !Array.isArray(body.args) || !body.args.every(arg => typeof arg === 'string'))
    return null
  return {
    args: body.args,
    cwd: typeof body.cwd === 'string' ? body.cwd : '',
    ...(typeof body.url === 'string' ? { url: body.url } : {}),
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch (error) {
    return (error as { code?: string }).code === 'EPERM'
  }
}

async function waitForExit(pid: number, timeoutMs = 15_000): Promise<void> {
  const until = Date.now() + timeoutMs
  while (isAlive(pid) && Date.now() < until)
    await Bun.sleep(100)
}

function spawnCraftWindow(command: string[], env: Record<string, string>) {
  const child = Bun.spawn(command, {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'inherit', 'pipe'],
  })
  if (child.stderr) {
    void new Response(child.stderr).text().then((stderr) => {
      const lines = stderr.split('\n').filter(line => line.trim())
      if (lines.length)
        console.error(`[craft] ${lines.join('\n')}`)
    }).catch(() => {})
  }
  return { exited: child.exited, kill: () => child.kill() }
}

/**
 * Slim `home-app` webview desktop launcher for TinkerBelle.
 *
 * Uses `@stacksjs/desktop-build`'s single-instance lock, session cookie gate,
 * Craft window launcher, and signed updater while serving pre-gzipped embedded
 * views directly from memory with zero Bun runtime dependency.
 */
export async function runHomeWebviewApp(options: RunHomeWebviewOptions): Promise<number> {
  const { manifest, module: agentModule } = options
  const smokeMode = process.env.TINKERBELLE_SMOKE_AGENT === '1'
  const paths = desktopAppPaths(manifest.appName)
  const tag = `[${manifest.appName}]`
  const loggingToFile = !smokeMode && logToFileWhenDetached(paths.logFile)
  const launch = parseLaunchArguments(process.argv.slice(2), manifest.urlSchemes ?? [])
  const incoming = { args: launch.args, cwd: process.cwd(), ...(launch.url ? { url: launch.url } : {}) }

  if (launch.waitPid)
    await waitForExit(launch.waitPid)

  let runtime = ''
  if (!smokeMode) {
    try {
      runtime = resolveWebviewRuntime(manifest as never, { dataDir: paths.dataDir })
      if (!existsSync(runtime))
        throw new Error(`the Craft runtime is missing: ${runtime}`)
    }
    catch (error) {
      console.error(`${tag} could not start: ${error instanceof Error ? error.message : String(error)}`)
      return 1
    }
  }

  const lock = smokeMode
    ? { acquired: true as const, record: { pid: process.pid, port: 0, secret: crypto.randomUUID() } }
    : acquireWebviewInstance(paths.lockFile)

  if (!lock.acquired) {
    const reached = await forwardToInstance(paths.lockFile, incoming)
    if (process.platform !== 'darwin' && manifest.runtimeFlags?.includes('--single-instance'))
      await spawnCraftWindow(craftWindowCommand(manifest as never, runtime, 'about:blank', incoming), {}).exited.catch(() => 0)
    console.log(reached ? `${tag} already running; handed over` : `${tag} already running`)
    return 0
  }

  applyWidenedPath()

  const serveView = createCompressedViewsHandler(options.views)
  let port = 0
  let markReady!: () => void
  const windowReady = new Promise<void>((resolve) => {
    markReady = resolve
  })

  const gate = createWebviewGate({
    port: () => port,
    publicPaths: manifest.publicPaths,
    instanceSecret: lock.record.secret,
    appName: manifest.appName,
  })

  const updater = !smokeMode && manifest.updates
    ? createDesktopUpdater({
        appName: manifest.appName,
        currentVersion: manifest.version,
        feedUrl: manifest.updates.feedUrl,
        trustedKeys: manifest.updates.publicKeys,
        channel: manifest.updates.channel,
        updatesDir: paths.updatesDir,
        beforeUpdate: agentModule.beforeUpdate,
        beforeInstall: agentModule.beforeInstall,
      })
    : undefined
  const answerUpdate = updater ? updateRequestHandler(updater) : undefined

  const context = () => ({
    appName: manifest.appName,
    version: manifest.version,
    origin: `http://127.0.0.1:${port}`,
    port,
    dataDir: paths.dataDir,
  })

  let server: ReturnType<typeof Bun.serve> | undefined
  try {
    const fetchHandler = async (request: Request): Promise<Response> => {
      const decision = gate.check(request)
      if ('response' in decision)
        return decision.response

      if (decision.allow === 'instance') {
        const nextLaunch = await readSecondInstance(request)
        if (!nextLaunch)
          return new Response('Bad request', { status: 400 })
        try {
          await agentModule.secondInstance?.(nextLaunch)
        }
        catch (error) {
          console.error(`[agent] second instance: ${error instanceof Error ? error.message : String(error)}`)
        }
        return new Response(null, { status: 204 })
      }

      if (decision.allow === 'asset')
        return serveView(request) ?? new Response('Not found', { status: 404 })

      if (decision.allow === 'window')
        markReady()

      try {
        const updateResp = await answerUpdate?.(request)
        if (updateResp instanceof Response)
          return updateResp
        const moduleResp = await agentModule.fetch?.(request, context())
        if (moduleResp instanceof Response)
          return moduleResp
      }
      catch (error) {
        console.error(`[agent] ${request.method} ${new URL(request.url).pathname}: ${error instanceof Error ? error.message : String(error)}`)
        return new Response(JSON.stringify({ error: 'Internal Server Error' }), {
          status: 500,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
      }

      if (decision.allow === 'public')
        return new Response('Not found', { status: 404 })

      return serveView(request) ?? new Response('Not found', { status: 404 })
    }

    server = Bun.serve({
      hostname: '127.0.0.1',
      port: smokeMode ? 0 : (manifest.port ?? 0),
      idleTimeout: 0,
      fetch: fetchHandler,
    })
    port = server.port ?? 0
    if (!smokeMode)
      publishInstancePort(paths.lockFile, lock.record, port)

    await agentModule.start?.({
      ...context(),
      launch: incoming,
      ...(updater ? { updater } : {}),
    })
  }
  catch (error) {
    console.error(`${tag} could not start: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    server?.stop(true)
    if (!smokeMode && runtime) {
      await showFailureWindow({
        manifest: manifest as never,
        runtime,
        reason: error instanceof Error ? error.message : String(error),
        ...(loggingToFile ? { logFile: paths.logFile } : {}),
        spawn: spawnCraftWindow,
        launch: incoming,
      }).catch(() => {})
      releaseWebviewInstance(paths.lockFile)
    }
    return 1
  }

  const launchUrl = (path = '/'): string => {
    const url = new URL(path, `http://127.0.0.1:${port}`)
    url.searchParams.set('session', gate.mint())
    return url.toString()
  }

  if (smokeMode) {
    // Headless CI smoke mode: run in-process HTTP + SQLite + view + auth + CSRF checks and exit cleanly.
    const url = launchUrl(manifest.startPath)
    const origin = `http://127.0.0.1:${port}`
    try {
      const unauth = await fetch(`${origin}/__tinkerbelle/state`)
      if (unauth.status !== 401)
        throw new Error(`expected 401 before cookie, got ${unauth.status}`)

      const trade = await fetch(url, { redirect: 'manual' })
      const rawCookie = trade.headers.get('set-cookie') ?? ''
      const cookie = rawCookie.split(';')[0] ?? ''
      if (trade.status !== 302 || !cookie)
        throw new Error(`session cookie trade failed: status=${trade.status} cookie=${rawCookie}`)

      const page = await fetch(`${origin}/`, { headers: { cookie, 'accept-encoding': 'gzip' } })
      const pageHtml = await page.text()
      if (page.status !== 200 || !pageHtml.includes('TinkerBelle'))
        throw new Error(`index page check failed: status=${page.status} len=${pageHtml.length}`)

      const settingsPage = await fetch(`${origin}/settings`, { headers: { cookie, 'accept-encoding': 'gzip' } })
      if (settingsPage.status !== 200)
        throw new Error(`settings page check failed: status=${settingsPage.status}`)

      const stateRes = await fetch(`${origin}/__tinkerbelle/state`, { headers: { cookie } })
      const stateJson = await stateRes.json() as { version?: string, csrfToken?: string }
      if (stateRes.status !== 200 || stateJson.version !== manifest.version || !stateJson.csrfToken)
        throw new Error(`state endpoint check failed: ${JSON.stringify(stateJson)}`)

      // Verify SQLite-backed preferences write with CSRF protection
      const prefRes = await fetch(`${origin}/__tinkerbelle/preferences`, {
        method: 'POST',
        headers: {
          cookie,
          'origin': origin,
          'content-type': 'application/json',
          'x-tinkerbelle-csrf': stateJson.csrfToken,
        },
        body: JSON.stringify({ tabSize: 4 }),
      })
      const prefJson = await prefRes.json() as { tabSize?: number }
      if (prefRes.status !== 200 || prefJson.tabSize !== 4)
        throw new Error(`preferences write failed: status=${prefRes.status} body=${JSON.stringify(prefJson)}`)

      // Verify sandbox connection + >94 KB gzipped runner preamble pipe write + live chunked NDJSON eval when Bun is installed
      const csrfHeaders = {
        cookie,
        'origin': origin,
        'content-type': 'application/json',
        'x-tinkerbelle-csrf': stateJson.csrfToken,
      }
      if (Bun.which('bun')) {
        const connRes = await fetch(`${origin}/__tinkerbelle/connect`, {
          method: 'POST',
          headers: csrfHeaders,
          body: JSON.stringify({ kind: 'sandbox' }),
        })
        if (connRes.status !== 200)
          throw new Error(`sandbox connect failed: status=${connRes.status} body=${await connRes.text()}`)

        const runRes = await fetch(`${origin}/__tinkerbelle/run`, {
          method: 'POST',
          headers: csrfHeaders,
          body: JSON.stringify({ code: '21 * 2' }),
        })
        const ndjson = await runRes.text()
        if (runRes.status !== 200 || !ndjson.includes('"v":42'))
          throw new Error(`sandbox eval stream failed: status=${runRes.status} ndjson=${ndjson}`)
      }

      // Verify packaged MCP server JSON-RPC works end-to-end when keychain is available
      const mcpOn = await fetch(`${origin}/__tinkerbelle/mcp-settings`, {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({ enabled: true }),
      })
      if (mcpOn.status === 200) {
        const mcpInfo = await mcpOn.json() as { token?: string }
        if (mcpInfo.token) {
          const mcpInit = await fetch(`${origin}/__tinkerbelle/mcp`, {
            method: 'POST',
            headers: {
              'authorization': `Bearer ${mcpInfo.token}`,
              'accept': 'application/json, text/event-stream',
              'content-type': 'application/json',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
          })
          const mcpBody = await mcpInit.text()
          await fetch(`${origin}/__tinkerbelle/mcp-settings`, {
            method: 'POST',
            headers: csrfHeaders,
            body: JSON.stringify({ enabled: false }),
          }).catch(() => {})
          if (mcpInit.status !== 200 || !mcpBody.includes('evaluate') || !mcpBody.includes('get_panels'))
            throw new Error(`packaged MCP check failed: status=${mcpInit.status} body=${mcpBody.slice(0, 300)}`)
        }
      }

      console.log(`TINKERBELLE_HOME_APP_SMOKE_OK version=${manifest.version} port=${port}`)
      await agentModule.stop?.()
      server.stop(true)
      return 0
    }
    catch (error) {
      console.error(`TINKERBELLE_HOME_APP_SMOKE_FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
      await Promise.resolve(agentModule.stop?.()).catch(() => {})
      server.stop(true)
      return 1
    }
  }

  console.log(`${tag} ${manifest.version} serving on http://127.0.0.1:${port}`)
  const window = spawnCraftWindow(
    craftWindowCommand(manifest as never, runtime, launchUrl(manifest.startPath), incoming),
    {
      CRAFT_RELAUNCH_EXECUTABLE: process.execPath,
      CRAFT_RELAUNCH_ARGS: JSON.stringify([`${WAIT_PID_FLAG}${process.pid}`]),
    },
  )

  const hours = manifest.updates?.checkEveryHours ?? 24
  let timer: ReturnType<typeof setInterval> | undefined
  if (updater && hours > 0) {
    const check = () => {
      updater.check().catch(() => {})
    }
    void windowReady.then(check)
    timer = setInterval(check, hours * 3_600_000)
    timer.unref?.()
  }

  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped)
      return
    stopped = true
    if (timer)
      clearInterval(timer)
    window.kill()
    try {
      await agentModule.stop?.()
    }
    catch (error) {
      console.error(`${tag} stop: ${error instanceof Error ? error.message : String(error)}`)
    }
    server?.stop(true)
    releaseWebviewInstance(paths.lockFile)
  }

  const signals: NodeJS.Signals[] = process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGTERM', 'SIGINT', 'SIGHUP']
  const onSignal = (): void => {
    void stop().then(() => process.exit(0))
  }
  for (const signal of signals)
    process.on(signal, onSignal)

  const code = await window.exited
  console.log(`${tag} window closed (${code})`)
  for (const signal of signals)
    process.off(signal, onSignal)
  await stop()
  await updater?.relaunchIfInstalled()
  return 0
}

export { INSTANCE_PATH }
