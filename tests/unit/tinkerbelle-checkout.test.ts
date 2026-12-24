import { describe, expect, test } from 'bun:test'
import {
  buildPurchaseCookie,
  isSafeCheckoutUrl,
  maskEmail,
  matchesPurchaseCookie,
  saleOf,
  siteOrigin,
  startCheckout,
  thanksFor,
} from '../../app/Billing/checkout'
import { planById } from '../../app/Billing/plans'
import { sanitizeChangelogHtml } from '../../resources/data/changelog'

function deps(overrides: Record<string, unknown> = {}) {
  const calls: any[] = []
  return {
    calls,
    value: {
      open: true,
      origin: 'https://tinkerbelle.app',
      reference: (tier: string) => `license:${tier}:abc`,
      checkout: async (request: any) => {
        calls.push(request)
        return { url: 'https://pay.example/session' }
      },
      ...overrides,
    } as any,
  }
}

describe('checkout', () => {
  test('only the two paid plans are for sale, at the price the plans list', () => {
    expect(saleOf(planById('standard'))).toEqual({ tier: 'standard', name: 'TinkerBelle Pro Standard', unitAmount: 3900 })
    expect(saleOf(planById('lifetime'))).toMatchObject({ tier: 'lifetime', unitAmount: 14900 })
    expect(saleOf(planById('free'))).toBeUndefined()
    expect(saleOf(planById('nope'))).toBeUndefined()
  })

  test('a paid plan starts a hosted checkout that carries the license reference both ways', async () => {
    const { calls, value } = deps()
    expect(await startCheckout('standard', value)).toEqual({ kind: 'redirect', url: 'https://pay.example/session', reference: 'license:standard:abc' })
    expect(calls[0]).toEqual({
      lines: [{ name: 'TinkerBelle Pro Standard', unitAmount: 3900, quantity: 1 }],
      successUrl: 'https://tinkerbelle.app/thanks?purchase=license%3Astandard%3Aabc',
      cancelUrl: 'https://tinkerbelle.app/pricing',
      reference: 'license:standard:abc',
      metadata: { product: 'tinkerbelle', tier: 'standard' },
    })
  })

  test('while checkout is closed nothing is started', async () => {
    const { calls, value } = deps({ open: false })
    expect(await startCheckout('lifetime', value)).toEqual({ kind: 'closed' })
    expect(calls).toEqual([])
  })

  test('an unknown or free plan is not found, and a provider failure charges nothing and says so', async () => {
    expect(await startCheckout('free', deps().value)).toEqual({ kind: 'unknown-plan' })
    expect(await startCheckout(undefined, deps().value)).toEqual({ kind: 'unknown-plan' })
    const failing = deps({ checkout: async () => { throw new Error('provider down') } })
    expect(await startCheckout('standard', failing.value)).toEqual({ kind: 'unavailable', reason: 'provider down' })
    expect(await startCheckout('standard', deps({ origin: '' }).value)).toMatchObject({ kind: 'unavailable' })
    const unsafe = deps({ checkout: async () => ({ url: 'javascript:alert(1)' }) })
    expect(await startCheckout('standard', unsafe.value)).toMatchObject({ kind: 'unavailable' })
  })

  test('the site origin is read with or without a scheme', () => {
    expect(siteOrigin('tinkerbelle.app/')).toBe('https://tinkerbelle.app')
    expect(siteOrigin('http://tinkerbelle.localhost')).toBe('http://tinkerbelle.localhost')
    expect(siteOrigin('')).toBe('')
  })
})

describe('the thank-you page', () => {
  test('shows the key only for a license that exists and is in good standing', async () => {
    const find = async (reference: string) => reference === 'paid' ? { key: 'AAAA-BBBB', tier: 'lifetime', email: 'a@b.test', status: 'active' } : reference === 'refunded' ? { key: 'CCCC', tier: 'standard', status: 'refunded' } : null
    expect(await thanksFor('paid', { find })).toEqual({ licenseKey: 'AAAA-BBBB', tier: 'lifetime', email: 'a@b.test', activateUrl: 'tinkerbelle://activate?key=AAAA-BBBB' })
    expect(await thanksFor('refunded', { find })).toBeNull()
    expect(await thanksFor('pending', { find })).toBeNull()
    expect(await thanksFor(undefined, { find })).toBeNull()
    expect(await thanksFor('x'.repeat(300), { find })).toBeNull()
  })

  test('a lookup that fails claims nothing', async () => {
    expect(await thanksFor('any', { find: async () => { throw new Error('db down') } })).toBeNull()
  })

  test('masks emails, validates purchase cookies, enforces thanks TTL, blocks unsafe checkout URLs, and allowlist-sanitizes changelog HTML', async () => {
    expect(maskEmail('chris@stacksjs.com')).toBe('ch***@stacksjs.com')
    expect(maskEmail('a@b.io')).toBe('a***@b.io')
    expect(maskEmail('invalid')).toBe('')

    const cookie = buildPurchaseCookie('license:standard:abc', true)
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('Path=/thanks')
    expect(matchesPurchaseCookie('license:standard:abc', cookie.split(';')[0])).toBe(true)
    expect(matchesPurchaseCookie('license:standard:other', cookie.split(';')[0])).toBe(false)

    expect(isSafeCheckoutUrl('https://checkout.stripe.com/c/pay/123')).toBe(true)
    expect(isSafeCheckoutUrl('https://169.254.169.254/latest')).toBe(false)
    expect(isSafeCheckoutUrl('https://user:pass@checkout.stripe.com/')).toBe(false)

    const oldDate = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
    expect(await thanksFor('old', { find: async () => ({ key: 'OLD-KEY', tier: 'standard', status: 'active', createdAt: oldDate }) })).toBeNull()

    const cleaned = sanitizeChangelogHtml('<p onclick="alert(1)">Hello</p><svg onload=alert(1)><script>x()</script></svg><a href="javascript:alert(1)" style="color:red">bad</a><a href="https://stacksjs.com">good</a><img src=x onerror=alert(1)>')
    expect(cleaned).not.toContain('onclick')
    expect(cleaned).not.toContain('<svg')
    expect(cleaned).not.toContain('<script')
    expect(cleaned).not.toContain('javascript:')
    expect(cleaned).not.toContain('<img')
    expect(cleaned).toContain('<p>Hello</p>')
    expect(cleaned).toContain('<a href="https://stacksjs.com" rel="noopener noreferrer">good</a>')
  })
})
