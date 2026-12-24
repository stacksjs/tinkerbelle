import type { Subprocess } from 'bun'
import type { TinkerCompletionItem } from './protocol'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { SETTLED_DECLARATION, type TypeView, typeView } from './type-view'

/**
 * Language intelligence for the scratch buffer, from the TypeScript language
 * server running in the project itself.
 *
 * The buffer is opened as a document that exists only in memory, at a path
 * inside the project's `app/` directory. That placement is the whole trick:
 * the project's own tsconfig then applies to it, so its generated
 * declarations make `User`, `config` and every other auto-imported global
 * resolve with their real types. Nothing is written to the project.
 */

export interface Position { line: number, column: number }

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

/** Convert a 0-based `{ line, column }` editor position into a character offset inside `text`. */
export function offsetAtPosition(text: string, at: Position): number {
  const lines = text.split('\n')
  const line = Math.max(0, Math.min(at.line, lines.length - 1))
  let offset = 0
  for (let index = 0; index < line; index++)
    offset += lines[index]!.length + 1
  return offset + Math.max(0, Math.min(at.column, lines[line]!.length))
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
 * Merge static TypeScript LSP completions with live completions from the booted session.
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

function platformPackages(): string[] {
  const os = process.platform === 'win32' ? 'win32' : process.platform
  return [
    `@typescript/typescript-${os}-${process.arch}`,
    `@typescript/native-preview-${os}-${process.arch}`,
  ]
}

/** The language server binary to use: the project's own only when trusted, else TinkerBelle's or PATH. */
export function findLanguageServer(root: string, fallbackRoot: string, options: { allowProjectLsp?: boolean } = {}): string | undefined {
  const binaries = process.platform === 'win32' ? ['tsc.exe', 'tsgo.exe'] : ['tsc', 'tsgo']
  const binNames = process.platform === 'win32' ? ['tsgo.exe', 'tsgo.cmd'] : ['tsgo']
  const bases = options.allowProjectLsp === false ? [fallbackRoot] : [root, fallbackRoot]
  for (const base of bases) {
    for (const modules of ['node_modules', 'pantry']) {
      for (const pkg of platformPackages()) {
        for (const binary of binaries) {
          const candidate = join(base, modules, pkg, 'lib', binary)
          if (existsSync(candidate))
            return candidate
        }
      }
      for (const binName of binNames) {
        const tsgoCandidate = join(base, modules, '.bin', binName)
        if (existsSync(tsgoCandidate))
          return tsgoCandidate
      }
    }
  }
  if (typeof Bun !== 'undefined' && typeof Bun.which === 'function') {
    const onPath = Bun.which('tsgo')
    if (onPath)
      return onPath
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

  constructor(readonly root: string, binary: string, document = 'app/__tinkerbelle_scratch__.ts') {
    const rootUri = pathToFileURL(root).href
    this.uri = pathToFileURL(join(root, document)).href
    // Ignore stderr so a verbose LSP server can never fill the 64 KB pipe buffer and deadlock.
    this.proc = Bun.spawn([binary, '--lsp', '--stdio'], { cwd: root, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' })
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

  private async read(): Promise<void> {
    const chunks: Buffer[] = []
    let bufferedBytes = 0
    const takeBuffer = (): Buffer => {
      if (chunks.length === 0)
        return Buffer.alloc(0)
      if (chunks.length === 1)
        return chunks[0]!
      const merged = Buffer.concat(chunks, bufferedBytes)
      chunks.length = 0
      chunks.push(merged)
      return merged
    }
    const consume = (n: number): void => {
      const merged = takeBuffer()
      const rest = n >= merged.length ? Buffer.alloc(0) : Buffer.from(merged.subarray(n))
      chunks.length = 0
      if (rest.length > 0)
        chunks.push(rest)
      bufferedBytes = rest.length
    }
    try {
      for await (const chunk of this.proc.stdout) {
        const piece = Buffer.from(chunk)
        chunks.push(piece)
        bufferedBytes += piece.length
        if (bufferedBytes > MAX_LSP_MESSAGE_BYTES * 2) {
          chunks.length = 0
          bufferedBytes = 0
          continue
        }
        for (;;) {
          if (bufferedBytes < 4)
            break
          const buffer = takeBuffer()
          const header = buffer.indexOf('\r\n\r\n')
          if (header < 0)
            break
          const length = Number(/Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, header).toString())?.[1] ?? Number.NaN)
          if (Number.isNaN(length) || length < 0 || length > MAX_LSP_MESSAGE_BYTES) {
            consume(header + 4)
            continue
          }
          if (buffer.length < header + 4 + length)
            break
          const payload = buffer.subarray(header + 4, header + 4 + length).toString()
          consume(header + 4 + length)
          let message: { id?: number, method?: string, result?: unknown, error?: { message: string } }
          try {
            message = JSON.parse(payload) as { id?: number, method?: string, result?: unknown, error?: { message: string } }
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
            // A request from the server (configuration, registration). Answer it so it does not wait.
            this.send({ id: message.id, result: null })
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

  async complete(text: string, at: Position): Promise<CompletionEntry[]> {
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
  }

  async hover(text: string, at: Position): Promise<string | null> {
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
  }

  /** The call the position is inside: its signature, its parameters and which one is being typed. */
  async signature(text: string, at: Position): Promise<SignatureHelp | null> {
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
  }

  async diagnostics(text: string): Promise<Diagnostic[]> {
    const view = await this.sync(text)
    const result = await this.request('textDocument/diagnostic', { textDocument: { uri: this.uri } }) as { items?: any[] } | null
    const lines = text.split('\n').length
    return (result?.items ?? [])
      // The appended export line is ours, not the user's.
      .filter((item: any) => item.range.start.line < lines)
      // An unused local is the point of a scratch buffer, not a mistake in it.
      .filter((item: any) => item.code !== 6133 && item.code !== 6196)
      .map((item: any) => ({
        from: view.toSource({ line: item.range.start.line, column: item.range.start.character }),
        to: view.toSource({ line: item.range.end.line, column: item.range.end.character }),
        message: String(item.message),
        severity: item.severity === 1 ? 'error' : item.severity === 2 ? 'warning' : 'info',
      }))
  }

  stop(): void {
    if (this.closed)
      return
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
    try {
      this.proc.kill()
    }
    catch {
      // Already exited.
    }
    const forceKill = setTimeout(() => {
      try {
        this.proc.kill('SIGKILL')
      }
      catch {
        // Already exited.
      }
    }, 1000)
    forceKill.unref?.()
    void this.proc.exited.finally(() => clearTimeout(forceKill))
  }
}
