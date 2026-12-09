import type { WebviewAgentModule } from '@stacksjs/desktop-build'
import type { TinkerBelle } from '../TinkerBelle/core'
import { existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createTinkerBelle } from '../TinkerBelle/core'

/**
 * TinkerBelle inside the framework's desktop launcher.
 *
 * The launcher owns the port, the single instance, the window's session
 * cookie and the Host check. This module hands every request to the same
 * core the development server uses, and turns "the app was opened on a
 * folder" into an open connection.
 */

let tinkerbelle: Promise<TinkerBelle> | undefined

/** The first argument that is a directory: `tinkerbelle ./my-app`. */
function projectIn(args: string[] = [], cwd = process.cwd()): string | undefined {
  for (const argument of args) {
    if (!argument || argument.startsWith('-'))
      continue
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

/** Extract a license key from a `tinkerbelle://activate?key=...` deep link. */
function activationKeyFromUrl(rawUrl?: string): string | undefined {
  if (!rawUrl)
    return undefined
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'tinkerbelle:')
      return undefined
    const action = (parsed.hostname || parsed.pathname.replace(/^\/+/, '')).toLowerCase()
    if (action !== 'activate')
      return undefined
    const key = parsed.searchParams.get('key')?.trim()
    return key || undefined
  }
  catch {
    return undefined
  }
}

export default {
  async start({ origin, dataDir, launch }) {
    const pending = createTinkerBelle({ origin: () => origin, storePath: join(dataDir, 'tinkerbelle.sqlite') })
    tinkerbelle = pending
    let instance: TinkerBelle
    try {
      instance = await pending
    }
    catch (error) {
      if (tinkerbelle === pending)
        tinkerbelle = undefined
      throw error
    }
    const key = activationKeyFromUrl(launch?.url)
    if (key)
      instance.setPendingActivationKey(key)
    const project = projectIn(launch?.args, launch?.cwd)
    if (project)
      await instance.open({ kind: 'local', path: project })
  },

  async fetch(request) {
    return tinkerbelle ? (await tinkerbelle).handle(request) : undefined
  },

  // A second `tinkerbelle <path>` or `tinkerbelle://activate?key=...` while the app is open.
  async secondInstance({ args, cwd, url }) {
    if (!tinkerbelle)
      return
    const instance = await tinkerbelle
    const key = activationKeyFromUrl(url)
    if (key)
      instance.setPendingActivationKey(key)
    const project = projectIn(args, cwd)
    if (project)
      await instance.open({ kind: 'local', path: project })
  },

  async stop() {
    const instance = tinkerbelle ? await tinkerbelle.catch(() => undefined) : undefined
    tinkerbelle = undefined
    await instance?.stop()
  },
} satisfies WebviewAgentModule
