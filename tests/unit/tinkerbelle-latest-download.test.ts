import { describe, expect, test } from 'bun:test'
import { isSafeRedirectUrl, latestDownload, releaseRecordFromGitHub } from '../../app/Actions/Desktop/LatestDownloadAction'

const at = (file: string) => `https://tinkerbelle.app/files/${file}`
// The shape `buddy release:desktop` writes: what an app updates from, and what else a person can take.
const record = {
  version: '0.2.2',
  targets: [
    { target: 'darwin-x64', update: { url: at('x64.zip') }, downloads: [{ name: 'x64.dmg', url: at('x64.dmg') }] },
    { target: 'darwin-arm64', update: { url: at('arm64.zip') }, downloads: [{ name: 'arm64.dmg', url: at('arm64.dmg') }] },
    { target: 'linux-x64', update: { url: at('x64.AppImage') }, downloads: [{ name: 'x64.deb', url: at('x64.deb') }, { name: 'x64.rpm', url: at('x64.rpm') }, { name: 'x64.tar.gz', url: at('x64.tar.gz') }] },
    { target: 'win32-x64', update: { url: at('x64.msi') }, downloads: [{ name: 'x64.zip', url: at('x64.zip') }] },
  ],
}

describe('the newest build for a platform', () => {
  test('macOS prefers arm64 disk image by default and honours explicit arch/format', () => {
    expect(latestDownload(record, 'macos', 'arm64')).toBe(at('arm64.dmg'))
    expect(latestDownload(record, 'macos')).toBe(at('arm64.dmg'))
    expect(latestDownload(record, 'macos', 'x64')).toBe(at('x64.dmg'))
    expect(latestDownload(record, 'macos', 'arm64', 'zip')).toBe(at('arm64.zip'))
  })

  test('Windows is the installer the app also updates from, or zip when requested', () => {
    expect(latestDownload(record, 'windows')).toBe(at('x64.msi'))
    expect(latestDownload(record, 'windows', undefined, 'zip')).toBe(at('x64.zip'))
  })

  test('Linux is the AppImage unless a package is asked for (including dotted tar.gz)', () => {
    expect(latestDownload(record, 'linux')).toBe(at('x64.AppImage'))
    expect(latestDownload(record, 'linux', undefined, 'deb')).toBe(at('x64.deb'))
    expect(latestDownload(record, 'linux', undefined, 'rpm')).toBe(at('x64.rpm'))
    expect(latestDownload(record, 'linux', undefined, 'tar.gz')).toBe(at('x64.tar.gz'))
  })

  test('is nothing for a format the release has not got, or a platform that does not exist', () => {
    expect(latestDownload(record, 'linux', undefined, 'snap')).toBeNull()
    expect(latestDownload(record, 'linux', undefined, '../x')).toBeNull()
    expect(latestDownload({ version: '1', targets: [] }, 'windows')).toBeNull()
    expect(latestDownload(record, '../etc')).toBeNull()
  })

  test('releaseRecordFromGitHub converts GitHub release assets into a ReleaseRecord', () => {
    const gh = releaseRecordFromGitHub({
      tag_name: 'v0.2.8',
      assets: [
        { name: 'TinkerBelle-0.2.8-darwin-arm64.dmg', browser_download_url: 'https://github.com/stacksjs/tinkerbelle/releases/download/v0.2.8/TinkerBelle-0.2.8-darwin-arm64.dmg' },
        { name: 'TinkerBelle-0.2.8-darwin-arm64.zip', browser_download_url: 'https://github.com/stacksjs/tinkerbelle/releases/download/v0.2.8/TinkerBelle-0.2.8-darwin-arm64.zip' },
        { name: 'TinkerBelle-0.2.8-linux-x64.AppImage', browser_download_url: 'https://github.com/stacksjs/tinkerbelle/releases/download/v0.2.8/TinkerBelle-0.2.8-linux-x64.AppImage' },
        { name: 'TinkerBelle-0.2.8-linux-x64.tar.gz', browser_download_url: 'https://github.com/stacksjs/tinkerbelle/releases/download/v0.2.8/TinkerBelle-0.2.8-linux-x64.tar.gz' },
        { name: 'TinkerBelle-0.2.8-win32-x64.msi', browser_download_url: 'https://github.com/stacksjs/tinkerbelle/releases/download/v0.2.8/TinkerBelle-0.2.8-win32-x64.msi' },
      ],
    })
    expect(gh?.version).toBe('0.2.8')
    expect(latestDownload(gh!, 'macos')).toContain('darwin-arm64.dmg')
    expect(latestDownload(gh!, 'linux', undefined, 'tar.gz')).toContain('linux-x64.tar.gz')
    expect(latestDownload(gh!, 'windows')).toContain('win32-x64.msi')
    // Explicit arch must NOT silently redirect to a different architecture
    expect(latestDownload(gh!, 'macos', 'x64')).toBeNull()
    expect(isSafeRedirectUrl('https://github.com/stacksjs/tinkerbelle/releases/download/v0.2.8/a.dmg')).toBe(true)
    expect(isSafeRedirectUrl('https://evil.example/malware.dmg')).toBe(false)
    expect(isSafeRedirectUrl('/api/updates/files/stable/darwin-arm64/0.2.8/a.zip')).toBe(true)
    expect(isSafeRedirectUrl('/api/updates/files/../../etc/passwd')).toBe(false)
  })
})
