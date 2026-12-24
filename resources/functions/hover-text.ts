/**
 * A hover, cut to what fits beside a word.
 *
 * The language server answers a model method with the whole model spelled out:
 * hundreds of lines for `User.first`. The first lines say what the thing is,
 * so those are kept and the rest is counted, with every code fence left closed.
 */
export function trimHover(text: string, maxLines = 14): string {
  const limit = Math.max(1, Math.floor(maxLines))
  const lines = text.split(/\r?\n/)
  if (lines.length <= limit)
    return text
  const kept = lines.slice(0, limit)
  const hidden = lines.length - limit

  // Track exact fence char (` or ~) and length (3+) so nested or 4-backtick fences close accurately.
  let openFence: { char: string, len: number } | null = null
  for (const line of kept) {
    const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
    if (!match)
      continue
    const marker = match[1]!
    const rest = match[2]!.trim()
    if (!openFence) {
      openFence = { char: marker[0]!, len: marker.length }
    }
    else if (marker[0] === openFence.char && marker.length >= openFence.len && rest === '') {
      openFence = null
    }
  }

  return [
    ...kept,
    ...(openFence ? [openFence.char.repeat(openFence.len)] : []),
    '',
    `${hidden} more ${hidden === 1 ? 'line' : 'lines'}`,
  ].join('\n')
}
