import type { Subprocess } from 'bun'
import type { TinkerCompletionItem } from './protocol'
import { existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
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
  if (env.TINKERBELLE_HOME_SELF_LSP === '1' || execName === 'home' || execName === 'home.exe') {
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
  readonly uri: string

  get running(): boolean {
    return !this.closed
  }

  constructor(readonly root: string, server: string | LanguageServerSpec, document = 'app/__tinkerbelle_scratch__.ts') {
    const spec: LanguageServerSpec = typeof server === 'string'
      ? { binary: server, args: [...HOME_LSP_ARGS] }
      : server
    const rootUri = pathToFileURL(root).href
    this.uri = pathToFileURL(join(root, document)).href
    // Ignore stderr so a verbose LSP server can never fill the 64 KB pipe buffer and deadlock.
    this.proc = Bun.spawn([spec.binary, ...spec.args], {
      cwd: root,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
      windowsHide: true,
      ...(spec.env ? { env: { ...process.env, ...spec.env } } : {}),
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
        },
      },
    }).then(() => this.notify('initialized', {}))
    this.ready.catch(() => {})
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

  private request(method: string, params: unknown, timeoutMs = 15_000): Promise<unknown> {
    if (this.closed)
      return Promise.reject(new Error('The language server stopped.'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`The language server did not answer "${method}" within ${timeoutMs} ms.`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      this.send({ id, method, params })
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
    const content = `${snapshot.text}\nexport {}\n${SESSION_GLOBALS}`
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

  complete(text: string, at: Position): Promise<CompletionEntry[]> {
    return this.enqueue(async () => {
      const view = await this.sync(text, at.line)
      const result = await this.request('textDocument/completion', { textDocument: { uri: this.uri }, position: this.viewPosition(view, at) }) as { items?: any[] } | any[] | null
      const items = Array.isArray(result) ? result : result?.items ?? []
      return items.slice(0, 400).map((item: any) => ({
        label: typeof item.label === 'string' ? item.label : String(item.label),
        kind: COMPLETION_KINDS[item.kind as number] ?? 'text',
        ...(item.detail ?? item.labelDetails?.description ? { detail: item.detail ?? item.labelDetails?.description } : {}),
        ...(item.insertText && item.insertText !== item.label ? { insert: item.insertText } : {}),
        ...(item.sortText ? { sort: item.sortText } : {}),
      }))
    })
  }

  hover(text: string, at: Position): Promise<string | null> {
    return this.enqueue(async () => {
      const view = await this.sync(text, at.line)
      const result = await this.request('textDocument/hover', { textDocument: { uri: this.uri }, position: this.viewPosition(view, at) }) as { contents?: unknown } | null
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
  signature(text: string, at: Position): Promise<SignatureHelp | null> {
    return this.enqueue(async () => {
      const view = await this.sync(text, at.line)
      const result = await this.request('textDocument/signatureHelp', { textDocument: { uri: this.uri }, position: this.viewPosition(view, at) }) as { signatures?: any[], activeSignature?: number, activeParameter?: number } | null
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

  diagnostics(text: string): Promise<Diagnostic[]> {
    return this.enqueue(async () => {
      const view = await this.sync(text)
      const result = await this.request('textDocument/diagnostic', { textDocument: { uri: this.uri } }) as { items?: any[] } | null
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
        // An unused local is the point of a scratch buffer, not a mistake in it.
        .filter((item: any) => item.code !== 6133 && item.code !== 6196)
        .map((item: any) => ({
          from: clampPos(item.range.start.line, item.range.start.character),
          to: clampPos(item.range.end.line, item.range.end.character),
          message: String(item.message),
          severity: item.severity === 1 ? 'error' : item.severity === 2 ? 'warning' : 'info',
        }))
    })
  }

  stop(): void {
    if (this.closed)
      return
    // Send graceful LSP shutdown + exit before closing stdin.
    try {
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
      try {
        this.proc.kill()
      }
      catch {
        // Already exited.
      }
    }, 150)
    const forceKill = setTimeout(() => {
      try {
        this.proc.kill('SIGKILL')
      }
      catch {
        // Already exited.
      }
    }, 1000)
    softKill.unref?.()
    forceKill.unref?.()
    void this.proc.exited.finally(() => {
      clearTimeout(softKill)
      clearTimeout(forceKill)
    })
  }
}
