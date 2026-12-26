#!/usr/bin/env bun
/**
 * Builds and packages slim cross-platform TinkerBelle desktop apps powered by
 * the single `home` binary (`home-lang/home`) and Craft (`craft-native/craft`).
 *
 * `home` holds the runtime and the compiler (~20 MB). With a zstd-compressed
 * bundle and slim `craft-webview` the macOS arm64 .app is ~22 MB, compared to
 * ~116 MB per platform for `bun build --compile`.
 *
 * Usage:
 *   bun bin/build-desktop-home.ts --target darwin-arm64 --package
 *   bun bin/build-desktop-home.ts --target linux-x64 --package
 *   bun bin/build-desktop-home.ts --target win32-x64 --package
 *   bun bin/build-desktop-home.ts --target darwin-arm64,linux-x64,win32-x64 --package
 */
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import process from 'node:process'
import { gzipSync } from 'node:zlib'
import {
  codesignArgs,
  collectViewFiles,
  fetchCraftRuntime,
  hostDesktopTarget,
  loadWebviewDesktop,
  makeIcns,
  parseDesktopTargets,
  plistValue,
  probeCraftFlags,
  renderWebviewInfoPlist,
  splitDesktopTarget,
  staticContentType,
  validateWebviewDesktop,
  webviewManifest,
  webviewPackageConfig,
  windowsRuntimeCompanions,
} from '@stacksjs/desktop-build'

export type HomeTarget = 'darwin-arm64' | 'linux-x64' | 'windows-x64'

export interface HomeAsset {
  /** Release archive holding the single `home` binary. */
  readonly filename: string
  /** Name of the binary inside the archive. */
  readonly binary: string
  readonly url: string
  /** SHA-256 of the archive. */
  readonly sha256: string
}

export const HOME_TAG = 'v0.1.0'
export const CRAFT_VERSION = '0.0.588'

const HOME_RELEASE = `https://github.com/home-lang/home/releases/download/${HOME_TAG}`

export const HOME_ASSETS: Record<HomeTarget, HomeAsset> = {
  'darwin-arm64': {
    filename: 'home-darwin-arm64.tar.gz',
    binary: 'home',
    url: `${HOME_RELEASE}/home-darwin-arm64.tar.gz`,
    sha256: '9adc6ac1915ff521f4493ddfb506cb5bffd99333d70cdd7eb823332eba0700a3',
  },
  'linux-x64': {
    filename: 'home-linux-x64.tar.gz',
    binary: 'home',
    url: `${HOME_RELEASE}/home-linux-x64.tar.gz`,
    sha256: '05c74dcb2ce0ba528827fa3659ca1f5530afa91fa2832f936aa185b7e6891ffd',
  },
  'windows-x64': {
    filename: 'home-windows-x64.zip',
    binary: 'home.exe',
    url: `${HOME_RELEASE}/home-windows-x64.zip`,
    sha256: 'fe5dcf58e32b3f0061155be29e7f82c4a3c0dfa0cf4e46912cb7be7819ba2233',
  },
}

const HOME_APP_TRAILER_MAGIC = Buffer.from('HOMEAPP1', 'ascii')
const HOME_APP_TRAILER_MAGIC_GZ = Buffer.from('HOMEAPP2', 'ascii')
const HOME_APP_TRAILER_MAGIC_ZSTD = Buffer.from('HOMEAPP3', 'ascii')
const HOME_APP_TRAILER_SIZE = 20

const HOME_APP_BUILTIN_FILTER = /^(?:node:|bun$|bun:|fs$|fs\/promises$|path$|path\/posix$|path\/win32$|os$|process$|crypto$|child_process$|events$|url$|util$|util\/types$|stream$|stream\/consumers$|stream\/promises$|zlib$|tty$|readline$|buffer$|http$|https$|http2$|net$|tls$|dns$|dns\/promises$|dgram$|cluster$|assert$|assert\/strict$|querystring$|string_decoder$|timers$|timers\/promises$|async_hooks$|module$|perf_hooks$|worker_threads$|diagnostics_channel$|v8$|vm$|inspector$|punycode$|constants$)/

const HOME_APP_PACKAGE_SHIMS: Record<string, string> = {
  'hash-wasm': [
    'const { createHash } = globalThis.__home_require("node:crypto");',
    'const digestHex = (alg) => async (data) => {',
    '  const input = typeof data === "string" ? data : Buffer.from(data instanceof Uint8Array ? data : new Uint8Array(data));',
    '  return createHash(alg).update(input).digest("hex");',
    '};',
    'const makeHasher = (alg) => async () => {',
    '  let h = createHash(alg);',
    '  return {',
    '    init() { h = createHash(alg); return this; },',
    '    update(data) { h.update(typeof data === "string" ? data : Buffer.from(data instanceof Uint8Array ? data : new Uint8Array(data))); return this; },',
    '    digest(outputType) { return outputType === "binary" ? new Uint8Array(h.digest()) : h.digest("hex"); },',
    '  };',
    '};',
    'module.exports = { md5: digestHex("md5"), sha1: digestHex("sha1"), sha256: digestHex("sha256"), sha512: digestHex("sha512"), createMD5: makeHasher("md5"), createSHA1: makeHasher("sha1"), createSHA256: makeHasher("sha256"), createSHA512: makeHasher("sha512") };',
  ].join('\n'),
  'bunfig': [
    'async function loadConfig(options) { return (options && options.defaultConfig) || {}; }',
    'module.exports = { loadConfig, config: loadConfig, default: { loadConfig, config: loadConfig } };',
  ].join('\n'),
}

const PRUNED_MODULE_SHIM = [
  'const proxy = new Proxy(function () { return {}; }, {',
  '  get(_t, prop) { if (prop === "__esModule") return true; if (prop === "default") return proxy; if (prop === "then") return undefined; return proxy; },',
  '  apply() { return {}; },',
  '  construct() { return {}; },',
  '});',
  'module.exports = proxy;',
  'module.exports.default = proxy;',
].join('\n')

/** Build/server-only packages never invoked by the packaged desktop agent at runtime. */
const PRUNE_PACKAGES: readonly string[] = [
  'bun-plugin-stx',
  '@stacksjs/stx',
  '@stacksjs/components',
  '@stacksjs/config',
  '@stacksjs/server',
  '@stacksjs/database',
  '@stacksjs/ts-cloud',
  '@stacksjs/ts-svg',
  'ts-images',
  'craft-native',
  'typescript',
  'pickier',
]

// Keep `@stacksjs/router/body` and `@stacksjs/router/json` (used by `@stacksjs/ai/mcp-server`) while pruning full HTTP router.
const PRUNE_ROUTER_RE = /^@stacksjs\/router(?!\/(?:body|json)$)(?:\/.*)?$/

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++)
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c >>> 0
  }
  return table
})()

export function crc32(data: Uint8Array): number {
  let c = 0xFFFFFFFF
  for (let i = 0; i < data.length; i++)
    c = CRC32_TABLE[(c ^ data[i]!) & 0xFF]! ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}

export function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

export function patchPeSubsystemGui(bytes: Buffer): boolean {
  if (bytes.length < 0x40 || bytes[0] !== 0x4D || bytes[1] !== 0x5A)
    return false
  const peOff = bytes.readUInt32LE(0x3C)
  if (peOff + 24 + 70 > bytes.length)
    return false
  if (bytes[peOff] !== 0x50 || bytes[peOff + 1] !== 0x45 || bytes[peOff + 2] !== 0 || bytes[peOff + 3] !== 0)
    return false
  const optOff = peOff + 24
  const magic = bytes.readUInt16LE(optOff)
  if (magic !== 0x10B && magic !== 0x20B)
    return false
  bytes.writeUInt16LE(2, optOff + 68)
  bytes.writeUInt32LE(0, optOff + 64)
  // Clear PE Certificate Table / Security Directory (DataDirectory[4]) so modifying the header
  // does not leave a stale Authenticode signature pointer.
  const secDirOff = optOff + (magic === 0x20B ? 144 : 128)
  if (secDirOff + 8 <= bytes.length) {
    bytes.writeUInt32LE(0, secDirOff)
    bytes.writeUInt32LE(0, secDirOff + 4)
  }
  return true
}

export function writeStandaloneHomeApp(
  runtimeBinaryPath: string,
  bundleJs: string | Uint8Array,
  outputPath: string,
  options: { windowsGui?: boolean, compress?: boolean | 'gzip' | 'zstd' } = {},
): { runtimeBytes: number, bundleRawBytes: number, payloadBytes: number, totalBytes: number } {
  let runtime = Buffer.from(readFileSync(runtimeBinaryPath))
  if (runtime.length >= HOME_APP_TRAILER_SIZE) {
    const tailMagic = runtime.subarray(runtime.length - 8)
    if (
      tailMagic.equals(HOME_APP_TRAILER_MAGIC)
      || tailMagic.equals(HOME_APP_TRAILER_MAGIC_GZ)
      || tailMagic.equals(HOME_APP_TRAILER_MAGIC_ZSTD)
      || tailMagic.toString('ascii') === 'ZIGJSAPP'
    ) {
      const prevLen = Number(runtime.readBigUInt64LE(runtime.length - HOME_APP_TRAILER_SIZE))
      if (prevLen >= 0 && prevLen + HOME_APP_TRAILER_SIZE <= runtime.length)
        runtime = runtime.subarray(0, runtime.length - HOME_APP_TRAILER_SIZE - prevLen)
    }
  }
  if (options.windowsGui)
    patchPeSubsystemGui(runtime)

  const rawPayload = typeof bundleJs === 'string' ? Buffer.from(bundleJs, 'utf8') : Buffer.from(bundleJs)
  const mode = options.compress === false ? 'none' : options.compress === 'zstd' ? 'zstd' : 'gzip'
  const payload = mode === 'zstd'
    ? Buffer.from(Bun.zstdCompressSync(rawPayload, { level: 19 }))
    : mode === 'gzip'
      ? Buffer.from(gzipSync(rawPayload, { level: 9 }))
      : rawPayload
  const magic = mode === 'zstd'
    ? HOME_APP_TRAILER_MAGIC_ZSTD
    : mode === 'gzip'
      ? HOME_APP_TRAILER_MAGIC_GZ
      : HOME_APP_TRAILER_MAGIC
  const trailer = Buffer.alloc(HOME_APP_TRAILER_SIZE)
  trailer.writeBigUInt64LE(BigInt(payload.length), 0)
  trailer.writeUInt32LE(crc32(payload), 8)
  magic.copy(trailer, 12)

  mkdirSync(dirname(outputPath), { recursive: true })
  const finalBuf = Buffer.concat([runtime, payload, trailer])
  writeFileSync(outputPath, finalBuf)
  if (process.platform !== 'win32' && !outputPath.endsWith('.exe'))
    chmodSync(outputPath, 0o755)

  return {
    runtimeBytes: runtime.length,
    bundleRawBytes: rawPayload.length,
    payloadBytes: payload.length,
    totalBytes: finalBuf.length,
  }
}

export function homeTargetFor(desktopTarget: string): HomeTarget {
  if (desktopTarget === 'darwin-arm64')
    return 'darwin-arm64'
  if (desktopTarget === 'linux-x64')
    return 'linux-x64'
  if (desktopTarget === 'win32-x64')
    return 'windows-x64'
  throw new Error(`The desktop app is not built for "${desktopTarget}". Supported: darwin-arm64, linux-x64, win32-x64.`)
}

/** Unpack the `home` binary from a verified release archive into `cacheDir`. */
function unpackHome(archive: string, asset: HomeAsset, cacheDir: string): string {
  const scratch = mkdtempSync(join(cacheDir, 'unpack-'))
  try {
    // Windows runs its own bsdtar by path: the GNU tar of Git Bash, first on PATH in CI, reads neither zip files nor drive-letter paths.
    const tar = process.platform === 'win32'
      ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar'
    const command = asset.filename.endsWith('.zip') && process.platform === 'linux'
      ? ['unzip', '-q', archive, '-d', scratch]
      : [tar, '-xf', archive, '-C', scratch]
    runCommand(command, `Unpacking ${asset.filename}`)
    const unpacked = join(scratch, asset.binary)
    if (!existsSync(unpacked))
      throw new Error(`${asset.filename} does not contain ${asset.binary}`)
    chmodSync(unpacked, 0o755)
    const binary = join(cacheDir, asset.filename.replace(/\.(?:tar\.gz|zip)$/, extname(asset.binary)))
    renameSync(unpacked, binary)
    return binary
  }
  finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * The `home` binary for a target: `HOME_RUNTIME_<TARGET>` or `HOME_RUNTIME` when
 * set, else the pinned release. The archive's SHA-256 is checked on every call and
 * the binary unpacked from it again, so a changed cache file never reaches a build.
 */
export async function resolveHomeRuntime(target: HomeTarget, root: string): Promise<string> {
  const asset = HOME_ASSETS[target]
  const envKey = `HOME_RUNTIME_${target.toUpperCase().replace(/-/g, '_')}`
  const override = [process.env[envKey], process.env.HOME_RUNTIME].find(v => Boolean(v?.trim()))
  if (override) {
    const resolved = resolve(override.trim())
    if (!existsSync(resolved))
      throw new Error(`Configured ${envKey}/HOME_RUNTIME does not exist: ${resolved}`)
    return resolved
  }

  const cacheDir = join(root, 'storage/framework/cache/home', HOME_TAG)
  const archive = join(cacheDir, asset.filename)
  if (existsSync(archive)) {
    if (sha256File(archive) === asset.sha256)
      return unpackHome(archive, asset, cacheDir)
    rmSync(archive, { force: true })
  }

  mkdirSync(cacheDir, { recursive: true })
  console.log(`[home] Fetching ${asset.url}`)
  const response = await fetch(asset.url, { redirect: 'follow' })
  if (!response.ok)
    throw new Error(`Could not download ${asset.url}: HTTP ${response.status}`)

  const bytes = Buffer.from(await response.arrayBuffer())
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== asset.sha256)
    throw new Error(`SHA-256 mismatch for ${asset.url}: expected ${asset.sha256}, got ${actual}`)

  const tmp = `${archive}.${process.pid}.tmp`
  writeFileSync(tmp, bytes)
  renameSync(tmp, archive)
  return unpackHome(archive, asset, cacheDir)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export async function bundleEntryForHomeApp(entrypoint: string, virtualOutfile: string): Promise<string> {
  const pkgShimFilter = new RegExp(`^(?:${Object.keys(HOME_APP_PACKAGE_SHIMS).map(escapeRegExp).join('|')})$`)
  const pruneFilter = new RegExp(`^(?:${PRUNE_PACKAGES.map(name => `${escapeRegExp(name)}(?:/.*)?`).join('|')})$`)

  const built = await Bun.build({
    entrypoints: [entrypoint],
    target: 'browser',
    format: 'esm',
    minify: true,
    define: {
      'import.meta.url': JSON.stringify(`file:///${virtualOutfile.replace(/\\/g, '/').replace(/^\/+/, '')}`),
      'import.meta.dir': JSON.stringify(dirname(virtualOutfile)),
      'import.meta.path': JSON.stringify(virtualOutfile),
      'import.meta.main': 'false',
    },
    plugins: [{
      name: 'tinkerbelle-home-app-bundler',
      setup(build) {
        build.onResolve({ filter: HOME_APP_BUILTIN_FILTER }, args => ({
          path: args.path,
          namespace: 'home-app-builtin',
        }))
        build.onLoad({ filter: /.*/, namespace: 'home-app-builtin' }, args => ({
          contents: `module.exports = (globalThis.__home_require || globalThis.__zigjs_require)(${JSON.stringify(args.path)});`,
          loader: 'js',
        }))
        build.onResolve({ filter: pkgShimFilter }, args => ({
          path: args.path,
          namespace: 'home-app-pkg-shim',
        }))
        build.onLoad({ filter: /.*/, namespace: 'home-app-pkg-shim' }, args => ({
          contents: HOME_APP_PACKAGE_SHIMS[args.path] ?? PRUNED_MODULE_SHIM,
          loader: 'js',
        }))
        build.onResolve({ filter: pruneFilter }, args => ({
          path: args.path,
          namespace: 'home-app-pruned',
        }))
        build.onResolve({ filter: PRUNE_ROUTER_RE }, args => ({
          path: args.path,
          namespace: 'home-app-pruned',
        }))
        build.onLoad({ filter: /.*/, namespace: 'home-app-pruned' }, () => ({
          contents: PRUNED_MODULE_SHIM,
          loader: 'js',
        }))
      },
    }],
  })

  if (!built.success || !built.outputs[0])
    throw new Error(`Bundling ${entrypoint} for home failed: ${built.logs.map(l => l.message).join('; ')}`)

  const rawCode = (await built.outputs[0].text())
    .replace(/^#![^\n]*\n/, '')
    .replace(/\bimport\s+([$\w]+)\s+from\s*["'](?:node:)?process["'];?/g, 'const $1=globalThis.process;')
    .replace(/\bimport\.meta\.require\b/g, '(globalThis.__home_require||globalThis.__zigjs_require)')
    .replace(/\bimport\.meta\.resolve\b/g, '(s=>s)')
  return `(async () => {\n${rawCode}\n})().catch(e => { console.error(e && e.stack ? e.stack : String(e)); process.exit(1); });\n`
}

function runCommand(command: string[], describe: string, cwd?: string, env?: Record<string, string | undefined>): string {
  const result = Bun.spawnSync(command, {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (result.exitCode !== 0) {
    const out = result.stderr.toString().trim() || result.stdout.toString().trim()
    throw new Error(`${describe} failed (exit ${result.exitCode}):\n${out}`)
  }
  return result.stdout.toString()
}

function renderNonJitMacosEntitlements(extra?: Record<string, unknown>): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${plistValue({ ...(extra ?? {}) })}
</plist>
`
}

async function resolveSlimCraftRuntime(target: string, root: string): Promise<string> {
  const envVar = `CRAFT_BIN_${target.replace('-', '_').toUpperCase()}`
  const explicit = process.env[envVar]
  if (explicit && existsSync(explicit))
    return resolve(explicit)

  const dir = join(root, 'storage/framework/desktop/runtimes', `${target}-${CRAFT_VERSION}`)
  // Prefer slim `craft-webview` on macOS (~2.0 MB vs 14.2 MB full `craft`).
  const preferredProfile = target.startsWith('darwin-') ? 'webview' : 'full'
  const fetched = await fetchCraftRuntime({
    target,
    version: CRAFT_VERSION,
    profile: preferredProfile,
    directory: dir,
    onFetch: url => console.log(`[craft] Fetching ${url}`),
  })
  return fetched.binary
}

function buildEmbeddedViewsModule(viewsDir: string, outFile: string): { fileCount: number, rawBytes: number, gzipBytes: number } {
  const files = collectViewFiles(viewsDir)
  let rawBytes = 0
  let gzipBytes = 0
  const entries: string[] = []
  const textExtRe = /\.(?:html|css|js|mjs|json|svg|txt|xml)$/i
  for (const [urlPath, filePath] of Object.entries(files)) {
    const raw = readFileSync(filePath)
    rawBytes += raw.length
    if (textExtRe.test(urlPath)) {
      // Store raw UTF-8 so outer zstd-19 compresses text in one pass (avoids gzip-inside-zstd inflation).
      const text = raw.toString('utf8')
      gzipBytes += raw.length
      entries.push(`  ${JSON.stringify(urlPath)}: { contentType: ${JSON.stringify(staticContentType(urlPath))}, text: ${JSON.stringify(text)} },`)
    }
    else {
      const gz = gzipSync(raw, { level: 9 })
      gzipBytes += gz.length
      entries.push(`  ${JSON.stringify(urlPath)}: { contentType: ${JSON.stringify(staticContentType(urlPath))}, gzipBase64: ${JSON.stringify(gz.toString('base64'))} },`)
    }
  }
  const source = [
    '// Generated by bin/build-desktop-home.ts. Do not edit.',
    `import type { EmbeddedGzipAsset } from ${JSON.stringify(resolve(import.meta.dir, '../app/Desktop/embedded-views.ts'))}`,
    '',
    'export const EMBEDDED_VIEWS: Record<string, EmbeddedGzipAsset> = {',
    ...entries,
    '}',
    '',
  ].join('\n')
  writeFileSync(outFile, source)
  return { fileCount: Object.keys(files).length, rawBytes, gzipBytes }
}

function packageMacosApp(options: {
  config: NonNullable<Awaited<ReturnType<typeof loadWebviewDesktop>>>
  root: string
  target: string
  runtimeBinary: string
  compressedBundle: Uint8Array
  craftRuntime: string
  outDir: string
  createInstallers: boolean
  smoke: boolean
}): string[] {
  if (process.platform !== 'darwin')
    throw new Error('macOS .app packaging requires macOS (codesign, ditto, hdiutil).')
  const { config, root, target, runtimeBinary, compressedBundle, craftRuntime, outDir, createInstallers, smoke } = options
  const appPath = join(outDir, `${config.appName}.app`)
  const macosDir = join(appPath, 'Contents', 'MacOS')
  const resourcesDir = join(appPath, 'Contents', 'Resources')
  rmSync(appPath, { recursive: true, force: true })
  mkdirSync(macosDir, { recursive: true })
  mkdirSync(resourcesDir, { recursive: true })

  // Keep the Mach-O binary completely unmodified so macOS strict codesign & notarization pass;
  // `home` decompresses `../Resources/launcher.bundle.js.zst`.
  const executable = join(macosDir, config.executable)
  const runtimeDest = join(macosDir, 'craft-runtime')
  copyFileSync(runtimeBinary, executable)
  copyFileSync(craftRuntime, runtimeDest)
  chmodSync(executable, 0o755)
  chmodSync(runtimeDest, 0o755)
  writeFileSync(join(resourcesDir, 'launcher.bundle.js.zst'), compressedBundle)

  let iconFile: string | undefined
  if (config.icon) {
    const icon = resolve(root, config.icon)
    if (!existsSync(icon))
      throw new Error(`webview.icon does not exist: ${icon}`)
    if (icon.endsWith('.icns'))
      copyFileSync(icon, join(resourcesDir, 'AppIcon.icns'))
    else
      makeIcns(icon, join(resourcesDir, 'AppIcon.icns'), outDir)
    iconFile = 'AppIcon'
  }

  const plist = renderWebviewInfoPlist(config, { iconFile })
  const documentTypesBlock = [
    '\t<key>CFBundleDocumentTypes</key>',
    '\t<array>',
    '\t\t<dict>',
    '\t\t\t<key>CFBundleTypeName</key>',
    '\t\t\t<string>Project Folder</string>',
    '\t\t\t<key>CFBundleTypeRole</key>',
    '\t\t\t<string>Viewer</string>',
    '\t\t\t<key>LSHandlerRank</key>',
    '\t\t\t<string>Alternate</string>',
    '\t\t\t<key>LSItemContentTypes</key>',
    '\t\t\t<array>',
    '\t\t\t\t<string>public.folder</string>',
    '\t\t\t</array>',
    '\t\t</dict>',
    '\t</array>',
  ].join('\n')
  const infoPlistXml = plist.xml.includes('<key>CFBundleDocumentTypes</key>')
    ? plist.xml
    : plist.xml.replace('</dict>\n</plist>', `${documentTypesBlock}\n</dict>\n</plist>`)
  writeFileSync(join(appPath, 'Contents', 'Info.plist'), infoPlistXml)

  const entitlementsPath = join(outDir, `${config.appName}.entitlements`)
  writeFileSync(entitlementsPath, renderNonJitMacosEntitlements(config.macos?.entitlements))

  const identity = process.env.DESKTOP_SIGNING_IDENTITY?.trim() || '-'
  const bundleId = config.macos?.bundleId ?? config.appId
  try {
    runCommand(codesignArgs({ identity, target: runtimeDest, identifier: `${bundleId}.runtime` }), 'Signing craft-runtime')
    runCommand(codesignArgs({ identity, target: appPath, entitlements: entitlementsPath }), `Signing ${config.appName}.app`)
  }
  finally {
    rmSync(entitlementsPath, { force: true })
  }

  if (smoke) {
    const smokeOut = runCommand([executable], `Smoke testing macOS ${config.appName}.app`, root, {
      TINKERBELLE_SMOKE_AGENT: '1',
    })
    console.log(`[desktop-home] smoke (${target}): ${smokeOut.trim()}`)
    if (!smokeOut.includes('TINKERBELLE_HOME_APP_SMOKE_OK'))
      throw new Error(`Smoke test for ${target} did not report success`)
  }

  const artifacts = [appPath]
  if (!createInstallers)
    return artifacts

  const packagesDir = join(outDir, 'packages')
  mkdirSync(packagesDir, { recursive: true })
  const baseName = `${config.appName.replace(/[^\w.-]+/g, '-')}-${config.version}-${target}`

  // Compressed ZIP (used for auto-updates & direct download)
  const zipPath = join(packagesDir, `${baseName}.zip`)
  rmSync(zipPath, { force: true })
  runCommand(['ditto', '-c', '-k', '--sequesterRsrc', '--keepParent', appPath, zipPath], 'Creating macOS ZIP')
  artifacts.push(zipPath)

  // LZMA-compressed DMG (ULFO, falling back to UDZO) with /Applications drag target
  const dmgPath = join(packagesDir, `${baseName}.dmg`)
  rmSync(dmgPath, { force: true })
  const dmgStage = mkdtempSync(join(tmpdir(), 'tinkerbelle-dmg-'))
  try {
    runCommand(['ditto', appPath, join(dmgStage, `${config.appName}.app`)], 'Staging .app for DMG')
    symlinkSync('/Applications', join(dmgStage, 'Applications'))
    try {
      runCommand(['hdiutil', 'create', '-volname', config.appName, '-srcfolder', dmgStage, '-ov', '-format', 'ULFO', dmgPath], 'Creating ULFO DMG')
    }
    catch {
      runCommand(['hdiutil', 'create', '-volname', config.appName, '-srcfolder', dmgStage, '-ov', '-format', 'UDZO', '-imagekey', 'zlib-level=9', dmgPath], 'Creating UDZO DMG')
    }
  }
  finally {
    rmSync(dmgStage, { recursive: true, force: true })
  }
  artifacts.push(dmgPath)
  return artifacts
}

function packageLinuxApp(options: {
  config: NonNullable<Awaited<ReturnType<typeof loadWebviewDesktop>>>
  root: string
  target: string
  arch: string
  agentBinary: string
  craftRuntime: string
  outDir: string
  createInstallers: boolean
}): string[] {
  const { config, root, target, arch, agentBinary, craftRuntime, outDir, createInstallers } = options
  const debArch = arch === 'arm64' ? 'arm64' : 'amd64'
  const rpmArch = arch === 'arm64' ? 'aarch64' : 'x86_64'
  const binPath = join(outDir, config.slug)
  const runtimePath = join(outDir, 'craft-runtime')
  copyFileSync(agentBinary, binPath)
  copyFileSync(craftRuntime, runtimePath)
  chmodSync(binPath, 0o755)
  chmodSync(runtimePath, 0o755)

  // Strip craft-runtime on Linux if strip is available (never strip the agent binary, which carries a HOMEAPP trailer at EOF).
  if (process.platform === 'linux' && Bun.which('strip')) {
    Bun.spawnSync(['strip', '--strip-unneeded', runtimePath], { stdout: 'ignore', stderr: 'ignore' })
  }

  const iconSrc = config.icon ? resolve(root, config.icon) : undefined
  if (iconSrc && existsSync(iconSrc))
    copyFileSync(iconSrc, join(outDir, basename(iconSrc)))

  const artifacts = [binPath, runtimePath]
  if (!createInstallers)
    return artifacts

  const packagesDir = join(outDir, 'packages')
  mkdirSync(packagesDir, { recursive: true })
  const baseName = `${config.appName.replace(/[^\w.-]+/g, '-')}-${config.version}-${target}`
  const slug = config.slug
  const categories = (config.linux?.categories ?? ['Development']).join(';')
  const mimeSchemes = (config.urlSchemes ?? []).map(s => `x-scheme-handler/${s};`).join('')
  const desktopEntry = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${config.appName}`,
    `Comment=${config.description ?? config.appName}`,
    `Exec=${slug} %U`,
    `Icon=${slug}`,
    `StartupWMClass=${config.appName}`,
    'Terminal=false',
    `Categories=${categories};`,
    ...(mimeSchemes ? [`MimeType=${mimeSchemes}`] : []),
    '',
  ].join('\n')

  // 1. Portable tar.gz (always built — works even without rpm/appimagetool)
  const tarStage = mkdtempSync(join(tmpdir(), 'tinkerbelle-linux-tar-'))
  const tarPath = join(packagesDir, `${baseName}.tar.gz`)
  try {
    const folder = join(tarStage, baseName)
    mkdirSync(folder, { recursive: true })
    copyFileSync(binPath, join(folder, slug))
    copyFileSync(runtimePath, join(folder, 'craft-runtime'))
    chmodSync(join(folder, slug), 0o755)
    chmodSync(join(folder, 'craft-runtime'), 0o755)
    runCommand(['tar', '-czf', tarPath, '-C', tarStage, baseName], 'Creating Linux tar.gz')
    artifacts.push(tarPath)
  }
  finally {
    rmSync(tarStage, { recursive: true, force: true })
  }

  if (process.platform !== 'linux')
    return artifacts

  // 2. AppImage (bundles both tinkerbelle and craft-runtime inside AppDir/usr/bin)
  if (Bun.which('appimagetool')) {
    const appImageStage = mkdtempSync(join(tmpdir(), 'tinkerbelle-appimage-'))
    const appDir = join(appImageStage, `${config.appName}.AppDir`)
    const appImagePath = join(packagesDir, `${baseName}.AppImage`)
    try {
      mkdirSync(join(appDir, 'usr', 'bin'), { recursive: true })
      copyFileSync(binPath, join(appDir, 'usr', 'bin', slug))
      copyFileSync(runtimePath, join(appDir, 'usr', 'bin', 'craft-runtime'))
      chmodSync(join(appDir, 'usr', 'bin', slug), 0o755)
      chmodSync(join(appDir, 'usr', 'bin', 'craft-runtime'), 0o755)
      writeFileSync(join(appDir, 'AppRun'), `#!/bin/sh\nHERE="$(dirname "$(readlink -f "$0")")"\nexport PATH="$HERE/usr/bin:$PATH"\nexec "$HERE/usr/bin/${slug}" "$@"\n`)
      chmodSync(join(appDir, 'AppRun'), 0o755)
      writeFileSync(join(appDir, `${slug}.desktop`), desktopEntry)
      if (iconSrc && existsSync(iconSrc))
        copyFileSync(iconSrc, join(appDir, `${slug}.png`))
      runCommand(['appimagetool', '--comp', 'zstd', appDir, appImagePath], 'Creating AppImage', undefined, {
        ARCH: rpmArch,
        APPIMAGE_EXTRACT_AND_RUN: '1',
      })
      chmodSync(appImagePath, 0o755)
      artifacts.push(appImagePath)
    }
    finally {
      rmSync(appImageStage, { recursive: true, force: true })
    }
  }

  // 3. Debian .deb (xz level 9, installs into /usr/lib/tinkerbelle + /usr/bin symlink)
  if (Bun.which('dpkg-deb')) {
    const debStage = mkdtempSync(join(tmpdir(), 'tinkerbelle-deb-'))
    const debPath = join(packagesDir, `${baseName}.deb`)
    try {
      mkdirSync(join(debStage, 'DEBIAN'), { recursive: true })
      mkdirSync(join(debStage, 'usr', 'lib', slug), { recursive: true })
      mkdirSync(join(debStage, 'usr', 'bin'), { recursive: true })
      mkdirSync(join(debStage, 'usr', 'share', 'applications'), { recursive: true })
      mkdirSync(join(debStage, 'usr', 'share', 'pixmaps'), { recursive: true })
      mkdirSync(join(debStage, 'usr', 'share', 'icons', 'hicolor', '512x512', 'apps'), { recursive: true })

      copyFileSync(binPath, join(debStage, 'usr', 'lib', slug, slug))
      copyFileSync(runtimePath, join(debStage, 'usr', 'lib', slug, 'craft-runtime'))
      chmodSync(join(debStage, 'usr', 'lib', slug, slug), 0o755)
      chmodSync(join(debStage, 'usr', 'lib', slug, 'craft-runtime'), 0o755)
      symlinkSync(`/usr/lib/${slug}/${slug}`, join(debStage, 'usr', 'bin', slug))
      writeFileSync(join(debStage, 'usr', 'share', 'applications', `${slug}.desktop`), desktopEntry)
      if (iconSrc && existsSync(iconSrc)) {
        copyFileSync(iconSrc, join(debStage, 'usr', 'share', 'pixmaps', `${slug}.png`))
        copyFileSync(iconSrc, join(debStage, 'usr', 'share', 'icons', 'hicolor', '512x512', 'apps', `${slug}.png`))
      }

      const installedKb = Math.ceil((statSync(binPath).size + statSync(runtimePath).size) / 1024)
      writeFileSync(join(debStage, 'DEBIAN', 'control'), [
        `Package: ${slug}`,
        `Version: ${config.version}`,
        'Section: devel',
        'Priority: optional',
        `Architecture: ${debArch}`,
        `Installed-Size: ${installedKb}`,
        'Depends: libgtk-3-0t64 | libgtk-3-0, libwebkit2gtk-4.1-0',
        'Recommends: libsecret-tools',
        'Maintainer: Stacks <hello@stacksjs.com>',
        `Homepage: ${config.homepage ?? 'https://tinkerbelle.app'}`,
        `Description: ${config.description ?? config.appName}`,
        '',
      ].join('\n'))
      const desktopDbHook = '#!/bin/sh\nset -e\nif command -v update-desktop-database >/dev/null 2>&1; then\n  update-desktop-database -q /usr/share/applications || true\nfi\nif command -v gtk-update-icon-cache >/dev/null 2>&1; then\n  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true\nfi\n'
      writeFileSync(join(debStage, 'DEBIAN', 'postinst'), desktopDbHook)
      writeFileSync(join(debStage, 'DEBIAN', 'postrm'), desktopDbHook)
      chmodSync(join(debStage, 'DEBIAN', 'postinst'), 0o755)
      chmodSync(join(debStage, 'DEBIAN', 'postrm'), 0o755)
      runCommand(['dpkg-deb', '-Zxz', '-z9', '--build', debStage, debPath], 'Creating Debian .deb')
      artifacts.push(debPath)
    }
    finally {
      rmSync(debStage, { recursive: true, force: true })
    }
  }

  // 4. RPM package (xz payload, installs into /usr/lib/tinkerbelle + /usr/bin symlink)
  if (Bun.which('rpmbuild')) {
    const rpmRoot = mkdtempSync(join(tmpdir(), 'tinkerbelle-rpm-'))
    const rpmPath = join(packagesDir, `${baseName}.rpm`)
    try {
      for (const sub of ['BUILD', 'RPMS', 'SOURCES', 'SPECS', 'SRPMS'])
        mkdirSync(join(rpmRoot, sub), { recursive: true })
      copyFileSync(binPath, join(rpmRoot, 'SOURCES', slug))
      copyFileSync(runtimePath, join(rpmRoot, 'SOURCES', 'craft-runtime'))
      writeFileSync(join(rpmRoot, 'SOURCES', `${slug}.desktop`), desktopEntry)
      const hasIcon = Boolean(iconSrc && existsSync(iconSrc))
      if (hasIcon && iconSrc)
        copyFileSync(iconSrc, join(rpmRoot, 'SOURCES', `${slug}.png`))

      const spec = [
        '%global debug_package %{nil}',
        '%global _build_id_links none',
        '%global __strip /bin/true',
        '%global __os_install_post %{nil}',
        '%define _binary_payload w9.xzdio',
        `Name: ${slug}`,
        `Version: ${config.version.replace(/-/, '~').replace(/-/g, '.')}`,
        'Release: 1',
        `Summary: ${(config.description ?? config.appName).replace(/%/g, '%%')}`,
        'License: MIT',
        'Requires: gtk3, webkit2gtk4.1',
        `Source0: ${slug}`,
        'Source1: craft-runtime',
        `Source2: ${slug}.desktop`,
        ...(hasIcon ? [`Source3: ${slug}.png`] : []),
        '',
        '%description',
        (config.description ?? config.appName).replace(/%/g, '%%'),
        '',
        '%install',
        `mkdir -p %{buildroot}/usr/lib/${slug} %{buildroot}/usr/bin %{buildroot}/usr/share/applications %{buildroot}/usr/share/pixmaps %{buildroot}/usr/share/icons/hicolor/512x512/apps`,
        `install -m 755 %{SOURCE0} %{buildroot}/usr/lib/${slug}/${slug}`,
        `install -m 755 %{SOURCE1} %{buildroot}/usr/lib/${slug}/craft-runtime`,
        `ln -s /usr/lib/${slug}/${slug} %{buildroot}/usr/bin/${slug}`,
        `install -m 644 %{SOURCE2} %{buildroot}/usr/share/applications/${slug}.desktop`,
        ...(hasIcon ? [`install -m 644 %{SOURCE3} %{buildroot}/usr/share/pixmaps/${slug}.png`, `install -m 644 %{SOURCE3} %{buildroot}/usr/share/icons/hicolor/512x512/apps/${slug}.png`] : []),
        '',
        '%post',
        'if command -v update-desktop-database >/dev/null 2>&1; then update-desktop-database -q /usr/share/applications || true; fi',
        'if command -v gtk-update-icon-cache >/dev/null 2>&1; then gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true; fi',
        '',
        '%postun',
        'if command -v update-desktop-database >/dev/null 2>&1; then update-desktop-database -q /usr/share/applications || true; fi',
        'if command -v gtk-update-icon-cache >/dev/null 2>&1; then gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true; fi',
        '',
        '%files',
        `/usr/lib/${slug}/${slug}`,
        `/usr/lib/${slug}/craft-runtime`,
        `/usr/bin/${slug}`,
        `/usr/share/applications/${slug}.desktop`,
        ...(hasIcon ? [`/usr/share/pixmaps/${slug}.png`, `/usr/share/icons/hicolor/512x512/apps/${slug}.png`] : []),
        '',
      ].join('\n')
      const specPath = join(rpmRoot, 'SPECS', `${slug}.spec`)
      writeFileSync(specPath, spec)
      runCommand(['rpmbuild', '--define', `_topdir ${rpmRoot}`, '-bb', specPath], 'Creating RPM')
      const archDir = join(rpmRoot, 'RPMS', rpmArch)
      const builtRpm = readdirSync(archDir).find(f => f.endsWith('.rpm'))
      if (!builtRpm)
        throw new Error('rpmbuild succeeded but emitted no .rpm file')
      copyFileSync(join(archDir, builtRpm), rpmPath)
      artifacts.push(rpmPath)
    }
    finally {
      rmSync(rpmRoot, { recursive: true, force: true })
    }
  }

  return artifacts
}

async function packageWindowsApp(options: {
  config: NonNullable<Awaited<ReturnType<typeof loadWebviewDesktop>>>
  root: string
  target: string
  agentBinary: string
  craftRuntime: string
  outDir: string
  createInstallers: boolean
}): Promise<string[]> {
  const { config, root, target, agentBinary, craftRuntime, outDir, createInstallers } = options
  const binary = join(outDir, `${config.executable}.exe`)
  const runtimeDest = join(outDir, 'craft-runtime.exe')
  copyFileSync(agentBinary, binary)
  copyFileSync(craftRuntime, runtimeDest)
  // Patch Craft runtime to WINDOWS_GUI subsystem so spawning the WebView2 host never flashes a console window on Windows.
  const runtimeBuf = Buffer.from(readFileSync(runtimeDest))
  if (patchPeSubsystemGui(runtimeBuf))
    writeFileSync(runtimeDest, runtimeBuf)

  const companions = [runtimeDest]
  for (const from of windowsRuntimeCompanions(craftRuntime, config.windows?.additionalFiles)) {
    const dest = join(outDir, basename(from))
    copyFileSync(from, dest)
    companions.push(dest)
  }

  const iconSrc = config.icon ? resolve(root, config.icon) : undefined
  if (iconSrc && existsSync(iconSrc))
    copyFileSync(iconSrc, join(outDir, basename(iconSrc)))

  const packagesDir = join(outDir, 'packages')
  const packageConfig = webviewPackageConfig(config, target, {
    binary,
    additionalFiles: companions,
    outDir: packagesDir,
    icon: iconSrc,
  })
  writeFileSync(
    join(outDir, 'craft-package.json'),
    `${JSON.stringify(
      packageConfig,
      (_key, value) => typeof value === 'string' && (value.startsWith(`${outDir}/`) || value.startsWith(`${outDir}${sep}`))
        ? `./${relative(outDir, value).replace(/\\/g, '/')}`
        : value === iconSrc && iconSrc
          ? `./${basename(iconSrc)}`
          : value,
      2,
    )}\n`,
  )

  const artifacts = [binary, ...companions]
  if (!createInstallers)
    return artifacts

  mkdirSync(packagesDir, { recursive: true })
  const baseName = `${config.appName.replace(/[^\w.-]+/g, '-')}-${config.version}-${target}`

  // Portable ZIP + native MSI on Windows
  const zipPath = join(packagesDir, `${baseName}.zip`)
  rmSync(zipPath, { force: true })
  const filesToZip = [basename(binary), ...companions.map(c => basename(c))]
  if (process.platform === 'win32') {
    const { packageApp } = await import('craft-native')
    const results = await packageApp(packageConfig as never)
    for (const res of results) {
      if (!res.success)
        throw new Error(`Windows packaging (${res.format}) failed: ${res.error}`)
      if (res.outputPath && existsSync(res.outputPath)) {
        const ext = res.outputPath.slice(res.outputPath.lastIndexOf('.')).toLowerCase()
        const normalized = join(packagesDir, `${baseName}${ext}`)
        if (resolve(res.outputPath) !== resolve(normalized)) {
          copyFileSync(res.outputPath, normalized)
          rmSync(res.outputPath, { force: true })
        }
        artifacts.push(normalized)
      }
    }
    for (const file of readdirSync(packagesDir)) {
      if (file.endsWith('.wixpdb'))
        rmSync(join(packagesDir, file), { force: true })
    }
    if (!existsSync(zipPath)) {
      runCommand(['tar', '-a', '-c', '-f', zipPath, ...filesToZip], 'Creating Windows portable ZIP', outDir)
      artifacts.push(zipPath)
    }
  }
  else {
    runCommand(['zip', '-9', '-q', zipPath, ...filesToZip], 'Creating Windows portable ZIP', outDir)
    artifacts.push(zipPath)
  }

  return artifacts
}

function parseCliArgs(argv: string[]): { targets: string[], doPackage: boolean, skipViews: boolean, smoke: boolean } {
  let targetArg = ''
  let doPackage = false
  let skipViews = false
  let smoke = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--target' && i + 1 < argv.length) {
      targetArg = argv[++i]!
    }
    else if (arg.startsWith('--target=')) {
      targetArg = arg.slice('--target='.length)
    }
    else if (arg === '--package') {
      doPackage = true
    }
    else if (arg === '--skip-views') {
      skipViews = true
    }
    else if (arg === '--smoke') {
      smoke = true
    }
  }
  return {
    targets: parseDesktopTargets(targetArg || undefined, hostDesktopTarget()),
    doPackage,
    skipViews,
    smoke,
  }
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '..')
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }
  const config = await loadWebviewDesktop(root, pkg.version)
  if (!config)
    throw new Error('config/desktop.ts has no webview section.')
  const problems = validateWebviewDesktop(config)
  if (problems.length)
    throw new Error(`config/desktop.ts cannot build:\n${problems.map(p => `  - ${p}`).join('\n')}`)

  const { targets, doPackage, skipViews, smoke } = parseCliArgs(process.argv.slice(2))
  const output = resolve(root, config.output)
  const work = join(output, '.build-home')
  const viewsDir = join(work, 'views')
  mkdirSync(work, { recursive: true })

  // 1. Build & optimize desktop views once for all targets (do not re-optimize when --skip-views reuses built views).
  if (!skipViews || !existsSync(join(viewsDir, 'index.html'))) {
    runCommand(['bun', join(root, 'app/Desktop/build-views.ts')], 'Building optimized desktop views', root, {
      DESKTOP_VIEWS_OUT: viewsDir,
    })
  }

  const embeddedViewsPath = join(work, 'views-embedded.ts')
  const viewStats = buildEmbeddedViewsModule(viewsDir, embeddedViewsPath)
  console.log(`[desktop-home] Embedded ${viewStats.fileCount} views (${(viewStats.rawBytes / 1024).toFixed(1)} KB raw -> ${(viewStats.gzipBytes / 1024).toFixed(1)} KB gzipped)`)

  const rev = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: root, stdout: 'pipe', stderr: 'ignore' })
  const sourceRevision = rev.exitCode === 0 ? rev.stdout.toString().trim() : undefined

  for (const target of targets) {
    const { platform, arch } = splitDesktopTarget(target)
    const homeTarget = homeTargetFor(target)
    const outDir = join(output, target)
    rmSync(outDir, { recursive: true, force: true })
    mkdirSync(outDir, { recursive: true })

    const [homeBin, craftRuntime] = await Promise.all([
      resolveHomeRuntime(homeTarget, root),
      resolveSlimCraftRuntime(target, root),
    ])

    // Only execute `probeCraftFlags` on the matching host architecture; cross-targets use pinned Craft flags.
    const probed = ['--single-instance', '--frame-autosave', '--titlebar-hidden', '--dark-mode', '--devtools', '--app-name', '--deep-link']
    const runtimeFlags = target === hostDesktopTarget()
      ? probeCraftFlags(craftRuntime, probed)
      : (platform === 'darwin'
          ? ['--single-instance', '--frame-autosave', '--titlebar-hidden', '--app-name', '--deep-link']
          : ['--single-instance', '--frame-autosave', '--app-name', '--deep-link'])

    const manifest = {
      ...webviewManifest(config, {
        runtime: 'beside',
        runtimeFlags,
        sourceRevision,
      }),
    }
    const configuredAutosave = (config.window as { frameAutosave?: string }).frameAutosave
    if (configuredAutosave)
      (manifest.window as { frameAutosave?: string }).frameAutosave = configuredAutosave

    const entryPath = join(work, `entry-${target}.ts`)
    writeFileSync(entryPath, [
      '// Generated by bin/build-desktop-home.ts. Do not edit.',
      'import process from \'node:process\'',
      `import agentModule from ${JSON.stringify(join(root, 'app/Desktop/Agent.ts'))}`,
      `import { runHomeWebviewApp } from ${JSON.stringify(join(root, 'app/Desktop/home-launcher.ts'))}`,
      `import { EMBEDDED_VIEWS } from ${JSON.stringify(embeddedViewsPath)}`,
      '',
      `process.exit(await runHomeWebviewApp({`,
      `  manifest: ${JSON.stringify(manifest, null, 2)},`,
      '  views: EMBEDDED_VIEWS,',
      '  module: agentModule,',
      '}))',
      '',
    ].join('\n'))

    const bundleJs = await bundleEntryForHomeApp(entryPath, `/tinkerbelle/agent-${target}.js`)

    let artifacts: string[] = []
    if (platform === 'darwin') {
      const compressedBundle = Buffer.from(Bun.zstdCompressSync(Buffer.from(bundleJs, 'utf8'), { level: 19 }))
      console.log(
        `[desktop-home] ${target}: runtime ${(statSync(homeBin).size / 1048576).toFixed(2)} MiB + `
        + `Resources/launcher.bundle.js.zst ${(Buffer.byteLength(bundleJs) / 1024).toFixed(0)} KB -> ${(compressedBundle.byteLength / 1024).toFixed(0)} KB zstd | `
        + `craft ${(statSync(craftRuntime).size / 1048576).toFixed(2)} MiB`,
      )
      artifacts = packageMacosApp({
        config,
        root,
        target,
        runtimeBinary: homeBin,
        compressedBundle,
        craftRuntime,
        outDir,
        createInstallers: doPackage,
        smoke: smoke && target === hostDesktopTarget(),
      })
    }
    else {
      const agentOut = join(work, platform === 'win32' ? `agent-${target}.exe` : `agent-${target}`)
      const sizes = writeStandaloneHomeApp(homeBin, bundleJs, agentOut, {
        windowsGui: platform === 'win32',
        compress: 'zstd',
      })
      console.log(
        `[desktop-home] ${target}: runtime ${(sizes.runtimeBytes / 1048576).toFixed(2)} MiB + `
        + `bundle ${(sizes.bundleRawBytes / 1024).toFixed(0)} KB -> ${(sizes.payloadBytes / 1024).toFixed(0)} KB zstd (HOMEAPP3) = `
        + `${(sizes.totalBytes / 1048576).toFixed(2)} MiB | craft ${(statSync(craftRuntime).size / 1048576).toFixed(2)} MiB`,
      )

      if (smoke && target === hostDesktopTarget()) {
        const smokeOut = runCommand([agentOut], `Smoke testing ${target} binary`, root, {
          TINKERBELLE_SMOKE_AGENT: '1',
        })
        console.log(`[desktop-home] smoke (${target}): ${smokeOut.trim()}`)
        if (!smokeOut.includes('TINKERBELLE_HOME_APP_SMOKE_OK'))
          throw new Error(`Smoke test for ${target} did not report success`)
      }

      if (platform === 'linux') {
        artifacts = packageLinuxApp({ config, root, target, arch, agentBinary: agentOut, craftRuntime, outDir, createInstallers: doPackage })
      }
      else if (platform === 'win32') {
        artifacts = await packageWindowsApp({ config, root, target, agentBinary: agentOut, craftRuntime, outDir, createInstallers: doPackage })
      }
    }

    for (const file of artifacts) {
      if (!existsSync(file))
        continue
      const st = statSync(file)
      const label = st.isDirectory() ? 'dir' : `${(st.size / 1048576).toFixed(2)} MiB`
      console.log(`  -> ${relative(root, file)} (${label})`)
    }
  }
}
