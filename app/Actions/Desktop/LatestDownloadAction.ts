import process from 'node:process'
import { Action } from '@stacksjs/actions/runtime'
import { Storage } from '@stacksjs/storage'
import { productionHost } from '../../../config/address'
import desktopConfig from '../../../config/desktop'

/** What `buddy release:desktop` or `.github/workflows/release.yml` writes beside the manifests: every build of the newest release. */
export interface ReleaseFile { name?: string, url: string }

export interface ReleaseRecord {
  version: string
  targets: { target: string, update?: ReleaseFile, downloads: ReleaseFile[] }[]
}

const PLATFORMS: Record<string, string> = { macos: 'darwin-', windows: 'win32-', linux: 'linux-' }
const DEFAULT_ARCH: Record<string, string> = { macos: 'arm64', windows: 'x64', linux: 'x64' }
const VALID_FORMAT_RE = /^[a-z0-9]+(?:\.[a-z0-9]+)?$/i
const VALID_ARCH_RE = /^[a-z0-9_-]{2,16}$/i
const GITHUB_RELEASE_API = 'https://api.github.com/repos/stacksjs/tinkerbelle/releases/latest'

const ALLOWED_REDIRECT_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'tinkerbelle.app',
])

export function isSafeRedirectUrl(url: string): boolean {
  if (url.startsWith('/api/updates/files/')) {
    if (url.startsWith('//') || url.includes('..') || url.includes('\\') || /[\r\n\0]/.test(url))
      return false
    return /^\/api\/updates\/files\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._%+ -]+){3}$/.test(url)
  }
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password)
      return false
    const host = parsed.hostname.toLowerCase()
    if (ALLOWED_REDIRECT_HOSTS.has(host))
      return true
    const configuredHost = productionHost()
    if (configuredHost && host === configuredHost)
      return true
    return false
  }
  catch {
    return false
  }
}

/**
 * Build a `ReleaseRecord` from a GitHub Releases API payload so `/api/download/{platform}`
 * works directly from GitHub Releases even when `desktop-updates/stable/release.json`
 * has not been mirrored to local disk.
 */
export function releaseRecordFromGitHub(payload: { tag_name?: string, assets?: Array<{ name?: string, browser_download_url?: string }> }): ReleaseRecord | null {
  const assets = Array.isArray(payload.assets) ? payload.assets : []
  if (!assets.length)
    return null
  const byTarget = new Map<string, { target: string, update?: ReleaseFile, downloads: ReleaseFile[] }>()
  for (const asset of assets) {
    const name = asset.name ?? ''
    const url = asset.browser_download_url ?? ''
    if (!name || !url || !isSafeRedirectUrl(url))
      continue
    const targetMatch = /-(darwin-arm64|darwin-x64|linux-x64|linux-arm64|win32-x64|win32-arm64)\./i.exec(name)
    if (!targetMatch)
      continue
    const target = targetMatch[1]!.toLowerCase()
    let entry = byTarget.get(target)
    if (!entry) {
      entry = { target, downloads: [] }
      byTarget.set(target, entry)
    }
    const file: ReleaseFile = { name, url }
    const lower = name.toLowerCase()
    if (
      (target.startsWith('darwin-') && lower.endsWith('.zip'))
      || (target.startsWith('win32-') && lower.endsWith('.msi'))
      || (target.startsWith('linux-') && lower.endsWith('.appimage'))
    ) {
      entry.update = file
    }
    entry.downloads.push(file)
  }
  if (byTarget.size === 0)
    return null
  return {
    version: String(payload.tag_name ?? '').replace(/^v/, ''),
    targets: [...byTarget.values()],
  }
}

let cachedGitHubRelease: { at: number, record: ReleaseRecord } | undefined
let lastGitHubFailureAt = 0
let inFlightGitHubFetch: Promise<ReleaseRecord | null> | undefined

async function fetchLatestGitHubRelease(): Promise<ReleaseRecord | null> {
  const now = Date.now()
  if (cachedGitHubRelease && now - cachedGitHubRelease.at < 5 * 60_000)
    return cachedGitHubRelease.record
  // Negative-result backoff (30s) so transient GitHub failures or 403 rate limits do not hammer api.github.com.
  if (lastGitHubFailureAt && now - lastGitHubFailureAt < 30_000)
    return cachedGitHubRelease?.record ?? null
  if (inFlightGitHubFetch)
    return inFlightGitHubFetch

  inFlightGitHubFetch = (async () => {
    try {
      const token = (process.env.GITHUB_TOKEN || '').trim()
      const response = await fetch(GITHUB_RELEASE_API, {
        headers: {
          'accept': 'application/vnd.github+json',
          'user-agent': 'TinkerBelle-Download-Redirector',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        signal: AbortSignal.timeout(5000),
      })
      if (!response.ok) {
        lastGitHubFailureAt = Date.now()
        return cachedGitHubRelease?.record ?? null
      }
      const parsed = await response.json() as { tag_name?: string, assets?: Array<{ name?: string, browser_download_url?: string }> }
      const record = releaseRecordFromGitHub(parsed)
      if (record) {
        cachedGitHubRelease = { at: Date.now(), record }
        lastGitHubFailureAt = 0
      }
      else {
        lastGitHubFailureAt = Date.now()
      }
      return record ?? cachedGitHubRelease?.record ?? null
    }
    catch {
      lastGitHubFailureAt = Date.now()
      return cachedGitHubRelease?.record ?? null
    }
    finally {
      inFlightGitHubFetch = undefined
    }
  })()

  return inFlightGitHubFetch
}

/**
 * The newest build a person downloads for a platform, or null when there is none.
 *
 * When `architecture` is explicitly provided, only an exact architecture match
 * is returned (never silently redirecting e.g. `?arch=x64` to `arm64`).
 */
export function latestDownload(record: ReleaseRecord, platform: string, architecture?: string, format?: string): string | null {
  const prefix = PLATFORMS[platform]
  if (!prefix)
    return null
  if (format && !VALID_FORMAT_RE.test(format))
    return null
  const explicitArch = architecture?.trim().toLowerCase()
  if (explicitArch && !VALID_ARCH_RE.test(explicitArch))
    return null

  const builds = record.targets.filter(target => target.target.startsWith(prefix))
  const build = explicitArch
    ? builds.find(target => target.target === `${prefix}${explicitArch}`)
    : (builds.find(target => target.target === `${prefix}${DEFAULT_ARCH[platform]}`) ?? builds[0])
  if (!build)
    return null
  const files = [...build.downloads, ...(build.update ? [build.update] : [])].filter(file => isSafeRedirectUrl(file.url))
  const matchesSuffix = (file: ReleaseFile, suffix: string): boolean => {
    const urlPath = file.url.split('?')[0]!.toLowerCase()
    const fileName = (file.name ?? '').toLowerCase()
    return urlPath.endsWith(suffix) || fileName.endsWith(suffix)
  }
  if (format) {
    const suffix = `.${format.toLowerCase()}`
    return files.find(file => matchesSuffix(file, suffix))?.url ?? null
  }
  const preferred = platform === 'macos'
    ? ['.dmg', '.zip']
    : platform === 'windows'
      ? ['.msi', '.exe', '.zip']
      : ['.appimage', '.deb', '.rpm', '.tar.gz']
  for (const suffix of preferred) {
    const match = files.find(file => matchesSuffix(file, suffix))
    if (match)
      return match.url
  }
  return null
}

let cachedLocalRelease: { at: number, record: ReleaseRecord | null } | undefined

async function readLocalRelease(): Promise<ReleaseRecord | null> {
  const now = Date.now()
  if (cachedLocalRelease && now - cachedLocalRelease.at < 60_000)
    return cachedLocalRelease.record
  try {
    const updates = (desktopConfig?.webview?.updates ?? {}) as { disk?: string, prefix?: string, channel?: string }
    const disk = Storage.disk(updates.disk)
    const prefix = (updates.prefix ?? 'desktop-updates').replace(/^\/+|\/+$/g, '')
    const channel = updates.channel || 'stable'
    const key = `${prefix}/${channel}/release.json`
    const stored = await disk.fileExists(key) ? await disk.readToString(key) : null
    const record = stored ? JSON.parse(stored) as ReleaseRecord : null
    cachedLocalRelease = { at: now, record }
    return record
  }
  catch {
    cachedLocalRelease = { at: now, record: null }
    return null
  }
}

/**
 * `GET|HEAD /api/download/{platform}`: the newest released build for macOS,
 * Windows or Linux, as a redirect to the file. `?format=deb`, `?format=rpm`,
 * `?format=tar.gz`, or `?format=zip` asks for a specific package format.
 */
export default new Action({
  name: 'LatestDownloadAction',
  description: 'Redirects to the newest desktop build for a platform.',
  method: 'GET',

  async handle(request: RequestInstance) {
    const platform = String(request.getParam('platform') ?? '').toLowerCase()
    const archParam = request.get('arch')
    const formatParam = request.get('format')
    const arch = typeof archParam === 'string' && archParam ? archParam : undefined
    const format = typeof formatParam === 'string' && formatParam ? formatParam : undefined

    const baseHeaders = {
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    }

    // Validate query/path parameters upfront before touching disk or GitHub API.
    if (!PLATFORMS[platform] || (format && !VALID_FORMAT_RE.test(format)) || (arch && !VALID_ARCH_RE.test(arch.trim()))) {
      return new Response(JSON.stringify({ error: 'There is no build for this platform or format.' }), {
        status: 404,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...baseHeaders },
      })
    }

    let url: string | null = null
    const localRecord = await readLocalRelease()
    if (localRecord) {
      url = latestDownload(localRecord, platform, arch, format)
    }
    else {
      const fallback = await fetchLatestGitHubRelease()
      if (fallback)
        url = latestDownload(fallback, platform, arch, format)
    }

    if (!url || !isSafeRedirectUrl(url))
      return new Response(JSON.stringify({ error: 'There is no build for this platform yet.' }), { status: 404, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...baseHeaders } })
    return new Response(null, { status: 302, headers: { 'location': url, 'cache-control': 'public, max-age=60', ...baseHeaders } })
  },
})
