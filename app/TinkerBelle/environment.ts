import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

/**
 * The environment a session's process starts with.
 *
 * A session runs someone else's project, so it must not inherit what TinkerBelle
 * loaded for itself. Bun reads `.env` files from the directory it starts in,
 * and a variable that is already set wins over a project's own file: without
 * this, a project opened from a development checkout of TinkerBelle would see
 * TinkerBelle's APP_NAME, database and keys instead of its own.
 */

const ENV_FILES = [
  '.env',
  '.env.local',
  '.env.development',
  '.env.development.local',
  '.env.staging',
  '.env.staging.local',
  '.env.production',
  '.env.production.local',
  '.env.test',
  '.env.test.local',
]

const INTERNAL_SECRET_ENV = /^(?:DOTENV_PRIVATE_KEY|DESKTOP_SIGNING_|DESKTOP_UPDATE_PRIVATE_KEY|TINKERBELLE_|CRAFT_BIN$|CRAFT_RELAUNCH_|HOME_LSP_BIN$|HOME_BE_TOOL$)/i

let cachedOwnKeys: Set<string> | undefined

/** Variable names declared by TinkerBelle itself, cached once and safe in compiled binaries. */
export function ownEnvKeys(): Set<string> {
  if (!cachedOwnKeys) {
    try {
      const appRoot = join(import.meta.dir, '../..')
      cachedOwnKeys = existsSync(appRoot) ? declaredEnvKeys(appRoot) : new Set()
    }
    catch {
      cachedOwnKeys = new Set()
    }
  }
  return cachedOwnKeys
}

/** The variable names declared in an app's env files. Names only: values are never read into anything. */
export function declaredEnvKeys(root: string): Set<string> {
  const keys = new Set<string>()
  for (const name of ENV_FILES) {
    const file = join(root, name)
    if (!existsSync(file))
      continue
    let raw = ''
    try {
      raw = readFileSync(file, 'utf8')
    }
    catch {
      continue
    }
    for (const line of raw.split('\n')) {
      const match = /^\s*(?:export\s+)?([A-Z_]\w*)\s*=/i.exec(line)
      if (match)
        keys.add(match[1]!)
    }
  }
  return keys
}

/** `base` without the variables an app declared for itself, plus `extra`. */
export function sessionEnvironment(ownKeys: Set<string>, extra: Record<string, string | undefined> = {}, base: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  const environment: Record<string, string | undefined> = {}
  const isWin = process.platform === 'win32'
  const ownLower = isWin ? new Set([...ownKeys].map(k => k.toLowerCase())) : undefined
  const extraLower = isWin ? new Set(Object.keys(extra).map(k => k.toLowerCase())) : undefined
  for (const [key, value] of Object.entries(base)) {
    if ((isWin ? ownLower!.has(key.toLowerCase()) : ownKeys.has(key)) || INTERNAL_SECRET_ENV.test(key))
      continue
    if (extraLower?.has(key.toLowerCase()))
      continue
    environment[key] = value
  }
  return { ...environment, ...extra }
}
