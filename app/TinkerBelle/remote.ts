import type { RunnerCommand } from './runner'
import { Buffer } from 'node:buffer'
import { chmodSync, existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { ownEnvKeys, sessionEnvironment } from './environment'
import { killProcessTree } from './process'
import { RUNNER_BUNDLE_GZ_BASE64 } from './runner-bundle'

/**
 * Running a session somewhere this machine can only reach through a pipe: a
 * server over SSH, a container, a pod.
 *
 * Nothing is installed or written on the target. The runner itself is sent
 * down the same stdin the requests use: a small loader, passed as an argument
 * to `bun -e`, reads a length-prefixed bundle from stdin, evaluates it, and
 * hands the rest of the stream to it as the session's input. So the target
 * needs Bun and the project, and nothing else, and the protocol it speaks is
 * always the one this app was built with.
 */

/**
 * Reads `<length>\n<bundle>` (plain UTF-8 JS or gzip-compressed bytes) from stdin,
 * runs the bundle, and hands the rest of stdin to the session.
 * Written without single quotes so it can be single-quoted in a shell script.
 */
export const STDIN_LOADER = '(async()=>{try{const r=Bun.stdin.stream().getReader();const cs=[];let tot=0,hi=-1;const flat=(a,n)=>{const o=new Uint8Array(n);let p=0;for(const c of a){o.set(c,p);p+=c.length}return o};while(hi<0){const{value:v,done:d}=await r.read();if(d)process.exit(64);const idx=v.indexOf(10);if(idx>=0)hi=tot+idx;cs.push(v);tot+=v.length;if(tot>64&&hi<0)process.exit(66)}const pre=flat(cs,tot);const len=Number(new TextDecoder().decode(pre.subarray(0,hi)).trim());if(!Number.isInteger(len)||len<=0||len>50000000)process.exit(66);const tail=pre.subarray(hi+1);const bc=[tail];let bt=tail.length;while(bt<len){const{value:v,done:d}=await r.read();if(d)process.exit(65);bc.push(v);bt+=v.length}const full=bc.length===1?bc[0]:flat(bc,bt);const raw=full.subarray(0,len);const bytes=raw.length>=2&&raw[0]===31&&raw[1]===139?Bun.gunzipSync(raw):raw;const code=new TextDecoder().decode(bytes);const rest=full.subarray(len);const f=(0,eval)(code);if(typeof f==="function"){const m={exports:{}};f(m.exports,require,m,"","")}const input=(async function*(){if(rest.length)yield rest;for(;;){const{value:v,done:d}=await r.read();if(d)return;yield v}})();const{ok}=await globalThis.__tinkerbelleServe({input,handleSignals:true,boot:process.env.TINKERBELLE_BOOT!=="0"});process.exit(ok?0:1)}catch(e){console.error(e);process.exit(1)}})()'

/** The packages a runner leaves to the target project's own install; only the session engine travels. */
const RUNNER_EXTERNALS = ['@stacksjs/config', '@stacksjs/server', '@stacksjs/logging', '@stacksjs/query-builder', '@stacksjs/email', '@stacksjs/database', '@stacksjs/router']

/**
 * What the committed runner was built from: the entry file, shared protocol
 * module, externals list, and the installed session engine entry.
 */
export async function runnerInputs(): Promise<string> {
  const entry = await Bun.file(join(import.meta.dir, 'remote-runner-entry.ts')).text()
  const protocol = await Bun.file(join(import.meta.dir, 'protocol.ts')).text()
  const enginePkgPath = Bun.resolveSync('@stacksjs/tinker/package.json', import.meta.dir)
  const engine = await Bun.file(enginePkgPath).json() as { version: string }
  const engineEntry = await Bun.file(Bun.resolveSync('@stacksjs/tinker', import.meta.dir)).text()
  return `tinker@${engine.version}:${Bun.hash(engineEntry).toString(16)} entry:${Bun.hash(entry).toString(16)} proto:${Bun.hash(protocol).toString(16)} ext:${Bun.hash(RUNNER_EXTERNALS.join(',')).toString(16)}`
}

/**
 * Bundle the runner from source. Only `build-runner.ts` calls this: the built
 * app has no source files and no bundler to spare, so it carries the result in
 * `runner-bundle.ts`.
 */
export async function buildRunnerBundle(): Promise<string> {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, 'remote-runner-entry.ts')],
    target: 'bun',
    format: 'cjs',
    minify: true,
    external: RUNNER_EXTERNALS,
  })
  if (!built.success || !built.outputs[0])
    throw new Error(`The runner could not be bundled: ${built.logs.map(log => log.message).join('; ')}`)
  return built.outputs[0].text()
}

let preamble: Uint8Array | undefined

/** The runner as a gzip-compressed CommonJS payload, length-prefixed, ready for a target's stdin. */
export function runnerPreamble(): Promise<Uint8Array> {
  if (!preamble) {
    const code = Buffer.from(RUNNER_BUNDLE_GZ_BASE64, 'base64')
    const header = new TextEncoder().encode(`${code.length}\n`)
    preamble = new Uint8Array(header.length + code.length)
    preamble.set(header)
    preamble.set(code, header.length)
  }
  return Promise.resolve(preamble)
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll('\'', '\'\\\'\'')}'`
}

function expandLocalHomePath(value: string): string {
  if (value === '~')
    return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\'))
    return join(homedir(), value.slice(2))
  return value
}

export function kubeSelectionArgs(locator: Pick<KubeLocator, 'kubeconfig' | 'context' | 'namespace'>, options: { expandHome?: boolean } = {}): string[] {
  const args: string[] = []
  if (locator.kubeconfig)
    args.push('--kubeconfig', options.expandHome ? expandLocalHomePath(locator.kubeconfig) : locator.kubeconfig)
  if (locator.context)
    args.push('--context', locator.context)
  if (locator.namespace)
    args.push('--namespace', locator.namespace)
  return args
}

export interface RemoteSession {
  /** The project directory on the target. */
  directory: string
  /** A file of `KEY=value` lines to export first, relative to the directory. Deployed Stacks apps keep theirs in `.env`. */
  envFile?: string
  /** Boot the Stacks app. False gives a bare Bun session. */
  boot?: boolean
}

/**
 * The POSIX shell script that starts a session on a target. It finds Bun
 * where a deploy or a developer would have put it, since a non-interactive
 * shell often has a shorter PATH than a login one.
 */
export function sessionScript(session: RemoteSession): string {
  const lines = [`cd ${shellQuote(session.directory)} || { echo ${shellQuote(`tinkerbelle: cannot enter ${session.directory}`)} >&2; exit 97; }`]
  if (session.envFile) {
    const envPath = shellQuote(session.envFile.startsWith('/') ? session.envFile : `./${session.envFile}`)
    lines.push(
      `if [ -f ${envPath} ]; then`,
      `  _tb_cr=$(printf '\\r')`,
      `  _tb_sq="'"`,
      `  while IFS= read -r _tb_l || [ -n "$_tb_l" ]; do`,
      `    _tb_l="\${_tb_l%$_tb_cr}"`,
      `    _tb_l="\${_tb_l#"\${_tb_l%%[! 	]*}"}"`,
      `    case "$_tb_l" in ''|\\#*) continue ;; export[[:blank:]]*) _tb_l="\${_tb_l#export}"; _tb_l="\${_tb_l#"\${_tb_l%%[! 	]*}"}" ;; esac`,
      `    case "$_tb_l" in *=*)`,
      `      _tb_k="\${_tb_l%%=*}"`,
      `      _tb_k="\${_tb_k%"\${_tb_k##*[! 	]}"}"`,
      `      _tb_v="\${_tb_l#*=}"`,
      `      case "$_tb_k" in ''|[!A-Za-z_]*|*[!A-Za-z0-9_]*|LD_*|DYLD_*|PATH|IFS|ENV|BASH_ENV|NODE_OPTIONS|NODE_PATH|NODE_TLS_REJECT_UNAUTHORIZED|BUN_OPTIONS|BUN_INSTALL|BUN_CONFIG_*|HOME|SHELL|ZDOTDIR|TMPDIR|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|TINKERBELLE_BOOT) continue ;; esac`,
      `      case "$_tb_v" in '"'*'"') _tb_v="\${_tb_v#\\"}"; _tb_v="\${_tb_v%\\"}" ;; "\$_tb_sq"*"\$_tb_sq") _tb_v="\${_tb_v#"\$_tb_sq"}"; _tb_v="\${_tb_v%"\$_tb_sq"}" ;; *) _tb_v="\${_tb_v%%[ 	]\\#*}"; _tb_v="\${_tb_v%"\${_tb_v##*[! 	]}"}" ;; esac`,
      `      export "\${_tb_k}=\${_tb_v}"`,
      `    ;; esac`,
      `  done < ${envPath}`,
      'fi',
    )
  }
  if (session.boot === false)
    lines.push('export TINKERBELLE_BOOT=0')
  lines.push(
    `for candidate in ./pantry/.bin/bun "$HOME/.bun/bin/bun" "$HOME/.local/bin/bun" "$HOME/.mise/shims/bun" "$HOME/.asdf/shims/bun" "$HOME/.proto/shims/bun" "$HOME/.nix-profile/bin/bun" /root/.bun/bin/bun /opt/homebrew/bin/bun /home/linuxbrew/.linuxbrew/bin/bun /run/current-system/sw/bin/bun /usr/local/bin/bun /usr/bin/bun; do`,
    `  if [ -f "$candidate" ] && [ -x "$candidate" ]; then exec "$candidate" -e '${STDIN_LOADER}'; fi`,
    'done',
    `if command -v bun >/dev/null 2>&1; then exec bun -e '${STDIN_LOADER}'; fi`,
    'echo "tinkerbelle: bun was not found on this target" >&2',
    'exit 96',
  )
  return lines.join('\n')
}

/**
 * A command line for a shell that will parse it again (what sshd hands to the
 * login shell). Wrapped in `sh -c '...'` with base64 decoding inside POSIX `sh`,
 * so non-POSIX login shells (fish, csh, tcsh) never choke on `$(...)`, no quoting
 * can be mangled on the way, and stdin stays free for the session.
 */
export function throughShell(script: string): string {
  const b64 = Buffer.from(script).toString('base64')
  return `sh -c ${shellQuote(`eval "$(printf %s ${b64} | (base64 -d 2>/dev/null || base64 -D))"`)}`
}

export interface SshTarget extends RemoteSession {
  host: string
  user?: string
  port?: number
  identityFile?: string
  /** A jump host, as ssh -J takes it. */
  jump?: string
  /** Run inside this container on the host. */
  container?: string
  /** Run inside a pod, using kubectl on the host. */
  pod?: KubeLocator
}

export interface KubeLocator {
  pod: string
  namespace?: string
  container?: string
  context?: string
  kubeconfig?: string
}

/** Options every ssh this app runs carries: non-interactive, no forwarding/agent leakage, and TOFU/known-host protection. */
export function sshArguments(target: Pick<SshTarget, 'host' | 'user' | 'port' | 'identityFile' | 'jump'>): string[] {
  const args = [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'RequestTTY=no',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
  ]
  if (target.port)
    args.push('-p', String(target.port))
  if (target.identityFile)
    args.push('-i', target.identityFile, '-o', 'IdentitiesOnly=yes')
  if (target.jump)
    args.push('-J', target.jump)
  const bareHost = target.host.startsWith('[') && target.host.endsWith(']') ? target.host.slice(1, -1) : target.host
  args.push(target.user ? `${target.user}@${bareHost}` : bareHost)
  return args
}

export function dockerArguments(container: string, script: string): string[] {
  return ['exec', '-i', container, 'sh', '-c', script]
}

export function kubectlArguments(locator: KubeLocator, script: string, options: { expandHome?: boolean } = {}): string[] {
  const args = kubeSelectionArgs(locator, options)
  args.push('exec', '-i', locator.pod)
  if (locator.container)
    args.push('-c', locator.container)
  args.push('--', 'sh', '-c', script)
  return args
}

async function withPreamble(command: string[]): Promise<RunnerCommand> {
  return { command, preamble: await runnerPreamble() }
}

export function sshCommand(target: SshTarget): Promise<RunnerCommand> {
  if (target.container && target.pod)
    return Promise.reject(new Error('An SSH target cannot specify both a Docker container and a Kubernetes pod.'))
  const script = sessionScript(target)
  const b64 = Buffer.from(script).toString('base64')
  let remote: string
  if (target.container)
    remote = `docker exec -i ${shellQuote(target.container)} ${throughShell(script)}`
  else if (target.pod)
    remote = `sh -c ${shellQuote(`exec kubectl ${kubectlArguments(target.pod, '').slice(0, -1).map(shellQuote).join(' ')} "$(printf %s ${b64} | (base64 -d 2>/dev/null || base64 -D))"`)}`
  else
    remote = throughShell(script)
  return withPreamble(['ssh', ...sshArguments(target), '--', remote])
}

export function dockerCommand(target: RemoteSession & { container: string }): Promise<RunnerCommand> {
  return withPreamble(['docker', ...dockerArguments(target.container, sessionScript(target))])
}

export function kubeCommand(target: RemoteSession & KubeLocator): Promise<RunnerCommand> {
  return withPreamble(['kubectl', ...kubectlArguments(target, sessionScript(target), { expandHome: true })])
}

let emptyBunfigPath: string | undefined

function isolatedBunfigPath(): string {
  if (!emptyBunfigPath || !existsSync(emptyBunfigPath)) {
    const dir = join(homedir(), '.tinkerbelle', 'sandbox')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, 'empty-bunfig.toml')
    if (!existsSync(file))
      writeFileSync(file, '# Isolated empty bunfig for untrusted/sandbox sessions.\n', { mode: 0o600 })
    if (process.platform !== 'win32') {
      try {
        chmodSync(dir, 0o700)
        chmodSync(file, 0o600)
      }
      catch {
        // Ignore chmod errors.
      }
    }
    emptyBunfigPath = file
  }
  return emptyBunfigPath
}

/**
 * A session in a directory on this machine, with no shell in between: Bun is
 * started directly on the loader. Used for every local project, so the
 * session engine is always this app's own, whatever the project has installed.
 */
export async function localCommand(target: { directory: string, boot: boolean, bun: string, isolateConfig?: boolean }): Promise<RunnerCommand> {
  const command = target.isolateConfig
    ? [target.bun, `--config=${isolatedBunfigPath()}`, '-e', STDIN_LOADER]
    : [target.bun, '-e', STDIN_LOADER]
  return {
    command,
    cwd: target.directory,
    // BUN_BE_BUN makes a Bun single-file executable act as Bun when a project has none pinned. A real Bun ignores it.
    env: { TINKERBELLE_BOOT: target.boot ? '1' : '0', BUN_BE_BUN: '1' },
    preamble: await runnerPreamble(),
  }
}

/** The same script through a local shell. What a container exec does, without the container: used by tests and for a local project on an older framework. */
export function shellCommand(target: RemoteSession): Promise<RunnerCommand> {
  return withPreamble(['sh', '-c', sessionScript(target)])
}

const MAX_CAPTURE_BYTES = 4 * 1024 * 1024

async function readStreamBounded(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let out = ''
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done)
        break
      if (!value)
        continue
      const remaining = maxBytes - bytes
      if (remaining > 0) {
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value
        out += decoder.decode(slice, { stream: true })
        bytes += slice.byteLength
      }
    }
    out += decoder.decode()
  }
  catch {
    // Stream closed on kill.
  }
  finally {
    try {
      reader.releaseLock()
    }
    catch {
      // Ignore.
    }
  }
  return out
}

function sshControlArgs(): string[] {
  if (process.platform === 'win32')
    return []
  // macOS limits Unix domain socket sun_path to 104 bytes; `/var/folders/.../T/tb-ssh-.../%C` can exceed 104 bytes.
  const base = process.platform === 'darwin' ? '/tmp' : tmpdir()
  const uid = process.getuid?.()
  const dir = join(base, `tb-ssh-${uid ?? 'u'}`)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const st = lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink() || (uid !== undefined && st.uid !== uid))
      return []
    chmodSync(dir, 0o700)
  }
  catch {
    return []
  }
  const controlPath = join(dir, '%C')
  // `%C` expands to 40 hex chars; keep well below 104-byte Unix socket limit.
  if (Buffer.byteLength(dir, 'utf8') + 1 + 40 >= 100)
    return []
  return ['-o', 'ControlMaster=auto', '-o', 'ControlPersist=60', '-o', `ControlPath=${controlPath}`]
}

async function capture(command: string[], timeoutMs = 15_000, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted)
    throw new Error(`${command[0]} was cancelled.`)
  const proc = Bun.spawn(command, {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: sessionEnvironment(ownEnvKeys()),
    windowsHide: true,
  })
  let timedOut = false
  let killEscalation: ReturnType<typeof setTimeout> | undefined
  const killHard = (): void => {
    killProcessTree(proc, 'SIGTERM')
    killEscalation = setTimeout(() => {
      killProcessTree(proc, 'SIGKILL')
    }, 1000)
    killEscalation.unref?.()
  }
  const onAbort = (): void => killHard()
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    killHard()
  }, timeoutMs)
  timer.unref?.()
  try {
    const [out, err, code] = await Promise.all([
      readStreamBounded(proc.stdout, MAX_CAPTURE_BYTES),
      readStreamBounded(proc.stderr, MAX_CAPTURE_BYTES),
      proc.exited,
    ])
    if (timedOut)
      throw new Error(`${command[0]} timed out after ${timeoutMs} ms.`)
    if (signal?.aborted)
      throw new Error(`${command[0]} was cancelled.`)
    if (code !== 0)
      throw new Error(err.trim().split(/\r?\n/).slice(-2).join(' ') || `${command[0]} exited ${code}`)
    return out
  }
  finally {
    clearTimeout(timer)
    if (killEscalation)
      clearTimeout(killEscalation)
    signal?.removeEventListener('abort', onAbort)
  }
}

/** Prefix a discovery command so it runs on an SSH host instead of here, reusing SSH ControlMaster on POSIX. */
function over(ssh: Pick<SshTarget, 'host' | 'user' | 'port' | 'identityFile' | 'jump'> | undefined, command: string[]): string[] {
  return ssh ? ['ssh', ...sshControlArgs(), ...sshArguments(ssh), '--', command.map(shellQuote).join(' ')] : command
}

export interface ContainerSummary { id: string, name: string, image: string, status: string, workdir?: string }

export async function listContainers(ssh?: Parameters<typeof over>[0], signal?: AbortSignal): Promise<ContainerSummary[]> {
  const out = await capture(over(ssh, ['docker', 'ps', '--format', '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}']), 15_000, signal)
  return out.split(/\r?\n/).filter(Boolean).map((line) => {
    const [id = '', name = '', image = '', status = ''] = line.split('\t')
    return { id, name, image, status }
  })
}

/** Where a container starts its processes, which is usually where the app lives. */
export async function containerWorkdir(container: string, ssh?: Parameters<typeof over>[0], signal?: AbortSignal): Promise<string | undefined> {
  const out = await capture(over(ssh, ['docker', 'inspect', '--format', '{{.Config.WorkingDir}}', '--', container]), 15_000, signal)
  return out.trim() || undefined
}

function kubeBase(locator: Pick<KubeLocator, 'kubeconfig' | 'context'>, expandHome: boolean): string[] {
  return ['kubectl', ...kubeSelectionArgs(locator, { expandHome })]
}

export async function listKubeContexts(kubeconfig?: string, ssh?: Parameters<typeof over>[0], signal?: AbortSignal): Promise<string[]> {
  const out = await capture(over(ssh, [...kubeBase({ kubeconfig }, !ssh), 'config', 'get-contexts', '-o', 'name']), 15_000, signal)
  return out.split(/\r?\n/).filter(Boolean)
}

export async function listKubeNamespaces(locator: Pick<KubeLocator, 'kubeconfig' | 'context'>, ssh?: Parameters<typeof over>[0], signal?: AbortSignal): Promise<string[]> {
  const out = await capture(over(ssh, [...kubeBase(locator, !ssh), 'get', 'namespaces', '-o', 'jsonpath={range .items[*]}{.metadata.name}{"\\n"}{end}']), 15_000, signal)
  return out.split(/\r?\n/).filter(Boolean)
}

export interface PodSummary { name: string, phase: string, containers: string[] }

export async function listKubePods(locator: Pick<KubeLocator, 'kubeconfig' | 'context' | 'namespace'>, ssh?: Parameters<typeof over>[0], signal?: AbortSignal): Promise<PodSummary[]> {
  const out = await capture(over(ssh, [
    ...kubeBase(locator, !ssh),
    ...(locator.namespace ? ['--namespace', locator.namespace] : []),
    'get',
    'pods',
    '-o',
    'jsonpath={range .items[*]}{.metadata.name}{"\\t"}{.status.phase}{"\\t"}{range .spec.containers[*]}{.name}{","}{end}{"\\n"}{end}',
  ]), 15_000, signal)
  return out.split(/\r?\n/).filter(Boolean).map((line) => {
    const [name = '', phase = '', containers = ''] = line.split('\t')
    return { name, phase, containers: containers.split(',').filter(Boolean) }
  })
}
