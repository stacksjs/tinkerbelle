import type { WebviewAgentModule } from '@stacksjs/desktop-build'
import type { SecretStore } from '../TinkerBelle/ai'
import type { TinkerBelle } from '../TinkerBelle/core'
import { existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createTinkerBelle } from '../TinkerBelle/core'
import { parseTinkerBelleUrl } from '../TinkerBelle/process'

/**
 * TinkerBelle inside the framework's desktop launcher.
 *
 * The launcher owns the port, the single instance, the window's session
 * cookie and the Host check. This module hands every request to the same
 * core the development server uses, and turns "the app was opened on a
 * folder" into an open connection.
 */

let tinkerbelle: Promise<TinkerBelle> | undefined
let ready: Promise<TinkerBelle> | undefined

/** The first argument that is a directory: `tinkerbelle ./my-app`. */
export function projectIn(args: string[] = [], cwd = process.cwd()): string | undefined {
  for (const argument of args) {
    if (!argument || argument.startsWith('-'))
      continue
    if (/^tinkerbelle:\/\//i.test(argument)) {
      const parsed = parseTinkerBelleUrl(argument, cwd)
      if (parsed?.projectPath)
        return parsed.projectPath
      continue
    }
    const path = resolve(cwd, argument)
    try {
      if (existsSync(path) && statSync(path).isDirectory())
        return path
    }
    catch {
      // Ignore unreadable or vanishing paths.
    }
  }
  return undefined
}

/** Extract and validate a license key from a `tinkerbelle://activate?key=...` deep link. */
export function activationKeyFromUrl(rawUrl?: string): string | undefined {
  return parseTinkerBelleUrl(rawUrl)?.activationKey
}

export default {
  async start(ctx) {
    const { origin, dataDir, launch } = ctx
    const extra = ctx as typeof ctx & { csrfToken?: string, secrets?: SecretStore }
    let resolveReady!: (instance: TinkerBelle) => void
    let rejectReady!: (error: unknown) => void
    const pendingReady = new Promise<TinkerBelle>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    ready = pendingReady

    const pending = createTinkerBelle({
      origin: () => origin,
      storePath: join(dataDir, 'tinkerbelle.sqlite'),
      ...(extra.csrfToken ? { csrfToken: extra.csrfToken } : {}),
      ...(extra.secrets ? { secrets: extra.secrets } : {}),
    })
    tinkerbelle = pending
    let instance: TinkerBelle
    try {
      instance = await pending
      const key = activationKeyFromUrl(launch?.url)
      if (key)
        instance.setPendingActivationKey(key)
      resolveReady(instance)
    }
    catch (error) {
      if (tinkerbelle === pending)
        tinkerbelle = undefined
      if (ready === pendingReady)
        ready = undefined
      rejectReady(error)
      throw error
    }

    // Open initial CLI project or `tinkerbelle://open?path=...` deep link asynchronously so slow boot does not block window spawn.
    const urlProject = parseTinkerBelleUrl(launch?.url, launch?.cwd)?.projectPath
    const project = urlProject ?? projectIn(launch?.args, launch?.cwd)
    if (project) {
      void instance.open({ kind: 'local', path: project }).catch((error) => {
        console.error(`[agent] initial project open: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
  },

  async fetch(request) {
    const pending = ready ?? tinkerbelle
    return pending ? (await pending).handle(request) : undefined
  },

  // A second `tinkerbelle <path>` or `tinkerbelle://open?...` / `tinkerbelle://activate?key=...` while the app is open.
  async secondInstance({ args, cwd, url }) {
    const pending = ready ?? tinkerbelle
    if (!pending)
      return
    const instance = await pending
    const parsedUrl = parseTinkerBelleUrl(url, cwd)
    if (parsedUrl?.activationKey)
      instance.setPendingActivationKey(parsedUrl.activationKey)
    const project = parsedUrl?.projectPath ?? projectIn(args, cwd)
    if (project)
      await instance.open({ kind: 'local', path: project })
  },

  async stop() {
    const pending = ready ?? tinkerbelle
    tinkerbelle = undefined
    ready = undefined
    const instance = pending ? await pending.catch(() => undefined) : undefined
    await instance?.stop()
  },
} satisfies WebviewAgentModule
