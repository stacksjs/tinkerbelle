import { Action } from '@stacksjs/actions/runtime'
import { Storage } from '@stacksjs/storage'

/** What `buddy release:desktop` or `.github/workflows/release.yml` writes beside the manifests: every build of the newest release. */
export interface ReleaseFile { name?: string, url: string }

export interface ReleaseRecord {
  version: string
  targets: { target: string, update?: ReleaseFile, downloads: ReleaseFile[] }[]
}

const PLATFORMS: Record<string, string> = { macos: 'darwin-', windows: 'win32-', linux: 'linux-' }
const DEFAULT_ARCH: Record<string, string> = { macos: 'arm64', windows: 'x64', linux: 'x64' }
const GITHUB_RELEASE_API = 'https://api.github.com/repos/stacksjs/tinkerbelle/releases/latest'

function isSafeRedirectUrl(url: string): boolean {
  if (url.startsWith('/api/updates/files/'))
    return true
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:'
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

async function fetchLatestGitHubRelease(): Promise<ReleaseRecord | null> {
  if (cachedGitHubRelease && Date.now() - cachedGitHubRelease.at < 5 * 60_000)
    return cachedGitHubRelease.record
  try {
    const response = await fetch(GITHUB_RELEASE_API, {
      headers: {
        'accept': 'application/vnd.github+json',
        'user-agent': 'TinkerBelle-Download-Redirector',
      },
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok)
      return cachedGitHubRelease?.record ?? null
    const parsed = await response.json() as { tag_name?: string, assets?: Array<{ name?: string, browser_download_url?: string }> }
    const record = releaseRecordFromGitHub(parsed)
    if (record)
      cachedGitHubRelease = { at: Date.now(), record }
    return record
  }
  catch {
    return cachedGitHubRelease?.record ?? null
  }
}

/**
 * The newest build a person downloads for a platform, or null when there is none.
 *
 * What an installed app updates from and what a person installs are the same
 * file on Windows (the MSI) and on Linux by default (the AppImage, which runs
 * anywhere); on macOS a person takes the disk image and the app updates from a
 * zip. `format` asks for another package the release has: `deb`, `rpm`, `tar.gz`, or `zip`.
 */
export function latestDownload(record: ReleaseRecord, platform: string, architecture?: string, format?: string): string | null {
  const prefix = PLATFORMS[platform]
  if (!prefix)
    return null
  const builds = record.targets.filter(target => target.target.startsWith(prefix))
  const wantedArch = architecture?.trim().toLowerCase() || DEFAULT_ARCH[platform]
  const build = (wantedArch ? builds.find(target => target.target === `${prefix}${wantedArch}`) : undefined) ?? builds[0]
  if (!build)
    return null
  const files = [...build.downloads, ...(build.update ? [build.update] : [])].filter(file => isSafeRedirectUrl(file.url))
  const matchesSuffix = (file: ReleaseFile, suffix: string): boolean => {
    const urlPath = file.url.split('?')[0]!.toLowerCase()
    const fileName = (file.name ?? '').toLowerCase()
    return urlPath.endsWith(suffix) || fileName.endsWith(suffix)
  }
  if (format) {
    if (!/^[a-z0-9]+(?:\.[a-z0-9]+)?$/i.test(format))
      return null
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

/**
 * `GET /api/download/{platform}`: the newest released build for macOS, Windows
 * or Linux, as a redirect to the file. `?format=deb`, `?format=rpm`,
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

    let url: string | null = null
    try {
      const disk = Storage.disk()
      const key = 'desktop-updates/stable/release.json'
      const stored = await disk.fileExists(key) ? await disk.readToString(key) : null
      if (stored)
        url = latestDownload(JSON.parse(stored) as ReleaseRecord, platform, arch, format)
    }
    catch {
      url = null
    }

    if (!url) {
      const fallback = await fetchLatestGitHubRelease()
      if (fallback)
        url = latestDownload(fallback, platform, arch, format)
    }

    if (!url || !isSafeRedirectUrl(url))
      return new Response(JSON.stringify({ error: 'There is no build for this platform yet.' }), { status: 404, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
    return new Response(null, { status: 302, headers: { 'location': url, 'cache-control': 'no-store' } })
  },
})
