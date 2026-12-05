import type { SecretStore } from './ai'
import type { LicensingOptions } from './license'
import type { Connection } from './targets'
import { timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import process from 'node:process'
import { createTinkerBelle, PUBLIC_PATHS } from './core'

/**
 * TinkerBelle on a plain local server: what `bun run desktop` and the tests use.
 *
 * The packaged app is hosted by the framework's desktop launcher instead
 * (`app/Desktop/Agent.ts`), which brings the same guarantees this file gives
 * by hand: the server answers only its own host, the window trades a one-time
 * token for an HttpOnly cookie, and every request after that must carry it.
 * Everything the app does is in `core.ts`; this is only the door.
 */

const COOKIE = 'tinkerbelle_session'
const LAUNCH_TOKEN_TTL_MS = 60_000
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const root = join(import.meta.dir, '../..')

function safeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function randomSecret(): string {
  return crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '')
}

export interface AgentHandle {
  url: string
  port: number
  csrfToken: string
  /** Resolves when the window has made its first authorized call. */
  windowReady: Promise<void>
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
  tinkerbelle.store.setSetting('agent.port', port)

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
      if (!trimmed.startsWith(`${COOKIE}=`))
        continue
      const value = trimmed.slice(COOKIE.length + 1)
      if (safeEquals(value, sessionSecret))
        return true
    }
    return false
  }

  const { serve } = await import('bun-plugin-stx/serve')
  // serve() keeps the process alive and does not resolve; it is not awaited.
  void serve({
    patterns: [join(root, 'resources/desktop')],
    port,
    hostname: '127.0.0.1',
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
        return new Response('Forbidden', { status: 403 })

      const url = new URL(request.url)
      if (!hosts.has(request.headers.get('host') ?? ''))
        return new Response('Forbidden', { status: 403 })

      // The window's first request: trade the single-use, short-TTL launch token for the session cookie.
      const givenLaunch = url.searchParams.get('session')
      if (givenLaunch !== null) {
        if (launchToken && Date.now() <= launchToken.expiresAt && safeEquals(givenLaunch, launchToken.value)) {
          // Delete immediately so the launch URL can never be replayed.
          launchToken = null
          url.searchParams.delete('session')
          return new Response(null, {
            status: 302,
            headers: {
              'location': `${url.pathname}${url.search}`,
              'set-cookie': `${COOKIE}=${sessionSecret}; Path=/; HttpOnly; SameSite=Strict`,
              'cache-control': 'no-store',
            },
          })
        }
        return new Response('Launch token expired or already used.', { status: 401 })
      }

      // An AI tool's door has its own bearer token: the window's cookie does not open it.
      if (PUBLIC_PATHS.includes(url.pathname))
        return tinkerbelle.handle(request)

      if (url.pathname.startsWith('/__tinkerbelle/')) {
        if (!authorized(request))
          return new Response(JSON.stringify({ error: 'This is TinkerBelle\'s own window only.' }), { status: 401, headers: { 'content-type': 'application/json' } })
        markWindowReady()
        return tinkerbelle.handle(request)
      }

      // Pages too: nothing here is for another program to read.
      if (!authorized(request) && !url.pathname.startsWith('/_stx/') && !url.pathname.startsWith('/assets/'))
        return new Response('Open TinkerBelle to use this.', { status: 401 })

      return undefined
    },
  } as Parameters<typeof serve>[0])

  // serve() binds asynchronously. Wait until it answers before handing out the URL.
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await fetch(`http://127.0.0.1:${port}/__tinkerbelle/state`)
      break
    }
    catch {
      await Bun.sleep(50)
    }
  }

  // Started with a project to open (`tinkerbelle ./my-app`): connect before the window asks.
  if (options.open)
    await tinkerbelle.open(options.open)

  return {
    url: `http://127.0.0.1:${port}/?session=${initialLaunchToken}`,
    port,
    csrfToken,
    windowReady,
    stop: async () => {
      await tinkerbelle.stop()
      try {
        capturedServer?.stop?.(true)
      }
      catch {
        // Server may already be closed.
      }
    },
  }
}

if (import.meta.main) {
  const agent = await startAgent({ port: process.env.TINKERBELLE_PORT ? Number(process.env.TINKERBELLE_PORT) : undefined })
  // Printed for the launcher, and for opening the window by hand in development.
  process.stdout.write(`${agent.url}\n`)
}
