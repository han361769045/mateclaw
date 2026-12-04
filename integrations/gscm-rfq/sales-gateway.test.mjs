import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { exportSPKI, generateKeyPair, SignJWT } from 'jose'
import { WebSocket, WebSocketServer } from 'ws'
import { writePreferences } from './preferences.mjs'
import { servePersonalHttp } from './mcp-http.mjs'
import { startSalesGateway, workerMap } from './sales-gateway.mjs'

const secret = () => randomBytes(32).toString('hex')
const audience = 'gscm-sales-test'
const origin = 'https://gscm-login.example.test'

test('two sales have separate tool and browser sessions through the full gateway', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gscm-gateway-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const keyFile = join(dir, 'public.pem')
  await writeFile(keyFile, await exportSPKI(publicKey))
  process.env.GSCM_AUDIENCE = audience
  process.env.GSCM_PUBLIC_KEY_FILE = keyFile
  const registry = join(dir, 'workers.json')
  process.env.GSCM_WORKERS_FILE = registry
  const workers = []
  let firstLoginRequired = true
  const listFilters = new Map()
  const batchFilters = new Map()
  for (const owner of ['101', '102']) {
    const desktop = new WebSocketServer({ noServer: true })
    const workerSecret = secret()
    const worker = await servePersonalHttp({
      async openLogin() { firstLoginRequired = false; return { status: 'LOGIN_WINDOW_OPEN' } },
      async listInquiries(options) {
        listFilters.set(owner, options?.filters)
        batchFilters.set(owner, options?.inquirers)
        if (owner === '101' && firstLoginRequired) return { status: 'LOGIN_REQUIRED' }
        return { status: 'OK', coverage: 'all', rows: [{ inquiryNumber: `RFQ-${owner}` }] }
      },
      async close() {},
    }, { personalOwner: owner, host: '127.0.0.1', port: 0, secret: workerSecret, desktop: {
      upgrade(req, socket, head) {
        desktop.handleUpgrade(req, socket, head, ws => { ws.send(`desktop-${owner}`, { binary: true }) })
      },
      close() { for (const ws of desktop.clients) ws.terminate(); desktop.close() },
    } })
    // Independent ingress credentials are configured per worker.
    t.after(() => worker.close())
    workers.push({ owner, endpoint: `http://127.0.0.1:${worker.address.port}/mcp`, secret: workerSecret })
  }
  assert.throws(() => workerMap([workers[0], { ...workers[1], endpoint: workers[0].endpoint }]))
  async function setWorkers(active) {
    await writeFile(registry + '.new', JSON.stringify(active))
    await rename(registry + '.new', registry)
  }
  await setWorkers(workers.slice(0, 1))
  const mcpSecret = secret()
  const preferencesDirectory = join(dir, 'preferences')
  const gateway = await startSalesGateway({ publicOrigin: origin, preferencesDirectory, liveWorkers: true, secret: mcpSecret, mcpPort: 0, webPort: 0 })
  t.after(() => gateway.close())
  const base = `http://127.0.0.1:${gateway.web.port}/gscm-login/`
  const client = new Client({ name: 'mateclaw-test', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${gateway.mcp.port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${mcpSecret}` } },
  }))
  t.after(() => client.close())
  async function call(owner, name, args = {}) {
    const jwt = await new SignJWT({ trust: 'authenticated', channel_type: 'web' }).setProtectedHeader({ alg: 'RS256' })
      .setIssuer('mateclaw').setAudience(audience).setSubject(owner).setIssuedAt().setExpirationTime('60s').sign(privateKey)
    return client.callTool({ name, arguments: { ...args, __mateclaw_token__: jwt } })
  }
  const available = await client.listTools()
  assert.deepEqual(available.tools.map(item => item.name), ['gscm_open_login', 'gscm_list_inquiries', 'gscm_open_inquiry', 'gscm_verify_login'])
  assert.equal((await call('999', 'gscm_open_login')).isError, true)
  assert.equal((await call('999', 'gscm_list_inquiries')).isError, true)
  async function redeem(owner, tool) {
    const link = (await call(owner, tool)).content[0].text
    const body = /#([a-zA-Z0-9_-]{43})\)/.exec(link)[1]
    const response = await fetch(base + 'redeem', { method: 'POST', headers: { Origin: origin }, body })
    assert.equal(response.status, 204)
    const sessionCookie = response.headers.get('set-cookie')
    assert.match(sessionCookie, /; Secure; HttpOnly; SameSite=Strict;/)
    assert.equal((await fetch(base + 'redeem', { method: 'POST', headers: { Origin: origin }, body })).status, 410)
    const cookie = sessionCookie.split(';', 1)[0]
    const state = await (await fetch(base + 'state', { headers: { Cookie: cookie } })).json()
    assert.equal(state.approved, false)
    return { cookie, code: state.code }
  }
  const alice = await redeem('101', 'gscm_list_inquiries')
  const wsUrl = base.replace('http:', 'ws:') + 'desktop'
  const before = new WebSocket(wsUrl, { headers: { Origin: origin, Cookie: alice.cookie } })
  await assert.rejects(once(before, 'open'))
  assert.equal((await call('102', 'gscm_verify_login', { code: alice.code })).isError, true)
  assert.equal((await call('102', 'gscm_list_inquiries')).isError, true)
  await setWorkers(workers)
  const bob = await redeem('102', 'gscm_open_login')
  assert.equal((await call('101', 'gscm_verify_login', { code: alice.code })).isError, false)
  assert.equal((await call('102', 'gscm_verify_login', { code: bob.code })).isError, false)
  const foreign = new WebSocket(wsUrl, { headers: { Origin: 'https://other.example.test', Cookie: alice.cookie } })
  await assert.rejects(once(foreign, 'open'))
  for (const [owner, session] of [['101', alice], ['102', bob]]) {
    const desktop = new WebSocket(wsUrl, { headers: { Origin: origin, Cookie: session.cookie } })
    const [frame] = await once(desktop, 'message')
    assert.equal(frame.toString(), `desktop-${owner}`)
    const closed = once(desktop, 'close')
    desktop.close()
    await closed
    const result = JSON.parse((await call(owner, 'gscm_list_inquiries')).content[0].text)
    assert.deepEqual(result.rows, [{ inquiryNumber: `RFQ-${owner}` }])
    assert.equal((await fetch(base + 'state', { headers: { Cookie: session.cookie } })).status, 401)
  }
  const filters = { inquirer: '演练询价人', publishedFrom: '2026-11-01', quoteStatus: '已报价', productCode: 'DEMO-01' }
  assert.ok(!(await call('101', 'gscm_list_inquiries', { filters })).isError)
  assert.deepEqual(listFilters.get('101'), filters)
  assert.equal((await call('101', 'gscm_list_inquiries', { filters: { companyId: 'unverified' } })).isError, true)
  assert.deepEqual(listFilters.get('101'), filters)
  await writePreferences(preferencesDirectory, '101', {
    followed: ['甲', '乙'], filters: { inquiryScope: '定向询价' }, listLimit: 7,
  })
  await writePreferences(preferencesDirectory, '102', { followed: ['丙'], listLimit: 2 })
  const aliceDefaults = JSON.parse((await call('101', 'gscm_list_inquiries')).content[0].text)
  assert.deepEqual(batchFilters.get('101'), ['甲', '乙'])
  assert.deepEqual(listFilters.get('101'), { inquiryScope: '定向询价' })
  assert.equal(aliceDefaults.presentation.limit, 7)
  const bobDefaults = JSON.parse((await call('102', 'gscm_list_inquiries')).content[0].text)
  assert.deepEqual(listFilters.get('102'), { inquirer: '丙' })
  assert.equal(bobDefaults.presentation.limit, 2)
  await call('101', 'gscm_list_inquiries', { filters: { inquirer: '临时名单' } })
  assert.deepEqual(listFilters.get('101'), { inquirer: '临时名单', inquiryScope: '定向询价' })
  assert.equal(batchFilters.get('101'), undefined)
  await call('101', 'gscm_list_inquiries')
  assert.deepEqual(batchFilters.get('101'), ['甲', '乙'])
  const script = await fetch(base + 'library/core/rfb.js')
  assert.equal(script.status, 200)
  assert.equal((await fetch(base + 'library/core/%2e%2e/package.json')).status, 404)
  const retired = await redeem('102', 'gscm_open_login')
  await setWorkers(workers.slice(0, 1))
  assert.equal((await call('102', 'gscm_verify_login', { code: retired.code })).isError, true)
  assert.equal((await call('102', 'gscm_list_inquiries')).isError, true)
})

test('the shared HTTPS ingress proxies only workflow file routes', async t => {
  const { workflowFileProxy } = await import('./sales-gateway.mjs')
  const fixture = createServer((req, res) => {
    assert.equal(req.url, '/gscm-files/upload')
    assert.equal(req.headers.origin, 'https://login.test')
    assert.equal(req.headers.authorization, undefined)
    req.pipe(res.writeHead(201, { 'Cache-Control': 'no-store', 'Set-Cookie': 'proof=cookie; HttpOnly' }))
  })
  fixture.listen(0, '127.0.0.1')
  await once(fixture, 'listening')
  t.after(() => fixture.close())
  const proxy = createServer(workflowFileProxy('http://127.0.0.1:' + fixture.address().port))
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => proxy.close())
  const url = 'http://127.0.0.1:' + proxy.address().port
  assert.equal((await fetch(url + '/gscm-files/state?redirect=/mcp')).status, 404)
  const response = await fetch(url + '/gscm-files/upload', {
    method: 'POST', body: 'synthetic workbook',
    headers: { Origin: 'https://login.test', Authorization: 'Bearer discarded' },
  })
  assert.equal(response.status, 201)
  assert.equal(response.headers.get('set-cookie'), 'proof=cookie; HttpOnly')
  assert.equal(await response.text(), 'synthetic workbook')
})
