import type { Connection } from './targets'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { declaredEnvKeys, sessionEnvironment } from './environment'
import { projectBun, validate } from './targets'

/**
 * Stacks boxes: the servers a project is deployed to, found without typing a
 * host or a path.
 *
 * The project already knows where it is deployed. `buddy cloud:targets --json`
 * derives each site's host, SSH user and key, app directory and env file the
 * same way `buddy deploy` does, from the project's cloud config and pinned
 * state. This asks the project and turns the answer into connections.
 */

export interface BoxTarget {
  /** `api on 203.0.113.7`, for the list. */
  title: string
  site: string
  environment: string
  hostnames: string[]
  connection: Extract<Connection, { kind: 'ssh' }>
}

interface InventorySite {
  name: string
  hosts?: Array<{ address?: string, name?: string, status?: string }>
  ssh?: { user?: string, port?: number, identityFile?: string }
  appPath?: string
  envFile?: string
  hostnames?: string[]
}

let ownEnvKeysCache: Set<string> | undefined
function ownEnvKeys(): Set<string> {
  if (!ownEnvKeysCache)
    ownEnvKeysCache = declaredEnvKeys(resolve(dirname(import.meta.path), '../..'))
  return ownEnvKeysCache
}

function extractInventoryJson(out: string): { sites?: InventorySite[], warnings?: string[], environment?: string } | null {
  // Try parsing from each opening brace from last to first (or outermost) so stray log braces never corrupt JSON.
  const trimmed = out.trim()
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object')
      return parsed
  }
  catch {
    // Fall through to scanning candidate JSON objects embedded in log output.
  }
  const ends: number[] = []
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i] === '}')
      ends.push(i)
  }
  for (const end of ends) {
    let start = out.indexOf('{')
    while (start !== -1 && start < end) {
      try {
        const parsed = JSON.parse(out.slice(start, end + 1))
        if (parsed && typeof parsed === 'object' && ('sites' in parsed || 'environment' in parsed || 'warnings' in parsed))
          return parsed
      }
      catch {
        // Keep scanning.
      }
      start = out.indexOf('{', start + 1)
    }
  }
  return null
}

/** Turn the inventory a project reports into connections. One per host a site runs on. */
export function boxesFromInventory(inventory: { environment?: string, sites?: InventorySite[] }): BoxTarget[] {
  const targets: BoxTarget[] = []
  for (const site of inventory.sites ?? []) {
    if (!site.appPath || !site.ssh?.user)
      continue
    for (const host of site.hosts ?? []) {
      if (!host.address)
        continue
      const connection: Extract<Connection, { kind: 'ssh' }> = {
        kind: 'ssh',
        host: host.address,
        user: site.ssh.user,
        ...(site.ssh.port && site.ssh.port !== 22 ? { port: site.ssh.port } : {}),
        ...(site.ssh.identityFile ? { identityFile: site.ssh.identityFile } : {}),
        directory: site.appPath,
        ...(site.envFile ? { envFile: site.envFile } : {}),
      }
      try {
        validate(connection)
      }
      catch {
        continue
      }
      targets.push({
        title: `${site.name} on ${host.name ?? host.address}`,
        site: site.name,
        environment: inventory.environment ?? 'production',
        hostnames: site.hostnames ?? [],
        connection,
      })
    }
  }
  return targets
}

export class BoxesUnavailable extends Error {}

/** Ask a local Stacks project where it is deployed. */
export async function listBoxes(projectPath: string, environment = 'production', timeoutMs = 30_000): Promise<{ targets: BoxTarget[], warnings: string[] }> {
  const root = resolve(projectPath)
  const buddy = join(root, 'buddy')
  if (!existsSync(buddy))
    throw new BoxesUnavailable('Only a Stacks project knows its own deploys. Open one locally first.')
  if (!/^[\w-]+$/.test(environment))
    throw new BoxesUnavailable('The environment name is not valid.')

  const cmd = process.platform === 'win32'
    ? [projectBun(root), buddy, 'cloud:targets', '--json', '--env', environment]
    : [buddy, 'cloud:targets', '--json', '--env', environment]
  const proc = Bun.spawn(cmd, {
    cwd: root,
    env: sessionEnvironment(ownEnvKeys()),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  let timedOut = false
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const timer = setTimeout(() => {
    timedOut = true
    try {
      proc.kill()
    }
    catch {
      // Already exited.
    }
    killTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      }
      catch {
        // Already exited.
      }
    }, 1000)
    killTimer.unref?.()
  }, timeoutMs)
  timer.unref?.()
  let out: string
  let err: string
  let code: number
  try {
    ;[out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  }
  finally {
    clearTimeout(timer)
    if (killTimer)
      clearTimeout(killTimer)
  }

  if (timedOut)
    throw new BoxesUnavailable('Timed out waiting for this project to list its deploys.')

  const inventory = code === 0 ? extractInventoryJson(out) : null
  if (code !== 0 || !inventory) {
    const reason = `${out}\n${err}`.split('\n').map(line => line.trim()).filter(line => /needs @stacksjs\/ts-cloud|error|not found|no such/i.test(line)).pop()
    throw new BoxesUnavailable(reason?.replace(/^\[[^\]]+\]\s*[\w.]+:\s*/, '') ?? 'This project could not list its deploys.')
  }
  return { targets: boxesFromInventory(inventory), warnings: Array.isArray(inventory.warnings) ? inventory.warnings.map(String) : [] }
}
