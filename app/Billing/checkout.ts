import type { Plan } from './plans'
import { timingSafeEqual } from 'node:crypto'
import process from 'node:process'
import { CHECKOUT_OPEN, planById, PRODUCT_NAME } from './plans'

/**
 * Buying a TinkerBelle Pro license.
 *
 * The payment provider hosts the payment page; this site never sees a card.
 * A checkout carries a license purchase reference, the provider echoes it in
 * its webhook, and the framework's licensing issues the license once for that
 * reference and emails the key. The thank-you page reads the key by the same
 * reference. Nothing here is specific to one provider: it goes through the
 * configured payment driver.
 */

export type CheckoutOutcome =
  | { kind: 'redirect', url: string, reference?: string }
  | { kind: 'unknown-plan' }
  /** Checkout is not open: there is no build to sell yet. */
  | { kind: 'closed' }
  | { kind: 'unavailable', reason: string }

export interface CheckoutDeps {
  open: boolean
  origin: string
  /** A new license purchase reference for a tier. */
  reference: (tier: 'standard' | 'lifetime') => string
  /** Start a hosted checkout and answer where to send the buyer. */
  checkout: (request: { lines: Array<{ name: string, unitAmount: number, quantity: number }>, successUrl: string, cancelUrl: string, reference: string, metadata: Record<string, string> }) => Promise<{ url: string }>
}

export const PURCHASE_COOKIE = 'tb_purchase'

/** The public origin, from APP_URL, which may be written with or without a scheme. */
export function siteOrigin(appUrl = process.env.APP_URL ?? ''): string {
  const host = appUrl.trim().replace(/\/+$/, '')
  if (!host)
    return ''
  try {
    const parsed = new URL(/^https?:\/\//i.test(host) ? host : `https://${host}`)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
      return ''
    if (parsed.username || parsed.password)
      return ''
    return parsed.origin
  }
  catch {
    return ''
  }
}

async function liveDeps(): Promise<CheckoutDeps> {
  const { licensing } = await import('@stacksjs/commerce')
  const { paymentDriver } = await import('@stacksjs/payments')
  return {
    open: CHECKOUT_OPEN,
    origin: siteOrigin(),
    reference: tier => licensing.licensePurchaseReference({ tier }),
    // A buyer has no account here. The provider collects the address, and the
    // license is issued to it.
    checkout: request => paymentDriver().checkout({ id: `guest:${crypto.randomUUID()}` }, { mode: 'payment', currency: 'usd', automaticTax: true, allowPromotionCodes: true, ...request }),
  }
}

/** What a plan is sold as. Only the two paid plans are for sale. */
export function saleOf(plan: Plan | undefined): { tier: 'standard' | 'lifetime', name: string, unitAmount: number } | undefined {
  if (!plan || !plan.pro || plan.priceCents <= 0)
    return undefined
  if (plan.id !== 'standard' && plan.id !== 'lifetime')
    return undefined
  return { tier: plan.id, name: `${PRODUCT_NAME} ${plan.name}`, unitAmount: plan.priceCents }
}

function isPrivateOrMetadataHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'metadata.google.internal' || host === 'metadata.goog' || host === '169.254.169.254' || host === 'fd00:ec2::254')
    return true
  if (host.startsWith('169.254.') || host.startsWith('10.') || host.startsWith('192.168.') || /^172\.(?:1[6-9]|2\d|3[01])\./.test(host))
    return true
  return false
}

export function isSafeCheckoutUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    if (parsed.username || parsed.password)
      return false
    if (parsed.protocol === 'https:')
      return Boolean(parsed.hostname) && !isPrivateOrMetadataHost(parsed.hostname)
    if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'))
      return true
    return false
  }
  catch {
    return false
  }
}

export async function startCheckout(planId: unknown, deps?: CheckoutDeps): Promise<CheckoutOutcome> {
  const sale = saleOf(planById(planId))
  if (!sale)
    return { kind: 'unknown-plan' }

  let resolved: CheckoutDeps
  try {
    resolved = deps ?? await liveDeps()
  }
  catch (error) {
    return { kind: 'unavailable', reason: error instanceof Error ? error.message : String(error) }
  }
  if (!resolved.open)
    return { kind: 'closed' }
  if (!resolved.origin)
    return { kind: 'unavailable', reason: 'APP_URL is not set, so there is nowhere to return the buyer to.' }

  try {
    const reference = resolved.reference(sale.tier)
    const session = await resolved.checkout({
      lines: [{ name: sale.name, unitAmount: sale.unitAmount, quantity: 1 }],
      successUrl: `${resolved.origin}/thanks?purchase=${encodeURIComponent(reference)}`,
      cancelUrl: `${resolved.origin}/pricing`,
      reference,
      metadata: { product: 'tinkerbelle', tier: sale.tier },
    })
    if (!session.url)
      return { kind: 'unavailable', reason: 'The payment provider returned no page to send the buyer to.' }
    if (!isSafeCheckoutUrl(session.url))
      return { kind: 'unavailable', reason: 'The payment provider returned an unsafe redirect URL.' }
    return { kind: 'redirect', url: session.url, reference }
  }
  catch (error) {
    return { kind: 'unavailable', reason: error instanceof Error ? error.message : String(error) }
  }
}

/** Mask an email address for display on the thank-you page (`a***@example.com`). */
export function maskEmail(email: string): string {
  const trimmed = email.trim()
  const at = trimmed.indexOf('@')
  if (at <= 0 || at === trimmed.length - 1)
    return ''
  const local = trimmed.slice(0, at)
  const domain = trimmed.slice(at + 1)
  const visible = local.length <= 2 ? local[0]! : `${local[0]}${local[1]}`
  return `${visible}***@${domain}`
}

/** Build a short-lived HttpOnly cookie binding `/thanks?purchase=...` to the initiating browser. */
export function buildPurchaseCookie(reference: string, secure = true): string {
  const parts = [
    `${PURCHASE_COOKIE}=${encodeURIComponent(reference)}`,
    'Path=/thanks',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=3600',
  ]
  if (secure)
    parts.push('Secure')
  return parts.join('; ')
}

/** Verify the browser carries the matching `tb_purchase` cookie for `reference`. */
export function matchesPurchaseCookie(reference: string, cookieHeader: string | null | undefined): boolean {
  if (!reference || !cookieHeader)
    return false
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0)
      continue
    const name = part.slice(0, eq).trim()
    if (name !== PURCHASE_COOKIE)
      continue
    let val = ''
    try {
      val = decodeURIComponent(part.slice(eq + 1).trim())
    }
    catch {
      return false
    }
    const a = Buffer.from(val)
    const b = Buffer.from(reference)
    if (a.length === b.length && timingSafeEqual(a, b))
      return true
  }
  return false
}

export interface Thanks {
  /** The key, once the payment has been confirmed and the license issued. */
  licenseKey: string
  tier: string
  email: string
  /** Opens TinkerBelle on its license dialog with the key filled in. */
  activateUrl: string
}

export interface ThanksDeps {
  find: (reference: string) => Promise<{ key: string, tier: string, email?: string | null, status?: string, createdAt?: string | number | Date } | null | undefined>
  /** Maximum age of a license allowed to be displayed on `/thanks` (defaults to 24 hours when `createdAt` is present). */
  maxAgeMs?: number
}

const DEFAULT_THANKS_MAX_AGE_MS = 24 * 60 * 60 * 1000

async function findLiveLicenseWithTimestamp(reference: string): Promise<{ key: string, tier: string, email?: string | null, status?: string, createdAt?: string | number | Date } | null> {
  const { licensing } = await import('@stacksjs/commerce')
  const license = await licensing.findLicenseByPurchase(reference)
  if (!license)
    return null
  let createdAt: string | undefined
  try {
    const { db } = await import('@stacksjs/database/runtime')
    const row = await db.selectFrom('license_keys' as never)
      .where('id' as never, '=' as never, license.rowId as never)
      .select(['created_at'] as never)
      .executeTakeFirst() as { created_at?: string } | undefined
    if (row?.created_at)
      createdAt = row.created_at
  }
  catch {
    // If the timestamp column cannot be read, fail closed below.
  }
  return {
    key: license.key,
    tier: license.tier,
    email: license.email,
    status: license.status,
    createdAt,
  }
}

/**
 * What the thank-you page may say for a purchase reference. Null until the
 * provider has confirmed the payment: the page then says the key is on its
 * way by email instead of claiming a license that does not exist yet.
 */
export async function thanksFor(reference: unknown, deps?: ThanksDeps): Promise<Thanks | null> {
  if (typeof reference !== 'string' || !reference || reference.length > 200)
    return null
  try {
    const usingLive = !deps?.find
    const find = deps?.find ?? findLiveLicenseWithTimestamp
    const license = await find(reference)
    if (!license?.key || (license.status && license.status !== 'active' && license.status !== 'unassigned'))
      return null
    const maxAge = deps?.maxAgeMs ?? DEFAULT_THANKS_MAX_AGE_MS
    if (license.createdAt !== undefined) {
      const issuedAt = typeof license.createdAt === 'number'
        ? license.createdAt
        : new Date(license.createdAt).getTime()
      if (!Number.isFinite(issuedAt) || Date.now() - issuedAt > maxAge)
        return null
    }
    else if (usingLive) {
      // Fail closed in live mode when issuance timestamp cannot be verified.
      return null
    }
    return {
      licenseKey: license.key,
      tier: license.tier,
      email: license.email ?? '',
      activateUrl: `tinkerbelle://activate?key=${encodeURIComponent(license.key)}`,
    }
  }
  catch {
    return null
  }
}
