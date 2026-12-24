import type { AgentHandle } from './agent'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { startAgent } from './agent'

/**
 * Open TinkerBelle: start the agent, then a Craft window on it.
 *
 * The window is a plain web view pointed at the agent's loopback address. It
 * is the same on macOS, Windows and Linux, which the native AppKit host is
 * not. When the window closes, the agent and every session it holds go too.
 */

function craftBinary(): string {
  const explicit = process.env.CRAFT_BIN
  if (explicit) {
    if (!existsSync(explicit) || !statSync(explicit).isFile())
      throw new Error(`CRAFT_BIN points at ${explicit}, which is not an executable file.`)
    if (process.platform !== 'win32') {
      try {
        accessSync(explicit, constants.X_OK)
      }
      catch {
        throw new Error(`CRAFT_BIN points at ${explicit}, which is not executable.`)
      }
    }
    return explicit
  }
  const found = Bun.which('craft')
  if (found)
    return found
  throw new Error('No Craft binary found. Set CRAFT_BIN to one, or install craft on the PATH.')
}

function parseProjectArg(argv: string[]): { help: boolean, project?: string } {
  let afterDoubleDash = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!afterDoubleDash) {
      if (arg === '--help' || arg === '-h')
        return { help: true }
      if (arg === '--') {
        afterDoubleDash = true
        continue
      }
      if (arg.startsWith('-')) {
        // Skip flag value if flag expects an argument (e.g. `--port 3000`).
        if ((arg === '--port' || arg === '-p') && i + 1 < argv.length && !argv[i + 1]!.startsWith('-'))
          i++
        continue
      }
    }
    return { help: false, project: arg }
  }
  return { help: false }
}

const parsed = parseProjectArg(process.argv.slice(2))
if (parsed.help) {
  process.stdout.write('Usage: tinkerbelle [project-directory]\n\nOpen TinkerBelle in the sandbox, last session, or a local project directory.\n')
  process.exit(0)
}

let projectPath: string | undefined
if (parsed.project) {
  const candidate = resolve(process.cwd(), parsed.project)
  if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
    process.stderr.write(`tinkerbelle: "${parsed.project}" is not an existing directory.\n`)
    process.exit(1)
  }
  projectPath = candidate
}

const bin = craftBinary()
let agent: AgentHandle | undefined
let craft: ReturnType<typeof Bun.spawn> | undefined
let shuttingDown = false

const cleanup = async (exitCode: number): Promise<never> => {
  if (shuttingDown)
    return new Promise(() => {})
  shuttingDown = true
  if (craft) {
    try {
      craft.kill()
    }
    catch {
      // Already exited.
    }
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const exited = await Promise.race([
      craft.exited.then(() => true).catch(() => true),
      new Promise<boolean>((resolveWait) => {
        killTimer = setTimeout(() => resolveWait(false), 2000)
        killTimer.unref?.()
      }),
    ])
    if (killTimer)
      clearTimeout(killTimer)
    if (!exited) {
      try {
        craft.kill('SIGKILL')
      }
      catch {
        // Already exited.
      }
    }
  }
  await agent?.stop().catch(() => {})
  process.exit(exitCode)
}

process.on('SIGINT', () => { void cleanup(0) })
process.on('SIGTERM', () => { void cleanup(0) })
if (process.platform !== 'win32')
  process.on('SIGHUP', () => { void cleanup(0) })
process.on('uncaughtException', (error) => {
  process.stderr.write(`[tinkerbelle] uncaught exception: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  void cleanup(1)
})

agent = await startAgent({
  launchTokenTtlMs: 15_000,
  ...(projectPath ? { open: { kind: 'local', path: projectPath } } : {}),
})

try {
  craft = Bun.spawn([
    bin,
    '--url',
    agent.url,
    '--title',
    'TinkerBelle',
    '--width',
    '1280',
    '--height',
    '800',
  ], { stdout: 'ignore', stderr: 'inherit', windowsHide: true })
}
catch (error) {
  await agent.stop().catch(() => {})
  throw error
}

const connectWarnTimer = setTimeout(() => {
  process.stderr.write('[tinkerbelle] warning: window has not connected after 15s.\n')
}, 15_000)
connectWarnTimer.unref?.()
void agent.windowReady.then(() => {
  clearTimeout(connectWarnTimer)
  process.stderr.write('[tinkerbelle] window connected\n')
})

const code = await craft.exited
clearTimeout(connectWarnTimer)
await cleanup(code ?? 0)
