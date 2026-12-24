import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'

const DESKTOP_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self' blob: data:",
  "child-src 'self' blob: data:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ')

/**
 * Serves desktop views embedded in the desktop bundle.
 *
 * Text views can be stored as raw UTF-8 (`text`) so the outer zstd-19 bundle
 * compresses them in one pass without gzip-inside-zstd double compression,
 * while lazily gzip-compressing on first request; binary/legacy assets can
 * supply `gzipBase64`.
 */

export interface EmbeddedGzipAsset {
  readonly contentType: string
  readonly gzipBase64?: string
  readonly text?: string
}

function acceptsGzip(header: string | null): boolean {
  if (!header)
    return false
  let gzip: number | undefined
  let wildcard = 0
  for (const offer of header.split(',')) {
    const [coding, weight] = offer.trim().toLowerCase().split(/\s*;\s*/, 2)
    if (coding !== 'gzip' && coding !== '*')
      continue
    const quality = weight === undefined ? 1 : Number(weight.match(/^q\s*=\s*([01](?:\.\d{0,3})?)$/)?.[1])
    if (quality < 0 || quality > 1 || Number.isNaN(quality))
      continue
    if (coding === 'gzip')
      gzip = quality
    else
      wildcard = quality
  }
  return (gzip ?? wildcard) > 0
}

export function createCompressedViewsHandler(
  assets: Record<string, EmbeddedGzipAsset>,
): (request: Request) => Response | undefined {
  const gzCache = new Map<string, Uint8Array<ArrayBuffer>>()
  const rawCache = new Map<string, Uint8Array<ArrayBuffer>>()
  const etagCache = new Map<string, string>()

  const getEtag = (key: string, asset: EmbeddedGzipAsset): string => {
    let etag = etagCache.get(key)
    if (!etag) {
      const source = asset.text !== undefined ? asset.text : (asset.gzipBase64 ?? '')
      etag = `"${createHash('sha256').update(source).digest('hex').slice(0, 16)}"`
      etagCache.set(key, etag)
    }
    return etag
  }

  const toArrayBufferView = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
    if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength)
      return new Uint8Array(bytes.buffer)
    const out = new Uint8Array(bytes.byteLength)
    out.set(bytes)
    return out
  }

  const getRaw = (key: string, asset: EmbeddedGzipAsset): Uint8Array<ArrayBuffer> => {
    let bytes = rawCache.get(key)
    if (!bytes) {
      bytes = asset.text !== undefined
        ? toArrayBufferView(Buffer.from(asset.text, 'utf8'))
        : toArrayBufferView(gunzipSync(Buffer.from(asset.gzipBase64 ?? '', 'base64')))
      rawCache.set(key, bytes)
    }
    return bytes
  }

  const getGz = (key: string, asset: EmbeddedGzipAsset): Uint8Array<ArrayBuffer> => {
    let bytes = gzCache.get(key)
    if (!bytes) {
      bytes = asset.gzipBase64 !== undefined
        ? toArrayBufferView(Buffer.from(asset.gzipBase64, 'base64'))
        : toArrayBufferView(gzipSync(getRaw(key, asset)))
      gzCache.set(key, bytes)
    }
    return bytes
  }

  return (request: Request): Response | undefined => {
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return undefined

    let clean: string
    try {
      const normalized = decodeURIComponent(new URL(request.url).pathname)
        .replace(/\/{2,}/g, '/')
        .replace(/\/+$/, '')
      clean = normalized || '/index'
    }
    catch {
      return undefined
    }

    const candidates = clean === '/index'
      ? ['/index.html']
      : [`${clean}.html`, `${clean}/index.html`, clean]

    for (const candidate of candidates) {
      const asset = assets[candidate]
      if (!asset)
        continue

      const etag = getEtag(candidate, asset)
      const headers = new Headers({
        'content-type': asset.contentType,
        'etag': etag,
        'vary': 'Accept-Encoding',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      })
      if (candidate.endsWith('.html')) {
        headers.set('cache-control', 'no-store')
        headers.set('x-frame-options', 'DENY')
        headers.set('content-security-policy', DESKTOP_CSP)
      }
      else if (candidate.startsWith('/_stx/')) {
        headers.set('cache-control', 'public, max-age=31536000, immutable')
      }
      else if (candidate.startsWith('/assets/')) {
        headers.set('cache-control', 'public, max-age=86400')
      }

      const ifNoneMatch = request.headers.get('if-none-match')
      if (!candidate.endsWith('.html') && ifNoneMatch && ifNoneMatch.split(',').some(tag => tag.trim().replace(/^W\//, '') === etag)) {
        return new Response(null, { status: 304, headers })
      }

      if (acceptsGzip(request.headers.get('accept-encoding'))) {
        const bytes = getGz(candidate, asset)
        headers.set('content-encoding', 'gzip')
        headers.set('content-length', String(bytes.byteLength))
        return new Response(request.method === 'HEAD' ? null : bytes, { status: 200, headers })
      }

      const bytes = getRaw(candidate, asset)
      headers.set('content-length', String(bytes.byteLength))
      return new Response(request.method === 'HEAD' ? null : bytes, { status: 200, headers })
    }

    return undefined
  }
}
