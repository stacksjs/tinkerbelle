import type { Subprocess } from 'bun'
import type { TinkerModelSummary, TinkerSessionInfo } from '@stacksjs/tinker'
import type {
  TinkerCacheEntry,
  TinkerCacheInspection,
  TinkerCacheOptions,
  TinkerCompletionItem,
  TinkerCompletionKind,
  TinkerDriverInfo,
  TinkerExplainResult,
  TinkerExtendedFrame,
  TinkerExtendedRequest,
  TinkerExtendedWireFrame,
  TinkerFailedJob,
  TinkerFeatureFlag,
  TinkerPanel,
  TinkerPanelSection,
  TinkerQueueStatus,
  TinkerRouteInfo,
  TinkerRouteSummary,
  TinkerSqlOptions,
  TinkerSqlResult,
  TinkerTableColumn,
  TinkerTableSchema,
  TinkerTableSummary,
} from './protocol'
import { Buffer } from 'node:buffer'
import { createFrameReader } from '@stacksjs/tinker'
import {
  configFallbackSnippet,
  driverBootstrapSnippet,
  PANELS_SNIPPET,
  plain,
  ROUTES_FALLBACK_SNIPPET,
  schemaFallbackSnippet,
  sqlFallbackSnippet,
  toPanels,
  toRoutes,
  toTables,
} from './driver'
import { ownEnvKeys, sessionEnvironment } from './environment'
import { killProcessTree } from './process'
import { CONFIG_REDACTED, isSecretKey, redactConfigValue } from './protocol'

export type {
  TinkerCacheEntry,
  TinkerCacheInspection,
  TinkerCacheOptions,
  TinkerCompletionItem,
  TinkerCompletionKind,
  TinkerDriverInfo,
  TinkerExplainResult,
  TinkerExtendedFrame,
  TinkerExtendedRequest,
  TinkerExtendedWireFrame,
  TinkerFailedJob,
  TinkerFeatureFlag,
  TinkerPanel,
  TinkerPanelSection,
  TinkerQueueStatus,
  TinkerRouteInfo,
  TinkerRouteSummary,
  TinkerSqlOptions,
  TinkerSqlResult,
  TinkerTableColumn,
  TinkerTableSchema,
  TinkerTableSummary,
}

const MAX_STDOUT_LINE_BYTES = 32 * 1024 * 1024
const MAX_REQUEST_BYTES = 16 * 1024 * 1024
const DEFAULT_READY_TIMEOUT_MS = 30_000

/**
 * One running tinker session on a target, driven over its stdio.
 *
 * Every kind of target is the same thing from here: a command whose stdin
 * takes JSON requests and whose stdout gives marked frames. A local project,
 * the sandbox, `ssh -T`, `docker exec -i` and `kubectl exec -i` differ only in
 * the command line, which is why this class knows nothing about any of them.
 */

export interface RunnerCommand {
  /** The argv to spawn. */
  command: string[]
  /** Where to spawn it. A remote target's own directory is part of its command. */
  cwd?: string
  env?: Record<string, string | undefined>
  /** Bytes to write to stdin before any request: the runner itself, for a target that has none. */
  preamble?: Uint8Array
  /** Maximum time to wait for the session's initial `ready` frame before failing and stopping. */
  readyTimeoutMs?: number
}

export type RunnerFrame = TinkerExtendedFrame | { type: 'stray', id: string, stream: 'stdout' | 'stderr', text: string }

export class RunnerExited extends Error {
  constructor(public exitCode: number | null, public stderr: string) {
    super(stderr.trim() ? `The session ended (exit ${exitCode}): ${stderr.trim().split('\n').slice(-3).join(' ')}` : `The session ended (exit ${exitCode}).`)
    this.name = 'RunnerExited'
  }
}

export class RunnerTimeoutError extends Error {
  constructor(public op: string, public timeoutMs: number) {
    super(`The session did not answer "${op}" within ${timeoutMs} ms.`)
    this.name = 'RunnerTimeoutError'
  }
}

export class RunnerProtocolError extends Error {
  constructor(message: string, public requestId?: string) {
    super(message)
    this.name = 'RunnerProtocolError'
  }
}

export class RunnerUnsupportedOpError extends RunnerProtocolError {
  constructor(public op: string, message?: string) {
    super(message ?? `unknown request: ${op}`)
    this.name = 'RunnerUnsupportedOpError'
  }
}

interface PendingRequest {
  key: string
  id?: string
  op: string
  expectedType: TinkerExtendedWireFrame['type']
  resolve: (frame: TinkerExtendedWireFrame) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export interface RunOptions {
  id?: string
  settle?: boolean
  sandbox?: boolean
  readOnly?: boolean
  timeoutMs?: number
}

export class Runner {
  readonly ready: Promise<TinkerSessionInfo>
  private proc: Subprocess<'pipe', 'pipe', 'pipe'>
  private handlers = new Map<string, { onFrame: (frame: RunnerFrame) => void, done: (error?: Error) => void, timer?: ReturnType<typeof setTimeout> }>()
  private pendingRequests = new Map<string, PendingRequest>()
  private unsupportedOps = new Set<string>()
  private activeRuns: string[] = []
  private stderrTail = ''
  private counter = 0
  private exited = false
  private exitCleanupDone: Promise<void>
  private stopPromise: Promise<void> | undefined

  constructor(readonly target: RunnerCommand) {
    this.proc = Bun.spawn(target.command, {
      cwd: target.cwd,
      env: sessionEnvironment(ownEnvKeys(), target.env),
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      windowsHide: true,
    })

    if (target.preamble)
      this.send(target.preamble)

    let settledReady = false
    let readyTimer: ReturnType<typeof setTimeout> | undefined
    let resolveReady!: (info: TinkerSessionInfo) => void
    let rejectReady!: (error: Error) => void
    this.ready = new Promise((resolve, reject) => {
      resolveReady = (info) => {
        if (settledReady)
          return
        settledReady = true
        if (readyTimer)
          clearTimeout(readyTimer)
        resolve(info)
      }
      rejectReady = (error) => {
        if (settledReady)
          return
        settledReady = true
        if (readyTimer)
          clearTimeout(readyTimer)
        reject(error)
      }
    })
    // A caller that never awaits `ready` must not turn a failed start into an unhandled rejection.
    this.ready.catch(() => {})

    const readyTimeoutMs = target.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
    if (readyTimeoutMs > 0) {
      readyTimer = setTimeout(() => {
        if (settledReady)
          return
        rejectReady(new RunnerTimeoutError('ready', readyTimeoutMs))
        void this.stop().catch(() => {})
      }, readyTimeoutMs)
      readyTimer.unref?.()
    }

    void this.readStdout(resolveReady)
    const stderrDone = this.readStderr().catch(() => {})
    this.exitCleanupDone = this.proc.exited.then(async (code) => {
      this.exited = true
      // Wait for stderr to finish draining (bounded in case a detached grandchild inherited fd 2)
      // so the exit error always includes what the process printed before exiting.
      let drainTimer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        stderrDone,
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(resolve, 200)
          drainTimer.unref?.()
        }),
      ])
      if (drainTimer)
        clearTimeout(drainTimer)
      const error = new RunnerExited(code, this.stderrTail)
      rejectReady(error)
      for (const handler of this.handlers.values()) {
        if (handler.timer)
          clearTimeout(handler.timer)
        handler.done(error)
      }
      this.handlers.clear()
      this.activeRuns = []
      for (const pending of this.pendingRequests.values()) {
        clearTimeout(pending.timer)
        pending.reject(error)
      }
      this.pendingRequests.clear()
    })
  }

  /**
   * Write to the session. False when it is no longer reading.
   *
   * A session that ends before it has read what it was sent (a directory that
   * is not there, a host that refused) closes the pipe under the write, which
   * fails with EPIPE. That is not the failure to report: the exit is, with what
   * the session said on stderr, and `exited` reports it to `ready` and to every
   * run in flight. Whether the write or the exit comes first is a race, so the
   * write must not be the one that throws.
   */
  private send(data: string | Uint8Array): boolean {
    try {
      const written = this.proc.stdin.write(data) as unknown
      if (written && typeof (written as Promise<unknown>).catch === 'function')
        void (written as Promise<unknown>).catch(() => {})
      const flushed = this.proc.stdin.flush() as unknown
      if (flushed && typeof (flushed as Promise<unknown>).catch === 'function')
        void (flushed as Promise<unknown>).catch(() => {})
      return true
    }
    catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ECONNRESET' || code === 'EBADF')
        return false
      throw error
    }
  }

  private resolvePending(frame: TinkerExtendedWireFrame): boolean {
    const id = 'id' in frame ? frame.id : undefined
    if (id) {
      const exact = this.pendingRequests.get(id)
      if (exact && exact.expectedType === frame.type) {
        clearTimeout(exact.timer)
        this.pendingRequests.delete(id)
        exact.resolve(frame)
        return true
      }
      // Cancelled frames share the eval's id, so pending cancel requests use a prefixed key.
      if (frame.type === 'cancelled') {
        const cancelKey = `cancel:${id}`
        const pendingCancel = this.pendingRequests.get(cancelKey)
        if (pendingCancel) {
          clearTimeout(pendingCancel.timer)
          this.pendingRequests.delete(cancelKey)
          pendingCancel.resolve(frame)
          return true
        }
      }
    }
    // Match an un-id'd frame (such as `{ type: 'cancelled' }` when no eval was active)
    // to the oldest pending request waiting for that frame type.
    for (const [key, pending] of this.pendingRequests) {
      if (pending.expectedType === frame.type && (!id || pending.id === undefined || pending.id === id)) {
        clearTimeout(pending.timer)
        this.pendingRequests.delete(key)
        pending.resolve(frame)
        return true
      }
    }
    return false
  }

  private handleProtocolError(frame: { type: 'protocol-error', id?: string, message?: unknown }): void {
    const message = typeof frame.message === 'string' ? frame.message : String(frame.message ?? 'Protocol error')
    const unknownMatch = /^unknown request:\s*(\S+)/i.exec(message.trim())
    const unknownOp = unknownMatch?.[1]

    if (frame.id) {
      const exact = this.pendingRequests.get(frame.id) ?? this.pendingRequests.get(`cancel:${frame.id}`)
      if (exact) {
        if (unknownOp && exact.op === unknownOp)
          this.unsupportedOps.add(unknownOp)
        clearTimeout(exact.timer)
        this.pendingRequests.delete(exact.key)
        exact.reject(unknownOp && exact.op === unknownOp ? new RunnerUnsupportedOpError(unknownOp, message) : new RunnerProtocolError(message, frame.id))
        return
      }
      const handler = this.handlers.get(frame.id)
      if (handler) {
        if (handler.timer)
          clearTimeout(handler.timer)
        this.handlers.delete(frame.id)
        const runIdx = this.activeRuns.indexOf(frame.id)
        if (runIdx !== -1)
          this.activeRuns.splice(runIdx, 1)
        handler.done(new RunnerProtocolError(message, frame.id))
        return
      }
    }

    // Legacy targets emit `{ type: 'protocol-error', message: 'unknown request: <op>' }` without an id.
    if (unknownOp) {
      for (const [key, pending] of this.pendingRequests) {
        if (pending.op === unknownOp) {
          this.unsupportedOps.add(unknownOp)
          clearTimeout(pending.timer)
          this.pendingRequests.delete(key)
          pending.reject(new RunnerUnsupportedOpError(unknownOp, message))
          return
        }
      }
    }

    // If any pending request exists and no id was provided, fail the oldest pending request rather than hanging.
    const first = this.pendingRequests.values().next().value as PendingRequest | undefined
    if (first && !frame.id) {
      clearTimeout(first.timer)
      this.pendingRequests.delete(first.key)
      first.reject(new RunnerProtocolError(message))
      return
    }

    // If an un-ID'd protocol error (e.g. >16 MiB eval request) arrives with an active run, fail it rather than hanging forever.
    if (!frame.id && this.activeRuns.length > 0) {
      const head = this.activeRuns.shift()!
      const handler = this.handlers.get(head)
      if (handler) {
        if (handler.timer)
          clearTimeout(handler.timer)
        this.handlers.delete(head)
        handler.done(new RunnerProtocolError(message, head))
      }
    }
  }

  private async readStdout(resolveReady: (info: TinkerSessionInfo) => void): Promise<void> {
    let reader = createFrameReader()
    const decoder = new TextDecoder()
    let pendingLineBytes = 0
    let pendingLineStartsWithFrame = false
    let discardingUntilNewline = false
    const failHeadForOversizedFrame = (): void => {
      const err = new RunnerProtocolError('Response frame exceeded 32 MiB limit and was dropped.')
      const firstPending = this.pendingRequests.values().next().value as PendingRequest | undefined
      if (firstPending) {
        clearTimeout(firstPending.timer)
        this.pendingRequests.delete(firstPending.key)
        firstPending.reject(err)
        return
      }
      if (this.activeRuns.length > 0) {
        const head = this.activeRuns.shift()!
        const handler = this.handlers.get(head)
        if (handler) {
          if (handler.timer)
            clearTimeout(handler.timer)
          this.handlers.delete(head)
          handler.done(err)
        }
      }
    }
    const safeDeliver = (fn: () => void): void => {
      try {
        fn()
      }
      catch {
        // Isolate subscriber errors so one bad callback cannot terminate stdout reading.
      }
    }
    const dispatch = (items: Array<{ frame: unknown } | { stray: string }>): void => {
      for (const item of items) {
        if (!item || typeof item !== 'object')
          continue
        if ('stray' in item) {
          safeDeliver(() => this.toCurrent({ type: 'stray', id: this.activeRuns[0] ?? '', stream: 'stdout', text: `${item.stray}\n` }))
          continue
        }
        const frame = item.frame as TinkerExtendedWireFrame | null | undefined
        if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string')
          continue
        try {
          if (frame.type === 'ready') {
            resolveReady(frame.session)
            continue
          }
          if (frame.type === 'protocol-error') {
            this.handleProtocolError(frame)
            continue
          }
          if (frame.type === 'cancelled') {
            // Deliver to both the in-flight eval handler (if any) and the pending cancel() caller.
            if (frame.id) {
              const target = this.handlers.get(frame.id)
              if (target)
                safeDeliver(() => target.onFrame({ type: 'cancelled', id: frame.id! }))
            }
            this.resolvePending(frame)
            continue
          }
          if (
            frame.type === 'pong'
            || frame.type === 'models'
            || frame.type === 'driver'
            || frame.type === 'panels'
            || frame.type === 'routes'
            || frame.type === 'schema'
            || frame.type === 'config'
            || frame.type === 'completions'
            || frame.type === 'reset'
            || frame.type === 'sql'
            || frame.type === 'explain'
            || frame.type === 'queue'
            || frame.type === 'cache'
            || frame.type === 'features'
          ) {
            this.resolvePending(frame)
            continue
          }
          const handler = this.handlers.get(frame.id)
          if (!handler)
            continue
          if (frame.type === 'done') {
            if (handler.timer)
              clearTimeout(handler.timer)
            this.handlers.delete(frame.id)
            const runIdx = this.activeRuns.indexOf(frame.id)
            if (runIdx !== -1)
              this.activeRuns.splice(runIdx, 1)
            safeDeliver(() => handler.onFrame(frame))
            handler.done()
          }
          else {
            safeDeliver(() => handler.onFrame(frame))
          }
        }
        catch {
          // Isolate malformed frame handling so one bad frame cannot terminate the stdout reader loop.
        }
      }
    }
    try {
      for await (const chunk of this.proc.stdout) {
        let text = decoder.decode(chunk, { stream: true })
        if (discardingUntilNewline) {
          const nl = text.indexOf('\n')
          if (nl === -1)
            continue
          discardingUntilNewline = false
          text = text.slice(nl + 1)
          pendingLineBytes = 0
          pendingLineStartsWithFrame = false
        }
        // Inspect every line boundary inside the chunk so a huge middle line cannot bypass MAX_STDOUT_LINE_BYTES.
        let cursor = 0
        let safeOut = ''
        while (cursor < text.length) {
          const nl = text.indexOf('\n', cursor)
          if (nl === -1) {
            const rem = text.slice(cursor)
            if (pendingLineBytes === 0 && rem.length > 0)
              pendingLineStartsWithFrame = rem.charCodeAt(0) === 0x1E
            pendingLineBytes += Buffer.byteLength(rem, 'utf8')
            if (pendingLineBytes > MAX_STDOUT_LINE_BYTES) {
              if (safeOut) {
                dispatch(reader.push(safeOut))
                safeOut = ''
              }
              reader = createFrameReader()
              const wasFrame = pendingLineStartsWithFrame
              pendingLineBytes = 0
              pendingLineStartsWithFrame = false
              discardingUntilNewline = true
              safeDeliver(() => this.toCurrent({ type: 'stray', id: this.activeRuns[0] ?? '', stream: 'stderr', text: '[stdout line exceeded 32 MiB limit and was dropped]\n' }))
              if (wasFrame)
                failHeadForOversizedFrame()
            }
            else {
              safeOut += rem
            }
            break
          }
          const segment = text.slice(cursor, nl)
          if (pendingLineBytes === 0 && segment.length > 0)
            pendingLineStartsWithFrame = segment.charCodeAt(0) === 0x1E
          const lineBytes = pendingLineBytes + Buffer.byteLength(segment, 'utf8')
          const wasFrame = pendingLineStartsWithFrame
          pendingLineBytes = 0
          pendingLineStartsWithFrame = false
          if (lineBytes > MAX_STDOUT_LINE_BYTES) {
            if (safeOut) {
              dispatch(reader.push(safeOut))
              safeOut = ''
            }
            reader = createFrameReader()
            safeDeliver(() => this.toCurrent({ type: 'stray', id: this.activeRuns[0] ?? '', stream: 'stderr', text: '[stdout line exceeded 32 MiB limit and was dropped]\n' }))
            if (wasFrame)
              failHeadForOversizedFrame()
          }
          else {
            safeOut += `${segment}\n`
          }
          cursor = nl + 1
        }
        if (safeOut)
          dispatch(reader.push(safeOut))
      }
      if (!discardingUntilNewline) {
        const tail = decoder.decode()
        if (tail)
          dispatch(reader.push(tail))
        dispatch(reader.flush())
      }
    }
    catch {
      // Pipe closed on stop/kill.
    }
  }

  private async readStderr(): Promise<void> {
    const decoder = new TextDecoder()
    const safeDeliverStderr = (text: string): void => {
      try {
        this.toCurrent({ type: 'stray', id: this.activeRuns[0] ?? '', stream: 'stderr', text })
      }
      catch {
        // Never allow a subscriber error to stop draining stderr (which could deadlock the child on a full 64 KB pipe).
      }
    }
    try {
      for await (const chunk of this.proc.stderr) {
        const text = decoder.decode(chunk, { stream: true })
        this.stderrTail = (this.stderrTail + text).slice(-4000)
        safeDeliverStderr(text)
      }
      const tail = decoder.decode()
      if (tail) {
        this.stderrTail = (this.stderrTail + tail).slice(-4000)
        safeDeliverStderr(tail)
      }
    }
    catch {
      // Pipe closed on stop/kill.
    }
  }

  private toCurrent(frame: RunnerFrame): void {
    const head = this.activeRuns[0]
    if (head)
      this.handlers.get(head)?.onFrame(frame)
  }

  private sendRequest<T extends TinkerExtendedWireFrame>(
    op: string,
    payload: Record<string, unknown>,
    expectedType: T['type'],
    timeoutMs: number,
    options: { key?: string, id?: string } = {},
  ): Promise<T> {
    if (this.exited)
      return Promise.reject(new RunnerExited(this.proc.exitCode, this.stderrTail))
    if (this.unsupportedOps.has(op))
      return Promise.reject(new RunnerUnsupportedOpError(op))

    const id = 'id' in options ? options.id : `${op[0] ?? 'q'}${++this.counter}`
    const key = options.key ?? id ?? `${op}:${++this.counter}`
    const requestPayload = id !== undefined ? { op, id, ...payload } : { op, ...payload }
    const wire = `${JSON.stringify(requestPayload)}\n`
    if (Buffer.byteLength(wire, 'utf8') > MAX_REQUEST_BYTES)
      return Promise.reject(new RunnerProtocolError(`Request "${op}" exceeds the 16 MiB wire limit.`, id))

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(key)
        reject(new RunnerTimeoutError(op, timeoutMs))
      }, timeoutMs)
      timer.unref?.()

      this.pendingRequests.set(key, {
        key,
        id,
        op,
        expectedType,
        resolve: frame => resolve(frame as T),
        reject,
        timer,
      })

      if (!this.send(wire)) {
        clearTimeout(timer)
        this.pendingRequests.delete(key)
        reject(new RunnerExited(this.proc.exitCode, this.stderrTail))
      }
    })
  }

  /** Evaluate a legacy fallback snippet and decode its serialized result into plain JSON data. */
  private async evalPlain(code: string, timeoutMs = 15_000): Promise<unknown> {
    let resultValue: unknown
    let hasResult = false
    let errorMessage = ''
    await this.run(code, (frame) => {
      const seen = frame as { type?: string, value?: { t: string }, error?: { message?: string } }
      if (seen.type === 'result' && seen.value) {
        hasResult = true
        resultValue = plain(seen.value)
      }
      else if (seen.type === 'error') {
        errorMessage = seen.error?.message ?? 'Evaluation failed.'
      }
    }, { timeoutMs })
    if (errorMessage)
      throw new Error(errorMessage)
    return hasResult ? resultValue : undefined
  }

  /** Evaluate a snippet. Frames arrive as they happen; resolves when the run is done. */
  run(code: string, onFrame: (frame: RunnerFrame) => void, options: RunOptions = {}): Promise<void> {
    if (this.exited)
      return Promise.reject(new RunnerExited(this.proc.exitCode, this.stderrTail))
    const id = options.id ?? `r${++this.counter}`
    if (this.handlers.has(id))
      return Promise.reject(new RunnerProtocolError(`Evaluation "${id}" is already in progress.`, id))
    const request: Record<string, unknown> = { op: 'eval', id, code }
    if (typeof options.settle === 'boolean')
      request.settle = options.settle
    if (options.sandbox === true)
      request.sandbox = true
    if (options.readOnly === true)
      request.readOnly = true
    const wire = `${JSON.stringify(request)}\n`
    if (Buffer.byteLength(wire, 'utf8') > MAX_REQUEST_BYTES)
      return Promise.reject(new RunnerProtocolError('Evaluation code exceeds the 16 MiB wire limit.', id))

    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      if (options.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = this.handlers.get(id)
          if (!entry)
            return
          this.handlers.delete(id)
          const runIdx = this.activeRuns.indexOf(id)
          if (runIdx !== -1)
            this.activeRuns.splice(runIdx, 1)
          void this.cancel(id).catch(() => {})
          reject(new RunnerTimeoutError('eval', options.timeoutMs!))
        }, options.timeoutMs)
        timer.unref?.()
      }
      this.handlers.set(id, { onFrame, done: error => error ? reject(error) : resolve(), timer })
      this.activeRuns.push(id)
      if (!this.send(wire)) {
        if (timer)
          clearTimeout(timer)
        this.handlers.delete(id)
        const runIdx = this.activeRuns.indexOf(id)
        if (runIdx !== -1)
          this.activeRuns.splice(runIdx, 1)
        reject(new RunnerExited(this.proc.exitCode, this.stderrTail))
      }
    })
  }

  /** Check that the session is alive and responsive. */
  async ping(timeoutMs = 4000): Promise<void> {
    await this.sendRequest<{ type: 'pong', id?: string }>('ping', {}, 'pong', timeoutMs)
  }

  /** The models the session's app loaded. Rejects with `RunnerExited` if the session stops. */
  async models(timeoutMs = 4000): Promise<TinkerModelSummary[]> {
    try {
      const frame = await this.sendRequest<{ type: 'models', id?: string, models: TinkerModelSummary[] }>('models', {}, 'models', timeoutMs)
      return frame.models
    }
    catch (error) {
      if (error instanceof RunnerUnsupportedOpError)
        return []
      throw error
    }
  }

  /**
   * Discover and boot `.tinkerbelle/driver.{ts,js}` on the target.
   * Uses the native `{ op: 'driver' }` protocol op and falls back to `DRIVER_BOOTSTRAP` on older targets.
   */
  async loadDriver(options: { reload?: boolean, timeoutMs?: number } = {}): Promise<TinkerDriverInfo | null> {
    const timeoutMs = options.timeoutMs ?? 15_000
    try {
      const frame = await this.sendRequest<{ type: 'driver', id?: string, driver: TinkerDriverInfo | null }>(
        'driver',
        options.reload ? { reload: true } : {},
        'driver',
        timeoutMs,
      )
      return frame.driver ?? null
    }
    catch (error) {
      if (!(error instanceof RunnerUnsupportedOpError))
        throw error
      const legacy = await this.evalPlain(driverBootstrapSnippet(options.reload === true), timeoutMs) as { name?: string, hasPanels?: boolean, panels?: boolean, path?: string } | null | undefined
      if (!legacy || typeof legacy !== 'object')
        return null
      return {
        name: typeof legacy.name === 'string' ? legacy.name : '',
        hasPanels: Boolean(legacy.hasPanels ?? legacy.panels),
        path: typeof legacy.path === 'string' ? legacy.path : '',
      }
    }
  }

  /**
   * Read the App/Services/Runtime and driver panels from the target.
   * Uses the native `{ op: 'panels' }` protocol op and falls back to `PANELS_SNIPPET` on older targets.
   */
  async panels(timeoutMs = 10_000): Promise<TinkerPanel[]> {
    try {
      const frame = await this.sendRequest<{ type: 'panels', id?: string, panels: TinkerPanel[] }>('panels', {}, 'panels', timeoutMs)
      return toPanels(frame.panels)
    }
    catch (error) {
      if (!(error instanceof RunnerUnsupportedOpError))
        throw error
      const legacy = await this.evalPlain(PANELS_SNIPPET, timeoutMs)
      return toPanels(legacy)
    }
  }

  /**
   * Introspect registered routes from the booted target.
   * Falls back to a safe eval when talking to an older target.
   */
  async routes(timeoutMs = 10_000): Promise<TinkerRouteSummary[]> {
    try {
      const frame = await this.sendRequest<{ type: 'routes', id?: string, routes: TinkerRouteSummary[] }>('routes', {}, 'routes', timeoutMs)
      return toRoutes(frame.routes)
    }
    catch (error) {
      if (!(error instanceof RunnerUnsupportedOpError))
        throw error
      const legacy = await this.evalPlain(ROUTES_FALLBACK_SNIPPET, timeoutMs)
      return toRoutes(legacy)
    }
  }

  /**
   * Introspect live database tables, columns, and row counts.
   * Falls back to a safe eval when talking to an older target.
   */
  async schema(table?: string, timeoutMs = 10_000): Promise<TinkerTableSummary[]> {
    try {
      const frame = await this.sendRequest<{ type: 'schema', id?: string, tables: TinkerTableSummary[] }>(
        'schema',
        table ? { table } : {},
        'schema',
        timeoutMs,
      )
      return toTables(frame.tables)
    }
    catch (error) {
      if (!(error instanceof RunnerUnsupportedOpError))
        throw error
      const legacy = await this.evalPlain(schemaFallbackSnippet(table), timeoutMs)
      return toTables(legacy)
    }
  }

  /**
   * Read a secret-redacted config snapshot or dot-path section from the target.
   * Falls back to a redacted eval when talking to an older target.
   */
  async config(section?: string, timeoutMs = 10_000): Promise<unknown> {
    const hasSecretSegment = Boolean(
      section && section.trim().replace(/^config\./, '').split('.').filter(Boolean).some(isSecretKey),
    )
    try {
      const frame = await this.sendRequest<{ type: 'config', id?: string, config: unknown }>(
        'config',
        section ? { section } : {},
        'config',
        timeoutMs,
      )
      if (hasSecretSegment && frame.config !== undefined)
        return CONFIG_REDACTED
      return redactConfigValue(frame.config)
    }
    catch (error) {
      if (!(error instanceof RunnerUnsupportedOpError))
        throw error
      const legacy = await this.evalPlain(configFallbackSnippet(section), timeoutMs)
      if (hasSecretSegment && legacy !== undefined)
        return CONFIG_REDACTED
      return redactConfigValue(legacy)
    }
  }

  /**
   * Ask the booted session for live completions (models, ORM methods, session variables, globals, properties).
   * Returns an empty array on older targets that do not support `{ op: 'complete' }`.
   */
  async complete(code: string, cursor?: number, timeoutMs = 4000): Promise<TinkerCompletionItem[]> {
    try {
      const frame = await this.sendRequest<{ type: 'completions', id?: string, items: TinkerCompletionItem[] }>(
        'complete',
        { code, ...(cursor !== undefined ? { cursor } : {}) },
        'completions',
        timeoutMs,
      )
      return Array.isArray(frame.items) ? frame.items : []
    }
    catch (error) {
      if (error instanceof RunnerUnsupportedOpError)
        return []
      throw error
    }
  }

  /**
   * Clear user-declared session variables without restarting the runner process.
   * Returns `{ ok: false, supported: false }` on older targets that do not support `{ op: 'reset' }`.
   */
  async reset(timeoutMs = 4000): Promise<{ ok: boolean, supported: boolean }> {
    try {
      const frame = await this.sendRequest<{ type: 'reset', id?: string, ok: true }>('reset', {}, 'reset', timeoutMs)
      return { ok: frame.ok === true, supported: true }
    }
    catch (error) {
      if (error instanceof RunnerUnsupportedOpError)
        return { ok: false, supported: false }
      throw error
    }
  }

  /**
   * Execute raw SQL against the target's active database connection.
   * Falls back to a safe eval against `globalThis.db` on older targets.
   */
  async sql(query: string, params?: unknown[], options: TinkerSqlOptions & { timeoutMs?: number } = {}): Promise<TinkerSqlResult> {
    const timeoutMs = options.timeoutMs ?? 30_000
    try {
      const frame = await this.sendRequest<{ type: 'sql', id?: string, rows: Record<string, unknown>[], columns: string[], durationMs: number, truncated?: boolean, totalRows?: number, sandboxed?: boolean, rolledBack?: boolean, readOnly?: boolean }>(
        'sql',
        {
          query,
          ...(params && params.length ? { params } : {}),
          ...(options.sandbox === true ? { sandbox: true } : {}),
          ...(options.readOnly === true ? { readOnly: true } : {}),
        },
        'sql',
        timeoutMs,
      )
      return {
        rows: Array.isArray(frame.rows) ? frame.rows : [],
        columns: Array.isArray(frame.columns) ? frame.columns : [],
        durationMs: typeof frame.durationMs === 'number' ? frame.durationMs : 0,
        ...(frame.truncated ? { truncated: true, ...(typeof frame.totalRows === 'number' ? { totalRows: frame.totalRows } : {}) } : {}),
        ...(frame.sandboxed ? { sandboxed: true, rolledBack: frame.rolledBack } : {}),
        ...(frame.readOnly ? { readOnly: true } : {}),
      }
    }
    catch (error) {
      if (!(error instanceof RunnerUnsupportedOpError))
        throw error
      if (options.sandbox || options.readOnly)
        throw new Error('This older target does not support sandboxed or read-only SQL execution.')
      const legacy = await this.evalPlain(sqlFallbackSnippet(query, params), timeoutMs) as Partial<TinkerSqlResult> | undefined
      return {
        rows: Array.isArray(legacy?.rows) ? legacy.rows : [],
        columns: Array.isArray(legacy?.columns) ? legacy.columns : [],
        durationMs: typeof legacy?.durationMs === 'number' ? legacy.durationMs : 0,
      }
    }
  }

  /** Run EXPLAIN QUERY PLAN (SQLite) or EXPLAIN (Postgres/MySQL) on a read-only SQL query. */
  async explain(query: string, params?: unknown[], timeoutMs = 15_000): Promise<TinkerExplainResult> {
    const frame = await this.sendRequest<{ type: 'explain', id?: string } & TinkerExplainResult>(
      'explain',
      { query, ...(params && params.length ? { params } : {}) },
      'explain',
      timeoutMs,
    )
    return {
      dialect: frame.dialect ?? 'unknown',
      query: frame.query ?? query,
      plan: Array.isArray(frame.plan) ? frame.plan : [],
      durationMs: typeof frame.durationMs === 'number' ? frame.durationMs : 0,
    }
  }

  /** Inspect queue status (pending/failed/DLQ counts & recent failed jobs). */
  async queue(limit = 20, timeoutMs = 10_000): Promise<TinkerQueueStatus> {
    const frame = await this.sendRequest<{ type: 'queue', id?: string, status: TinkerQueueStatus }>(
      'queue',
      { limit },
      'queue',
      timeoutMs,
    )
    return frame.status
  }

  /** Inspect cache keys/values (lookup by key or prefix scan, with secrets redacted). */
  async cache(options: TinkerCacheOptions = {}, timeoutMs = 10_000): Promise<TinkerCacheInspection> {
    const frame = await this.sendRequest<{ type: 'cache', id?: string, result: TinkerCacheInspection }>(
      'cache',
      {
        ...(options.key !== undefined ? { key: options.key } : {}),
        ...(options.prefix !== undefined ? { prefix: options.prefix } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
      },
      'cache',
      timeoutMs,
    )
    return frame.result
  }

  /** List active feature flags & overrides. */
  async features(timeoutMs = 10_000): Promise<TinkerFeatureFlag[]> {
    const frame = await this.sendRequest<{ type: 'features', id?: string, features: TinkerFeatureFlag[] }>(
      'features',
      {},
      'features',
      timeoutMs,
    )
    return Array.isArray(frame.features) ? frame.features : []
  }

  /**
   * Abort an in-flight evaluation without killing the runner process or losing session state.
   * Returns `{ cancelled: false, supported: false }` on older targets that do not support `{ op: 'cancel' }`.
   */
  async cancel(id?: string, timeoutMs = 4000): Promise<{ cancelled: boolean, supported: boolean }> {
    const targetId = id ?? this.activeRuns[0]
    try {
      const frame = await this.sendRequest<{ type: 'cancelled', id?: string, aborted?: boolean }>(
        'cancel',
        {},
        'cancelled',
        timeoutMs,
        {
          id: targetId,
          key: targetId ? `cancel:${targetId}` : `cancel:__any__${++this.counter}`,
        },
      )
      return { cancelled: frame.aborted !== false, supported: true }
    }
    catch (error) {
      if (error instanceof RunnerUnsupportedOpError)
        return { cancelled: false, supported: false }
      throw error
    }
  }

  get activeRunId(): string | undefined {
    return this.activeRuns[0]
  }

  get running(): boolean {
    return !this.exited
  }

  stop(): Promise<void> {
    if (this.exited)
      return this.exitCleanupDone
    if (this.stopPromise)
      return this.stopPromise
    this.stopPromise = (async () => {
      try {
        this.proc.stdin.write(`${JSON.stringify({ op: 'exit', force: true })}\n`)
        this.proc.stdin.end()
      }
      catch {
        // Already closed.
      }
      const waitExit = async (ms: number): Promise<boolean> => {
        if (this.exited)
          return true
        let timer: ReturnType<typeof setTimeout> | undefined
        const done = await Promise.race([
          this.exitCleanupDone.then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(resolve, ms, false)
            timer.unref?.()
          }),
        ])
        if (timer)
          clearTimeout(timer)
        return done
      }
      // Graceful exit wait (~300ms) -> SIGTERM -> (~250ms) -> SIGKILL (+ Windows process tree kill)
      if (await waitExit(300))
        return
      killProcessTree(this.proc, 'SIGTERM')
      if (await waitExit(250))
        return
      killProcessTree(this.proc, 'SIGKILL')
      await waitExit(250)
    })()
    return this.stopPromise
  }
}
