import { lookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { request as httpRequest } from 'node:http'
import ipaddr from 'ipaddr.js'

export function isPublicAddress(address) {
  try { return ipaddr.process(address).range() === 'unicast' } catch { return false }
}

function validatePublicUrl(value) {
  const url = new URL(value)
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || (url.port && !['80', '443'].includes(url.port))) throw new Error('Remote review requires public HTTP(S) on port 80 or 443, without URL credentials.')
  if (hostname === 'localhost' || /\.(?:localhost|local|internal|home|test|invalid)$/i.test(hostname) || !hostname.includes('.') && !ipaddr.isValid(hostname)) throw new Error('Private and local targets are unavailable on the remote server.')
  return url
}

export async function resolvePublicUrl(value, resolver = lookup) {
  const url = validatePublicUrl(value)
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const records = ipaddr.isValid(hostname) ? [{ address: hostname, family: ipaddr.parse(hostname).kind() === 'ipv6' ? 6 : 4 }] : await resolver(hostname, { all: true, verbatim: true })
  if (!records.length || records.some(record => !isPublicAddress(record.address))) throw new Error('Target DNS resolves to a non-public address.')
  return { url, address: records[0].address, family: records[0].family }
}

// Fetch exactly one response on a fresh connection to this resolution's address.
export async function publicFetch(value, { headers = {}, method = 'GET', maxBytes = 8 * 1024 * 1024, resolver } = {}) {
  const target = await resolvePublicUrl(value, resolver)
  return new Promise((resolveResult, reject) => {
    const safeHeaders = Object.fromEntries(Object.entries(headers).filter(([key]) => !['host', 'connection', 'content-length', 'authorization', 'proxy-authorization', 'accept-encoding'].includes(key.toLowerCase())))
    safeHeaders['accept-encoding'] = 'identity'
    const request = (target.url.protocol === 'https:' ? httpsRequest : httpRequest)(target.url, {
      method, agent: false, headers: safeHeaders, timeout: 12_000,
      lookup: (_hostname, options, callback) => options.all ? callback(null, [{ address: target.address, family: target.family }]) : callback(null, target.address, target.family),
    }, response => {
      let size = 0
      const chunks = []
      response.on('data', chunk => {
        size += chunk.length
        if (size > maxBytes) { response.destroy(new Error('Remote response exceeds the review byte budget.')); return }
        chunks.push(chunk)
      })
      response.on('error', reject)
      response.on('end', () => {
        const headers = Object.fromEntries(Object.entries(response.headers).filter(([key, value]) => value !== undefined && !['transfer-encoding', 'connection', 'content-length'].includes(key)).map(([key, value]) => [key, Array.isArray(value) ? value.join('\n') : value]))
        resolveResult({ status: response.statusCode ?? 502, headers, body: Buffer.concat(chunks) })
      })
    })
    request.on('timeout', () => request.destroy(new Error('Public resource timed out.')))
    request.on('error', reject)
    request.end()
  })
}

const redirectStatuses = new Set([301, 302, 303, 307, 308])
const maxReviewBytes = 32 * 1024 * 1024

// Playwright's route handler only sees the first URL in a redirect chain.
// Chromium Fetch pauses each hop, preserving the final URL, origin, relative
// links and browser redirect semantics without giving Chromium network access.
export function createPublicNetworkPolicy(fetchResource = publicFetch) {
  let requests = 0, bytes = 0
  return async (context, page) => {
    await context.routeWebSocket(/.*/, socket => socket.close())
    // Targets outside the reviewed page (e.g. a popup) must fail closed.
    await context.setOffline(true)
    const session = await context.newCDPSession(page)
    await session.send('Network.setCacheDisabled', { cacheDisabled: true })
    // The page has network access through Fetch. Keep online-only UIs usable.
    await session.send('Network.overrideNetworkState', {
      offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
    })
    const redirects = new Map()
    session.on('Fetch.requestPaused', async ({ requestId, request, redirectedRequestId }) => {
      const block = () => session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {})
      const depth = redirectedRequestId ? redirects.get(redirectedRequestId) : 0
      redirects.delete(redirectedRequestId)
      if (depth === undefined || depth > 10 || !['GET', 'HEAD'].includes(request.method)
          || ++requests > 250 || bytes >= maxReviewBytes) return block()
      try {
        const result = await fetchResource(request.url, {
          headers: request.headers, method: request.method,
          maxBytes: Math.min(8 * 1024 * 1024, maxReviewBytes - bytes),
        })
        bytes += result.body.length
        if (bytes > maxReviewBytes) return block()
        const responseHeaders = Object.entries(result.headers).flatMap(([name, value]) =>
          value.split('\n').map(part => ({ name, value: part })))
        if (redirectStatuses.has(result.status)) {
          const location = responseHeaders.find(h => h.name.toLowerCase() === 'location')
          if (location) {
            // Reject unsupported destinations before passing a redirect to the
            // browser. DNS is checked and pinned on the actual next request.
            const next = validatePublicUrl(new URL(location.value, request.url))
            location.value = next.href
            redirects.set(requestId, depth + 1)
          }
        }
        await session.send('Fetch.fulfillRequest', {
          requestId, responseCode: result.status, responseHeaders,
          body: request.method === 'HEAD' ? '' : result.body.toString('base64'),
        })
      } catch { await block() }
    })
    await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
  }
}
