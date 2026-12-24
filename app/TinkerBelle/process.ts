import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'

const ACTIVATION_KEY_RE = /^[A-Za-z0-9._-]{8,128}$/

/**
 * Terminate a spawned subprocess and its process tree cleanly across platforms.
 * On Windows, `taskkill /T /F /PID` kills grandchildren too; on POSIX, if the child
 * was started in its own process group (`detached`), `-pid` reaps the whole group.
 */
export function killProcessTree(
  proc: { pid?: number, kill: (signal?: number | NodeJS.Signals) => void },
  signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM',
): void {
  const pid = proc.pid
  if (process.platform === 'win32' && pid && signal === 'SIGKILL') {
    try {
      Bun.spawnSync(['taskkill', '/T', '/F', '/PID', String(pid)], {
        stdout: 'ignore',
        stderr: 'ignore',
        windowsHide: true,
      })
      return
    }
    catch {
      // Fall through to direct kill.
    }
  }
  if (process.platform !== 'win32' && pid) {
    try {
      process.kill(-pid, signal)
      return
    }
    catch {
      // Not a process group leader or already exited; fall through to direct kill.
    }
  }
  try {
    proc.kill(signal)
  }
  catch {
    // Already exited.
  }
}

export interface ParsedTinkerBelleUrl {
  action: 'open' | 'activate' | 'unknown'
  projectPath?: string
  activationKey?: string
}

/**
 * Shared parser for `tinkerbelle://` deep links across CLI launcher and packaged desktop host:
 * - `tinkerbelle://open?path=/path/to/app` or `tinkerbelle://open/path/to/app`
 * - `tinkerbelle://activate?key=TB-...`
 */
export function parseTinkerBelleUrl(rawUrl?: string, cwd: string = process.cwd()): ParsedTinkerBelleUrl | undefined {
  if (!rawUrl)
    return undefined
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  }
  catch {
    return undefined
  }
  if (parsed.protocol !== 'tinkerbelle:')
    return undefined

  const host = parsed.hostname.toLowerCase()
  const pathSegments = parsed.pathname.replace(/^\/+/, '')
  const action = (host || pathSegments.split('/')[0] || '').toLowerCase()

  if (action === 'activate') {
    const key = parsed.searchParams.get('key')?.trim() ?? ''
    return {
      action: 'activate',
      ...(ACTIVATION_KEY_RE.test(key) ? { activationKey: key } : {}),
    }
  }

  if (action === 'open' || parsed.searchParams.has('path')) {
    let rawDir = parsed.searchParams.get('path') ?? ''
    if (!rawDir && host === 'open' && parsed.pathname && parsed.pathname !== '/') {
      try {
        rawDir = decodeURIComponent(parsed.pathname)
      }
      catch {
        rawDir = parsed.pathname
      }
    }
    // Normalize Windows drive-letter URL paths (`/C:/Users/...` -> `C:/Users/...`).
    if (process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(rawDir))
      rawDir = rawDir.slice(1)
    if (rawDir) {
      const candidate = resolve(cwd, rawDir)
      try {
        if (existsSync(candidate) && statSync(candidate).isDirectory())
          return { action: 'open', projectPath: candidate }
      }
      catch {
        // Ignore inaccessible paths.
      }
    }
    return { action: 'open' }
  }

  return { action: 'unknown' }
}
