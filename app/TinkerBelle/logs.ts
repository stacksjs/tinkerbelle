import type { Connection } from './targets'
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import process from 'node:process'
import { kubectlArguments, sshArguments } from './remote'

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
  debug: 'debug', trace: 'debug', verbose: 'debug',
  info: 'info', notice: 'info', log: 'info',
  success: 'success',
  warn: 'warning', warning: 'warning',
  error: 'error', err: 'error', fatal: 'error', critical: 'error', alert: 'error', emergency: 'error',
}

// `[2026-11-11T21:38:50.503Z] development.INFO: Running buddy tinker`
const TEXT_LINE = /^\[(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)\]\s+([\w-]+)\.([A-Z]+):\s?(.*)$/s
// eslint-disable-next-line no-control-regex
const ANSI = /\x1B\[[0-9;]*[A-Za-z]/g

/** Read one line of a log, in the JSON form production writes or the text form development does. */
export function parseLogLine(input: string): LogLine {
  const raw = input.replace(ANSI, '')
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) {
    try {
      const { level, message, msg, timestamp, time, ...context } = JSON.parse(trimmed) as Record<string, unknown>
      const text = message ?? msg
      if (typeof text === 'string' || typeof level === 'string') {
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

function shellQuote(value: string): string {
  return `'${value.replaceAll('\'', '\'\\\'\'')}'`
}

/** Where a Stacks project writes its logs: one file per day. */
export const LOG_DIRECTORY = 'storage/logs'

/** The log file written to most recently in a local project. */
export function newestLogFile(root: string): string | undefined {
  const directory = join(root, LOG_DIRECTORY)
  if (!existsSync(directory))
    return undefined
  const entries: Array<{ name: string, modified: number }> = []
  for (const name of readdirSync(directory)) {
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
const LOG_HAS_TRAVERSAL = /(?:^|\/)\.\.(?:\/|$)/

function kubeSelectionArgs(target: { namespace?: string, context?: string, kubeconfig?: string }): string[] {
  const args: string[] = []
  if (target.kubeconfig)
    args.push('--kubeconfig', target.kubeconfig)
  if (target.context)
    args.push('--context', target.context)
  if (target.namespace)
    args.push('--namespace', target.namespace)
  return args
}

function isContainedInRoot(root: string, target: string): boolean {
  const lexicalRoot = resolve(root)
  const lexicalTarget = resolve(target)
  if (lexicalTarget === lexicalRoot || !lexicalTarget.startsWith(`${lexicalRoot}${sep}`))
    return false
  let canonRoot = lexicalRoot
  try {
    canonRoot = realpathSync(lexicalRoot)
  }
  catch {
    return true
  }
  if (existsSync(lexicalTarget)) {
    try {
      const realTarget = realpathSync(lexicalTarget)
      if (realTarget === canonRoot || !realTarget.startsWith(`${canonRoot}${sep}`))
        return false
    }
    catch {
      return false
    }
  }
  return true
}

/** The command that follows a target's log. Undefined when the target has no such log (the sandbox). */
export function logCommand(connection: Connection, source: LogSource): string[] | undefined {
  const rawLines = typeof source.lines === 'number' && Number.isFinite(source.lines) ? Math.floor(source.lines) : 200
  const lines = String(Math.min(Math.max(rawLines, 0), 5000))
  if (source.file !== undefined && (LOG_HAS_CONTROL.test(source.file) || source.file.startsWith('-')))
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
        `if (Test-Path -LiteralPath '${psPath}') { Get-Content -LiteralPath '${psPath}' -Tail ${lines} -Wait } else { Write-Error 'Log file does not exist yet.'; exit 1 }`,
      ]
    }
    return ['tail', '-n', lines, '-F', target]
  }

  if (source.file !== undefined && (source.file.startsWith('/') || LOG_HAS_TRAVERSAL.test(source.file)))
    return undefined

  const directory = connection.directory.replace(/\/$/, '')
  const fallbackLog = `${directory}/${LOG_DIRECTORY}/stacks.log`
  // On a target the newest file is chosen there, by the shell, when the follow starts.
  // Fall back to `-f` when Alpine/BusyBox `tail` does not support `-F`.
  const tail = source.file !== undefined
    ? `f=${shellQuote(`${directory}/${source.file}`)}; tail -n ${lines} -F "$f" 2>/dev/null || tail -n ${lines} -f "$f"`
    : `f="$(ls -t ${shellQuote(`${directory}/${LOG_DIRECTORY}`)}/*.log 2>/dev/null | head -n 1)"; [ -n "$f" ] || f=${shellQuote(fallbackLog)}; tail -n ${lines} -F "$f" 2>/dev/null || tail -n ${lines} -f "$f"`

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
    return ['kubectl', ...kubectlArguments(connection, tail)]
  }

  // SSH: the host itself, or a container or pod reached through it.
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
      : `kubectl ${kubectlArguments(connection.pod, tail).map(shellQuote).join(' ')}`
  }
  else {
    remote = tail
  }
  return ['ssh', ...sshArguments(connection), '--', remote]
}

const MAX_PENDING_LOG_CHARS = 256 * 1024

/**
 * Follow a log. Calls `onLine` for each line until `stop` is called or the
 * command ends, then resolves with how it ended.
 */
export function followLog(command: string[], onLine: (line: LogLine) => void): { stop: () => void, ended: Promise<{ code: number | null, error: string }> } {
  const proc = Bun.spawn(command, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  let errorTail = ''
  const isRuntimeLogs = (command[0] === 'docker' && command[1] === 'logs')
    || (command[0] === 'kubectl' && command.includes('logs') && !command.includes('exec'))

  const handleLine = (line: string, isError: boolean): void => {
    if (!line.trim())
      return
    // `docker logs` and `kubectl logs` relay the app's stderr as log lines; all other stderr is diagnostic.
    if (isError && !isRuntimeLogs)
      errorTail = `${errorTail}${line}\n`.slice(-2000)
    else
      onLine(parseLogLine(line))
  }

  const pump = async (stream: ReadableStream<Uint8Array>, isError: boolean): Promise<void> => {
    const decoder = new TextDecoder()
    let pending = ''
    try {
      for await (const chunk of stream) {
        pending += decoder.decode(chunk, { stream: true })
        if (pending.length > MAX_PENDING_LOG_CHARS) {
          handleLine(pending.slice(0, MAX_PENDING_LOG_CHARS), isError)
          pending = ''
          continue
        }
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines)
          handleLine(line, isError)
      }
      pending += decoder.decode()
      if (pending.trim())
        handleLine(pending, isError)
    }
    catch {
      // Pipe closed on stop/kill.
    }
  }

  const done = Promise.all([pump(proc.stdout, false), pump(proc.stderr, true), proc.exited])
  return {
    stop: () => {
      try {
        proc.kill()
      }
      catch {
        // Already exited.
      }
    },
    ended: done.then(([, , code]) => ({ code, error: errorTail.trim() })),
  }
}
