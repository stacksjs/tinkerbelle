import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'

/**
 * The changelog, read from `content/changelog/*.md`: one file per release.
 * Each file opens with a small front matter block and the rest is Markdown.
 *
 * Entries sort newest first by `date`. A file without a title or a date is a
 * mistake in the file, so it throws here and the page fails loudly instead of
 * printing a blank entry.
 */

export interface ChangelogEntry {
  slug: string
  title: string
  /** ISO date, as written in the file. */
  date: string
  /** "November 11, 2026". */
  dateLabel: string
  /** A 0.x version once the entry describes a build; empty before that. */
  version: string
  /** A short state for an entry that is not a build, such as "In development". */
  status: string
  html: string
}

const directory = resolve(import.meta.dir, '../../content/changelog')

const ALLOWED_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'ul', 'ol', 'li', 'a', 'code', 'pre',
  'strong', 'b', 'em', 'i', 'del', 's',
  'blockquote', 'hr', 'br',
  'table', 'thead', 'tbody', 'tr', 'th', 'td',
])
const VOID_TAGS = new Set(['hr', 'br'])
const DROP_WITH_CONTENT_RE = /<(script|style|iframe|object|embed|svg|math|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi

function isSafeHref(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed)
    return false
  if (trimmed.startsWith('/') && !trimmed.startsWith('//'))
    return true
  if (trimmed.startsWith('#'))
    return true
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  }
  catch {
    return false
  }
}

function escapeAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

/**
 * Strict allowlist HTML sanitizer for rendered Markdown changelog bodies.
 * Strips all non-allowlisted tags and all attributes except safe `href` on `<a>`.
 */
export function sanitizeChangelogHtml(html: string): string {
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(DROP_WITH_CONTENT_RE, '')

  return stripped.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^>"']*?(?:"[^"]*"|'[^']*'|[^\s>"']*))*\s*\/?)>/g, (_full, closing: string, rawTag: string, rawAttrs: string) => {
    const tag = rawTag.toLowerCase()
    if (!ALLOWED_TAGS.has(tag))
      return ''
    if (closing)
      return VOID_TAGS.has(tag) ? '' : `</${tag}>`
    if (tag === 'a') {
      const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(rawAttrs)
      const href = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '').trim()
      if (!isSafeHref(href))
        return '<a>'
      const external = /^https?:\/\//i.test(href)
      return external
        ? `<a href="${escapeAttr(href)}" rel="noopener noreferrer">`
        : `<a href="${escapeAttr(href)}">`
    }
    return `<${tag}>`
  })
}

function parse(slug: string, source: string): ChangelogEntry {
  const normalized = source.replace(/\r\n?/g, '\n')
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  if (!match)
    throw new Error(`content/changelog/${slug}.md has no front matter block`)

  const meta: Record<string, string> = {}
  for (const row of match[1]!.split('\n')) {
    const colon = row.indexOf(':')
    if (colon === -1)
      continue
    meta[row.slice(0, colon).trim()] = row.slice(colon + 1).trim().replace(/^['"]|['"]$/g, '')
  }

  if (!meta.title || !meta.date)
    throw new Error(`content/changelog/${slug}.md needs a title and a date`)

  const day = new Date(`${meta.date}T00:00:00Z`)
  if (Number.isNaN(day.getTime()))
    throw new Error(`content/changelog/${slug}.md has an unreadable date: ${meta.date}`)

  return {
    slug,
    title: meta.title,
    date: meta.date,
    dateLabel: new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' }).format(day),
    version: meta.version ?? '',
    status: meta.status ?? '',
    html: sanitizeChangelogHtml(Bun.markdown.html(match[2]!)),
  }
}

let cachedEntries: ChangelogEntry[] | undefined

export function changelogEntries(): ChangelogEntry[] {
  const isProd = process.env.NODE_ENV === 'production' || process.env.APP_ENV === 'production'
  if (isProd && cachedEntries)
    return cachedEntries
  const entries = readdirSync(directory)
    .filter(file => file.endsWith('.md'))
    .map(file => parse(file.slice(0, -3), readFileSync(join(directory, file), 'utf8')))
    .sort((a, b) => b.date.localeCompare(a.date) || b.slug.localeCompare(a.slug))
  if (isProd)
    cachedEntries = entries
  return entries
}
