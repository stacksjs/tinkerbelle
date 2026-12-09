/**
 * Optimized desktop view builder invoked by `buddy build:desktop` and
 * `bin/build-desktop-home.ts`.
 *
 * 1. Builds `resources/desktop` with `@stacksjs/stx` `buildStaticSite`.
 * 2. Drops the redundant `404.html` duplicate of `index.html` (~700 KB saved).
 * 3. Deduplicates identical `<style>` blocks emitted across repeated UI
 *    components in `settings.html` and `index.html` (~1 MB saved).
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { buildStaticSite } from '@stacksjs/stx'

/**
 * Remove exact duplicate `<style>` tags within a single HTML document while
 * preserving first-occurrence cascade order. Repeated stx component instances
 * emit identical `:where(:root)` / component style sheets; deduplicating them
 * shrinks `settings.html` by >1 MB with zero visual change.
 */
export function deduplicateHtmlStyles(html: string): string {
  const seen = new Set<string>()
  return html.replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (full, attrs: string, css: string) => {
    const key = `${attrs.trim()}\0${css.trim()}`
    if (seen.has(key))
      return ''
    seen.add(key)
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

  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const file = join(dir, entry)
      const st = statSync(file)
      if (st.isDirectory()) {
        walk(file)
        continue
      }
      if (!entry.endsWith('.html'))
        continue
      const before = readFileSync(file, 'utf8')
      const after = deduplicateHtmlStyles(before)
      if (after.length < before.length) {
        writeFileSync(file, after)
        savedBytes += Buffer.byteLength(before, 'utf8') - Buffer.byteLength(after, 'utf8')
      }
    }
  }
  if (existsSync(outDir))
    walk(outDir)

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
