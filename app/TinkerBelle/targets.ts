import type { KubeLocator } from './remote'
import type { RunnerCommand } from './runner'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { dockerCommand, kubeCommand, localCommand, sshCommand } from './remote'

/**
 * Where code can run, each reduced to the command that starts a session there.
 */

interface RemoteProject {
  /** The project directory on the target. Absolute. */
  directory: string
  /** A file of KEY=value lines to export first. A deployed Stacks app keeps its in `.env`. */
  envFile?: string
  /** Boot the framework on the remote target. False gives a bare Bun session. */
  boot?: boolean
}

export type Connection =
  | { kind: 'sandbox' }
  | { kind: 'local', path: string }
  | ({ kind: 'ssh', host: string, user?: string, port?: number, identityFile?: string, jump?: string, container?: string, pod?: KubeLocator } & RemoteProject)
  | ({ kind: 'docker', container: string } & RemoteProject)
  | ({ kind: 'kube' } & KubeLocator & RemoteProject)

export interface ConnectionSummary {
  kind: Connection['kind']
  label: string
  path?: string
  /** Where it runs, for a remote target: `deploy@box`, a container, a pod. */
  where?: string
  /** A stable identity for history and the recent list. */
  key: string
  /** For a local project: what kind it is. */
  driver?: 'stacks' | 'bun'
}

export class ConnectionError extends Error {}

export function sandboxDirectory(): string {
  const directory = join(homedir(), '.tinkerbelle', 'sandbox')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  // Place an empty bunfig.toml in the sandbox so Bun never walks up to an ancestor bunfig.toml preload.
  const bunfig = join(directory, 'bunfig.toml')
  if (!existsSync(bunfig)) {
    try {
      writeFileSync(bunfig, '# Isolated sandbox configuration.\n', { mode: 0o600 })
    }
    catch {}
  }
  if (process.platform !== 'win32') {
    try {
      chmodSync(directory, 0o700)
    }
    catch {
      // Ignore chmod errors on non-standard filesystems.
    }
  }
  return directory
}

const HOSTNAME = /^(?:\[[0-9a-fA-F:.%]+\]|[0-9a-fA-F:]+|[\w.-]+)$/
const SIMPLE_NAME = /^[\w.-]+$/
const JUMP = /^[\w.@:,\[\]-]+$/
// eslint-disable-next-line no-control-regex
const HAS_CONTROL = /[\x00-\x1F\x7F]/
const UNSAFE_SHELL_CHARS = /[`$;|&<>\\]/
const UNSAFE_LOCAL_FILE_CHARS = /[`$;|&<>]/
const HAS_TRAVERSAL = /(?:^|[\\/])\.\.(?:[\\/]|$)/

function isSafeLocalFilePath(value: string): boolean {
  if (!value || HAS_CONTROL.test(value) || value.startsWith('-') || HAS_TRAVERSAL.test(value))
    return false
  if (process.platform === 'win32') {
    if (UNSAFE_LOCAL_FILE_CHARS.test(value))
      return false
    return isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('~/') || value.startsWith('~\\')
  }
  if (UNSAFE_SHELL_CHARS.test(value))
    return false
  return value.startsWith('/') || value.startsWith('~/')
}

/**
 * Refuse a remote target whose fields could be read as something else. A host
 * that starts with a dash would be taken by ssh as an option, which is how a
 * pasted "host" becomes a command run on this machine.
 */
export function validate(connection: Connection): void {
  const fail = (message: string): never => {
    throw new ConnectionError(message)
  }
  if (!connection || typeof connection !== 'object' || typeof connection.kind !== 'string')
    fail('The connection target is not valid.')

  const name = (value: unknown, what: string): void => {
    if (value === undefined)
      return
    if (typeof value !== 'string' || !SIMPLE_NAME.test(value) || value.startsWith('-'))
      fail(`${what} may only contain letters, digits, dots, dashes and underscores.`)
  }
  const requiredName = (value: unknown, what: string): void => {
    if (typeof value !== 'string' || !value || !SIMPLE_NAME.test(value) || value.startsWith('-'))
      fail(`${what} is required and may only contain letters, digits, dots, dashes and underscores.`)
  }
  if (connection.kind === 'sandbox')
    return
  if (connection.kind === 'local') {
    if (typeof connection.path !== 'string' || !connection.path || HAS_CONTROL.test(connection.path))
      fail('The project path is not valid.')
    return
  }

  if (typeof connection.directory !== 'string' || !connection.directory.startsWith('/') || HAS_CONTROL.test(connection.directory) || UNSAFE_SHELL_CHARS.test(connection.directory))
    fail('Give the project directory on the target as a safe absolute path.')
  if (connection.envFile !== undefined) {
    const validEnvFile = typeof connection.envFile === 'string'
      && Boolean(connection.envFile)
      && !HAS_CONTROL.test(connection.envFile)
      && !UNSAFE_SHELL_CHARS.test(connection.envFile)
      && !HAS_TRAVERSAL.test(connection.envFile)
      && !connection.envFile.startsWith('-')
      && (!connection.envFile.startsWith('/') || /(?:^|\/)\.env(?:[.\w-]+)?$/.test(connection.envFile))
    if (!validEnvFile)
      fail('The env file name is not valid.')
  }

  if (connection.kind === 'ssh') {
    if (typeof connection.host !== 'string' || !HOSTNAME.test(connection.host) || connection.host.startsWith('-'))
      fail('The host may only contain letters, digits, dots, dashes, underscores, or IPv6 addresses.')
    name(connection.user, 'The user')
    if (connection.port !== undefined && (!Number.isInteger(connection.port) || connection.port < 1 || connection.port > 65535))
      fail('The port must be between 1 and 65535.')
    if (connection.jump !== undefined) {
      if (typeof connection.jump !== 'string' || !JUMP.test(connection.jump) || connection.jump.startsWith('-'))
        fail('The jump host is not valid.')
      const hops = connection.jump.split(',')
      if (hops.some(hop => !hop || hop.startsWith('-')))
        fail('Each jump host hop must be non-empty and must not start with a dash.')
    }
    if (connection.identityFile !== undefined && (typeof connection.identityFile !== 'string' || !isSafeLocalFilePath(connection.identityFile)))
      fail('Give the identity file as a safe absolute path.')
    name(connection.container, 'The container')
    if (connection.container && connection.pod)
      fail('An SSH target cannot specify both a Docker container and a Kubernetes pod.')
  }
  if (connection.kind === 'docker')
    requiredName(connection.container, 'The container')

  const locator = connection.kind === 'kube' ? connection : connection.kind === 'ssh' ? connection.pod : undefined
  if (locator) {
    if (typeof locator !== 'object')
      fail('The pod target is not valid.')
    requiredName(locator.pod, 'The pod')
    name(locator.namespace, 'The namespace')
    name(locator.container, 'The container')
    if (locator.context !== undefined && (typeof locator.context !== 'string' || locator.context.startsWith('-') || /\s/.test(locator.context) || HAS_CONTROL.test(locator.context)))
      fail('The context is not valid.')
    if (locator.kubeconfig !== undefined) {
      const validKubeconfig = connection.kind === 'kube'
        ? (typeof locator.kubeconfig === 'string' && isSafeLocalFilePath(locator.kubeconfig))
        : (typeof locator.kubeconfig === 'string' && locator.kubeconfig.startsWith('/') && !HAS_CONTROL.test(locator.kubeconfig) && !UNSAFE_SHELL_CHARS.test(locator.kubeconfig))
      if (!validKubeconfig)
        fail('Give the kubeconfig as a safe absolute path.')
    }
  }
}

export function summarize(connection: Connection): ConnectionSummary {
  if (connection.kind === 'sandbox')
    return { kind: 'sandbox', label: 'Sandbox', key: 'sandbox' }
  if (connection.kind === 'local') {
    const path = resolve(connection.path)
    const keyPath = process.platform === 'win32' ? path.toLowerCase() : path
    return { kind: 'local', label: basename(path) || path, path, key: `local:${keyPath}`, driver: existsSync(path) ? projectKind(path) : undefined }
  }

  const label = connection.directory.replace(/\/(current|releases\/[^/]+)\/?$/, '').split('/').filter(Boolean).pop() ?? connection.directory
  if (connection.kind === 'ssh') {
    const host = `${connection.user ? `${connection.user}@` : ''}${connection.host}${connection.port ? `:${connection.port}` : ''}`
    let inside = ''
    if (connection.container) {
      inside = ` in ${connection.container}`
    }
    else if (connection.pod) {
      const podWhere = `${connection.pod.context ? `${connection.pod.context}/` : ''}${connection.pod.namespace ?? 'default'}/${connection.pod.pod}${connection.pod.container ? `/${connection.pod.container}` : ''}`
      inside = ` in pod ${podWhere}`
    }
    return { kind: 'ssh', label, path: connection.directory, where: `${host}${inside}`, key: `ssh:${host}${inside}:${connection.directory}` }
  }
  if (connection.kind === 'docker')
    return { kind: 'docker', label, path: connection.directory, where: connection.container, key: `docker:${connection.container}:${connection.directory}` }
  const where = `${connection.context ? `${connection.context}/` : ''}${connection.namespace ?? 'default'}/${connection.pod}${connection.container ? `/${connection.container}` : ''}`
  return { kind: 'kube', label, path: connection.directory, where, key: `kube:${where}:${connection.directory}` }
}

export function projectLocalHooks(root: string): { hasPinnedBun: boolean, hasDriver: boolean, hasBunfigPreload: boolean, hasLocalLsp: boolean, isStacks: boolean } {
  const canonical = resolve(root)
  const pinned = join(canonical, 'pantry/.bin', process.platform === 'win32' ? 'bun.exe' : 'bun')
  const hasDriver = existsSync(join(canonical, '.tinkerbelle/driver.ts')) || existsSync(join(canonical, '.tinkerbelle/driver.js'))
  const lspBinNames = process.platform === 'win32' ? ['home.exe', 'home.cmd', 'home'] : ['home']
  const hasLocalLsp = ['pantry/.bin', 'node_modules/.bin'].some(dir => lspBinNames.some(name => existsSync(join(canonical, dir, name))))
  let hasBunfigPreload = false
  // Bun walks ancestor directories for `bunfig.toml` / `.bunfig.toml`, so inspect the project and its ancestors too.
  let probe = canonical
  for (let depth = 0; depth < 32; depth++) {
    for (const bunfigName of ['bunfig.toml', '.bunfig.toml']) {
      const bunfigPath = join(probe, bunfigName)
      if (!existsSync(bunfigPath))
        continue
      try {
        const content = readFileSync(bunfigPath, 'utf8')
        if (/^\s*(?:[\w.-]+\.)?['"]?preload['"]?\s*=/m.test(content)) {
          hasBunfigPreload = true
          break
        }
      }
      catch {
        hasBunfigPreload = true
        break
      }
    }
    if (hasBunfigPreload)
      break
    const parent = dirname(probe)
    if (parent === probe)
      break
    probe = parent
  }
  return { hasPinnedBun: existsSync(pinned), hasDriver, hasBunfigPreload, hasLocalLsp, isStacks: projectKind(canonical) === 'stacks' }
}

export async function commandFor(
  connection: Connection,
  options: { allowProjectBun?: boolean, allowProjectBoot?: boolean, isolateBunConfig?: boolean } = {},
): Promise<RunnerCommand> {
  validate(connection)
  if (connection.kind === 'ssh')
    return sshCommand(connection)
  if (connection.kind === 'docker')
    return dockerCommand(connection)
  if (connection.kind === 'kube')
    return kubeCommand(connection)
  if (connection.kind === 'sandbox') {
    // The same loader a project gets, with no project behind it (isolated via sandbox/bunfig.toml).
    return localCommand({ directory: sandboxDirectory(), boot: false, bun: resolveBunExecutable() })
  }

  const root = resolve(connection.path)
  if (!existsSync(root))
    throw new ConnectionError(`${root} does not exist.`)
  if (!existsSync(join(root, 'package.json')))
    throw new ConnectionError(`${root} is not a project: it has no package.json.`)
  const bun = options.allowProjectBun === false ? resolveBunExecutable() : projectBun(root)
  const boot = options.allowProjectBoot === false ? false : projectKind(root) === 'stacks'
  return localCommand({ directory: root, boot, bun, isolateConfig: options.isolateBunConfig === true })
}

/** Whether the current host executable is itself Bun (dev/test) rather than the `home` binary of the desktop app. */
export function isBunRuntimeExecutable(execPath: string = process.execPath): boolean {
  if (typeof Bun !== 'undefined' && typeof Bun.version === 'string' && Bun.version.includes('-home'))
    return false
  const name = (execPath.split(/[\\/]/).pop() ?? '').toLowerCase()
  return name === 'bun' || name === 'bun.exe'
}

/**
 * Find the Bun executable on this machine for running local & sandbox sessions.
 * In development/tests (under Bun) this is `process.execPath`; in the
 * packaged app, which runs on `home`, it resolves the installed `bun` binary on PATH or in
 * standard install directories.
 */
export function resolveBunExecutable(): string {
  if (isBunRuntimeExecutable())
    return process.execPath

  const fromEnv = process.env.TINKERBELLE_BUN || process.env.BUN_EXECUTABLE
  if (fromEnv && existsSync(fromEnv))
    return fromEnv

  if (typeof Bun !== 'undefined' && typeof Bun.which === 'function') {
    const found = Bun.which('bun')
    if (found)
      return found
  }

  const home = homedir()
  const candidates = process.platform === 'win32'
    ? [
        join(home, '.bun', 'bin', 'bun.exe'),
        join(process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'bun', 'bin', 'bun.exe'),
        join(home, 'scoop', 'shims', 'bun.exe'),
      ]
    : [
        join(home, '.bun', 'bin', 'bun'),
        '/opt/homebrew/bin/bun',
        '/usr/local/bin/bun',
        '/home/linuxbrew/.linuxbrew/bin/bun',
        join(home, '.local', 'bin', 'bun'),
      ]
  for (const candidate of candidates) {
    if (existsSync(candidate))
      return candidate
  }
  throw new ConnectionError('Bun is not installed on this machine. Install Bun from https://bun.sh or set TINKERBELLE_BUN to its path.')
}

/** What kind of project a directory is, which decides how its session starts. */
export function projectKind(root: string): 'stacks' | 'bun' {
  const isStacks = existsSync(join(root, 'buddy'))
    && (existsSync(join(root, 'storage/framework')) || existsSync(join(root, 'config/app.ts')))
  return isStacks ? 'stacks' : 'bun'
}

/** The project's own pinned Bun when it has one, so code runs on the version the project is built for. */
export function projectBun(root: string): string {
  const pinned = join(root, 'pantry/.bin', process.platform === 'win32' ? 'bun.exe' : 'bun')
  return existsSync(pinned) ? pinned : resolveBunExecutable()
}
