import type { SecretStore } from './ai'
import type { ProFeature } from './build'
import type { Store } from './store'
import { hostname } from 'node:os'
import process from 'node:process'
import { BUILD_DATE, LICENSE_ENDPOINT, LICENSE_PUBLIC_KEYS, PRO_FEATURES, PRO_OPEN_BETA, SITE, VERSION } from './build'

/**
 * Whether Pro features are unlocked on this machine, and the license behind it.
 *
 * The rules live in the framework's license client: a token signed by the
 * site, checked against the public keys in this build, works offline, and for
 * a standard license covers the builds released while its updates ran. This
 * file is the part that is TinkerBelle's: where the token is kept (the keychain),
 * what identifies this device, and what the app does while licenses are not
 * yet on sale.
 */

export interface Standing {
  licensed: boolean
  pro: boolean
  tier: string | null
  reason: string
  updatesUntil: string | null
  expiresAt: string | null
  lastCheckedAt: string | null
  checkBy?: string | null
  clockSkewed?: boolean
  offline: boolean
}

export interface Entitlements {
  pro: boolean
  /** Why Pro is or is not unlocked, for the app to say. */
  source: 'license' | 'beta' | 'none'
  standing: Standing | null
  version: string
  buildDate: string
  /** The app's website, where its changelog, pricing and legal pages are. */
  site: string
  /** Non-fatal diagnostic message if standing or release check hit a transient error. */
  error?: string
}

interface LicenseClient {
  activate: (key: string, device: { id: string, name?: string, platform?: string, appVersion?: string }) => Promise<{ ok: true, standing: Standing } | { ok: false, reason: string, message: string, devices?: Array<{ name: string | null, platform: string | null, lastSeenAt: string | null }> }>
  standing: () => Promise<Standing>
  release: (options?: { localOnly?: boolean }) => Promise<{ ok?: boolean, message?: string } | unknown>
}

type ClientFactory = (options: {
  endpoint: string
  publicKeys: Record<string, string>
  buildDate: string
  storage: { get: (name: string) => Promise<string | null>, set: (name: string, value: string) => Promise<void>, delete: (name: string) => Promise<void> }
}) => LicenseClient

export interface LicensingOptions {
  /** Replaces the framework client. For tests. */
  createClient?: ClientFactory
  publicKeys?: Record<string, string>
  endpoint?: string
  openBeta?: boolean
  buildDate?: string
}

export class ProRequired extends Error {
  constructor(public feature: ProFeature) {
    const label = PRO_FEATURES[feature]
    const verb = feature === 'mcp' ? 'needs' : 'need'
    super(`${label} ${verb} a TinkerBelle Pro license. Local projects and the sandbox are free.`)
    this.name = 'ProRequired'
  }
}

export class Licensing {
  private client: Promise<LicenseClient | null> | undefined
  private cached: { at: number, ttlMs: number, value: Entitlements } | undefined
  private lastVerifiedStanding: Standing | null = null
  private inflightEntitlements: Promise<Entitlements> | undefined
  private generation = 0

  constructor(private store: Store, private secrets: SecretStore, private options: LicensingOptions = {}) {}

  /** A random id made once for this install. Only its hash is ever sent. */
  deviceId(): string {
    const raw = this.store.setting<unknown>('device.id', '')
    let id = typeof raw === 'string' && raw.trim().length >= 8 ? raw.trim() : ''
    if (!id) {
      id = crypto.randomUUID()
      this.store.setSetting('device.id', id)
    }
    return id
  }

  private keys(): Record<string, string> {
    return this.options.publicKeys ?? LICENSE_PUBLIC_KEYS
  }

  private load(): Promise<LicenseClient | null> {
    if (!this.client) {
      const pending = (async () => {
        // With no public key nothing can be verified, so there is no client to ask.
        if (Object.keys(this.keys()).length === 0)
          return null
        const create = this.options.createClient
          ?? ((await import('@stacksjs/commerce/licensing/client')) as unknown as { createLicenseClient: ClientFactory }).createLicenseClient
        return create({
          endpoint: this.options.endpoint ?? LICENSE_ENDPOINT,
          publicKeys: this.keys(),
          buildDate: this.options.buildDate ?? BUILD_DATE,
          storage: {
            get: name => this.secrets.get(`license.${name}`),
            set: (name, value) => this.secrets.set(`license.${name}`, value),
            delete: name => this.secrets.delete(`license.${name}`),
          },
        })
      })()
      pending.catch(() => {
        if (this.client === pending)
          this.client = undefined
      })
      this.client = pending
    }
    return this.client
  }

  /** What the app may do. Cheap to call: the answer is kept for a minute (monotonic clock). */
  async entitlements(fresh = false): Promise<Entitlements> {
    if (!fresh && this.cached && performance.now() - this.cached.at < this.cached.ttlMs)
      return this.cached.value
    if (!fresh && this.inflightEntitlements)
      return this.inflightEntitlements
    if (fresh)
      this.generation++
    const myGen = this.generation
    const work = (async () => {
      const base = { version: VERSION, buildDate: this.options.buildDate ?? BUILD_DATE, site: SITE }
      let standing: Standing | null = null
      let transientError: string | undefined
      try {
        const client = await this.load()
        if (client)
          standing = await client.standing()
        if (standing?.pro)
          this.lastVerifiedStanding = standing
        else if (standing && !standing.pro)
          this.lastVerifiedStanding = null
      }
      catch (error) {
        transientError = error instanceof Error ? error.message : 'Could not check license status.'
        // Preserve previously verified offline standing on transient errors rather than locking out Pro users for 60s.
        standing = this.lastVerifiedStanding ? { ...this.lastVerifiedStanding, offline: true } : null
      }
      const openBeta = this.options.openBeta ?? PRO_OPEN_BETA
      const value: Entitlements = standing?.pro
        ? { ...base, pro: true, source: 'license', standing, ...(transientError ? { error: transientError } : {}) }
        : openBeta
          ? { ...base, pro: true, source: 'beta', standing, ...(transientError ? { error: transientError } : {}) }
          : { ...base, pro: false, source: 'none', standing, ...(transientError ? { error: transientError } : {}) }
      if (myGen === this.generation)
        this.cached = { at: performance.now(), ttlMs: transientError ? 5_000 : 60_000, value }
      return value
    })()
    this.inflightEntitlements = work
    try {
      return await work
    }
    finally {
      if (this.inflightEntitlements === work)
        this.inflightEntitlements = undefined
    }
  }

  /** Throws `ProRequired` unless Pro is unlocked. The one check every paid feature makes. */
  async require(feature: ProFeature): Promise<void> {
    if (!(await this.entitlements()).pro)
      throw new ProRequired(feature)
  }

  async activate(key: string): Promise<{ ok: true, entitlements: Entitlements } | { ok: false, reason: string, message: string, devices?: unknown[] }> {
    let client: LicenseClient | null
    try {
      client = await this.load()
    }
    catch (error) {
      return { ok: false, reason: 'unavailable', message: error instanceof Error ? error.message : 'Could not initialize the license client.' }
    }
    if (!client) {
      const openBeta = this.options.openBeta ?? PRO_OPEN_BETA
      return {
        ok: false,
        reason: 'not-open',
        message: openBeta
          ? 'Licenses are not on sale yet. Every feature is open during the beta.'
          : 'License activation is not configured in this build.',
      }
    }
    const trimmed = key.trim()
    if (!trimmed)
      return { ok: false, reason: 'empty', message: 'Enter your license key.' }
    try {
      const result = await client.activate(trimmed, { id: this.deviceId(), name: hostname(), platform: process.platform, appVersion: VERSION })
      this.generation++
      this.cached = undefined
      if (!result.ok)
        return result
      return { ok: true, entitlements: await this.entitlements(true) }
    }
    catch (error) {
      return { ok: false, reason: 'network', message: error instanceof Error ? error.message : 'Could not reach the license server.' }
    }
  }

  /** Give this device's slot back, so the license can be used on another one. */
  async release(options: { localOnly?: boolean } = {}): Promise<Entitlements> {
    let releaseError: string | undefined
    try {
      const client = await this.load()
      const outcome = await client?.release(options.localOnly ? { localOnly: true } : undefined)
      if (outcome && typeof outcome === 'object' && 'ok' in outcome && (outcome as { ok?: unknown }).ok === false) {
        const msg = (outcome as { message?: unknown }).message
        releaseError = typeof msg === 'string' && msg ? msg : 'Could not release this device on the license server.'
      }
      if (options.localOnly && releaseError) {
        // Fallback for older `@stacksjs/commerce` builds without `localOnly` support: clear keychain directly when requested.
        await this.secrets.delete('license.license').catch(() => {})
        releaseError = undefined
      }
    }
    catch (error) {
      if (options.localOnly) {
        await this.secrets.delete('license.license').catch(() => {})
      }
      else {
        releaseError = error instanceof Error ? error.message : 'Could not release this device on the license server.'
      }
    }
    this.generation++
    if (!releaseError)
      this.lastVerifiedStanding = null
    this.cached = undefined
    const next = await this.entitlements(true)
    return releaseError ? { ...next, error: releaseError } : next
  }
}
