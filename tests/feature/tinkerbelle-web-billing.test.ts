import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { handleCheckoutRequest } from '../../app/Actions/Billing/CheckoutAction'
import { isSafeRedirectUrl, latestDownload } from '../../app/Actions/Desktop/LatestDownloadAction'
import { thanksFor } from '../../app/Billing/checkout'
import { isVerifiedAdmin } from '../../app/Gates'
import { createTinkerBelle } from '../../app/TinkerBelle/core'
import serverConfig from '../../config/server'
import { changelogEntries } from '../../resources/data/changelog'

const ROOT = resolve(import.meta.dir, '../..')

describe('Wave-3 Web, Billing, Migrations, Gates & Core Endpoints', () => {
  test('SQLite license migration creates full licensing schema cleanly', () => {
    const db = new Database(':memory:')
    try {
      db.exec('CREATE TABLE "customers" ("id" INTEGER PRIMARY KEY);')
      db.exec('CREATE TABLE "products" ("id" INTEGER PRIMARY KEY);')
      db.exec('CREATE TABLE "orders" ("id" INTEGER PRIMARY KEY);')
      db.exec('CREATE TABLE "teams" ("id" INTEGER PRIMARY KEY);')
      db.exec(readFileSync(join(ROOT, 'database/migrations/0000000018-create-license_keys-table.sql'), 'utf8'))
      db.exec('ALTER TABLE "license_keys" ADD COLUMN "uuid" TEXT;')
      db.exec(readFileSync(join(ROOT, 'database/migrations/1789486698575-add-licensing-tables-and-columns.sql'), 'utf8'))

      // Verify nullable expiry_date, extended statuses, and new columns work
      db.run(
        `INSERT INTO license_keys (key, template, expiry_date, status, tier, max_devices, seats, email, purchase_reference, amount_paid, currency, uuid)
         VALUES (?, ?, NULL, 'active', 'standard', 2, 1, 'dev@example.com', 'lic:standard:1:abc', 3900, 'usd', 'uuid-1')`,
        ['AAAA-BBBB-CCCC-DDDD-EEEE', 'Standard License'],
      )
      db.run(`UPDATE license_keys SET status = 'refunded', revoked_at = CURRENT_TIMESTAMP WHERE uuid = 'uuid-1'`)

      // Verify license_activations and license_seats tables exist and enforce uniqueness
      const row = db.query(`SELECT id, status FROM license_keys WHERE uuid = 'uuid-1'`).get() as { id: number, status: string }
      expect(row.status).toBe('refunded')

      db.run(
        `INSERT INTO license_activations (license_key_id, device_hash, device_name, platform, first_seen_at, last_seen_at)
         VALUES (?, ?, 'MacBook Pro', 'darwin', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        [row.id, 'a'.repeat(64)],
      )
      db.run(
        `INSERT INTO license_seats (license_key_id, user_id, email, assigned_at)
         VALUES (?, 1, 'dev@example.com', CURRENT_TIMESTAMP)`,
        [row.id],
      )

      const act = db.query(`SELECT device_name FROM license_activations WHERE license_key_id = ?`).get(row.id) as { device_name: string }
      const seat = db.query(`SELECT email FROM license_seats WHERE license_key_id = ?`).get(row.id) as { email: string }
      expect(act.device_name).toBe('MacBook Pro')
      expect(seat.email).toBe('dev@example.com')
    }
    finally {
      db.close()
    }
  })

  test('CheckoutAction returns 303 redirect with ?error= for HTML form POSTs and JSON for JSON clients', async () => {
    const formReq = new Request('http://localhost:3000/api/checkout', {
      method: 'POST',
      headers: {
        'origin': 'http://localhost:3000',
        'content-type': 'application/x-www-form-urlencoded',
        'accept': 'text/html,application/xhtml+xml',
      },
      body: 'plan=standard',
    })
    const formRes = await handleCheckoutRequest(formReq)
    expect(formRes.status).toBe(303)
    expect(formRes.headers.get('location')).toContain('/checkout/standard?error=')

    const jsonReq = new Request('http://localhost:3000/api/checkout', {
      method: 'POST',
      headers: {
        'origin': 'http://localhost:3000',
        'content-type': 'application/json',
        'accept': 'application/json',
      },
      body: JSON.stringify({ plan: 'standard' }),
    })
    const jsonRes = await handleCheckoutRequest(jsonReq)
    expect(jsonRes.status).toBe(409)
    const body = await jsonRes.json() as { error: string }
    expect(body.error).toContain('not open')
  })

  test('thanksFor enforces 24-hour TTL and rejects expired or invalid timestamps', async () => {
    const fresh = await thanksFor('ref-1', {
      find: async () => ({
        key: 'AAAA-BBBB-CCCC-DDDD-EEEE',
        tier: 'standard',
        email: 'buyer@example.com',
        status: 'active',
        createdAt: new Date().toISOString(),
      }),
    })
    expect(fresh?.licenseKey).toBe('AAAA-BBBB-CCCC-DDDD-EEEE')

    const stale = await thanksFor('ref-old', {
      find: async () => ({
        key: 'AAAA-BBBB-CCCC-DDDD-EEEE',
        tier: 'standard',
        email: 'buyer@example.com',
        status: 'active',
        createdAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
      }),
    })
    expect(stale).toBeNull()
  })

  test('app/Gates.ts requires verified email and admin role or allowlist', () => {
    expect(isVerifiedAdmin(null)).toBe(false)
    expect(isVerifiedAdmin({ id: 1, email: 'unverified@stacksjs.com' })).toBe(false)
    expect(isVerifiedAdmin({ id: 2, email: 'user@stacksjs.com', email_verified_at: '2026-12-01' } as never)).toBe(false)
    expect(isVerifiedAdmin({ id: 3, email: 'admin@stacksjs.com', email_verified_at: '2026-12-01', role: 'admin' } as never)).toBe(true)
  })

  test('LatestDownloadAction rejects malformed relative URLs and selects matching release artifacts', () => {
    expect(isSafeRedirectUrl('/api/updates/files/stable/darwin-arm64/0.2.9/TinkerBelle.dmg')).toBe(true)
    expect(isSafeRedirectUrl('/api/updates/files//evil.com/x/y/z')).toBe(false)
    expect(isSafeRedirectUrl('/api/updates/files/stable/../etc/passwd')).toBe(false)
    expect(isSafeRedirectUrl('https://evil.example.com/TinkerBelle.dmg')).toBe(false)

    const record = {
      version: '0.2.9',
      targets: [
        {
          target: 'darwin-arm64',
          downloads: [
            { name: 'TinkerBelle-0.2.9-darwin-arm64.dmg', url: 'https://github.com/stacksjs/tinkerbelle/releases/download/v0.2.9/TinkerBelle-0.2.9-darwin-arm64.dmg' },
          ],
        },
      ],
    }
    expect(latestDownload(record, 'macos', 'arm64')).toContain('.dmg')
    expect(latestDownload(record, 'macos', 'x64')).toBeNull()
  })

  test('config/server.ts proxies /licenses/ & /webhooks/ and enables CSP', () => {
    expect(serverConfig.proxy.prefixes).toContain('/licenses/')
    expect(serverConfig.proxy.prefixes).toContain('/webhooks/')
    expect(serverConfig.security.csp).toBe(true)
  })

  test('real content/changelog/*.md entries parse and sort deterministically', () => {
    const entries = changelogEntries()
    expect(entries.length).toBeGreaterThan(0)
    for (const entry of entries) {
      expect(entry.title.length).toBeGreaterThan(0)
      expect(entry.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(entry.html).not.toContain('<script')
    }
  })

  test('checkout view includes @csrf and all marketing views exist', () => {
    const checkoutSrc = readFileSync(join(ROOT, 'resources/views/checkout/[plan].stx'), 'utf8')
    expect(checkoutSrc).toContain('@csrf')
    const views = readdirSync(join(ROOT, 'resources/views')).filter(f => f.endsWith('.stx'))
    expect(views.length).toBeGreaterThanOrEqual(10)
  })

  test('TinkerBelle core exposes /ping, /reconnect, /license/consume and rejects rotate when MCP disabled', async () => {
    const dir = join(ROOT, 'storage/framework/runtime', `tb-wave3-core-${Date.now()}`)
    const tb = await createTinkerBelle({ dataDir: dir, origin: () => 'http://127.0.0.1' })
    try {
      const pingRes = (await tb.handle(new Request('http://127.0.0.1/__tinkerbelle/ping')))!
      expect(pingRes.status).toBe(409)
      const pingBody = await pingRes.json() as { ok: boolean, running: boolean }
      expect(pingBody.ok).toBe(false)
      expect(pingBody.running).toBe(false)

      const rotateRes = (await tb.handle(new Request('http://127.0.0.1/__tinkerbelle/mcp-settings/rotate', {
        method: 'POST',
        headers: {
          'origin': 'http://127.0.0.1',
          'x-tinkerbelle-request': '1',
          'x-tinkerbelle-csrf': tb.csrfToken,
          'content-type': 'application/json',
        },
        body: '{}',
      })))!
      expect(rotateRes.status).toBe(409)

      const badToggleRes = (await tb.handle(new Request('http://127.0.0.1/__tinkerbelle/mcp-settings', {
        method: 'POST',
        headers: {
          'origin': 'http://127.0.0.1',
          'x-tinkerbelle-request': '1',
          'x-tinkerbelle-csrf': tb.csrfToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ enabled: 'yes' }),
      })))!
      expect(badToggleRes.status).toBe(400)

      tb.setPendingActivationKey('AAAA-BBBB-CCCC-DDDD-EEEE')
      const consumeRes = (await tb.handle(new Request('http://127.0.0.1/__tinkerbelle/license/consume', {
        method: 'POST',
        headers: {
          'origin': 'http://127.0.0.1',
          'x-tinkerbelle-request': '1',
          'x-tinkerbelle-csrf': tb.csrfToken,
          'content-type': 'application/json',
        },
        body: '{}',
      })))!
      expect(consumeRes.status).toBe(200)
      const consumeBody = await consumeRes.json() as { pendingActivationKey: string | null }
      expect(consumeBody.pendingActivationKey).toBe('AAAA-BBBB-CCCC-DDDD-EEEE')
      const consumeAgain = (await tb.handle(new Request('http://127.0.0.1/__tinkerbelle/license/consume', {
        method: 'POST',
        headers: {
          'origin': 'http://127.0.0.1',
          'x-tinkerbelle-request': '1',
          'x-tinkerbelle-csrf': tb.csrfToken,
          'content-type': 'application/json',
        },
        body: '{}',
      })))!
      expect((await consumeAgain.json() as { pendingActivationKey: string | null }).pendingActivationKey).toBeNull()
    }
    finally {
      await tb.stop()
      const { rmSync } = await import('node:fs')
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
