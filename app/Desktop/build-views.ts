/**
 * Optimized desktop view builder invoked by `buddy build:desktop` and
 * `bin/build-desktop-home.ts`.
 *
 * 1. Builds `resources/desktop` with `@stacksjs/stx` `buildStaticSite`.
 * 2. Drops the redundant `404.html` duplicate of `index.html` (~700 KB saved)
 *    and any unreferenced copied assets (e.g. 116 KB `assets/images/app-icon.png`).
 * 3. Deduplicates identical `<style>` blocks and minifies inline + external CSS.
 * 4. Factors repeated identical `(function(__scopeId){...})("...")` component
 *    setup IIFEs (e.g. 57x `stx_settings_row`, 20x `stx_settings_group`) into
 *    one shared function per body and strips JS comments/whitespace.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { buildStaticSite } from '@stacksjs/stx'

/** Safe CSS minifier: strips block comments and redundant whitespace while keeping `calc(...)` spacing intact. */
export function minifyCss(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{}:;,>~])\s*/g, '$1')
    .replace(/;}/g, '}')
    .trim()
}

/**
 * Remove exact duplicate `<style>` tags within a single HTML document while
 * preserving first-occurrence cascade order, and minify the surviving CSS.
 */
export function deduplicateHtmlStyles(html: string): string {
  const seen = new Set<string>()
  return html.replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (_full, attrs: string, css: string) => {
    const minCss = minifyCss(css)
    const key = `${attrs.trim()}\0${minCss}`
    if (seen.has(key))
      return ''
    seen.add(key)
    return `<style${attrs}>${minCss}</style>`
  })
}

const SCOPED_IIFE_RE = /^\s*\(function\(__scopeId\)\s*\{([\s\S]+)\}\)\((['"])([A-Za-z0-9_$-]+)\2\);?\s*$/

/**
 * Factor repeated identical `(function(__scopeId){BODY})("SCOPE_ID")` setup
 * scripts (emitted per component instance by STX static builds — e.g. 57x
 * `stx_settings_row` and 20x `stx_settings_group` in `settings.html`) into a
 * single shared function on `window.__stxSharedSetup` + 1-line calls.
 */
export function factorDuplicateScopedScripts(html: string): string {
  const occurrences = new Map<string, number>()
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
  let match: RegExpExecArray | null
  while ((match = scriptRe.exec(html)) !== null) {
    const attrs = match[1]!
    if (/\bsrc\s*=/.test(attrs))
      continue
    const iife = SCOPED_IIFE_RE.exec(match[2]!)
    if (!iife)
      continue
    const body = iife[1]!.trim()
    occurrences.set(body, (occurrences.get(body) ?? 0) + 1)
  }

  const sharedIdByBody = new Map<string, string>()
  const defined = new Set<string>()
  for (const [body, count] of occurrences) {
    if (count >= 2 && body.length >= 120) {
      const hash = createHash('sha256').update(body).digest('hex').slice(0, 10)
      sharedIdByBody.set(body, `_${hash}`)
    }
  }
  if (sharedIdByBody.size === 0)
    return html

  return html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (full, attrs: string, code: string) => {
    if (/\bsrc\s*=/.test(attrs))
      return full
    const iife = SCOPED_IIFE_RE.exec(code)
    if (!iife)
      return full
    const body = iife[1]!.trim()
    const key = sharedIdByBody.get(body)
    if (!key)
      return full
    const scopeId = iife[3]!
    if (!defined.has(key)) {
      defined.add(key)
      return `<script${attrs}>(window.__stxSharedSetup=window.__stxSharedSetup||{})[${JSON.stringify(key)}]=function(__scopeId){${body}};window.__stxSharedSetup[${JSON.stringify(key)}](${JSON.stringify(scopeId)});</script>`
    }
    return `<script${attrs}>window.__stxSharedSetup[${JSON.stringify(key)}](${JSON.stringify(scopeId)});</script>`
  })
}

const jsMinifier = typeof Bun !== 'undefined' && typeof Bun.Transpiler === 'function'
  ? new Bun.Transpiler({ loader: 'js', minifyWhitespace: true })
  : null

/** Whitespace-minify inline JS `<script>` tags without mangling identifiers needed by STX runtime. */
export function minifyInlineScripts(html: string): string {
  if (!jsMinifier)
    return html
  return html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (full, attrs: string, code: string) => {
    if (/\bsrc\s*=/.test(attrs) || /\btype\s*=\s*["']application\/(?:json|ld\+json)["']/i.test(attrs))
      return full
    const trimmed = code.trim()
    if (trimmed.length < 64)
      return full
    try {
      const minified = jsMinifier.transformSync(trimmed).trim()
      if (minified.length > 0 && minified.length < code.length && !minified.includes('</script'))
        return `<script${attrs}>${minified}</script>`
    }
    catch {
      // Preserve original script verbatim if transpiler rejects non-standard syntax.
    }
    return full
  })
}

/** Optimize a built desktop views directory in place. */
export function optimizeDesktopViews(outDir: string): { removedFiles: string[], savedBytes: number } {
  let savedBytes = 0
  const removedFiles: string[] = []

  // Desktop routes are served strictly by the agent; a duplicate 700 KB 404.html is never needed.
  const redundant404 = join(outDir, '404.html')
  if (existsSync(redundant404)) {
    savedBytes += statSync(redundant404).size
    rmSync(redundant404, { force: true })
    removedFiles.push('404.html')
  }

  const textCorpus: string[] = []
  const allFiles: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const file = join(dir, entry)
      const st = statSync(file)
      if (st.isDirectory()) {
        walk(file)
        continue
      }
      allFiles.push(file)
      if (entry.endsWith('.html')) {
        const before = readFileSync(file, 'utf8')
        let after = deduplicateHtmlStyles(before)
        after = factorDuplicateScopedScripts(after)
        after = minifyInlineScripts(after)
        if (after.length < before.length) {
          writeFileSync(file, after)
          savedBytes += Buffer.byteLength(before, 'utf8') - Buffer.byteLength(after, 'utf8')
        }
        textCorpus.push(after)
      }
      else if (entry.endsWith('.css')) {
        const before = readFileSync(file, 'utf8')
        const after = minifyCss(before)
        if (after.length < before.length) {
          writeFileSync(file, after)
          savedBytes += Buffer.byteLength(before, 'utf8') - Buffer.byteLength(after, 'utf8')
        }
        textCorpus.push(after)
      }
      else if (entry.endsWith('.js')) {
        textCorpus.push(readFileSync(file, 'utf8'))
      }
    }
  }
  if (existsSync(outDir))
    walk(outDir)

  // Drop copied assets under `assets/` that are never referenced by any HTML/CSS/JS view (e.g. 116 KB `app-icon.png`).
  if (textCorpus.length > 0) {
    const combined = textCorpus.join('\n')
    for (const file of allFiles) {
      const rel = relative(outDir, file).replace(/\\/g, '/')
      if (!rel.startsWith('assets/'))
        continue
      const name = basename(file)
      if (!combined.includes(rel) && !combined.includes(name)) {
        savedBytes += statSync(file).size
        rmSync(file, { force: true })
        removedFiles.push(rel)
      }
    }
  }

  return { removedFiles, savedBytes }
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '../..')
  const outDir = resolve(process.env.DESKTOP_VIEWS_OUT || join(root, 'storage/framework/desktop/webview/.build/views'))
  rmSync(outDir, { recursive: true, force: true })

  await buildStaticSite({
    name: 'TinkerBelle',
    url: 'http://127.0.0.1',
    pagesDir: 'resources/desktop',
    outDir,
    publicDir: 'resources/desktop/public',
    componentsDir: join(root, 'node_modules/@stacksjs/components/src/ui'),
    additionalComponentsDirs: [join(root, 'resources/desktop/components')],
    sitemap: false,
    robots: false,
  })

  const { removedFiles, savedBytes } = optimizeDesktopViews(outDir)
  console.log(`[desktop-views] optimized ${outDir} (saved ${(savedBytes / 1024).toFixed(1)} KB${removedFiles.length ? `, dropped ${removedFiles.join(', ')}` : ''})`)
}
