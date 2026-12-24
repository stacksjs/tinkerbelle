import type { Subprocess } from 'bun'
import type { TinkerCompletionItem } from './protocol'
import { existsSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ownEnvKeys, sessionEnvironment } from './environment'
import { killProcessTree } from './process'
import { SETTLED_DECLARATION, type TypeView, typeView } from './type-view'

/**
 * Language intelligence for the scratch buffer, powered by the Home language
 * server (`home lsp --stdio`) running against the project itself.
 *
 * The buffer is opened as a document that exists only in memory, at a path
 * inside the project's `app/` directory. That placement is the whole trick:
 * the project's own tsconfig then applies to it, so its generated
 * declarations make `User`, `config` and every other auto-imported global
 * resolve with their real types. Nothing is written to the project.
 */

export interface Position { line: number, column: number }

export interface LanguageServerSpec {
  binary: string
  args: string[]
  env?: Record<string, string>
}

export interface CompletionEntry {
  label: string
  kind: string
  detail?: string
  insert?: string
  sort?: string
}

export interface SignatureHelp {
  label: string
  parameters: { label: string, documentation?: string }[]
  /** The index of the parameter being typed. */
  active: number
  documentation?: string
}

export interface Diagnostic {
  from: Position
  to: Position
  message: string
  severity: 'error' | 'warning' | 'info'
}

/** Convert a 0-based `{ line, column }` editor position into a character offset inside `text` (handles both LF and CRLF). */
export function offsetAtPosition(text: string, at: Position): number {
  const lines = text.split('\n')
  const line = Math.max(0, Math.min(at.line, lines.length - 1))
  let offset = 0
  for (let index = 0; index < line; index++)
    offset += lines[index]!.length + 1
  const current = lines[line]!
  const visibleLen = current.endsWith('\r') ? current.length - 1 : current.length
  return offset + Math.max(0, Math.min(at.column, visibleLen))
}

const RUNTIME_COMPLETION_KINDS: Record<string, string> = {
  model: 'class',
  variable: 'variable',
  global: 'constant',
  method: 'method',
  property: 'property',
  keyword: 'keyword',
}

/**
 * Merge static LSP completions with live completions from the booted session.
 * Live session variables and models fill in names created in earlier REPL runs and work on
 * remote targets (SSH, Docker, Kubernetes) where no local language server is running.
 */
export function mergeCompletions(lspItems: CompletionEntry[], runtimeItems: TinkerCompletionItem[]): CompletionEntry[] {
  if (!runtimeItems.length)
    return lspItems
  const seen = new Set<string>()
  const merged: CompletionEntry[] = []

  // Keep live session variables and models ahead when they are not already offered by LSP,
  // while preserving LSP's rich typed entries whenever both know the same symbol.
  const lspByLabel = new Map<string, CompletionEntry>()
  for (const item of lspItems) {
    if (!lspByLabel.has(item.label))
      lspByLabel.set(item.label, item)
  }

  for (const item of runtimeItems) {
    if ((item.kind === 'variable' || item.kind === 'model') && !lspByLabel.has(item.label) && !seen.has(item.label)) {
      seen.add(item.label)
      merged.push({
        label: item.label,
        kind: RUNTIME_COMPLETION_KINDS[item.kind] ?? 'text',
        ...(item.detail ? { detail: item.detail } : {}),
        sort: item.kind === 'variable' ? `0_${item.label}` : `1_${item.label}`,
      })
    }
  }

  for (const item of lspItems) {
    if (seen.has(item.label))
      continue
    seen.add(item.label)
    merged.push(item)
  }

  for (const item of runtimeItems) {
    if (seen.has(item.label))
      continue
    seen.add(item.label)
    merged.push({
      label: item.label,
      kind: RUNTIME_COMPLETION_KINDS[item.kind] ?? 'text',
      ...(item.detail ? { detail: item.detail } : {}),
    })
  }

  return merged.slice(0, 400)
}

const COMPLETION_KINDS: Record<number, string> = {
  2: 'method', 3: 'function', 4: 'constructor', 5: 'field', 6: 'variable', 7: 'class', 8: 'interface',
  9: 'module', 10: 'property', 12: 'value', 13: 'enum', 14: 'keyword', 20: 'enum-member', 21: 'constant', 22: 'struct', 25: 'type-parameter',
}

const HOME_LSP_ARGS = ['lsp', '--stdio']

/**
 * Resolve the Home language server to spawn:
 * 1. Explicit `TINKERBELLE_LSP_BIN` / `HOME_LSP_BIN` override
 * 2. Packaged unified `home` self-spawn (`HOME_BE_TOOL=1`) or companion `home` beside `process.execPath`
 * 3. Trusted project or app `pantry/.bin/home` or `node_modules/.bin/home`
 * 4. `home` on `PATH`
 */
export function findLanguageServer(
  root: string,
  fallbackRoot: string,
  options: { allowProjectLsp?: boolean, env?: NodeJS.ProcessEnv, execPath?: string } = {},
): LanguageServerSpec | undefined {
  const env = options.env ?? process.env
  const execPath = options.execPath ?? process.execPath
  const binNames = process.platform === 'win32' ? ['home.exe', 'home.cmd', 'home'] : ['home']

  const override = (env.TINKERBELLE_LSP_BIN || env.HOME_LSP_BIN || '').trim()
  if (override && existsSync(override))
    return { binary: override, args: [...HOME_LSP_ARGS] }

  const execName = basename(execPath).toLowerCase()
  const isSlimHomeApp = typeof Bun !== 'undefined' && typeof Bun.revision === 'string' && Bun.revision.startsWith('home-app')
  if ((env.TINKERBELLE_HOME_SELF_LSP === '1' && !isSlimHomeApp) || execName === 'home' || execName === 'home.exe') {
    if (existsSync(execPath))
      return { binary: execPath, args: [...HOME_LSP_ARGS], env: { HOME_BE_TOOL: '1' } }
  }

  const execDir = dirname(execPath)
  const companionDirs = process.platform === 'darwin'
    ? [execDir, join(execDir, '..', 'Resources')]
    : [execDir]
  for (const dir of companionDirs) {
    for (const name of binNames) {
      const candidate = join(dir, name)
      if (candidate !== execPath && existsSync(candidate))
        return { binary: candidate, args: [...HOME_LSP_ARGS] }
    }
  }

  const bases = options.allowProjectLsp === false ? [fallbackRoot] : [root, fallbackRoot]
  for (const base of bases) {
    for (const modules of ['pantry', 'node_modules']) {
      for (const binName of binNames) {
        const candidate = join(base, modules, '.bin', binName)
        if (existsSync(candidate))
          return { binary: candidate, args: [...HOME_LSP_ARGS] }
      }
    }
  }

  if (typeof Bun !== 'undefined' && typeof Bun.which === 'function') {
    const onPath = Bun.which('home')
    if (onPath)
      return { binary: onPath, args: [...HOME_LSP_ARGS] }
  }
  return undefined
}

/**
 * The names a session adds to the global scope, declared for the checker. They
 * go after the user's text so no line of theirs moves.
 */
const SESSION_GLOBALS = [
  'declare global {',
  '  /** Show a value in the output without ending the run. */',
  '  function dump(...values: unknown[]): void',
  '  /** Show a value, then stop the run. */',
  '  function dd(...values: unknown[]): never',
  '  /** Render markup or a mail so the result is shown as a page. */',
  '  const preview: {',
  '    html: (markup: string, title?: string) => unknown',
  '    mail: (name: string, variables?: Record<string, unknown>) => Promise<unknown>',
  '  }',
  '  /** Cooperative abort signal for the current evaluation. */',
  '  const __tinkerAbortSignal: AbortSignal',
  '  /** True when the current evaluation is wrapped in a rolled-back DB transaction. */',
  '  const __tinkerSandbox: boolean',
  '  /** True when the current evaluation enforces read-only DB access. */',
  '  const __tinkerReadOnly: boolean',
  '  /** What the type view wraps an awaited top-level expression in (see type-view.ts). */',
  SETTLED_DECLARATION,
  '}',
  '',
].join('\n')

const MAX_LSP_MESSAGE_BYTES = 32 * 1024 * 1024

export class LanguageService {
  private proc: Subprocess<'pipe', 'pipe', 'ignore'>
  private nextId = 1
  private pending = new Map<number, { resolve: (value: unknown) => void, reject: (error: Error) => void, timer: ReturnType<typeof setTimeout> }>()
  private ready: Promise<void>
  private opQueue: Promise<unknown> = Promise.resolve()
  private version = 0
  private opened = false
  private text = ''
  private source = ''
  private activeLine: number | undefined
  private view: TypeView = typeView('')
  private closed = false
  private sessionDecls = ''
  readonly uri: string
  private readonly formatUri: string
  private readonly docFsPath: string

  get running(): boolean {
    return !this.closed
  }

  /**
   * Update synthesized declarations for live session variables (placed inside `declare global { ... }`).
   * Strips leading `declare ` (illegal inside `declare global`) and rejects unsafe/unbalanced lines.
   */
  setSessionDeclarations(declarations: string): void {
    const safeLines: string[] = []
    for (const rawLine of declarations.split(/\r?\n/)) {
      const trimmed = rawLine.trim().replace(/^declare\s+/, '')
      if (!trimmed)
        continue
      if (trimmed.includes('{') || trimmed.includes('}'))
        continue
      if (/^(?:var|let|const)\s+[A-Za-z_$][\w$]*\s*:\s*[\w$<>\[\].,|&\s?]+;?$/.test(trimmed))
        safeLines.push(`  ${trimmed}`)
    }
    this.sessionDecls = safeLines.join('\n')
  }

  private sameUri(candidate: string): boolean {
    if (candidate === this.uri)
      return true
    try {
      const a = resolve(fileURLToPath(candidate))
      return process.platform === 'win32' ? a.toLowerCase() === this.docFsPath.toLowerCase() : a === this.docFsPath
    }
    catch {
      return false
    }
  }

  constructor(readonly root: string, server: string | LanguageServerSpec, document = 'app/__tinkerbelle_scratch__.ts') {
    const spec: LanguageServerSpec = typeof server === 'string'
      ? { binary: server, args: [...HOME_LSP_ARGS] }
      : server
    const rootUri = pathToFileURL(root).href
    this.docFsPath = resolve(join(root, document))
    this.uri = pathToFileURL(this.docFsPath).href
    this.formatUri = pathToFileURL(resolve(join(root, document.replace(/\.ts$/, '.format.ts')))).href
    const baseEnv = sessionEnvironment(ownEnvKeys())
    // Ignore stderr so a verbose LSP server can never fill the 64 KB pipe buffer and deadlock.
    this.proc = Bun.spawn([spec.binary, ...spec.args], {
      cwd: root,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
      windowsHide: true,
      env: spec.env ? { ...baseEnv, ...spec.env } : baseEnv,
    })
    void this.read()
    void this.proc.exited.then(() => {
      this.closed = true
      for (const waiting of this.pending.values()) {
        clearTimeout(waiting.timer)
        waiting.reject(new Error('The language server stopped.'))
      }
      this.pending.clear()
    })
    this.ready = this.request('initialize', {
      processId: process.pid,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: 'project' }],
      capabilities: {
        textDocument: {
          completion: { completionItem: { snippetSupport: false, labelDetailsSupport: true } },
          hover: { contentFormat: ['plaintext', 'markdown'] },
          signatureHelp: { signatureInformation: { documentationFormat: ['plaintext', 'markdown'], parameterInformation: { labelOffsetSupport: true }, activeParameterSupport: true } },
          diagnostic: {},
          definition: { linkSupport: false },
          formatting: {},
          codeAction: {},
          inlayHint: {},
          documentSymbol: {},
          rename: { prepareSupport: true },
        },
      },
    }).then(() => this.notify('initialized', {}))
    // If `initialize` fails or times out, stop immediately so `running` turns false and callers can restart cleanly.
    this.ready.catch(() => {
      this.stop()
    })
  }

  /** Serialize document sync + request operations so concurrent calls cannot clobber `activeLine` or `didChange`. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(fn, fn)
    this.opQueue = run.then(() => undefined, () => undefined)
    return run
  }

  private async read(): Promise<void> {
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
    let readOffset = 0
    let skipBytes = 0

    const compact = (): void => {
      if (readOffset === 0)
        return
      if (readOffset >= buffer.length) {
        buffer = Buffer.alloc(0)
        readOffset = 0
      }
      else if (readOffset >= 65_536) {
        buffer = Buffer.from(buffer.subarray(readOffset))
        readOffset = 0
      }
    }

    try {
      for await (const chunk of this.proc.stdout) {
        let piece = Buffer.from(chunk)
        if (skipBytes > 0) {
          if (piece.length <= skipBytes) {
            skipBytes -= piece.length
            continue
          }
          piece = piece.subarray(skipBytes)
          skipBytes = 0
        }

        const remaining = buffer.length - readOffset
        if (remaining === 0) {
          buffer = piece
          readOffset = 0
        }
        else {
          buffer = Buffer.concat([buffer.subarray(readOffset), piece], remaining + piece.length)
          readOffset = 0
        }

        for (;;) {
          if (skipBytes > 0) {
            const avail = buffer.length - readOffset
            if (avail <= skipBytes) {
              skipBytes -= avail
              buffer = Buffer.alloc(0)
              readOffset = 0
              break
            }
            readOffset += skipBytes
            skipBytes = 0
          }

          if (buffer.length - readOffset < 4)
            break
          const header = buffer.indexOf('\r\n\r\n', readOffset)
          if (header < 0) {
            // Prevent unbounded header accumulation on garbage non-LSP stdout.
            if (buffer.length - readOffset > 65_536) {
              buffer = Buffer.alloc(0)
              readOffset = 0
            }
            break
          }
          const headerText = buffer.subarray(readOffset, header).toString()
          const length = Number(/Content-Length:\s*(\d+)/i.exec(headerText)?.[1] ?? Number.NaN)
          const bodyStart = header + 4
          if (Number.isNaN(length) || length < 0) {
            readOffset = bodyStart
            compact()
            continue
          }
          if (length > MAX_LSP_MESSAGE_BYTES) {
            // Discard header + exact payload byte count so framing stays synchronized.
            readOffset = bodyStart
            skipBytes = length
            continue
          }
          if (buffer.length - bodyStart < length)
            break
          const payload = buffer.subarray(bodyStart, bodyStart + length).toString()
          readOffset = bodyStart + length
          compact()
          let message: { id?: number, method?: string, params?: Record<string, unknown>, result?: unknown, error?: { message: string } }
          try {
            message = JSON.parse(payload) as { id?: number, method?: string, params?: Record<string, unknown>, result?: unknown, error?: { message: string } }
          }
          catch {
            continue
          }
          if (!message || typeof message !== 'object')
            continue
          if (message.id !== undefined && !message.method) {
            const waiting = this.pending.get(message.id)
            this.pending.delete(message.id)
            if (waiting)
              clearTimeout(waiting.timer)
            if (message.error)
              waiting?.reject(new Error(message.error.message))
            else
              waiting?.resolve(message.result)
          }
          else if (message.id !== undefined && message.method) {
            // Answer server-to-client requests so the LSP does not stall waiting on them.
            if (message.method === 'workspace/configuration') {
              const items = Array.isArray(message.params?.items) ? message.params.items : []
              this.send({ id: message.id, result: items.map(() => null) })
            }
            else {
              this.send({ id: message.id, result: null })
            }
          }
        }
      }
    }
    catch {
      // Pipe closed on stop/kill.
    }
  }

  private send(message: Record<string, unknown>): void {
    if (this.closed)
      return
    const body = JSON.stringify({ jsonrpc: '2.0', ...message })
    try {
      this.proc.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
      const flushed = this.proc.stdin.flush() as unknown
      if (flushed && typeof (flushed as Promise<unknown>).catch === 'function')
        void (flushed as Promise<unknown>).catch(() => {})
    }
    catch {
      this.closed = true
    }
  }

  private notify(method: string, params: unknown): void {
    this.send({ method, params })
  }

  private request(method: string, params: unknown, timeoutMs = 15_000, signal?: AbortSignal): Promise<unknown> {
    if (this.closed)
      return Promise.reject(new Error('The language server stopped.'))
    if (signal?.aborted)
      return Promise.reject(new Error('Language request cancelled.'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = (): void => {
        if (!this.pending.delete(id))
          return
        cleanup()
        try {
          this.notify('$/cancelRequest', { id })
        }
        catch {}
        reject(new Error('Language request cancelled.'))
      }
      const timer = setTimeout(() => {
        if (!this.pending.delete(id))
          return
        cleanup()
        try {
          this.notify('$/cancelRequest', { id })
        }
        catch {}
        reject(new Error(`The language server did not answer "${method}" within ${timeoutMs} ms.`))
      }, timeoutMs)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve: (value) => { cleanup(); resolve(value) },
        reject: (err) => { cleanup(); reject(err) },
        timer,
      })
      try {
        this.send({ id, method, params })
      }
      catch (err) {
        if (this.pending.delete(id)) {
          cleanup()
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      }
    })
  }

  /**
   * Make the server's copy of the buffer match. A snippet has no imports, so
   * it would be checked as a script, where top-level await is an error; the
   * trailing export makes it a module without moving any line.
   */
  private async sync(text: string, activeLine?: number): Promise<TypeView> {
    await this.ready
    // The checker reads the buffer as the session runs it: a promise at the
    // top level is waited for, so its value is what the next line sees.
    if (text !== this.source || activeLine !== this.activeLine || !this.opened) {
      this.source = text
      this.activeLine = activeLine
      this.view = typeView(text, activeLine)
    }
    const snapshot = this.view
    const extras = this.sessionDecls ? `\ndeclare global {\n${this.sessionDecls}\n}\n` : ''
    const content = `${snapshot.text}\nexport {}\n${SESSION_GLOBALS}${extras}`
    if (!this.opened) {
      this.opened = true
      this.text = content
      this.notify('textDocument/didOpen', { textDocument: { uri: this.uri, languageId: 'typescript', version: ++this.version, text: content } })
    }
    else if (content !== this.text) {
      this.text = content
      this.notify('textDocument/didChange', { textDocument: { uri: this.uri, version: ++this.version }, contentChanges: [{ text: content }] })
    }
    return snapshot
  }

  /** A position in the buffer, as the language server's copy has it. */
  private viewPosition(view: TypeView, at: Position): { line: number, character: number } {
    const moved = view.toView(at)
    return { line: moved.line, character: moved.column }
  }

  complete(text: string, at: Position, signal?: AbortSignal): Promise<CompletionEntry[]> {
    return this.enqueue(async () => {
      if (signal?.aborted) return []
      const view = await this.sync(text, at.line)
      const result = await this.request('textDocument/completion', { textDocument: { uri: this.uri }, position: this.viewPosition(view, at) }, 15_000, signal) as { items?: any[] } | any[] | null
      const items = Array.isArray(result) ? result : result?.items ?? []
      return items.slice(0, 400).map((item: any) => ({
        label: typeof item.label === 'string' ? item.label : String(item.label),
        kind: COMPLETION_KINDS[item.kind as number] ?? 'text',
        ...(item.detail ?? item.labelDetails?.description ? { detail: item.detail ?? item.labelDetails?.description } : {}),
        ...(item.documentation ? { documentation: typeof item.documentation === 'string' ? item.documentation : String(item.documentation?.value ?? '') } : {}),
        ...(item.insertText && item.insertText !== item.label ? { insert: item.insertText } : {}),
        ...(item.sortText ? { sort: item.sortText } : {}),
      }))
    })
  }

  hover(text: string, at: Position, signal?: AbortSignal): Promise<string | null> {
    return this.enqueue(async () => {
      if (signal?.aborted) return null
      const view = await this.sync(text, at.line)
      const result = await this.request('textDocument/hover', { textDocument: { uri: this.uri }, position: this.viewPosition(view, at) }, 15_000, signal) as { contents?: unknown } | null
      const contents = result?.contents
      if (!contents)
        return null
      if (typeof contents === 'string')
        return contents
      if (Array.isArray(contents))
        return contents.map(part => typeof part === 'string' ? part : (part as { value?: string }).value ?? '').join('\n')
      return (contents as { value?: string }).value ?? null
    })
  }

  /** The call the position is inside: its signature, its parameters and which one is being typed. */
  signature(text: string, at: Position, signal?: AbortSignal): Promise<SignatureHelp | null> {
    return this.enqueue(async () => {
      if (signal?.aborted) return null
      const view = await this.sync(text, at.line)
      const result = await this.request('textDocument/signatureHelp', { textDocument: { uri: this.uri }, position: this.viewPosition(view, at) }, 15_000, signal) as { signatures?: any[], activeSignature?: number, activeParameter?: number } | null
      const chosen = result?.signatures?.[result.activeSignature ?? 0]
      if (!chosen || typeof chosen.label !== 'string')
        return null
      const told = (value: unknown): string | undefined => typeof value === 'string' ? value : (value as { value?: string } | undefined)?.value
      const parameters = (chosen.parameters ?? []).map((parameter: { label: string | [number, number], documentation?: unknown }) => ({
        // A parameter is named by its text, or by where it sits in the signature's label.
        label: typeof parameter.label === 'string' ? parameter.label : chosen.label.slice(parameter.label[0], parameter.label[1]),
        ...(told(parameter.documentation) ? { documentation: told(parameter.documentation) } : {}),
      }))
      return {
        label: chosen.label,
        parameters,
        active: chosen.activeParameter ?? result?.activeParameter ?? 0,
        ...(told(chosen.documentation) ? { documentation: told(chosen.documentation) } : {}),
      }
    })
  }

  diagnostics(text: string, signal?: AbortSignal): Promise<Diagnostic[]> {
    return this.enqueue(async () => {
      if (signal?.aborted) return []
      const view = await this.sync(text)
      const result = await this.request('textDocument/diagnostic', { textDocument: { uri: this.uri } }, 15_000, signal) as { items?: any[] } | null
      const rawLines = view.text.split('\n')
      const lines = rawLines.length
      const lastLine = Math.max(0, lines - 1)
      const lastCol = rawLines[lastLine]?.length ?? 0
      const clampPos = (line: number, character: number): Position => {
        if (line >= lines)
          return view.toSource({ line: lastLine, column: lastCol })
        return view.toSource({ line: Math.max(0, line), column: Math.max(0, character) })
      }
      return (result?.items ?? [])
        // Diagnostics inside SESSION_GLOBALS (after the synthetic `export {}` line) are ours;
        // diagnostics on the `export {}` line itself (line === lines) are typically EOF syntax errors
        // like unclosed `(` or `{`, so clamp them to the end of the user's last line instead of dropping them.
        .filter((item: any) => item?.range?.start && item.range.start.line <= lines)
        // Suppress unused locals/imports (6133, 6192, 6196) and unreachable code after `dd()` (7027).
        .filter((item: any) => item.code !== 6133 && item.code !== 6192 && item.code !== 6196 && item.code !== 7027)
        // Strip synthetic `export {}` leakage from EOF error messages.
        .map((item: any) => ({
          from: clampPos(item.range.start.line, item.range.start.character),
          to: clampPos(item.range.end.line, item.range.end.character),
          message: String(item.message).replace(/\bUnexpected token ['"`]?export['"`]?/i, 'Unexpected end of input'),
          severity: item.severity === 1 ? 'error' : item.severity === 2 ? 'warning' : 'info',
        }))
    })
  }

  /** Format the scratch buffer using Home LSP `textDocument/formatting` on a clean virtual URI without `typeView`/`SESSION_GLOBALS`. */
  formatting(text: string, options: { tabSize?: number, insertSpaces?: boolean } = {}, signal?: AbortSignal): Promise<Array<{ range: { start: Position, end: Position }, newText: string }>> {
    return this.enqueue(async () => {
      if (signal?.aborted) return []
      await this.ready
      const normalized = text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text
      const rawLines = normalized.split('\n')
      const lineCount = rawLines.length
      const clampRaw = (line: number, character: number): Position => {
        const clampedLine = Math.max(0, Math.min(line, Math.max(0, lineCount - 1)))
        const maxCol = rawLines[clampedLine]?.length ?? 0
        return { line: clampedLine, column: line >= lineCount ? maxCol : Math.max(0, Math.min(character, maxCol)) }
      }
      this.notify('textDocument/didOpen', { textDocument: { uri: this.formatUri, languageId: 'typescript', version: ++this.version, text: normalized } })
      try {
        const edits = await this.request('textDocument/formatting', {
          textDocument: { uri: this.formatUri },
          options: { tabSize: options.tabSize ?? 2, insertSpaces: options.insertSpaces !== false },
        }, 10_000, signal) as Array<{ range?: { start?: { line: number, character: number }, end?: { line: number, character: number } }, newText?: string }> | null
        if (!Array.isArray(edits))
          return []
        return edits
          .filter(e => e?.range?.start && e?.range?.end && e.range.start.line < lineCount && typeof e.newText === 'string')
          .map(e => ({
            range: {
              start: clampRaw(e.range!.start!.line, e.range!.start!.character),
              end: clampRaw(e.range!.end!.line, e.range!.end!.character),
            },
            newText: e.newText!,
          }))
      }
      finally {
        this.notify('textDocument/didClose', { textDocument: { uri: this.formatUri } })
      }
    })
  }

  /** Jump to symbol definition (`textDocument/definition`). */
  definition(text: string, at: Position, signal?: AbortSignal): Promise<Array<{ uri: string, range: { start: Position, end: Position } }>> {
    return this.enqueue(async () => {
      if (signal?.aborted) return []
      const view = await this.sync(text, at.line)
      const res = await this.request('textDocument/definition', { textDocument: { uri: this.uri }, position: this.viewPosition(view, at) }, 10_000, signal) as any
      const list = Array.isArray(res) ? res : (res ? [res] : [])
      return list
        .filter((item: any) => typeof item?.uri === 'string' && item?.range?.start && item?.range?.end)
        .map((item: any) => {
          const isSelf = this.sameUri(item.uri)
          return {
            uri: item.uri,
            range: {
              start: isSelf ? view.toSource({ line: item.range.start.line, column: item.range.start.character }) : { line: item.range.start.line, column: item.range.start.character },
              end: isSelf ? view.toSource({ line: item.range.end.line, column: item.range.end.character }) : { line: item.range.end.line, column: item.range.end.character },
            },
          }
        })
    })
  }

  /** Fetch quick fixes / code actions (`textDocument/codeAction`), remapping self-document edits to source coordinates. */
  codeActions(
    text: string,
    from: Position,
    to: Position,
    signal?: AbortSignal,
    diagnostics: Diagnostic[] = [],
  ): Promise<Array<{ title: string, kind?: string, edits: Array<{ start: Position, end: Position, newText: string }>, edit?: unknown }>> {
    return this.enqueue(async () => {
      if (signal?.aborted) return []
      const view = await this.sync(text, from.line)
      const rawLines = view.text.split('\n')
      const lineCount = rawLines.length
      const clampEditPos = (line: number, character: number): Position => {
        if (line >= lineCount)
          return view.toSource({ line: Math.max(0, lineCount - 1), column: rawLines[Math.max(0, lineCount - 1)]?.length ?? 0 })
        return view.toSource({ line: Math.max(0, line), column: Math.max(0, character) })
      }
      const lspDiags = diagnostics
        .filter(d => d.to.line >= from.line && d.from.line <= to.line)
        .map(d => ({
          range: { start: this.viewPosition(view, d.from), end: this.viewPosition(view, d.to) },
          severity: d.severity === 'error' ? 1 : d.severity === 'warning' ? 2 : 3,
          message: d.message,
        }))
      const res = await this.request('textDocument/codeAction', {
        textDocument: { uri: this.uri },
        range: { start: this.viewPosition(view, from), end: this.viewPosition(view, to) },
        context: { diagnostics: lspDiags },
      }, 10_000, signal) as any[] | null
      if (!Array.isArray(res))
        return []
      return res
        .filter(item => item && typeof item.title === 'string')
        .map((item) => {
          const mappedEdits: Array<{ start: Position, end: Position, newText: string }> = []
          const rawChanges = item.edit?.changes
          if (rawChanges && typeof rawChanges === 'object') {
            for (const [uri, list] of Object.entries(rawChanges as Record<string, any[]>)) {
              if (!this.sameUri(uri) || !Array.isArray(list))
                continue
              for (const e of list) {
                if (!e?.range?.start || !e?.range?.end || typeof e.newText !== 'string' || e.range.start.line >= lineCount)
                  continue
                mappedEdits.push({
                  start: clampEditPos(e.range.start.line, e.range.start.character),
                  end: clampEditPos(e.range.end.line, e.range.end.character),
                  newText: e.newText,
                })
              }
            }
          }
          const docChanges = item.edit?.documentChanges
          if (Array.isArray(docChanges)) {
            for (const dc of docChanges) {
              if (!dc?.textDocument?.uri || !this.sameUri(dc.textDocument.uri) || !Array.isArray(dc.edits))
                continue
              for (const e of dc.edits) {
                if (!e?.range?.start || !e?.range?.end || typeof e.newText !== 'string' || e.range.start.line >= lineCount)
                  continue
                mappedEdits.push({
                  start: clampEditPos(e.range.start.line, e.range.start.character),
                  end: clampEditPos(e.range.end.line, e.range.end.character),
                  newText: e.newText,
                })
              }
            }
          }
          return {
            title: item.title,
            ...(item.kind ? { kind: item.kind } : {}),
            edits: mappedEdits,
            ...(item.edit ? { edit: item.edit } : {}),
          }
        })
    })
  }

  /** Fetch inlay hints (`textDocument/inlayHint`), omitting synthetic `__tinkerSettled` wrapper hints. */
  inlayHints(text: string, signal?: AbortSignal): Promise<Array<{ position: Position, label: string, kind?: number }>> {
    return this.enqueue(async () => {
      if (signal?.aborted) return []
      const view = await this.sync(text)
      const lines = view.text.split('\n')
      const res = await this.request('textDocument/inlayHint', {
        textDocument: { uri: this.uri },
        range: { start: { line: 0, character: 0 }, end: { line: Math.max(0, lines.length - 1), character: lines.at(-1)?.length ?? 0 } },
      }, 10_000, signal) as any[] | null
      if (!Array.isArray(res))
        return []
      return res
        .filter(item => item?.position && item.position.line < lines.length)
        .map(item => ({
          position: view.toSource({ line: item.position.line, column: item.position.character }),
          label: typeof item.label === 'string' ? item.label : Array.isArray(item.label) ? item.label.map((p: any) => p?.value ?? '').join('') : String(item.label ?? ''),
          ...(typeof item.kind === 'number' ? { kind: item.kind } : {}),
        }))
        .filter(item => !item.label.includes('__tinkerSettled') && !/^\s*value\s*:\s*$/.test(item.label))
    })
  }

  /** Fetch document symbols (`textDocument/documentSymbol`), recursively flattening nested `children`. */
  documentSymbols(text: string, signal?: AbortSignal): Promise<Array<{ name: string, kind: number, line: number, column: number, parent?: string }>> {
    return this.enqueue(async () => {
      if (signal?.aborted) return []
      const view = await this.sync(text)
      const lines = view.text.split('\n').length
      const res = await this.request('textDocument/documentSymbol', { textDocument: { uri: this.uri } }, 10_000, signal) as any[] | null
      if (!Array.isArray(res))
        return []
      const out: Array<{ name: string, kind: number, line: number, column: number, parent?: string }> = []
      const visit = (items: any[], parent?: string): void => {
        for (const item of items) {
          if (!item || typeof item.name !== 'string')
            continue
          const start = item.selectionRange?.start ?? item.range?.start ?? item.location?.range?.start
          if (!start || start.line >= lines)
            continue
          const mapped = view.toSource({ line: start.line, column: start.character })
          out.push({ name: item.name, kind: Number(item.kind) || 0, line: mapped.line, column: mapped.column, ...(parent ? { parent } : {}) })
          if (Array.isArray(item.children) && item.children.length)
            visit(item.children, item.name)
        }
      }
      visit(res)
      return out
    })
  }

  /** Rename symbol in buffer (`textDocument/rename`), supporting both `changes` and `documentChanges`. */
  rename(text: string, at: Position, newName: string, signal?: AbortSignal): Promise<Array<{ start: Position, end: Position, newText: string }>> {
    return this.enqueue(async () => {
      if (signal?.aborted) return []
      const view = await this.sync(text, at.line)
      const rawLines = view.text.split('\n')
      const lineCount = rawLines.length
      const clampPos = (line: number, character: number): Position => {
        if (line >= lineCount)
          return view.toSource({ line: Math.max(0, lineCount - 1), column: rawLines[Math.max(0, lineCount - 1)]?.length ?? 0 })
        return view.toSource({ line: Math.max(0, line), column: Math.max(0, character) })
      }
      const res = await this.request('textDocument/rename', {
        textDocument: { uri: this.uri },
        position: this.viewPosition(view, at),
        newName,
      }, 10_000, signal) as {
        changes?: Record<string, Array<{ range: { start: { line: number, character: number }, end: { line: number, character: number } }, newText: string }>>
        documentChanges?: Array<{ textDocument?: { uri?: string }, edits?: Array<{ range: { start: { line: number, character: number }, end: { line: number, character: number } }, newText: string }> }>
      } | null
      const collected: Array<{ range: { start: { line: number, character: number }, end: { line: number, character: number } }, newText: string }> = []
      if (res?.changes && typeof res.changes === 'object') {
        for (const [uri, list] of Object.entries(res.changes)) {
          if (this.sameUri(uri) && Array.isArray(list))
            collected.push(...list)
        }
      }
      if (Array.isArray(res?.documentChanges)) {
        for (const dc of res.documentChanges) {
          if (dc?.textDocument?.uri && this.sameUri(dc.textDocument.uri) && Array.isArray(dc.edits))
            collected.push(...dc.edits)
        }
      }
      return collected
        .filter(e => e?.range?.start && e?.range?.end && e.range.start.line < lineCount && typeof e.newText === 'string')
        .map(e => ({
          start: clampPos(e.range.start.line, e.range.start.character),
          end: clampPos(e.range.end.line, e.range.end.character),
          newText: e.newText,
        }))
    })
  }

  stop(): void {
    if (this.closed)
      return
    // Send graceful LSP didClose + shutdown + exit before closing stdin.
    try {
      if (this.opened)
        this.notify('textDocument/didClose', { textDocument: { uri: this.uri } })
      this.send({ id: this.nextId++, method: 'shutdown', params: null })
      this.send({ method: 'exit', params: null })
    }
    catch {
      // Ignore write failures during teardown.
    }
    this.closed = true
    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer)
      waiting.reject(new Error('The language server stopped.'))
    }
    this.pending.clear()
    try {
      this.proc.stdin.end()
    }
    catch {
      // Pipe already closed.
    }
    const softKill = setTimeout(() => {
      killProcessTree(this.proc, 'SIGTERM')
    }, 150)
    const forceKill = setTimeout(() => {
      killProcessTree(this.proc, 'SIGKILL')
    }, 1000)
    softKill.unref?.()
    forceKill.unref?.()
    void this.proc.exited.finally(() => {
      clearTimeout(softKill)
      clearTimeout(forceKill)
    })
  }
}
