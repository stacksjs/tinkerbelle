import { Action } from '@stacksjs/actions/runtime'
import { buildPurchaseCookie, siteOrigin, startCheckout } from '../../Billing/checkout'

const RATE_WINDOW_MS = 60_000
const RATE_MAX_PER_IP = 10
const rateBuckets = new Map<string, number[]>()

function isRateLimited(ip: string): boolean {
  const now = Date.now()
  const recent = (rateBuckets.get(ip) ?? []).filter(ts => now - ts < RATE_WINDOW_MS)
  if (recent.length >= RATE_MAX_PER_IP) {
    rateBuckets.set(ip, recent)
    return true
  }
  recent.push(now)
  rateBuckets.set(ip, recent)
  if (rateBuckets.size > 2000) {
    for (const [key, list] of rateBuckets) {
      if (!list.some(ts => now - ts < RATE_WINDOW_MS))
        rateBuckets.delete(key)
    }
  }
  return false
}

function isSameOriginPost(request: Request): boolean {
  const reqOrigin = new URL(request.url).origin
  const configured = siteOrigin()
  const allowed = new Set([reqOrigin, ...(configured ? [configured] : [])])
  const fetchSite = request.headers.get('sec-fetch-site')
  if (fetchSite !== null && fetchSite !== 'same-origin' && fetchSite !== 'none')
    return false
  const origin = request.headers.get('origin')
  if (origin)
    return allowed.has(origin)
  const referer = request.headers.get('referer')
  if (referer) {
    try {
      return allowed.has(new URL(referer).origin)
    }
    catch {
      return false
    }
  }
  return false
}

async function readPlanFromRequest(request: Request): Promise<unknown> {
  const ct = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
  try {
    if (ct === 'application/json') {
      const parsed = await request.json() as { plan?: unknown }
      return parsed?.plan
    }
    if (ct === 'application/x-www-form-urlencoded' || ct === 'multipart/form-data') {
      const form = await request.formData()
      return form.get('plan')
    }
  }
  catch {
    return undefined
  }
  return undefined
}

function clientIpForRateLimit(request: Request): string {
  // Never trust spoofable CF-Connecting-IP unless an explicit trusted proxy header is configured.
  const forwarded = request.headers.get('x-forwarded-for')
  if (forwarded) {
    // Take the rightmost non-loopback address added by the fronting proxy (rpx/ALB),
    // falling back to the last entry so a client cannot bypass limits by prepending fake IPs.
    const hops = forwarded.split(',').map(part => part.trim()).filter(Boolean)
    for (let i = hops.length - 1; i >= 0; i--) {
      const hop = hops[i]!
      if (hop !== '127.0.0.1' && hop !== '::1' && hop !== '::ffff:127.0.0.1')
        return hop
    }
    if (hops.length)
      return hops[hops.length - 1]!
  }
  const realIp = request.headers.get('x-real-ip')?.trim()
  if (realIp)
    return realIp
  return 'unknown'
}

export async function handleCheckoutRequest(request: Request): Promise<Response> {
  if (!isSameOriginPost(request)) {
    return new Response(JSON.stringify({ error: 'Forbidden: cross-origin checkout request rejected.' }), {
      status: 403,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  const ip = clientIpForRateLimit(request)
  if (isRateLimited(ip)) {
    return new Response(JSON.stringify({ error: 'Too many checkout attempts. Please wait a minute and try again.' }), {
      status: 429,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '60' },
    })
  }

  const plan = await readPlanFromRequest(request)
  const outcome = await startCheckout(plan)
  const wantsJson = (request.headers.get('accept') ?? '').includes('application/json')

  if (outcome.kind === 'unknown-plan')
    return new Response(JSON.stringify({ error: 'Unknown plan.' }), { status: 404, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
  if (outcome.kind === 'closed')
    return new Response(JSON.stringify({ error: 'Checkout is not open yet.' }), { status: 409, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
  if (outcome.kind === 'unavailable') {
    console.error(`[checkout] ${String(plan)}: ${outcome.reason}`)
    return new Response(JSON.stringify({ error: 'Checkout is not available right now. Nothing was charged.' }), { status: 503, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
  }

  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
  const secure = request.url.startsWith('https://')
    || forwardedProto === 'https'
    || siteOrigin().startsWith('https://')
  const headers = new Headers({ 'cache-control': 'no-store' })
  if (outcome.reference)
    headers.set('set-cookie', buildPurchaseCookie(outcome.reference, secure))

  if (wantsJson) {
    headers.set('content-type', 'application/json; charset=utf-8')
    return new Response(JSON.stringify({ url: outcome.url }), { status: 200, headers })
  }
  headers.set('location', outcome.url)
  return new Response(null, { status: 303, headers })
}

/**
 * `POST /api/checkout`: creates a hosted checkout session for a paid plan.
 */
export default new Action({
  name: 'CheckoutAction',
  description: 'Starts a hosted Pro license checkout session on POST.',
  method: 'POST',

  handle(request: RequestInstance) {
    return handleCheckoutRequest(request as unknown as Request)
  },
})
