import type { WebviewAgentModule } from '@stacksjs/desktop-build'
import type { SecretStore } from '../TinkerBelle/ai'
import type { EmbeddedGzipAsset } from './embedded-views'
import { timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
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
import { CSRF_HEADER } from '../TinkerBelle/core'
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
    frameAutosave?: string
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
  supportsSelfLsp?: boolean
}

export interface RunHomeWebviewOptions {
  manifest: HomeWebviewManifest
  views: Record<string, EmbeddedGzipAsset>
  module: WebviewAgentModule
}

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

function safeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ab.length !== bb.length)
    return false
  return timingSafeEqual(ab, bb)
}

function createMemorySecrets(): SecretStore {
  const bag = new Map<string, string>()
  return {
    get: async name => bag.get(name) ?? null,
    set: async (name, value) => { bag.set(name, value) },
    delete: async (name) => { bag.delete(name) },
  }
}

function readSavedPort(filePath: string): number {
  try {
    const raw = readFileSync(filePath, 'utf8').trim()
    const parsed = Number(raw)
    if (Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535)
      return parsed
  }
  catch {
    // Missing or unreadable port file.
  }
  return 0
}

function savePort(filePath: string, port: number): void {
  try {
    writeFileSync(filePath, `${port}\n`, { mode: 0o600 })
  }
  catch {
    // Non-fatal if data dir is read-only.
  }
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
  if (!Number.isInteger(pid) || pid <= 0)
    return false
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
    windowsHide: true,
  })
  // Stream stderr line-by-line instead of buffering the entire child lifetime in RAM.
  if (child.stderr) {
    void (async () => {
      const decoder = new TextDecoder()
      let pending = ''
      try {
        for await (const chunk of child.stderr) {
          pending += decoder.decode(chunk, { stream: true })
          const lines = pending.split(/\r?\n/)
          pending = lines.pop() ?? ''
          for (const line of lines) {
            if (line.trim())
              console.error(`[craft] ${line.slice(0, 4096)}`)
          }
          if (pending.length > 8192) {
            console.error(`[craft] ${pending.slice(0, 4096)}`)
            pending = ''
          }
        }
        pending += decoder.decode()
        if (pending.trim())
          console.error(`[craft] ${pending.slice(0, 4096)}`)
      }
      catch {
        // Pipe closed on exit.
      }
    })()
  }
  return {
    exited: child.exited,
    kill: () => {
      try {
        child.kill()
      }
      catch {
        // Already exited.
      }
    },
  }
}

/**
 * Slim unified `home` webview desktop launcher for TinkerBelle.
 *
 * Uses `@stacksjs/desktop-build`'s single-instance lock, session cookie gate,
 * Craft window launcher, and signed updater while serving pre-gzipped embedded
 * views directly from memory with zero Bun runtime dependency.
 */
export async function runHomeWebviewApp(options: RunHomeWebviewOptions): Promise<number> {
  const { manifest, module: agentModule } = options
  const smokeMode = process.env.TINKERBELLE_SMOKE_AGENT === '1'
  const rawArgs = process.argv.slice(2)
  if (!smokeMode) {
    if (rawArgs.includes('--version') || rawArgs.includes('-v')) {
      process.stdout.write(`${manifest.appName} ${manifest.version}\n`)
      return 0
    }
    if (rawArgs.includes('--help') || rawArgs.includes('-h')) {
      process.stdout.write(`Usage: ${manifest.appName.toLowerCase()} [project-directory | tinkerbelle://...]\n\nOptions:\n  -h, --help     Show this help message\n  -v, --version  Show the application version\n`)
      return 0
    }
  }

  // Only enable packaged unified `home` self-spawn LSP (`HOME_BE_TOOL=1`) when the runtime manifest declares support.
  const execBase = basename(process.execPath).toLowerCase()
  if (manifest.supportsSelfLsp === true && process.env.TINKERBELLE_HOME_SELF_LSP === undefined && execBase !== 'bun' && execBase !== 'bun.exe')
    process.env.TINKERBELLE_HOME_SELF_LSP = '1'

  const realPaths = desktopAppPaths(manifest.appName)
  const smokeTempDir = smokeMode ? mkdtempSync(join(tmpdir(), 'tinkerbelle-smoke-')) : undefined
  const paths = smokeTempDir
    ? {
        ...realPaths,
        dataDir: smokeTempDir,
        lockFile: join(smokeTempDir, 'instance.lock'),
        logFile: join(smokeTempDir, 'tinkerbelle.log'),
        updatesDir: join(smokeTempDir, 'updates'),
      }
    : realPaths

  const tag = `[${manifest.appName}]`
  const loggingToFile = !smokeMode && logToFileWhenDetached(paths.logFile)
  const launch = parseLaunchArguments(process.argv.slice(2), manifest.urlSchemes ?? [])
  const incoming = { args: launch.args, cwd: process.cwd(), ...(launch.url ? { url: launch.url } : {}) }

  const cleanupSmokeDir = (): void => {
    if (smokeTempDir)
      rmSync(smokeTempDir, { recursive: true, force: true })
  }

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
      cleanupSmokeDir()
      return 1
    }
  }

  const lock = smokeMode
    ? { acquired: true as const, record: { pid: process.pid, port: 0, secret: crypto.randomUUID() } }
    : acquireWebviewInstance(paths.lockFile)

  if (!lock.acquired) {
    const reached = await forwardToInstance(paths.lockFile, incoming)
    // Only invoke the Craft single-instance focus helper when handover succeeded so we never spawn an orphan `about:blank` window.
    if (reached && process.platform === 'darwin') {
      try {
        Bun.spawnSync(['open', '-b', manifest.appId], { stdout: 'ignore', stderr: 'ignore' })
      }
      catch {
        // Non-fatal if app bundle is not registered with LaunchServices yet.
      }
    }
    else if (reached && process.platform !== 'darwin' && manifest.runtimeFlags?.includes('--single-instance')) {
      await spawnCraftWindow(craftWindowCommand(manifest as never, runtime, 'about:blank', incoming), {}).exited.catch(() => 0)
    }
    console.log(reached ? `${tag} already running; handed over` : `${tag} already running`)
    cleanupSmokeDir()
    return 0
  }

  applyWidenedPath()

  const serveView = createCompressedViewsHandler(options.views)
  const csrfToken = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '')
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
    cookieName: 'tinkerbelle_desktop',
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

  const checkDesktopUpdateCsrf = (request: Request): Response | undefined => {
    if (request.method === 'GET' || request.method === 'HEAD')
      return undefined
    const originHeader = request.headers.get('origin')
    const allowed1 = `http://127.0.0.1:${port}`
    const allowed2 = `http://localhost:${port}`
    if (!originHeader || (originHeader !== allowed1 && originHeader !== allowed2)) {
      return new Response(JSON.stringify({ error: 'Forbidden: cross-origin or missing Origin header.' }), {
        status: 403,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...SECURITY_HEADERS },
      })
    }
    const fetchSite = request.headers.get('sec-fetch-site')
    if (fetchSite !== null && fetchSite !== 'same-origin') {
      return new Response(JSON.stringify({ error: 'Forbidden: cross-site or cross-port request rejected.' }), {
        status: 403,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...SECURITY_HEADERS },
      })
    }
    const givenToken = request.headers.get(CSRF_HEADER) ?? ''
    if (!givenToken || !safeEquals(givenToken, csrfToken)) {
      return new Response(JSON.stringify({ error: 'Forbidden: missing or invalid CSRF token.' }), {
        status: 403,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...SECURITY_HEADERS },
      })
    }
    if (request.method === 'POST') {
      const ct = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
      if (ct !== 'application/json') {
        return new Response(JSON.stringify({ error: 'Content-Type must be application/json.' }), {
          status: 415,
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...SECURITY_HEADERS },
        })
      }
    }
    return undefined
  }

  const context = () => ({
    appName: manifest.appName,
    version: manifest.version,
    origin: `http://127.0.0.1:${port}`,
    port,
    dataDir: paths.dataDir,
  })

  const portFile = join(paths.dataDir, 'agent.port')
  mkdirSync(paths.dataDir, { recursive: true })

  let server: ReturnType<typeof Bun.serve> | undefined
  let agentStarted = false
  try {
    const fetchHandler = async (request: Request): Promise<Response> => {
      const decision = gate.check(request)
      if ('response' in decision)
        return decision.response

      if (decision.allow === 'instance') {
        const nextLaunch = await readSecondInstance(request)
        if (!nextLaunch)
          return new Response('Bad request', { status: 400, headers: SECURITY_HEADERS })
        try {
          await agentModule.secondInstance?.(nextLaunch)
        }
        catch (error) {
          console.error(`[agent] second instance: ${error instanceof Error ? error.message : String(error)}`)
        }
        return new Response(null, { status: 204, headers: SECURITY_HEADERS })
      }

      if (decision.allow === 'asset')
        try {
        return serveView(request) ?? new Response('Not found', { status: 404, headers: SECURITY_HEADERS })
      }
      catch (error) {
        console.error(`[agent] serveView ${request.method} ${new URL(request.url).pathname}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
        return new Response(JSON.stringify({ error: 'Internal Server Error' }), {
          status: 500,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS },
        })
      }

      if (decision.allow === 'window')
        markReady()

      try {
        const pathname = new URL(request.url).pathname
        if (!agentStarted && pathname.startsWith('/__tinkerbelle/')) {
          return new Response(JSON.stringify({ error: 'TinkerBelle is still starting up.' }), {
            status: 503,
            headers: { 'content-type': 'application/json; charset=utf-8', 'retry-after': '1', 'cache-control': 'no-store', ...SECURITY_HEADERS },
          })
        }
        if (answerUpdate && pathname.startsWith('/__desktop/update')) {
          const csrfError = checkDesktopUpdateCsrf(request)
          if (csrfError)
            return csrfError
          const updateResp = await answerUpdate(request)
          if (updateResp instanceof Response) {
            for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
              if (!updateResp.headers.has(k))
                updateResp.headers.set(k, v)
            }
            return updateResp
          }
        }
        const moduleResp = await agentModule.fetch?.(request, context())
        if (moduleResp instanceof Response)
          return moduleResp
      }
      catch (error) {
        console.error(`[agent] ${request.method} ${new URL(request.url).pathname}: ${error instanceof Error ? error.message : String(error)}`)
        return new Response(JSON.stringify({ error: 'Internal Server Error' }), {
          status: 500,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS },
        })
      }

      if (decision.allow === 'public')
        return new Response('Not found', { status: 404, headers: SECURITY_HEADERS })

      try {
        return serveView(request) ?? new Response('Not found', { status: 404, headers: SECURITY_HEADERS })
      }
      catch (error) {
        console.error(`[agent] serveView ${request.method} ${new URL(request.url).pathname}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
        return new Response(JSON.stringify({ error: 'Internal Server Error' }), {
          status: 500,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS },
        })
      }
    }

    const desiredPort = smokeMode
      ? 0
      : (manifest.port ?? readSavedPort(portFile))

    try {
      server = Bun.serve({
        hostname: '127.0.0.1',
        port: desiredPort,
        idleTimeout: 0,
        fetch: fetchHandler,
      })
    }
    catch (error) {
      if (desiredPort === 0)
        throw error
      // Previously saved port is now busy — fall back cleanly to an ephemeral port.
      server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        idleTimeout: 0,
        fetch: fetchHandler,
      })
    }
    port = server.port ?? 0
    if (!smokeMode) {
      if (manifest.port === undefined && port > 0)
        savePort(portFile, port)
      publishInstancePort(paths.lockFile, lock.record, port)
    }

    await agentModule.start?.({
      ...context(),
      launch: incoming,
      csrfToken,
      ...(smokeMode ? { secrets: createMemorySecrets() } : {}),
      ...(updater ? { updater } : {}),
    } as never)
    agentStarted = true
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
    cleanupSmokeDir()
    return 1
  }

  const launchUrl = (path = '/'): string => {
    const url = new URL(path, `http://127.0.0.1:${port}`)
    url.searchParams.set('session', gate.mint())
    return url.toString()
  }

  if (smokeMode) {
    // Headless CI smoke mode: isolated temp DB + in-memory secrets; never touches real user DB or OS Keychain.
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
        throw new Error(`index page check failed: status=${page.status} len=${pageHtml.length} body=${pageHtml.slice(0, 240)}`)

      const settingsPage = await fetch(`${origin}/settings`, { headers: { cookie, 'accept-encoding': 'gzip' } })
      if (settingsPage.status !== 200)
        throw new Error(`settings page check failed: status=${settingsPage.status}`)

      const stateRes = await fetch(`${origin}/__tinkerbelle/state`, { headers: { cookie } })
      const stateJson = await stateRes.json() as { version?: string, csrfToken?: string }
      if (stateRes.status !== 200 || stateJson.version !== manifest.version || !stateJson.csrfToken)
        throw new Error(`state endpoint check failed: ${JSON.stringify(stateJson)}`)

      const csrfHeaders = {
        cookie,
        'origin': origin,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-tinkerbelle-csrf': stateJson.csrfToken,
      }

      // Verify SQLite-backed preferences write with CSRF protection
      const prefRes = await fetch(`${origin}/__tinkerbelle/preferences`, {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({ tabSize: 4 }),
      })
      const prefJson = await prefRes.json() as { tabSize?: number }
      if (prefRes.status !== 200 || prefJson.tabSize !== 4)
        throw new Error(`preferences write failed: status=${prefRes.status} body=${JSON.stringify(prefJson)}`)

      // Verify sandbox connection + live eval + language endpoint when Bun is installed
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

        const langRes = await fetch(`${origin}/__tinkerbelle/language`, {
          method: 'POST',
          headers: csrfHeaders,
          body: JSON.stringify({ op: 'diagnostics', text: 'const x = 1' }),
        })
        if (langRes.status !== 200)
          throw new Error(`language endpoint check failed: status=${langRes.status} body=${await langRes.text()}`)
      }

      // Verify packaged MCP server JSON-RPC end-to-end against isolated in-memory secrets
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
          if (mcpInit.status !== 200 || !mcpBody.includes('evaluate') || !mcpBody.includes('get_panels'))
            throw new Error(`packaged MCP check failed: status=${mcpInit.status} body=${mcpBody.slice(0, 300)}`)
        }
      }

      console.log(`TINKERBELLE_HOME_APP_SMOKE_OK version=${manifest.version} port=${port}`)
      return 0
    }
    catch (error) {
      console.error(`TINKERBELLE_HOME_APP_SMOKE_FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
      return 1
    }
    finally {
      await Promise.resolve(agentModule.stop?.()).catch(() => {})
      server.stop(true)
      cleanupSmokeDir()
    }
  }

  console.log(`${tag} ${manifest.version} serving on http://127.0.0.1:${port}`)
  const windowCmd = craftWindowCommand(manifest as never, runtime, launchUrl(manifest.startPath), incoming)
  if (
    manifest.window.frameAutosave
    && manifest.runtimeFlags?.includes('--frame-autosave')
    && !windowCmd.includes('--frame-autosave')
  ) {
    windowCmd.push('--frame-autosave', manifest.window.frameAutosave)
  }
  const window = spawnCraftWindow(
    windowCmd,
    {
      CRAFT_RELAUNCH_EXECUTABLE: process.execPath,
      CRAFT_RELAUNCH_ARGS: JSON.stringify([`${WAIT_PID_FLAG}${process.pid}`]),
    },
  )

  const hours = manifest.updates?.checkEveryHours ?? 24
  let initialUpdateTimer: ReturnType<typeof setTimeout> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  if (updater && hours > 0) {
    const check = () => {
      updater.check().catch(() => {})
    }
    void windowReady.then(() => {
      initialUpdateTimer = setTimeout(check, 10_000)
      initialUpdateTimer.unref?.()
    })
    timer = setInterval(check, hours * 3_600_000)
    timer.unref?.()
  }

  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped)
      return
    stopped = true
    if (initialUpdateTimer)
      clearTimeout(initialUpdateTimer)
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
    const hardExit = setTimeout(() => process.exit(0), 5_000)
    hardExit.unref?.()
    void stop().finally(() => {
      clearTimeout(hardExit)
      process.exit(0)
    })
  }
  for (const signal of signals)
    process.on(signal, onSignal)

  const code = await window.exited
  console.log(`${tag} window closed (${code})`)
  for (const signal of signals)
    process.off(signal, onSignal)
  await stop()
  await updater?.relaunchIfInstalled()
  return code === 0 ? 0 : (code ?? 1)
}

export { INSTANCE_PATH }
