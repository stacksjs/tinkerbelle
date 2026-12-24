import { originalOffset, SETTLE_TYPE_WRAP, settledOffset, settleTopLevel } from '@stacksjs/tinker'

/**
 * The buffer as the type checker should read it.
 *
 * A session waits for a promise at the top level of a snippet, so
 * `const order = Order.create(data)` followed by `order.total` runs. The
 * checker knows nothing of that: it would type `order` as a promise and
 * underline `.total`. So the checker is not shown the buffer as typed. It is
 * shown the same rewrite the session runs, in a form that only changes types:
 * each expression the session would wait for is wrapped in `__tinkerSettled()`,
 * declared as "a promise's value, or the value itself".
 *
 * The rewrite only inserts text and never moves a line, so a position maps
 * across by its column alone. `toView` takes a position the editor sent to
 * where it is in the checked text; `toSource` takes one the checker reported
 * back to where the user sees it.
 */

export interface TextPosition { line: number, column: number }

export interface TypeView {
  /** The text to hand the language server. */
  text: string
  toView: (position: TextPosition) => TextPosition
  toSource: (position: TextPosition) => TextPosition
}

/** Declared after the user's text, inside the `declare global` the session's names share. */
export const SETTLED_DECLARATION = '  function __tinkerSettled<T>(value: T | Promise<T>): T'

function lineStarts(text: string): number[] {
  const starts = [0]
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 10)
      starts.push(index + 1)
  }
  return starts
}

function offsetAt(starts: number[], text: string, position: TextPosition): number {
  const line = Math.min(Math.max(position.line, 0), starts.length - 1)
  let end = line + 1 < starts.length ? starts[line + 1]! - 1 : text.length
  if (end > starts[line]! && text.charCodeAt(end - 1) === 13)
    end -= 1
  return Math.min(starts[line]! + Math.max(position.column, 0), end)
}

function positionAt(starts: number[], offset: number): TextPosition {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (starts[middle]! <= offset)
      low = middle
    else
      high = middle - 1
  }
  return { line: low, column: offset - starts[low]! }
}

/** Insert `edits` into `text`. They are sorted, and each `at` is an offset in `text`. */
function apply(text: string, edits: ReadonlyArray<{ at: number, text: string }>): string {
  let out = ''
  let cursor = 0
  for (const edit of edits) {
    out += text.slice(cursor, edit.at) + edit.text
    cursor = edit.at
  }
  return out + text.slice(cursor)
}

function closeOpenDelimiters(text: string): string {
  const stack: string[] = []
  let inSingle = false
  let inDouble = false
  let inTemplate = false
  let inLineComment = false
  let inBlockComment = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    const next = text[i + 1]
    if (inLineComment) {
      if (ch === '\n') inLineComment = false
      continue
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i++
      }
      continue
    }
    if (inSingle || inDouble || inTemplate) {
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\') {
        escaped = true
        continue
      }
      if (inSingle && ch === '\'') inSingle = false
      else if (inDouble && ch === '"') inDouble = false
      else if (inTemplate && ch === '`') inTemplate = false
      continue
    }
    if (ch === '/' && next === '/') {
      inLineComment = true
      i++
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i++
      continue
    }
    if (ch === '\'') { inSingle = true; continue }
    if (ch === '"') { inDouble = true; continue }
    if (ch === '`') { inTemplate = true; continue }
    if (ch === '{') stack.push('}')
    else if (ch === '(') stack.push(')')
    else if (ch === '[') stack.push(']')
    else if ((ch === '}' || ch === ')' || ch === ']') && stack.at(-1) === ch) stack.pop()
  }
  return stack.reverse().join('')
}

/**
 * The view of `source`.
 *
 * `activeLine` is the line being typed, when there is one. A buffer is rarely
 * valid code at the moment a completion is asked for (`order.` ends in a
 * dot), and code that does not parse cannot be rewritten. The line being
 * typed is then set aside: the rest of the buffer is rewritten as if that
 * line were blank, and the line itself is left exactly as typed. That keeps
 * what matters for a completion, the types of the names declared above it.
 */
export function typeView(source: string, activeLine?: number): TypeView {
  const normalized = source.includes('\r') ? source.replace(/\r\n?/g, '\n') : source
  let { edits } = settleTopLevel(normalized, { wrap: SETTLE_TYPE_WRAP })
  const sourceStarts = lineStarts(normalized)
  if (!edits.length && activeLine !== undefined && activeLine >= 0 && activeLine < sourceStarts.length) {
    const from = sourceStarts[activeLine]!
    const to = activeLine + 1 < sourceStarts.length ? sourceStarts[activeLine + 1]! - 1 : normalized.length
    // Same length, so every offset outside the line means what it meant.
    const blanked = normalized.slice(0, from) + ' '.repeat(to - from) + normalized.slice(to)
    edits = settleTopLevel(blanked, { wrap: SETTLE_TYPE_WRAP }).edits
    if (!edits.length) {
      // Inside an unclosed block/callback (`if (u) {\n  u.`), close unmatched delimiters on a
      // virtual tail so declarations above the active line still settle cleanly.
      const tail = closeOpenDelimiters(blanked)
      if (tail) {
        edits = settleTopLevel(`${blanked}\n${tail}`, { wrap: SETTLE_TYPE_WRAP })
          .edits
          .filter(edit => edit.at <= normalized.length)
      }
    }
  }
  // A top-level object literal (`{ a: 1, b: 2 }`) is parsed by the REPL as an expression,
  // but appending `\nexport {}` in the virtual document turns leading `{` into a labeled block.
  // Wrap a balanced leading object literal in `(` + `)` with mapped offsets so TypeScript checks it as an object.
  const trimmedStart = normalized.search(/\S/)
  const trimmedEnd = normalized.trimEnd().length
  const wrapsObjectLiteral = trimmedStart >= 0
    && normalized[trimmedStart] === '{'
    && trimmedEnd > trimmedStart + 1
    && normalized[trimmedEnd - 1] === '}'
    && closeOpenDelimiters(normalized) === ''
    && /[{,]\s*(?:["'][^"']+["']|[\w$]+)\s*:/.test(normalized.slice(trimmedStart, trimmedEnd))
  if (wrapsObjectLiteral) {
    edits = [{ at: trimmedStart, text: '(' }, ...edits, { at: trimmedEnd, text: ')' }]
  }
  if (!edits.length) {
    const same = (position: TextPosition): TextPosition => position
    return { text: normalized, toView: same, toSource: same }
  }
  const code = apply(normalized, edits)
  const viewStarts = lineStarts(code)
  return {
    text: code,
    toView: position => positionAt(viewStarts, settledOffset(edits, offsetAt(sourceStarts, normalized, position))),
    toSource: position => positionAt(sourceStarts, originalOffset(edits, offsetAt(viewStarts, code, position))),
  }
}
