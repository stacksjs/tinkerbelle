/**
 * Fuzzy matching for the palette: every character of every query token must
 * appear in order, preferring word-start, camelCase boundaries, and contiguous
 * runs so "gu" ranks "getUser" above "debug_output" and "user count" matches
 * "User.count()" cleanly.
 */

function isBoundary(text: string, index: number): boolean {
  if (index <= 0)
    return true
  const prev = text[index - 1]!
  const curr = text[index]!
  if (/[^a-zA-Z0-9]/.test(prev))
    return true
  // camelCase transition: lowercase/digit followed by uppercase
  if (/[a-z0-9]/.test(prev) && /[A-Z]/.test(curr))
    return true
  return false
}

function scoreToken(token: string, rawText: string, lowerText: string): number {
  const nLen = token.length
  const hLen = lowerText.length
  if (nLen === 0)
    return 1
  if (nLen > hLen)
    return 0

  // Quick subsequence check + exact substring bonus
  const exactAt = lowerText.indexOf(token)
  let best = 0
  if (exactAt >= 0) {
    const boundary = isBoundary(rawText, exactAt) ? 8 : 0
    best = nLen * 4 + boundary + (exactAt === 0 ? 6 : 0)
  }

  // Greedy with boundary preference: for each char, prefer earliest boundary match before falling back.
  let score = 0
  let at = 0
  let run = 0
  for (let i = 0; i < nLen; i++) {
    const ch = token[i]!
    const first = lowerText.indexOf(ch, at)
    if (first === -1)
      return 0
    let chosen = first
    // If the immediate match is not consecutive and not a boundary, scan ahead for a boundary match
    // only if the remainder of the token still fits.
    if (chosen !== at && !isBoundary(rawText, chosen)) {
      let probe = lowerText.indexOf(ch, chosen + 1)
      while (probe !== -1 && hLen - probe >= nLen - i) {
        if (isBoundary(rawText, probe)) {
          chosen = probe
          break
        }
        probe = lowerText.indexOf(ch, probe + 1)
      }
    }
    run = chosen === at ? run + 1 : 1
    score += 1 + run * 2 + (isBoundary(rawText, chosen) ? 5 : 0)
    at = chosen + 1
  }
  return Math.max(best, score)
}

export function fuzzyScore(query: string, text: string): number {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed)
    return 1
  const lowerText = text.toLowerCase()
  const tokens = trimmed.split(/\s+/).filter(Boolean)
  let total = 0
  for (const token of tokens) {
    const s = scoreToken(token, text, lowerText)
    if (s === 0)
      return 0
    total += s
  }
  // A shorter text that matches is a closer match.
  return total + Math.max(0, 20 - lowerText.length / 8)
}

export function fuzzyFilter<T>(query: string, items: T[], text: (item: T) => string): T[] {
  if (!query.trim())
    return items
  return items
    .map(item => ({ item, score: fuzzyScore(query, text(item)) }))
    .filter(entry => entry.score > 0)
    .sort((left, right) => right.score - left.score)
    .map(entry => entry.item)
}
