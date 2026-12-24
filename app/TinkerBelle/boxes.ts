import type { Connection } from './targets'
import { accessSync, constants, existsSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { ownEnvKeys, sessionEnvironment } from './environment'
import { killProcessTree } from './process'
import { projectBun, validate } from './targets'

export interface BoxTarget {
  /** `api on 203.0.113.7`, for the list. */
  title: string
  site: string
  environment: string
  hostnames: string[]
  status?: string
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

const MAX_BOXES_OUTPUT_BYTES = 4 * 1024 * 1024

function isInventoryObject(parsed: unknown): parsed is { sites?: InventorySite[], warnings?: string[], environment?: string } {
  return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && ('sites' in parsed || 'environment' in parsed || 'warnings' in parsed))
}

/** O(N) balanced-brace JSON object extractor (string-literal aware) with hard parse cap to prevent event-loop DoS. */
function extractInventoryJson(out: string): { sites?: InventorySite[], warnings?: string[], environment?: string } | null {
  const trimmed = out.trim()
  if (!trimmed)
    return null
  try {
    const parsed = JSON.parse(trimmed)
    if (isInventoryObject(parsed))
      return parsed
  }
  catch {
    // Fall through to scanning candidate JSON objects embedded in log output.
  }

  // Fast path: scan lines from last to first for a single-line JSON payload.
  const lines = trimmed.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const parsed = JSON.parse(line)
        if (isInventoryObject(parsed))
          return parsed
      }
      catch {
        // Keep scanning.
      }
    }
  }

  // Balanced-brace scan for pretty-printed multi-line JSON objects (capped at 32 parse attempts).
  const spans: Array<[number, number]> = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]!
    if (inString) {
      if (escaped) {
        escaped = false
      }
      else if (ch === '\\') {
        escaped = true
      }
      else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    }
    else if (ch === '{') {
      if (depth === 0)
        start = i
      depth++
    }
    else if (ch === '}' && depth > 0) {
      depth--
      if (depth === 0 && start !== -1) {
        spans.push([start, i])
        start = -1
      }
    }
  }
  let attempts = 0
  for (let i = spans.length - 1; i >= 0 && attempts < 32; i--) {
    const [from, to] = spans[i]!
    attempts++
    try {
      const parsed = JSON.parse(out.slice(from, to + 1))
      if (isInventoryObject(parsed))
        return parsed
    }
    catch {
      // Keep scanning.
    }
  }
  // Fallback when non-JSON preamble contained a stray `{`: match backwards from each `}` to earlier `{`.
  const lastClose = out.lastIndexOf('}')
  if (lastClose !== -1) {
    for (let pos = out.lastIndexOf('{', lastClose); pos !== -1 && attempts < 64;) {
      attempts++
      try {
        const parsed = JSON.parse(out.slice(pos, lastClose + 1))
        if (isInventoryObject(parsed))
          return parsed
      }
      catch {
        // Keep scanning.
      }
      if (pos === 0)
        break
      pos = out.lastIndexOf('{', pos - 1)
    }
  }
  return null
}

/** Turn the inventory a project reports into connections. One per host a site runs on. */
export function boxesFromInventory(
  inventory: { environment?: string, sites?: InventorySite[] },
  options: { root?: string, defaultEnvironment?: string, warnings?: string[] } = {},
): BoxTarget[] {
  const targets: BoxTarget[] = []
  const envName = inventory.environment ?? options.defaultEnvironment ?? 'production'
  for (const site of inventory.sites ?? []) {
    if (!site.appPath || !site.ssh?.user)
      continue
    const rawIdentity = site.ssh.identityFile
    const identityFile = rawIdentity && options.root && !isAbsolute(rawIdentity) && !rawIdentity.startsWith('~/') && !rawIdentity.startsWith('~\\')
      ? resolve(options.root, rawIdentity)
      : rawIdentity
    for (const host of site.hosts ?? []) {
      if (!host.address)
        continue
      const connection: Extract<Connection, { kind: 'ssh' }> = {
        kind: 'ssh',
        host: host.address,
        user: site.ssh.user,
        ...(site.ssh.port && site.ssh.port !== 22 ? { port: site.ssh.port } : {}),
        ...(identityFile ? { identityFile } : {}),
        directory: site.appPath,
        ...(site.envFile ? { envFile: site.envFile } : {}),
      }
      try {
        validate(connection)
      }
      catch (error) {
        options.warnings?.push(`Skipped ${site.name} (${host.address}): ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      targets.push({
        title: `${site.name} on ${host.name ?? host.address}`,
        site: site.name,
        environment: envName,
        hostnames: site.hostnames ?? [],
        ...(host.status ? { status: host.status } : {}),
        connection,
      })
    }
  }
  return targets
}

export class BoxesUnavailable extends Error {}

function resolveBuddyCommand(root: string, environment: string): string[] {
  const bunBin = projectBun(root)
  // On Windows `./buddy` is a POSIX `#!/bin/sh` wrapper; resolve the actual JS/TS Buddy CLI entrypoint directly.
  if (process.platform === 'win32') {
    const cliCandidates = [
      join(root, 'storage/framework/core/buddy/src/cli.ts'),
      join(root, 'node_modules/@stacksjs/buddy/dist/cli.js'),
      join(root, 'node_modules/@stacksjs/buddy/src/cli.ts'),
      join(root, 'pantry/@stacksjs/buddy/dist/cli.js'),
    ]
    const cli = cliCandidates.find(candidate => existsSync(candidate))
    if (cli)
      return [bunBin, cli, 'cloud:targets', '--json', '--env', environment]
    throw new BoxesUnavailable('Could not locate the Stacks Buddy CLI entrypoint in this project on Windows.')
  }
  const buddy = join(root, 'buddy')
  try {
    accessSync(buddy, constants.X_OK)
    return [buddy, 'cloud:targets', '--json', '--env', environment]
  }
  catch {
    return ['sh', buddy, 'cloud:targets', '--json', '--env', environment]
  }
}

async function readBoundedText(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let out = ''
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done)
        break
      if (!value)
        continue
      const remaining = maxBytes - bytes
      if (remaining > 0) {
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value
        out += decoder.decode(slice, { stream: true })
        bytes += slice.byteLength
      }
    }
    out += decoder.decode()
  }
  catch {
    // Stream closed on kill.
  }
  finally {
    try {
      reader.releaseLock()
    }
    catch {
      // Ignore.
    }
  }
  return out
}

/** Ask a local Stacks project where it is deployed. */
export async function listBoxes(projectPath: string, environment = 'production', timeoutMs = 30_000, signal?: AbortSignal): Promise<{ targets: BoxTarget[], warnings: string[] }> {
  const root = resolve(projectPath)
  const buddy = join(root, 'buddy')
  if (!existsSync(buddy))
    throw new BoxesUnavailable('Only a Stacks project knows its own deploys. Open one locally first.')
  if (!/^[\w-]+$/.test(environment))
    throw new BoxesUnavailable('The environment name is not valid.')
  if (signal?.aborted)
    throw new BoxesUnavailable('Deploy lookup was cancelled.')

  const bunDir = dirname(projectBun(root))
  const currentPath = process.env.PATH ?? process.env.Path ?? ''
  const pathSep = process.platform === 'win32' ? ';' : ':'
  const nextPath = bunDir && !currentPath.split(pathSep).includes(bunDir)
    ? (currentPath ? `${bunDir}${pathSep}${currentPath}` : bunDir)
    : currentPath

  const cmd = resolveBuddyCommand(root, environment)
  const proc = Bun.spawn(cmd, {
    cwd: root,
    env: sessionEnvironment(ownEnvKeys(), nextPath ? { PATH: nextPath } : {}),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    windowsHide: true,
  })
  let timedOut = false
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const killProc = (): void => {
    killProcessTree(proc, 'SIGTERM')
    killTimer = setTimeout(() => {
      killProcessTree(proc, 'SIGKILL')
    }, 1000)
    killTimer.unref?.()
  }
  const onAbort = (): void => killProc()
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    killProc()
  }, timeoutMs)
  timer.unref?.()
  let out: string
  let err: string
  let code: number
  try {
    ;[out, err, code] = await Promise.all([
      readBoundedText(proc.stdout, MAX_BOXES_OUTPUT_BYTES),
      readBoundedText(proc.stderr, MAX_BOXES_OUTPUT_BYTES),
      proc.exited,
    ])
  }
  finally {
    clearTimeout(timer)
    if (killTimer)
      clearTimeout(killTimer)
    signal?.removeEventListener('abort', onAbort)
  }

  if (timedOut)
    throw new BoxesUnavailable('Timed out waiting for this project to list its deploys.')
  if (signal?.aborted)
    throw new BoxesUnavailable('Deploy lookup was cancelled.')

  const inventory = code === 0 ? extractInventoryJson(out) : null
  if (code !== 0 || !inventory) {
    const allLines = `${out}\n${err}`.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    const reason = allLines.filter(line => /needs @stacksjs\/ts-cloud|error|not found|no such|expired|unauthorized|denied|failed/i.test(line)).pop() ?? allLines.at(-1)
    throw new BoxesUnavailable(reason?.replace(/^\[[^\]]+\]\s*[\w.]+:\s*/, '') ?? 'This project could not list its deploys.')
  }
  const warnings = Array.isArray(inventory.warnings) ? inventory.warnings.map(String) : []
  const targets = boxesFromInventory(inventory, { root, defaultEnvironment: environment, warnings })
  return { targets, warnings }
}
