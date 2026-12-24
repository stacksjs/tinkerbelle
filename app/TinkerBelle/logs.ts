import type { Connection } from './targets'
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import process from 'node:process'
import { ownEnvKeys, sessionEnvironment } from './environment'
import { killProcessTree } from './process'
import { kubeSelectionArgs, shellQuote, sshArguments } from './remote'

/**
 * Following a target's logs as they are written.
 *
 * A stream, not a poll: the command stays open and each line is passed on the
 * moment it arrives. Where the lines come from depends on the target. A
 * project keeps a log file; a container and a pod have the runtime's own log
 * of what the process printed.
 */

export type LogLevel = 'debug' | 'info' | 'success' | 'warning' | 'error'

export interface LogLine {
  /** ISO time when the line carries one. */
  time?: string
  level: LogLevel
  message: string
  /** The environment or channel a text-format line names. */
  channel?: string
  /** Remaining structured fields of a JSON line. */
  context?: Record<string, unknown>
  raw: string
}

const LEVELS: Record<string, LogLevel> = {
  debug: 'debug', trace: 'debug', verbose: 'debug', 10: 'debug', 20: 'debug',
  info: 'info', notice: 'info', log: 'info', 30: 'info',
  success: 'success',
  warn: 'warning', warning: 'warning', 40: 'warning',
  error: 'error', err: 'error', fatal: 'error', critical: 'error', alert: 'error', emergency: 'error', 50: 'error', 60: 'error',
}

// `[2026-11-11T21:38:50.503Z] development.INFO: Running buddy tinker` (also accepts space separator & +/-HH:MM)
const TEXT_LINE = /^\[(\d{4}-\d{2}-\d{2}[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)\]\s+([\w-]+)\.([A-Z]+):\s?(.*)$/s
// Strip CSI, private-mode CSI (`\x1B[?25l`), and OSC (`\x1B]...\x07` / `\x1B]...\x1B\\`) ANSI sequences.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1B(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g

/** Read one line of a log, in the JSON form production writes or the text form development does. */
export function parseLogLine(input: string): LogLine {
  const raw = input.replace(ANSI, '')
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) {
    try {
      const { level, message, msg, timestamp, time, ...context } = JSON.parse(trimmed) as Record<string, unknown>
      const text = message ?? msg
      if (typeof text === 'string' || typeof level === 'string' || typeof level === 'number') {
        const stamp = timestamp ?? time
        let isoTime: string | undefined
        if (typeof stamp === 'string') {
          isoTime = stamp
        }
        else if (typeof stamp === 'number' && Number.isFinite(stamp)) {
          // Treat 10-digit Unix seconds (< 1e12) as seconds and 13-digit values as milliseconds.
          const ms = Math.abs(stamp) < 1e12 ? stamp * 1000 : stamp
          const d = new Date(ms)
          if (!Number.isNaN(d.getTime()))
            isoTime = d.toISOString()
        }
        return {
          ...(isoTime ? { time: isoTime } : {}),
          level: LEVELS[String(level ?? 'info').toLowerCase()] ?? 'info',
          message: typeof text === 'string' ? text : JSON.stringify(text ?? ''),
          ...(Object.keys(context).length ? { context } : {}),
          raw,
        }
      }
    }
    catch {
      // Not JSON after all. Read it as text.
    }
  }
  const text = TEXT_LINE.exec(trimmed)
  if (text) {
    return { time: text[1]!, channel: text[2]!, level: LEVELS[text[3]!.toLowerCase()] ?? 'info', message: text[4]!, raw }
  }
  return { level: /\b(error|exception|fatal)\b/i.test(trimmed) ? 'error' : /\bwarn(ing)?\b/i.test(trimmed) ? 'warning' : 'info', message: trimmed, raw }
}

/** Where a Stacks project writes its logs: one file per day. */
export const LOG_DIRECTORY = 'storage/logs'

/** The log file written to most recently in a local project. */
export function newestLogFile(root: string): string | undefined {
  const directory = join(root, LOG_DIRECTORY)
  if (!existsSync(directory))
    return undefined
  let names: string[]
  try {
    names = readdirSync(directory)
  }
  catch {
    return undefined
  }
  const entries: Array<{ name: string, modified: number }> = []
  for (const name of names) {
    if (!name.endsWith('.log'))
      continue
    try {
      entries.push({ name, modified: statSync(join(directory, name)).mtimeMs })
    }
    catch {
      // Skip files rotated or removed during the scan.
    }
  }
  return entries.sort((left, right) => right.modified - left.modified)[0]?.name
}

export interface LogSource {
  /** `file` follows the project's log file; `runtime` follows what the container or pod printed. */
  from: 'file' | 'runtime'
  /** Lines of history to show first. */
  lines?: number
  /** The log file, relative to the project. Default: the newest file in storage/logs. */
  file?: string
}

// eslint-disable-next-line no-control-regex
const LOG_HAS_CONTROL = /[\x00-\x1F\x7F]/
const LOG_HAS_TRAVERSAL = /(?:^|[\\/])\.\.(?:[\\/]|$)/

/**
 * Only permit reading files inside `storage/logs/` or ending with `.log`,
 * and always reject dotfiles (`.env`, `.env.local`, `.git/...`) so the log
 * viewer cannot be abused as an arbitrary secret file reader.
 */
function isAllowedLogFilePath(file: string): boolean {
  if (!file || LOG_HAS_CONTROL.test(file) || file.startsWith('-') || LOG_HAS_TRAVERSAL.test(file))
    return false
  const normalized = file.replaceAll('\\', '/').replace(/^\.\//, '')
  const segments = normalized.split('/').filter(Boolean)
  if (!segments.length)
    return false
  if (segments.some(seg => seg.startsWith('.')))
    return false
  if (normalized.startsWith(`${LOG_DIRECTORY}/`))
    return true
  return normalized.toLowerCase().endsWith('.log')
}

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin'

function normalizeFsPath(p: string): string {
  return CASE_INSENSITIVE_FS ? p.toLowerCase() : p
}

function isWithinPrefix(root: string, candidate: string, allowEqual = false): boolean {
  const r = normalizeFsPath(root)
  const c = normalizeFsPath(candidate)
  if (c === r)
    return allowEqual
  return c.startsWith(`${r}${sep}`)
}

function isContainedInRoot(root: string, target: string): boolean {
  const lexicalRoot = resolve(root)
  const lexicalTarget = resolve(target)
  if (!isWithinPrefix(lexicalRoot, lexicalTarget, false))
    return false
  let canonRoot = lexicalRoot
  if (existsSync(lexicalRoot)) {
    try {
      canonRoot = realpathSync.native ? realpathSync.native(lexicalRoot) : realpathSync(lexicalRoot)
    }
    catch {
      // Fail closed if an existing root cannot be resolved canonically.
      return false
    }
  }
  // Walk up from lexicalTarget to the nearest existing path (including broken symlinks via lstatSync)
  // so a non-existent file or broken symlink inside a symlinked directory cannot escape root.
  let probe = lexicalTarget
  for (;;) {
    let present = false
    let isSymlink = false
    try {
      const st = lstatSync(probe)
      present = true
      isSymlink = st.isSymbolicLink()
    }
    catch {
      present = false
    }
    if (present) {
      try {
        const realProbe = realpathSync.native ? realpathSync.native(probe) : realpathSync(probe)
        if (!isWithinPrefix(canonRoot, realProbe, probe !== lexicalTarget))
          return false
        return true
      }
      catch {
        // Broken symlink: refuse rather than allowing tail -F to follow when target appears.
        return !isSymlink ? false : false
      }
    }
    const parent = dirname(probe)
    if (parent === probe || !isWithinPrefix(lexicalRoot, parent, true))
      break
    probe = parent
  }
  return true
}

function kubectlReadOnlyExecArgs(locator: { pod: string, namespace?: string, container?: string, context?: string, kubeconfig?: string }, script: string): string[] {
  const args = kubeSelectionArgs(locator)
  args.push('exec', locator.pod)
  if (locator.container)
    args.push('-c', locator.container)
  args.push('--', 'sh', '-c', script)
  return args
}

/** The command that follows a target's log. Undefined when the target has no such log (the sandbox). */
export function logCommand(connection: Connection, source: LogSource): string[] | undefined {
  const rawLines = typeof source.lines === 'number' && Number.isFinite(source.lines) ? Math.floor(source.lines) : 200
  const lines = String(Math.min(Math.max(rawLines, 0), 5000))
  if (source.file !== undefined && !isAllowedLogFilePath(source.file))
    return undefined

  if (connection.kind === 'sandbox')
    return undefined
  if (connection.kind === 'local') {
    const root = resolve(connection.path)
    if (source.file !== undefined && isAbsolute(source.file))
      return undefined
    const file = source.file ?? (newestLogFile(root) ? join(LOG_DIRECTORY, newestLogFile(root)!) : join(LOG_DIRECTORY, 'stacks.log'))
    const target = resolve(root, file)
    // Enforce canonical containment within the project root (blocks `../`, root itself, and symlink escapes).
    if (!isContainedInRoot(root, target))
      return undefined
    if (process.platform === 'win32') {
      const psPath = target.replaceAll('\'', '\'\'')
      return [
        'powershell.exe',
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; if (Test-Path -LiteralPath '${psPath}') { Get-Content -LiteralPath '${psPath}' -Encoding UTF8 -Tail ${lines} -Wait } else { Write-Error 'Log file does not exist yet.'; exit 1 }`,
      ]
    }
    return ['tail', '-n', lines, '-F', target]
  }

  if (source.file !== undefined && source.file.startsWith('/'))
    return undefined

  const directory = connection.directory.replace(/\/$/, '')
  const fallbackLog = `${directory}/${LOG_DIRECTORY}/stacks.log`
  // Non-blocking `-F` capability probe (never `tail -F /dev/null`, which blocks forever waiting for EOF/data!),
  // then `exec` directly so SIGTERM on disconnect terminates `tail` without leaving a fallback zombie.
  const execTail = `if (tail --help 2>&1 || tail -? 2>&1) | grep -q -- '-F'; then exec tail -n ${lines} -F "$f"; else exec tail -n ${lines} -f "$f"; fi`
  const tail = source.file !== undefined
    ? `f=${shellQuote(`${directory}/${source.file}`)}; ${execTail}`
    : `f="$(ls -t ${shellQuote(`${directory}/${LOG_DIRECTORY}`)}/*.log 2>/dev/null | head -n 1)"; [ -n "$f" ] || f=${shellQuote(fallbackLog)}; ${execTail}`

  if (connection.kind === 'docker') {
    return source.from === 'runtime'
      ? ['docker', 'logs', '--follow', '--tail', lines, connection.container]
      : ['docker', 'exec', connection.container, 'sh', '-c', tail]
  }
  if (connection.kind === 'kube') {
    if (source.from === 'runtime') {
      const selection = kubeSelectionArgs(connection)
      return ['kubectl', ...selection, 'logs', '--follow', `--tail=${lines}`, connection.pod, ...(connection.container ? ['-c', connection.container] : [])]
    }
    return ['kubectl', ...kubectlReadOnlyExecArgs(connection, tail)]
  }

  // SSH: the host itself, or a container or pod reached through it.
  // Wrap plain-host shell snippets in `sh -c` so non-POSIX login shells (fish/csh/tcsh) execute them cleanly.
  let remote: string
  if (connection.container) {
    remote = source.from === 'runtime'
      ? `docker logs --follow --tail ${lines} ${shellQuote(connection.container)}`
      : `docker exec ${shellQuote(connection.container)} sh -c ${shellQuote(tail)}`
  }
  else if (connection.pod) {
    const selection = kubeSelectionArgs(connection.pod).map(shellQuote).join(' ')
    remote = source.from === 'runtime'
      ? `kubectl${selection ? ` ${selection}` : ''} logs --follow --tail=${lines} ${shellQuote(connection.pod.pod)}${connection.pod.container ? ` -c ${shellQuote(connection.pod.container)}` : ''}`
      : `kubectl ${kubectlReadOnlyExecArgs(connection.pod, tail).map(shellQuote).join(' ')}`
  }
  else {
    remote = `sh -c ${shellQuote(tail)}`
  }
  return ['ssh', ...sshArguments(connection), '--', remote]
}

const MAX_PENDING_LOG_CHARS = 256 * 1024

/**
 * Follow a log. Calls `onLine` for each line until `stop` is called or the
 * command ends, then resolves with how it ended.
 */
export function followLog(
  command: string[],
  onLine: (line: LogLine) => void,
  options: { isRuntimeLogs?: boolean } = {},
): { stop: () => void, ended: Promise<{ code: number | null, error: string }> } {
  const proc = Bun.spawn(command, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: sessionEnvironment(ownEnvKeys()), windowsHide: true })
  let errorTail = ''
  const remoteTailCmd = command[0] === 'ssh' ? (command.at(-1) ?? '') : ''
  const isRuntimeLogs = options.isRuntimeLogs
    ?? ((command[0] === 'docker' && command[1] === 'logs')
      || (command[0] === 'kubectl' && command.includes('logs') && !command.includes('exec'))
      || (command[0] === 'ssh' && /^(?:docker|kubectl)\b.*\blogs\b/.test(remoteTailCmd) && !remoteTailCmd.includes('exec')))

  const handleLine = (line: string, isError: boolean): void => {
    if (!line.trim())
      return
    if (isError)
      errorTail = `${errorTail}${line}\n`.slice(-2000)
    // `docker logs` and `kubectl logs` (local or over SSH) relay app stderr as log lines; all other stderr is diagnostic.
    if (!isError || isRuntimeLogs)
      onLine(parseLogLine(line))
  }

  const pump = async (stream: ReadableStream<Uint8Array>, isError: boolean): Promise<void> => {
    const decoder = new TextDecoder()
    let pending = ''
    try {
      for await (const chunk of stream) {
        pending += decoder.decode(chunk, { stream: true })
        const lines = pending.split(/\r?\n/)
        pending = lines.pop() ?? ''
        for (const line of lines)
          handleLine(line.length > MAX_PENDING_LOG_CHARS ? line.slice(0, MAX_PENDING_LOG_CHARS) : line, isError)
        if (pending.length > MAX_PENDING_LOG_CHARS) {
          handleLine(pending.slice(0, MAX_PENDING_LOG_CHARS), isError)
          pending = ''
        }
      }
      pending += decoder.decode()
      if (pending.trim())
        handleLine(pending.length > MAX_PENDING_LOG_CHARS ? pending.slice(0, MAX_PENDING_LOG_CHARS) : pending, isError)
    }
    catch {
      // Pipe closed on stop/kill.
    }
  }

  let stopped = false
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const done = Promise.all([pump(proc.stdout, false), pump(proc.stderr, true), proc.exited]).finally(() => {
    if (killTimer)
      clearTimeout(killTimer)
  })
  return {
    stop: () => {
      stopped = true
      killProcessTree(proc, 'SIGTERM')
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killProcessTree(proc, 'SIGKILL')
        }, 1000)
        killTimer.unref?.()
      }
    },
    ended: done.then(([, , code]) => ({
      code: stopped ? 0 : code,
      error: stopped || code === 0 ? '' : errorTail.trim(),
    })),
  }
}
