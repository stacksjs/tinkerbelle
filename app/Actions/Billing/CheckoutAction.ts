import process from 'node:process'
import { Action } from '@stacksjs/actions/runtime'
import { buildPurchaseCookie, siteOrigin, startCheckout } from '../../Billing/checkout'

function isSameOriginPost(request: Request): boolean {
  const reqOrigin = new URL(request.url).origin
  const configured = siteOrigin()
  const frontend = siteOrigin(process.env.FRONTEND_APP_URL ?? '')
  const allowed = new Set([
    reqOrigin,
    ...(configured ? [configured] : []),
    ...(frontend ? [frontend] : []),
  ])
  if (process.env.NODE_ENV !== 'production' && process.env.APP_ENV !== 'production') {
    allowed.add('http://localhost:3000')
    allowed.add('http://127.0.0.1:3000')
  }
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

function wantsJsonResponse(request: Request): boolean {
  const accept = (request.headers.get('accept') ?? '').toLowerCase()
  const ct = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
  if (accept.includes('application/json') && !accept.includes('text/html'))
    return true
  return ct === 'application/json' && !accept.includes('text/html')
}

function errorResponse(request: Request, status: number, message: string, redirectPath?: string): Response {
  if (!wantsJsonResponse(request) && redirectPath) {
    const target = `${redirectPath}${redirectPath.includes('?') ? '&' : '?'}error=${encodeURIComponent(message)}`
    return new Response(null, {
      status: 303,
      headers: { 'location': target, 'cache-control': 'no-store' },
    })
  }
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

export async function handleCheckoutRequest(request: Request): Promise<Response> {
  if (!isSameOriginPost(request)) {
    return errorResponse(request, 403, 'Forbidden: cross-origin checkout request rejected.')
  }

  const plan = await readPlanFromRequest(request)
  const planSlug = typeof plan === 'string' && /^[a-z0-9-]+$/i.test(plan) ? plan : ''
  const outcome = await startCheckout(plan)
  const wantsJson = wantsJsonResponse(request)

  if (outcome.kind === 'unknown-plan')
    return errorResponse(request, 404, 'Unknown plan.', '/pricing')
  if (outcome.kind === 'closed')
    return errorResponse(request, 409, 'Checkout is not open yet.', planSlug ? `/checkout/${encodeURIComponent(planSlug)}` : '/pricing')
  if (outcome.kind === 'unavailable') {
    console.error(`[checkout] ${String(plan)}: ${outcome.reason}`)
    return errorResponse(request, 503, 'Checkout is not available right now. Nothing was charged.', planSlug ? `/checkout/${encodeURIComponent(planSlug)}` : '/pricing')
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
