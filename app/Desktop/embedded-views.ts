import { Buffer } from 'node:buffer'
import { gunzipSync } from 'node:zlib'

/**
 * Serves pre-gzipped desktop views embedded in the `home-app` desktop bundle.
 *
 * Views are gzipped at build time (level 9), cutting ~2 MB of static HTML/CSS/JS
 * down to ~280 KB inside the binary. When the webview sends `Accept-Encoding: gzip`
 * (always true for WebKit, WebView2, and WebKitGTK), the pre-compressed bytes are
 * returned directly with zero decompression overhead.
 */

export interface EmbeddedGzipAsset {
  readonly contentType: string
  readonly gzipBase64: string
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

  const toArrayBufferView = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
    const out = new Uint8Array(bytes.byteLength)
    out.set(bytes)
    return out
  }

  const getGz = (key: string, base64: string): Uint8Array<ArrayBuffer> => {
    let bytes = gzCache.get(key)
    if (!bytes) {
      bytes = toArrayBufferView(Buffer.from(base64, 'base64'))
      gzCache.set(key, bytes)
    }
    return bytes
  }

  const getRaw = (key: string, base64: string): Uint8Array<ArrayBuffer> => {
    let bytes = rawCache.get(key)
    if (!bytes) {
      bytes = toArrayBufferView(gunzipSync(getGz(key, base64)))
      rawCache.set(key, bytes)
    }
    return bytes
  }

  return (request: Request): Response | undefined => {
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return undefined

    let clean: string
    try {
      clean = decodeURIComponent(new URL(request.url).pathname).replace(/\/+$/, '') || '/index'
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

      const headers = new Headers({
        'content-type': asset.contentType,
        'vary': 'Accept-Encoding',
      })
      if (candidate.endsWith('.html'))
        headers.set('cache-control', 'no-store')
      else if (candidate.startsWith('/_stx/'))
        headers.set('cache-control', 'public, max-age=31536000, immutable')

      if (acceptsGzip(request.headers.get('accept-encoding'))) {
        headers.set('content-encoding', 'gzip')
        const body = request.method === 'HEAD' ? null : getGz(candidate, asset.gzipBase64)
        return new Response(body, { status: 200, headers })
      }

      const body = request.method === 'HEAD' ? null : getRaw(candidate, asset.gzipBase64)
      return new Response(body, { status: 200, headers })
    }

    return undefined
  }
}
