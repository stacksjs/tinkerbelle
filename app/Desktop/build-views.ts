/**
 * Optimized desktop view builder invoked by `buddy build:desktop` and
 * `bin/build-desktop-home.ts`.
 *
 * 1. Builds `resources/desktop` with `@stacksjs/stx` `buildStaticSite`.
 * 2. Drops the redundant `404.html` duplicate of `index.html` (~700 KB saved)
 *    and any unreferenced copied assets (e.g. 116 KB `assets/images/app-icon.png`).
 * 3. Deduplicates identical `<style>` blocks and minifies inline + external CSS
 *    without corrupting descendant pseudo-selectors (`[attr] :focus-visible`),
 *    quoted strings, `url(...)`, or `calc(...)`.
 * 4. Factors repeated identical `(function(__scopeId){...})("...")` component
 *    setup IIFEs (including bodies parameterized by scope ID) into one shared
 *    function per template and whitespace-minifies inline JS scripts cleanly.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import process from 'node:process'
import { buildStaticSite } from '@stacksjs/stx'

/**
 * Spec-safe CSS minifier:
 * - Preserves quoted strings (`"..."`, `'...'`) and `url(...)` verbatim.
 * - Strips `/* ... *\/` comments outside strings/`url()`.
 * - Collapses whitespace outside strings without ever stripping the descendant
 *   combinator before `:` / `::` (e.g. `[data-tinkerbelle-theme] :focus-visible`,
 *   `[data-tinkerbelle-theme] ::selection`) or breaking `calc(...)` spacing.
 */
export function minifyCss(css: string): string {
  const out: string[] = []
  const len = css.length
  let i = 0
  let pendingSpace = false

  const lastNonSpaceChar = (): string => {
    for (let j = out.length - 1; j >= 0; j--) {
      const part = out[j]!
      if (part.length > 0)
        return part[part.length - 1]!
    }
    return ''
  }

  const flushSpaceIfNeeded = (nextChar: string): void => {
    if (!pendingSpace)
      return
    pendingSpace = false
    const prev = lastNonSpaceChar()
    if (!prev)
      return
    // Never strip space before `:` (could be descendant pseudo-selector like `[attr] :focus-visible`).
    // Safe to strip whitespace around structural tokens `{`, `}`, `;`, `,`, `>`, `~`, and after `:` when not followed by `:`.
    if (prev === '{' || prev === '}' || prev === ';' || prev === ',' || prev === '>' || prev === '~' || prev === '(')
      return
    if (prev === ':' && nextChar !== ':')
      return
    if (nextChar === '{' || nextChar === '}' || nextChar === ';' || nextChar === ',' || nextChar === '>' || nextChar === '~' || nextChar === ')')
      return
    out.push(' ')
  }

  while (i < len) {
    const ch = css[i]!

    // Block comment
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      i = end < 0 ? len : end + 2
      continue
    }

    // Quoted string
    if (ch === '"' || ch === '\'') {
      flushSpaceIfNeeded(ch)
      const quote = ch
      let j = i + 1
      while (j < len) {
        if (css[j] === '\\' && j + 1 < len) {
          j += 2
          continue
        }
        if (css[j] === quote) {
          j++
          break
        }
        j++
      }
      out.push(css.slice(i, j))
      i = j
      continue
    }

    // Preserve url(...) verbatim so unquoted data URIs / paths with spaces or `//` are untouched
    if ((ch === 'u' || ch === 'U') && css.slice(i, i + 4).toLowerCase() === 'url(') {
      flushSpaceIfNeeded(ch)
      let j = i + 4
      while (j < len && /\s/.test(css[j]!))
        j++
      if (j < len && (css[j] === '"' || css[j] === '\'')) {
        const quote = css[j]!
        j++
        while (j < len) {
          if (css[j] === '\\' && j + 1 < len) {
            j += 2
            continue
          }
          if (css[j] === quote) {
            j++
            break
          }
          j++
        }
        while (j < len && css[j] !== ')')
          j++
      }
      else {
        while (j < len && css[j] !== ')')
          j++
      }
      if (j < len && css[j] === ')')
        j++
      out.push(css.slice(i, j))
      i = j
      continue
    }

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
      pendingSpace = true
      i++
      continue
    }

    // Drop redundant `;` right before `}`
    if (ch === '}' && lastNonSpaceChar() === ';') {
      const last = out[out.length - 1]!
      if (last.length === 1)
        out.pop()
      else
        out[out.length - 1] = last.slice(0, -1)
    }

    flushSpaceIfNeeded(ch)
    out.push(ch)
    i++
  }

  return out.join('').trim()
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

const SCOPED_IIFE_RE = /^\s*\(function\(__scopeId\)\s*\{([\s\S]+)\}\)\((['"])([A-Za-z0-9_$-]+)\2(?:\s*,\s*([\s\S]+?))?\);?\s*$/

const COMPONENT_FACTORY_CALL_RE = /^window\.__stxComponentFactories\[(["'][A-Za-z0-9_$-]+["'])\]\(([\s\S]*)\);?$/

const SCRIPT_TAG_RE = /<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script>/gi

function isExecutableJsScript(attrs: string): boolean {
  if (/\bsrc\s*=/i.test(attrs))
    return false
  const typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs)
  if (!typeMatch)
    return true
  const rawType = (typeMatch[1] ?? typeMatch[2] ?? typeMatch[3] ?? '').split(';')[0]!.trim().toLowerCase()
  return rawType === '' || rawType === 'text/javascript' || rawType === 'application/javascript' || rawType === 'module' || rawType === 'text/ecmascript' || rawType === 'application/ecmascript'
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Normalize an IIFE body by replacing quoted occurrences of its own scope ID
 * literal (`"stx_..."` / `'stx_...'`) with `__scopeId` so per-instance STX
 * component scripts that differ only in their scope ID factor cleanly.
 */
function parameterizeScopedBody(body: string, scopeId: string): string {
  if (!scopeId || scopeId.length < 3)
    return body
  const escaped = escapeRegExp(scopeId)
  return body
    .replace(new RegExp(`(['"])${escaped}\\1`, 'g'), '__scopeId')
    .replace(new RegExp(`\\[data-stx-id=\\\\"${escaped}\\\\"\\]`, 'g'), '[data-stx-id=\\"" + __scopeId + "\\"]')
    .replace(new RegExp(`\\[data-stx-id="${escaped}"\\]`, 'g'), '[data-stx-id="\' + __scopeId + \'"]')
}

/**
 * Factor repeated identical `(function(__scopeId){BODY})("SCOPE_ID")` setup
 * scripts (including bodies whose only difference is their embedded `SCOPE_ID`
 * string literal, e.g. `stx_settings_row` and `stx_settings_group` in
 * `settings.html`) into a single shared function on `window.__stxSharedSetup`.
 */
export function factorDuplicateScopedScripts(html: string): string {
  const occurrences = new Map<string, number>()
  const scriptRe = new RegExp(SCRIPT_TAG_RE.source, 'gi')
  let match: RegExpExecArray | null
  while ((match = scriptRe.exec(html)) !== null) {
    const attrs = match[1]!
    if (!isExecutableJsScript(attrs))
      continue
    const iife = SCOPED_IIFE_RE.exec(match[2]!)
    if (!iife)
      continue
    const body = parameterizeScopedBody(iife[1]!.trim(), iife[3]!)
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

  return html.replace(SCRIPT_TAG_RE, (full, attrs: string, code: string) => {
    if (!isExecutableJsScript(attrs))
      return full
    const iife = SCOPED_IIFE_RE.exec(code)
    if (!iife)
      return full
    const scopeId = iife[3]!
    const extraArgs = iife[4]?.trim()
    const body = parameterizeScopedBody(iife[1]!.trim(), scopeId)
    const key = sharedIdByBody.get(body)
    if (!key)
      return full
    const callArgs = extraArgs ? `${JSON.stringify(scopeId)},${extraArgs}` : JSON.stringify(scopeId)
    if (!defined.has(key)) {
      defined.add(key)
      return `<script${attrs}>(window.__stxSharedSetup=window.__stxSharedSetup||{})[${JSON.stringify(key)}]=function(__scopeId){${body}};window.__stxSharedSetup[${JSON.stringify(key)}](${callArgs});</script>`
    }
    return `<script${attrs}>window.__stxSharedSetup[${JSON.stringify(key)}](${callArgs});</script>`
  })
}

/**
 * Strip dead `<script data-stx-router ...>` tags (and matching `/_stx/router.*.js`
 * script tags) from desktop views that have no SPA router links, letting the
 * asset pruner drop the unused ~76 KB router bundle cleanly.
 */
export function stripUnusedDesktopRouter(html: string): string {
  if (/\bdata-stx-link\b|\bstx-navigate\b/.test(html))
    return html
  return html
    .replace(/<script\b[^>]*\bdata-stx-router\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<script\b[^>]*\bsrc=["']\/?_stx\/router\.[^"']+\.js["'][^>]*>\s*<\/script>/gi, '')
}

/**
 * Coalesce all `<script ...>window.__stxComponentFactories[...](...)</script>`
 * calls (excluding any script referencing `document.currentScript`) into a single
 * `<script>` tag right before `</body>`, dropping `settings.html` from 160+ tags
 * down to ~15 while preserving exact execution order.
 */
export function coalesceComponentFactoryCalls(html: string): string {
  const tokenRe = /<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script>/gi
  const matches: Array<{ start: number, end: number, call: string }> = []
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(html)) !== null) {
    const attrs = m[1]!
    if (!isExecutableJsScript(attrs))
      continue
    const trimmed = m[2]!.trim()
    if (!COMPONENT_FACTORY_CALL_RE.test(trimmed))
      continue
    if (trimmed.includes('currentScript'))
      continue
    matches.push({ start: m.index, end: m.index + m[0].length, call: trimmed.replace(/;$/, '') })
  }
  if (matches.length < 2)
    return html

  let stripped = ''
  let cursor = 0
  for (const item of matches) {
    stripped += html.slice(cursor, item.start)
    cursor = item.end
  }
  stripped += html.slice(cursor)

  const combined = `<script data-stx-scoped data-stx-run="always" client>${matches.map(item => `${item.call};`).join('')}</script>`
  const bodyClose = stripped.lastIndexOf('</body>')
  if (bodyClose !== -1)
    return `${stripped.slice(0, bodyClose)}${combined}${stripped.slice(bodyClose)}`
  return `${stripped}${combined}`
}

/**
 * Collapse inter-tag newline+indentation runs (including blank lines) outside
 * raw-text / preformatted elements (`<pre>`, `<textarea>`, `<script>`, `<style>`).
 * Inline spaces on the same line are preserved untouched.
 */
export function minifyHtmlWhitespace(html: string): string {
  const preservedRe = /<(pre|textarea|script|style)\b[^>]*>[\s\S]*?<\/\1>/gi
  let out = ''
  let last = 0
  let m: RegExpExecArray | null
  while ((m = preservedRe.exec(html)) !== null) {
    out += html.slice(last, m.index).replace(/>(?:[ \t]*\r?\n[ \t]*)+</g, '><')
    out += m[0]
    last = m.index + m[0].length
  }
  out += html.slice(last).replace(/>(?:[ \t]*\r?\n[ \t]*)+</g, '><')
  return out
}

const jsMinifier = typeof Bun !== 'undefined' && typeof Bun.Transpiler === 'function'
  ? new Bun.Transpiler({ loader: 'js', minifyWhitespace: true, deadCodeElimination: true })
  : null

/**
 * Validate and whitespace-minify every executable inline `<script>` tag.
 * Fails closed (throws) if `Bun.Transpiler` rejects any script so broken
 * template interpolations (such as `${ {{ ... }} }`) can never ship silently.
 */
export function minifyInlineScripts(html: string, sourceName = 'inline-script'): string {
  if (!jsMinifier)
    return html
  let scriptIndex = 0
  return html.replace(SCRIPT_TAG_RE, (full, attrs: string, code: string) => {
    if (!isExecutableJsScript(attrs))
      return full
    const trimmed = code.trim()
    if (!trimmed)
      return full
    scriptIndex++
    let minified: string
    try {
      minified = jsMinifier
        .transformSync(trimmed)
        .trim()
        .replace(/(<)\/(script\b)/gi, '$1\\/$2')
    }
    catch (error) {
      const preview = trimmed.slice(0, 160).replace(/\s+/g, ' ')
      throw new Error(`Invalid JavaScript in ${sourceName} <script #${scriptIndex}>: ${error instanceof Error ? error.message : String(error)}\n  snippet: ${preview}`)
    }
    if (trimmed.length >= 64 && minified.length > 0 && minified.length < code.length)
      return `<script${attrs}>${minified}</script>`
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
        let after = stripUnusedDesktopRouter(before)
        after = deduplicateHtmlStyles(after)
        after = factorDuplicateScopedScripts(after)
        after = coalesceComponentFactoryCalls(after)
        after = minifyInlineScripts(after, relative(outDir, file))
        after = minifyHtmlWhitespace(after)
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
        const before = readFileSync(file, 'utf8')
        let after = before
        if (jsMinifier && before.length >= 256) {
          try {
            const candidate = jsMinifier.transformSync(before).trim()
            if (candidate.length > 0 && candidate.length < before.length) {
              after = candidate
              writeFileSync(file, after)
              savedBytes += Buffer.byteLength(before, 'utf8') - Buffer.byteLength(after, 'utf8')
            }
          }
          catch {
            // Keep original JS file if transpiler rejects syntax.
          }
        }
        textCorpus.push(after)
      }
    }
  }
  if (existsSync(outDir))
    walk(outDir)

  // Drop copied assets under `assets/` or unreferenced `_stx/*.js` bundles (e.g. `_stx/router.*.js`)
  // that are never referenced by any built HTML/CSS/JS view.
  if (textCorpus.length > 0) {
    const htmlCorpus = allFiles
      .filter(f => f.endsWith('.html') && existsSync(f))
      .map(f => readFileSync(f, 'utf8'))
      .join('\n')
    const combined = textCorpus.join('\n')
    for (const file of allFiles) {
      const rel = relative(outDir, file).replace(/\\/g, '/')
      if (rel.startsWith('assets/')) {
        const encodedRel = rel.split('/').map(encodeURIComponent).join('/')
        if (!combined.includes(rel) && !combined.includes(encodedRel)) {
          savedBytes += statSync(file).size
          rmSync(file, { force: true })
          removedFiles.push(rel)
        }
      }
      else if (rel.startsWith('_stx/') && rel.endsWith('.js')) {
        if (!htmlCorpus.includes(rel)) {
          savedBytes += statSync(file).size
          rmSync(file, { force: true })
          removedFiles.push(rel)
        }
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
    pagesDir: join(root, 'resources/desktop'),
    outDir,
    publicDir: join(root, 'resources/desktop/public'),
    componentsDir: join(root, 'node_modules/@stacksjs/components/src/ui'),
    additionalComponentsDirs: [join(root, 'resources/desktop/components')],
    sitemap: false,
    robots: false,
  })

  const { removedFiles, savedBytes } = optimizeDesktopViews(outDir)
  console.log(`[desktop-views] optimized ${outDir} (saved ${(savedBytes / 1024).toFixed(1)} KB${removedFiles.length ? `, dropped ${removedFiles.join(', ')}` : ''})`)
}
