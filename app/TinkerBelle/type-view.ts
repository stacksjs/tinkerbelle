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
  // Track template-literal interpolation brace depths so `${ foo({` resumes the template after `}`.
  const templateBraceDepths: number[] = []
  let inSingle = false
  let inDouble = false
  let inTemplate = false
  let inRegex = false
  let inRegexClass = false
  let inLineComment = false
  let inBlockComment = false
  let escaped = false
  let lastNonWs = ''
  let lastIdent = ''

  const regexCanFollow = (): boolean => {
    if (!lastNonWs)
      return true
    if ('([{=,:;!?&|+-*%^~<>'.includes(lastNonWs))
      return true
    return ['return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'instanceof', 'of', 'await', 'yield', 'new', 'else', 'do'].includes(lastIdent)
  }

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
    if (inRegex) {
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\') {
        escaped = true
        continue
      }
      if (ch === '\n') {
        inRegex = false
        inRegexClass = false
        continue
      }
      if (ch === '[') {
        inRegexClass = true
        continue
      }
      if (ch === ']') {
        inRegexClass = false
        continue
      }
      if (ch === '/' && !inRegexClass) {
        inRegex = false
        lastNonWs = '/'
        lastIdent = ''
      }
      continue
    }
    if (inSingle || inDouble) {
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\') {
        escaped = true
        continue
      }
      if (inSingle && ch === '\'') {
        inSingle = false
        lastNonWs = '\''
        lastIdent = ''
      }
      else if (inDouble && ch === '"') {
        inDouble = false
        lastNonWs = '"'
        lastIdent = ''
      }
      continue
    }
    if (inTemplate) {
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\') {
        escaped = true
        continue
      }
      if (ch === '$' && next === '{') {
        inTemplate = false
        stack.push('}')
        templateBraceDepths.push(stack.length)
        lastNonWs = '{'
        lastIdent = ''
        i++
        continue
      }
      if (ch === '`') {
        inTemplate = false
        lastNonWs = '`'
        lastIdent = ''
      }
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
    if (ch === '/' && regexCanFollow()) {
      inRegex = true
      inRegexClass = false
      continue
    }
    if (ch === '\'') { inSingle = true; continue }
    if (ch === '"') { inDouble = true; continue }
    if (ch === '`') { inTemplate = true; continue }
    if (ch === '{') {
      stack.push('}')
      lastNonWs = ch
      lastIdent = ''
      continue
    }
    if (ch === '(') {
      stack.push(')')
      lastNonWs = ch
      lastIdent = ''
      continue
    }
    if (ch === '[') {
      stack.push(']')
      lastNonWs = ch
      lastIdent = ''
      continue
    }
    if ((ch === '}' || ch === ')' || ch === ']') && stack.at(-1) === ch) {
      const depthBeforePop = stack.length
      stack.pop()
      lastNonWs = ch
      lastIdent = ''
      if (ch === '}' && templateBraceDepths.at(-1) === depthBeforePop) {
        templateBraceDepths.pop()
        inTemplate = true
      }
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1
      while (j < text.length && /[\w$]/.test(text[j]!)) j++
      lastIdent = text.slice(i, j)
      lastNonWs = text[j - 1]!
      i = j - 1
      continue
    }
    if (!/\s/.test(ch)) {
      lastNonWs = ch
      lastIdent = ''
    }
  }

  let closing = ''
  if (inBlockComment) closing += '*/'
  if (inSingle) closing += '\''
  if (inDouble) closing += '"'
  if (inRegex) closing += '/'
  if (inTemplate) closing += '`'
  while (stack.length > 0) {
    const depth = stack.length
    closing += stack.pop()!
    if (templateBraceDepths.at(-1) === depth) {
      templateBraceDepths.pop()
      closing += '`'
    }
  }
  return closing
}

const STATEMENT_BLOCK_START_RE = /^(?:const|let|var|function|class|if|for|while|do|switch|try|return|throw|break|continue|debugger|import|export|interface|type|enum)\b/

/**
 * Determine whether `normalized` is a single top-level object literal expression
 * (like `{ a: 1, b: 2 }`, `{ a, ...rest }`, or `{}`) rather than a statement block
 * (like `{ const x = { a: 1 }; }` or `{ foo: bar(); }`).
 */
function isTopLevelObjectLiteral(normalized: string, trimmedStart: number, trimmedEnd: number): boolean {
  if (trimmedStart < 0 || normalized[trimmedStart] !== '{' || trimmedEnd <= trimmedStart + 1 || normalized[trimmedEnd - 1] !== '}')
    return false
  if (closeOpenDelimiters(normalized) !== '')
    return false

  // Verify the opening `{` at trimmedStart matches the final `}` at trimmedEnd - 1 (not `{ a: 1 }; { b: 2 }`)
  // and inspect top-level tokens inside depth === 1.
  let depth = 0
  let inSingle = false
  let inDouble = false
  let inTemplate = false
  let inLineComment = false
  let inBlockComment = false
  let escaped = false
  let hasSemicolonAtDepth1 = false
  let hasCommaOrColonAtDepth1 = false
  let depth1FirstToken = ''

  for (let i = trimmedStart; i < trimmedEnd; i++) {
    const ch = normalized[i]!
    const next = normalized[i + 1]
    if (inLineComment) { if (ch === '\n') inLineComment = false; continue }
    if (inBlockComment) { if (ch === '*' && next === '/') { inBlockComment = false; i++ } continue }
    if (inSingle || inDouble || inTemplate) {
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (inSingle && ch === '\'') inSingle = false
      else if (inDouble && ch === '"') inDouble = false
      else if (inTemplate && ch === '`') inTemplate = false
      continue
    }
    if (ch === '/' && next === '/') { inLineComment = true; i++; continue }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue }
    if (ch === '\'') { inSingle = true; continue }
    if (ch === '"') { inDouble = true; continue }
    if (ch === '`') { inTemplate = true; continue }

    if (ch === '{' || ch === '(' || ch === '[') {
      depth++
      continue
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      depth--
      if (depth === 0 && i < trimmedEnd - 1)
        return false
      continue
    }
    if (depth === 1) {
      if (ch === ';')
        hasSemicolonAtDepth1 = true
      if (ch === ':' || ch === ',')
        hasCommaOrColonAtDepth1 = true
      if (!depth1FirstToken && !/\s/.test(ch)) {
        const rest = normalized.slice(i, trimmedEnd - 1)
        const word = /^[A-Za-z_$][\w$]*/.exec(rest)
        depth1FirstToken = word ? word[0]! : ch
      }
    }
  }
  if (depth !== 0 || hasSemicolonAtDepth1)
    return false
  if (!depth1FirstToken)
    return true // Empty `{}` object literal.
  // Reject block statements like `{ const x = 1 }`, `{ return 1 }`, etc.
  if (STATEMENT_BLOCK_START_RE.test(depth1FirstToken))
    return false
  // Allow `{ a: 1 }`, `{ ...x }`, `{ a, b }`, `{ [k]: v }`, `{ "a": 1 }`.
  return hasCommaOrColonAtDepth1 || depth1FirstToken === '.' || depth1FirstToken === '[' || depth1FirstToken === '\'' || depth1FirstToken === '"'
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
  const wrapsObjectLiteral = isTopLevelObjectLiteral(normalized, trimmedStart, trimmedEnd)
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
