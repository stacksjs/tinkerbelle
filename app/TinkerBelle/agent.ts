import type { SecretStore } from './ai'
import type { LicensingOptions } from './license'
import type { Connection } from './targets'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import process from 'node:process'
import { createTinkerBelle, PUBLIC_PATHS } from './core'

const LAUNCH_TOKEN_TTL_MS = 60_000
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const root = join(import.meta.dir, '../..')

function safeEquals(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest()
  const right = createHash('sha256').update(b).digest()
  return timingSafeEqual(left, right)
}

function randomSecret(): string {
  return randomBytes(32).toString('hex')
}

function isSafeStaticSubpath(rawPathname: string): boolean {
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPathname)
  }
  catch {
    return false
  }
  if (decoded.includes('\0') || decoded.includes('\\') || /(?:^|\/)\.\.(?:\/|$)/.test(decoded))
    return false
  return decoded.startsWith('/_stx/') || decoded.startsWith('/assets/')
}

const SECURITY_HEADERS: Record<string, string> = {
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

export interface AgentHandle {
  url: string
  port: number
  csrfToken: string
  /** Resolves when the window has made its first authorized call. */
  windowReady: Promise<void>
  setPendingActivationKey: (key: string) => void
  stop: () => Promise<void>
}

async function freePort(): Promise<number> {
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const port = probe.port
  probe.stop(true)
  return port
}

async function portIsFree(port: number): Promise<boolean> {
  try {
    const probe = Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } })
    probe.stop(true)
    return true
  }
  catch {
    return false
  }
}

export async function startAgent(options: {
  port?: number
  quiet?: boolean
  storePath?: string
  secrets?: SecretStore
  open?: Connection
  activationKey?: string
  licensing?: LicensingOptions
  requireProjectTrust?: boolean
  launchTokenTtlMs?: number
} = {}): Promise<AgentHandle> {
  let port = 0
  const csrfToken = randomSecret()
  const tinkerbelle = await createTinkerBelle({
    storePath: options.storePath,
    secrets: options.secrets,
    licensing: options.licensing,
    csrfToken,
    requireProjectTrust: options.requireProjectTrust,
    origin: () => `http://127.0.0.1:${port}`,
  })

  // The same port every launch when it is free, so an MCP client's saved address keeps working.
  const remembered = tinkerbelle.store.setting<number>('agent.port', 0)
  port = options.port ?? (remembered && await portIsFree(remembered) ? remembered : await freePort())
  const cookieName = `tinkerbelle_session_${port}`
  const bootProbeNonce = randomSecret()

  // Separate single-use short-TTL launch token from the long-lived HttpOnly session cookie secret.
  let launchToken: { value: string, expiresAt: number } | null = {
    value: randomSecret(),
    expiresAt: Date.now() + (options.launchTokenTtlMs ?? LAUNCH_TOKEN_TTL_MS),
  }
  const initialLaunchToken = launchToken.value
  const sessionSecret = randomSecret()
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`])

  let markWindowReady!: () => void
  const windowReady = new Promise<void>((resolve) => {
    markWindowReady = resolve
  })

  let capturedServer: { stop?: (closeActive?: boolean) => void } | undefined

  const authorized = (request: Request): boolean => {
    const cookies = request.headers.get('cookie') ?? ''
    for (const part of cookies.split(';')) {
      const trimmed = part.trim()
      if (!trimmed.startsWith(`${cookieName}=`))
        continue
      const value = trimmed.slice(cookieName.length + 1)
      if (safeEquals(value, sessionSecret))
        return true
    }
    return false
  }

  const { serve } = await import('bun-plugin-stx/serve')
  let serveError: unknown
  const startServerOn = (targetPort: number): void => {
    serveError = undefined
    // serve() keeps the process alive and does not resolve; it is not awaited.
    void Promise.resolve(serve({
      patterns: [join(root, 'resources/desktop')],
      port: targetPort,
      hostname: '127.0.0.1',
      idleTimeout: 0,
      // The component library answers first here. The framework's defaults
      // ship dashboard components under some of the same names (its own
      // CodeEditor among them), and a desktop screen wants the library's.
      componentsDir: join(root, 'node_modules/@stacksjs/components/src/ui'),
      additionalComponentsDirs: [join(root, 'resources/desktop/components')],
      quiet: options.quiet !== false,
      onRequest: async (request: Request, server?: { requestIP?: (req: Request) => { address?: string } | null, stop?: (closeActive?: boolean) => void }) => {
        if (server && !capturedServer)
          capturedServer = server

        // Reject any non-loopback peer IP even if the underlying server bound wildcard interfaces.
        const peer = server?.requestIP?.(request)
        if (peer?.address && !LOOPBACK_IPS.has(peer.address))
          return new Response('Forbidden', { status: 403, headers: SECURITY_HEADERS })

        const url = new URL(request.url)
        if (!hosts.has((request.headers.get('host') ?? '').toLowerCase()))
          return new Response('Forbidden', { status: 403, headers: SECURITY_HEADERS })

        // Internal per-boot readiness probe so we verify OUR handler bound the port (never a foreign server).
        if (url.pathname === '/__tinkerbelle/ready-probe' && request.headers.get('x-tinkerbelle-probe') === bootProbeNonce)
          return new Response('ok', { status: 200, headers: { 'x-tinkerbelle-probe': bootProbeNonce, ...SECURITY_HEADERS } })

        // An AI tool's door has its own bearer token: the window's cookie does not open it.
        if (PUBLIC_PATHS.includes(url.pathname))
          return tinkerbelle.handle(request)

        // The window's first GET request on a page path: trade the single-use, short-TTL launch token for the session cookie.
        const givenLaunch = url.searchParams.get('session')
        if (givenLaunch !== null && !url.pathname.startsWith('/__tinkerbelle/')) {
          if (request.method !== 'GET')
            return new Response('Method Not Allowed', { status: 405, headers: SECURITY_HEADERS })
          if (launchToken && Date.now() <= launchToken.expiresAt && safeEquals(givenLaunch, launchToken.value)) {
            // Delete immediately so the launch URL can never be replayed.
            launchToken = null
            url.searchParams.delete('session')
            const safePath = /^\/(?![/\\])/.test(url.pathname) ? url.pathname : '/'
            return new Response(null, {
              status: 302,
              headers: {
                'location': `${safePath}${url.search}`,
                'set-cookie': `${cookieName}=${sessionSecret}; Path=/; HttpOnly; SameSite=Strict`,
                'cache-control': 'no-store',
                ...SECURITY_HEADERS,
              },
            })
          }
          return new Response('Launch token expired or already used.', { status: 401, headers: SECURITY_HEADERS })
        }

        if (url.pathname.startsWith('/__tinkerbelle/')) {
          const fetchSite = request.headers.get('sec-fetch-site')
          if (fetchSite !== null && fetchSite !== 'same-origin')
            return new Response(JSON.stringify({ error: 'Forbidden: cross-site or cross-port request rejected.' }), { status: 403, headers: { 'content-type': 'application/json', ...SECURITY_HEADERS } })
          if (!authorized(request))
            return new Response(JSON.stringify({ error: 'This is TinkerBelle\'s own window only.' }), { status: 401, headers: { 'content-type': 'application/json', ...SECURITY_HEADERS } })
          markWindowReady()
          return tinkerbelle.handle(request)
        }

        // Pages too: nothing here is for another program to read.
        if (!authorized(request) && !isSafeStaticSubpath(url.pathname))
          return new Response('Open TinkerBelle to use this.', { status: 401, headers: SECURITY_HEADERS })

        return undefined
      },
    } as Parameters<typeof serve>[0])).then((returned: unknown) => {
      if (returned && typeof (returned as { stop?: unknown }).stop === 'function' && !capturedServer)
        capturedServer = returned as { stop?: (closeActive?: boolean) => void }
    }).catch((error) => {
      serveError = error
    })
  }

  const probeReady = async (targetPort: number): Promise<boolean> => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (serveError)
        return false
      try {
        const probeRes = await fetch(`http://127.0.0.1:${targetPort}/__tinkerbelle/ready-probe`, {
          headers: { 'x-tinkerbelle-probe': bootProbeNonce },
          signal: AbortSignal.timeout(500),
        })
        if (probeRes.ok && probeRes.headers.get('x-tinkerbelle-probe') === bootProbeNonce)
          return true
        await Bun.sleep(50)
      }
      catch {
        await Bun.sleep(50)
      }
    }
    return false
  }

  startServerOn(port)
  let ready = await probeReady(port)
  // Retry once on a fresh ephemeral port if an implicit port raced with another process.
  if (!ready && options.port === undefined) {
    try {
      capturedServer?.stop?.(true)
    }
    catch {}
    capturedServer = undefined
    port = await freePort()
    hosts.clear()
    hosts.add(`127.0.0.1:${port}`)
    hosts.add(`localhost:${port}`)
    startServerOn(port)
    ready = await probeReady(port)
  }
  const stopAll = async (): Promise<void> => {
    await tinkerbelle.stop().catch(() => {})
    try {
      capturedServer?.stop?.(true)
    }
    catch {
      // Server may already be closed.
    }
  }
  if (!ready) {
    await stopAll()
    throw serveError instanceof Error ? serveError : new Error(`TinkerBelle agent failed to bind 127.0.0.1:${port}.`)
  }

  // Persist default port only after binding succeeds and only when not overridden explicitly.
  if (options.port === undefined)
    tinkerbelle.store.setSetting('agent.port', port)

  // Started with a project to open (`tinkerbelle ./my-app`): connect before the window asks.
  if (options.activationKey)
    tinkerbelle.setPendingActivationKey(options.activationKey)
  if (options.open) {
    try {
      await tinkerbelle.open(options.open)
    }
    catch (error) {
      await stopAll()
      throw error
    }
  }

  return {
    url: `http://127.0.0.1:${port}/?session=${initialLaunchToken}`,
    port,
    csrfToken,
    windowReady,
    setPendingActivationKey: (key: string) => tinkerbelle.setPendingActivationKey(key),
    stop: stopAll,
  }
}

if (import.meta.main) {
  const rawPort = process.env.TINKERBELLE_PORT
  const parsedPort = rawPort ? Number(rawPort) : undefined
  if (rawPort && (!Number.isInteger(parsedPort) || parsedPort! < 1 || parsedPort! > 65535))
    process.stderr.write(`[tinkerbelle] Ignoring invalid TINKERBELLE_PORT="${rawPort}" (expected 1-65535).\n`)
  const port = parsedPort !== undefined && Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : undefined
  const agent = await startAgent({ port })
  let stopping = false
  const shutdown = (): void => {
    if (stopping)
      return
    stopping = true
    void agent.stop().finally(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  // Printed for the launcher, and for opening the window by hand in development.
  process.stdout.write(`${agent.url}\n`)
}
