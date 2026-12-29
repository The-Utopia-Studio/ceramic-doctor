import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chromium } from 'playwright'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createRemoteHandler } from '../src/remote.mjs'
import { createRemoteStore, reportPath } from '../src/remote-store.mjs'
import { isPublicAddress, resolvePublicUrl, createPublicNetworkPolicy } from '../src/public-network.mjs'
import { review } from '../src/review.mjs'

test('remote targets reject private/reserved IPv4, IPv6, mapped addresses, credentials and mixed DNS answers', async () => {
  for (const address of ['127.0.0.1', '0.0.0.0', '169.254.169.254', '10.0.0.1', '172.16.0.1', '192.168.1.1', '100.64.0.1', '255.255.255.255', '::1', '::', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1']) assert.equal(isPublicAddress(address), false, address)
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPublicAddress(address), true, address)
  for (const url of ['http://localhost', 'http://127.1', 'http://0x7f000001', 'http://[::1]', 'http://[::ffff:127.0.0.1]', 'http://metadata.internal', 'file:///etc/passwd', 'http://user:secret@example.com', 'https://example.com:8000']) await assert.rejects(resolvePublicUrl(url))
  await assert.rejects(resolvePublicUrl('https://example.com', async () => [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }]))
  const target = await resolvePublicUrl('https://example.com', async () => [{ address: '8.8.8.8', family: 4 }])
  assert.equal(target.address, '8.8.8.8')
})

const html = body => ({ status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(body) })
const redirect = (location, status = 302) => ({ status, headers: { location }, body: Buffer.alloc(0) })

async function withPolicy(fetchResource, check) {
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' })
    const page = await context.newPage()
    page.setDefaultTimeout(5000)
    await createPublicNetworkPolicy(fetchResource)(context, page)
    await check(page)
  } finally { await browser.close() }
}

test('Chromium rechecks each navigation and asset hop and keeps the final URL and origin', async () => {
  const requests = []
  const routes = new Map([
    ['https://shop.example.com/start', redirect('/catalog/', 301)],
    ['https://shop.example.com/catalog/', redirect('https://store.example.com/items/view', 302)],
    ['https://store.example.com/items/view', html('<link rel="stylesheet" href="style"><h1>Product</h1>')],
    ['https://store.example.com/items/style', redirect('../theme', 303)],
    ['https://store.example.com/theme', redirect('/theme-v2', 307)],
    ['https://store.example.com/theme-v2', redirect('styles.css', 308)],
    ['https://store.example.com/styles.css', { status: 200, headers: { 'content-type': 'text/css' }, body: Buffer.from('h1 { color: rgb(1, 2, 3) }') }],
  ])
  await withPolicy(async url => {
    if (routes.has(url)) requests.push(url)
    return routes.get(url) ?? html('')
  }, async page => {
    const response = await page.goto('https://shop.example.com/start')
    assert.equal(response.status(), 200)
    assert.equal(page.url(), 'https://store.example.com/items/view')
    assert.equal(await page.evaluate(() => location.origin), 'https://store.example.com')
    assert.equal(await page.evaluate(() => navigator.onLine), true)
    assert.equal(await page.locator('h1').evaluate(el => getComputedStyle(el).color), 'rgb(1, 2, 3)')
    assert.deepEqual(requests, [...routes.keys()])
  })
})

test('redirects stop on denied DNS, unsupported destinations and long chains', async () => {
  let lookups = 0, loops = 0
  await withPolicy(async url => {
    const path = new URL(url).pathname
    if (path === '/loop') { loops++; return redirect('/loop') }
    if (path === '/unsupported') return redirect('file:///unavailable')
    await resolvePublicUrl(url, async () => [{ address: ++lookups === 1 ? '8.8.8.8' : '127.0.0.1', family: 4 }])
    return redirect('/next')
  }, async page => {
    const blocked = path => assert.rejects(page.goto('https://shop.example.com' + path), /ERR_BLOCKED_BY_CLIENT/)
    await blocked('/start')
    assert.equal(lookups, 2)
    await blocked('/unsupported')
    assert.equal(lookups, 2)
    await blocked('/loop')
    assert.equal(loops, 11)
  })
})

test('a rejected stylesheet redirect leaves the main document usable', async () => {
  let checked = false
  await withPolicy(async url => {
    const path = new URL(url).pathname
    if (path === '/') return html('<link rel="stylesheet" href="/style"><h1>Catalog</h1>')
    if (path === '/style') return redirect('/theme.css')
    if (path === '/theme.css') {
      checked = true
      await resolvePublicUrl(url, async () => [
        { address: '8.8.8.8', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ])
    }
    return html('')
  }, async page => {
    const failed = page.waitForEvent('requestfailed', request => request.url().endsWith('/theme.css'))
    await page.goto('https://shop.example.com/')
    assert.match((await failed).failure().errorText, /^net::ERR_BLOCKED_BY_CLIENT(?:\.Inspector)?$/)
    assert.equal(checked, true)
    assert.equal(await page.locator('h1').innerText(), 'Catalog')
  })
})

test('the policy preserves HEAD, blocks writes and closes WebSockets', async () => {
  const methods = []
  await withPolicy(async (url, { method }) => {
    const path = new URL(url).pathname
    if (path === '/check' || path === '/done' || method === 'POST') methods.push(method)
    return path === '/check' ? redirect('/done', 307) : html('<h1>Direct page</h1>')
  }, async page => {
    await page.goto('https://shop.example.com/')
    assert.equal(await page.locator('h1').innerText(), 'Direct page')
    assert.equal(await page.evaluate(async () => (await fetch('/check', { method: 'HEAD' })).status), 200)
    assert.equal(await page.evaluate(() => fetch('/write', { method: 'POST' }).then(() => false, () => true)), true)
    assert.deepEqual(methods, ['HEAD', 'HEAD'])
    assert.equal(await page.evaluate(() => new Promise(resolve => {
      const socket = new WebSocket('wss://shop.example.com/socket')
      socket.onclose = () => resolve(true)
      setTimeout(() => resolve(false), 2000)
    })), true)
  })
})

function memoryBlob() {
  const objects = new Map()
  return {
    objects,
    put: async (path, data, options) => {
      assert.equal(options.access, 'private')
      if (objects.has(path) && !options.allowOverwrite) throw new Error('Blob already exists')
      objects.set(path, String(data)); return { pathname: path }
    },
    get: async path => objects.has(path) ? { statusCode: 200, blob: { size: Buffer.byteLength(objects.get(path)) }, stream: new Response(objects.get(path)).body } : null,
    list: async ({ prefix }) => ({ blobs: [...objects.keys()].filter(p => p.startsWith(prefix)).map(pathname => ({ pathname, url: pathname })), hasMore: false }),
    del: async paths => { for (const path of paths) objects.delete(path) },
  }
}

test('private storage reserves anonymous budgets atomically and rejects guessed capability paths', async () => {
  const blob = memoryBlob(), store = createRemoteStore(blob)
  const attempts = await Promise.allSettled([store.reserve('same-caller'), store.reserve('same-caller')])
  assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1)
  assert.ok(![...blob.objects.keys()].some(path => path.includes('same-caller')))
  assert.throws(() => reportPath('../report.json'))
  assert.throws(() => reportPath('a3c148c6-7d90-4c19-8dca-1e8ad7643b74'))
  await assert.rejects(store.read('2026-10-28.a3c148c6-7d90-4c19-8dca-1e8ad7643b74.' + '0'.repeat(64)))
})

test('HTTP MCP reviews with real Chromium, preserves private evidence across requests and verifies repairs', { timeout: 90_000 }, async () => {
  const blob = memoryBlob(), store = createRemoteStore(blob)
  let broken = true
  const execute = (input, options) => review(input, { ...options, contextPolicy: createPublicNetworkPolicy(async () => ({
    status: 200,
    headers: { 'content-type': 'text/html' },
    body: Buffer.from(`<!doctype html><html lang="en"><head><title>Remote review fixture</title></head><body><main><h1>Remote review</h1>
      <button id="action" onclick="fetch('/save', { method: 'POST' }).then(() => { document.querySelector('#confirmation').hidden = false }).catch(() => {})">${broken ? '' : 'Continue'}</button>
      <p id="confirmation" hidden>Saved.</p></main></body></html>`),
  })) })
  const handler = createRemoteHandler({ store: { ...store, reserve: async () => {} }, execute, validateUrl: async () => {} })
  const http = createServer(handler)
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const endpoint = new URL(`http://127.0.0.1:${http.address().port}/mcp`)
  const client = new Client({ name: 'http-contract-test', version: '1' })
  try {
    await client.connect(new StreamableHTTPClientTransport(endpoint))
    const tools = await client.listTools()
    assert.equal(tools.tools.length, 8)
    assert.equal(tools.tools.find(t => t.name === 'design_review').inputSchema.properties.visual, undefined)
    const code = await client.callTool({ name: 'review_files', arguments: { files: [{ path: 'Card.tsx', content: 'export const Card=()=> <button />' }] } })
    assert.equal(code.structuredContent.verdict, 'FAIL')
    assert.equal(code.isError, false)
    const repaired = await client.callTool({ name: 'verify_code_fixes', arguments: { previous: code.structuredContent, files: [{ path: 'Card.tsx', content: 'export const Card=()=> <button>Save</button>' }] } })
    assert.equal(repaired.structuredContent.verification.allClear, true)
    assert.equal((await client.callTool({ name: 'doctor', arguments: {} })).structuredContent.ok, true)
    const result = await client.callTool({ name: 'design_review', arguments: { url: 'https://example.com', readySelector: 'h1' } }, undefined, { timeout: 60_000 })
    const before = result.structuredContent
    assert.equal(result.isError, false, JSON.stringify(result))
    assert.equal(before.verdict, 'FAIL')
    assert.ok(before.findings.some(f => f.rule === 'button-name'))
    assert.match(before.id, /\.[a-f0-9]{64}$/)
    assert.equal(before.artifacts.directory, undefined)
    assert.equal(before.browserEvidence['initial-mobile'].coverage.viewport, 'mobile')
    assert.equal((await client.callTool({ name: 'get_review', arguments: { reviewId: before.id } })).structuredContent.id, before.id)
    const image = await client.callTool({ name: 'get_screenshot', arguments: { reviewId: before.id, scenario: 'initial', viewport: 'mobile' } })
    assert.equal(image.content[0].type, 'image')
    assert.equal((await client.callTool({ name: 'list_reviews', arguments: { reviewIds: [] } })).structuredContent.reviews.length, 0)
    const guessed = before.id.slice(0, -1) + (before.id.endsWith('a') ? 'b' : 'a')
    assert.equal((await client.callTool({ name: 'get_review', arguments: { reviewId: guessed } })).isError, true)
    broken = false
    const after = await client.callTool({ name: 'verify_fixes', arguments: { reviewId: before.id } }, undefined, { timeout: 60_000 })
    assert.equal(after.structuredContent.verification.allClear, true, JSON.stringify(after))
    const write = await client.callTool({ name: 'design_review', arguments: {
      url: 'https://example.com', readySelector: 'h1', timeoutMs: 1000, scenarios: [
        { id: 'save', actions: [{ kind: 'click', selector: '#action' }, { kind: 'expectVisible', selector: '#confirmation' }] },
      ],
    } })
    assert.equal(write.structuredContent.verdict, 'BLOCKED')
    assert.match(write.structuredContent.browserEvidence['save-mobile'].coverage.message, /browser policy blocked a same-origin write/)
    assert.equal((await client.callTool({ name: 'design_review', arguments: { url: 'https://example.com', visual: 'codex' } })).isError, true)
    assert.equal((await fetch(endpoint)).status, 405)
    const navigation = await fetch(endpoint, { headers: { Accept: 'text/html,application/xhtml+xml;q=0.9' }, redirect: 'manual' })
    assert.equal(navigation.status, 303)
    assert.equal(navigation.headers.get('location'), 'https://github.com/The-Utopia-Studio/ceramic-doctor#connect-to-the-hosted-mcp')
    assert.equal((await fetch(endpoint, { headers: { Accept: 'text/event-stream' } })).status, 405)
    assert.equal((await fetch(endpoint, { headers: { Accept: 'text/html,text/event-stream' } })).status, 405)
    assert.equal((await fetch(endpoint, { headers: { Accept: 'text/html', 'MCP-Protocol-Version': '2025-11-25' } })).status, 405)
    assert.equal((await fetch(endpoint, { method: 'OPTIONS' })).status, 204)
  } finally { await client.close(); await new Promise(resolve => http.close(resolve)) }
})
