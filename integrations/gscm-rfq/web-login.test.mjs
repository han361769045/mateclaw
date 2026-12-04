import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { WebSocket, WebSocketServer } from 'ws'
import { webLogin } from './web-login.mjs'

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}`
}

test('verified login tabs close while first-time binding and errors remain visible', async t => {
  let phase = 'ready'
  let currentTenant
  const login = webLogin({ publicOrigin: 'https://adapter.test' })
  const server = createServer((req, res) => {
    if (req.url === '/chat') {
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
        '<a target="_blank" rel="noopener noreferrer" href="/gscm-login/">登录 GSCM</a>' +
        '<a target="_blank" rel="noopener noreferrer" href="/gscm-login/#approval">绑定 GSCM</a>')
    }
    if (req.url === '/gscm-login/state') {
      return res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ phase, ...currentTenant && { chooseTenant: true, currentTenant } }))
    }
    if (req.url === '/gscm-login/redeem' && req.method === 'POST') {
      phase = 'verified'
      return res.writeHead(204).end()
    }
    if (req.url === '/gscm-login/choose-tenant' && req.method === 'POST') {
      void (async () => {
        let chosen = ''
        for await (const chunk of req) chosen += chunk
        if (chosen !== currentTenant?.id) return res.writeHead(409).end()
        phase = 'verified'
        res.writeHead(204).end()
      })()
      return
    }
    if (req.url === '/gscm-login/library/core/rfb.js') {
      return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end('export default class extends EventTarget {}')
    }
    void login.handle(req, res)
  })
  const base = await listen(server)
  t.after(() => {
    login.close()
    server.closeAllConnections()
    server.close()
  })
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  t.after(() => browser.close())
  const chat = await browser.newPage()
  await chat.goto(base + '/chat')
  async function openLink(name) {
    const opening = chat.context().waitForEvent('page', { timeout: 5000 })
    await chat.getByRole('link', { name }).click()
    return opening
  }
  const regular = await openLink('登录 GSCM')
  await regular.getByText('然后留在本页等待确认。', { exact: false }).waitFor({ timeout: 5000 })
  const closed = regular.waitForEvent('close', { timeout: 5000 })
  phase = 'verified'
  await closed
  assert.equal(chat.url(), base + '/chat')

  phase = 'ready'
  const enrollment = await openLink('登录 GSCM')
  await enrollment.getByText('然后留在本页等待确认。', { exact: false }).waitFor({ timeout: 5000 })
  phase = 'approval'
  await enrollment.getByText('请回原 MateClaw 聊天发送', { exact: false }).waitFor({ timeout: 5000 })
  const enrollmentClosed = enrollment.waitForEvent('close', { timeout: 5000 })
  const confirmation = await openLink('绑定 GSCM')
  await Promise.all([
    enrollmentClosed,
    confirmation.isClosed() ? undefined : confirmation.waitForEvent('close', { timeout: 5000 }),
  ])
  assert.deepEqual(chat.context().pages(), [chat])

  phase = 'ready'
  currentTenant = { id: '404', name: '演练公司' }
  const company = await openLink('登录 GSCM')
  await company.getByText('当前公司为「演练公司」', { exact: false }).waitFor({ timeout: 5000 })
  const companyClosed = company.waitForEvent('close', { timeout: 5000 })
  await company.getByRole('button', { name: '使用当前公司' }).click()
  await companyClosed
  currentTenant = undefined

  phase = 'mismatch'
  const mismatch = await openLink('登录 GSCM')
  await mismatch.getByText('GSCM 账号与当前销售绑定不一致', { exact: false }).waitFor({ timeout: 5000 })
  assert.equal(mismatch.isClosed(), false)

  phase = 'verified'
  await chat.goto(base + '/gscm-login/')
  await chat.getByText('GSCM 登录已确认，可以关闭本页并回 MateClaw 查单。').waitFor({ timeout: 5000 })
  assert.equal(chat.isClosed(), false)
})

test('a one-time direct authorization link exposes only a fresh browser and closes on verification', async t => {
  const origin = 'https://adapter.test'
  const candidate = createServer()
  const upstream = new WebSocketServer({ noServer: true })
  candidate.on('upgrade', (req, socket, head) => {
    if (req.headers.authorization !== 'Bearer new-worker') return socket.destroy()
    upstream.handleUpgrade(req, socket, head, ws => { ws.send('fresh-browser', { binary: true }) })
  })
  const candidateRoot = await listen(candidate)
  const old = { desktop: new URL('ws://127.0.0.1:1/desktop'), secret: 'old-worker' }
  let outcome = 'pending'
  let started = 0
  let cancelled = 0
  const tenant = { id: '202', name: '演练公司' }
  let chosenTenant
  const login = webLogin({
    publicOrigin: origin,
    async openDesktop() { assert.fail('The existing browser cannot be opened using a new ticket') },
    fresh: {
      async start(owner, _ticket, selectedTenant) {
        assert.equal(owner, '101')
        assert.deepEqual(selectedTenant, [undefined, tenant, null][started])
        started += 1
        return { desktop: new URL(candidateRoot.replace('http:', 'ws:') + '/desktop'), secret: 'new-worker' }
      },
      async status() { return { status: outcome, ...outcome === 'choose_tenant' && { tenant } } },
      async choose(owner, _ticket, tenantId) {
        assert.equal(owner, '101')
        chosenTenant = tenantId
        outcome = 'verified'
        return { status: 'tenant_selected' }
      },
      async cancel() { cancelled += 1 },
    },
  })
  const server = createServer((req, res) => { void login.handle(req, res) })
  server.on('upgrade', login.upgrade)
  const base = await listen(server) + '/gscm-login/'
  t.after(() => {
    login.close()
    for (const ws of upstream.clients) ws.terminate()
    upstream.close()
    server.closeAllConnections()
    server.close()
    candidate.close()
  })

  async function redeem(selectedTenant) {
    const { url } = await login.requestLogin('101', old, false, selectedTenant, selectedTenant !== undefined)
    const ticket = new URL(url).hash.slice(1)
    const attempt = () => fetch(base + 'redeem', { method: 'POST', headers: { Origin: origin }, body: ticket })
    const redeemed = await attempt()
    assert.equal(redeemed.status, 204)
    assert.equal((await attempt()).status, 410)
    const cookie = redeemed.headers.get('set-cookie').split(';', 1)[0]
    const state = async () => (await fetch(base + 'state', { headers: { Cookie: cookie } })).json()
    for (let i = 0; i < 12; i += 1) {
      if ((await state()).phase === 'ready') break
      await delay(10)
    }
    assert.deepEqual(await state(), { phase: 'ready', ...selectedTenant && { tenantName: selectedTenant.name },
      ...selectedTenant === null && { chooseTenant: true } })
    assert.equal(await login.approve('101', '12345678', {}), false)
    const address = base.replace('http:', 'ws:') + 'desktop'
    const viewer = new WebSocket(address, { headers: { Origin: origin, Cookie: cookie } })
    assert.equal((await once(viewer, 'message'))[0].toString(), 'fresh-browser')
    return { state, viewer, address, cookie }
  }

  const first = await redeem()
  outcome = 'mismatch'
  const firstClosed = once(first.viewer, 'close')
  assert.deepEqual(await first.state(), { phase: 'mismatch' })
  await firstClosed
  assert.deepEqual(await first.state(), { phase: 'mismatch' })
  const retryOld = new WebSocket(first.address, { headers: { Origin: origin, Cookie: first.cookie } })
  await assert.rejects(once(retryOld, 'open'))

  const second = await redeem(tenant)
  outcome = 'verified'
  const secondClosed = once(second.viewer, 'close')
  assert.deepEqual(await second.state(), { phase: 'verified' })
  await secondClosed
  assert.deepEqual(await second.state(), { phase: 'verified' })
  const third = await redeem(null)
  outcome = 'legacy_tenant'
  assert.deepEqual(await third.state(), { phase: 'ready', legacyTenant: true, chooseTenant: true })
  assert.equal(third.viewer.readyState, WebSocket.OPEN)
  outcome = 'choose_tenant'
  assert.deepEqual(await third.state(), { phase: 'ready', chooseTenant: true, currentTenant: tenant })
  const choose = (body, from = origin, cookie = third.cookie) =>
    fetch(base + 'choose-tenant', { method: 'POST', headers: { Origin: from, Cookie: cookie }, body })
  assert.equal((await choose(tenant.id, 'https://unrelated.test')).status, 403)
  assert.equal((await choose(tenant.id, origin, second.cookie)).status, 409)
  assert.equal((await choose('999')).status, 409)
  assert.equal(chosenTenant, undefined)
  assert.equal((await choose(tenant.id)).status, 204)
  assert.equal(chosenTenant, tenant.id)
  const thirdClosed = once(third.viewer, 'close')
  assert.deepEqual(await third.state(), { phase: 'verified' })
  await thirdClosed
  assert.equal(started, 3)
  assert.equal(cancelled, 0)
})

test('initial binding requires the confirmation link and the original browser session', async t => {
  const origin = 'https://adapter.test'
  const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(upstream, 'listening')
  upstream.on('connection', socket => socket.send('fresh-browser'))
  let commits = 0
  let cancels = 0
  let active = false
  const login = webLogin({ publicOrigin: origin, fresh: {
    async start() { return { desktop: `ws://127.0.0.1:${upstream.address().port}`, secret: 'candidate' } },
    async status() { return { status: active ? 'approval' : 'pending' } },
    async commit(owner) { assert.equal(owner, '101'); commits += 1; return 'verified' },
    async cancel() { cancels += 1 },
  } })
  const server = createServer((req, res) => { void login.handle(req, res) })
  server.on('upgrade', login.upgrade)
  const base = await listen(server) + '/gscm-login/'
  t.after(() => {
    login.close()
    upstream.close()
    server.closeAllConnections()
    server.close()
  })
  const redeem = (link, cookie) => fetch(base + 'redeem', { method: 'POST',
    headers: cookie ? { Origin: origin, Cookie: cookie } : { Origin: origin }, body: new URL(link).hash.slice(1) })
  const opening = await login.requestLogin('101')
  assert.equal(opening.phase, 'new')
  assert.deepEqual(await login.requestLogin('101'), opening)
  const original = await redeem(opening.url)
  const cookie = original.headers.get('set-cookie').split(';', 1)[0]
  const state = async () => (await fetch(base + 'state', { headers: { Cookie: cookie } })).json()
  assert.deepEqual(await state(), { phase: 'ready' })
  assert.equal(login.confirmation('101'), undefined)
  const connect = () => new WebSocket(base.replace('http:', 'ws:') + 'desktop', { headers: { Origin: origin, Cookie: cookie } })
  const viewer = connect()
  await once(viewer, 'message')
  assert.deepEqual(await login.requestLogin('101'), { phase: 'ready', url: origin + '/gscm-login/' })
  const firstClosed = once(viewer, 'close')
  viewer.close()
  await firstClosed
  const resumed = connect()
  await once(resumed, 'message')
  const closed = once(resumed, 'close')
  active = true
  const approval = await login.requestLogin('101')
  assert.equal(approval.phase, 'approval')
  await closed
  assert.deepEqual(await state(), { phase: 'approval' })
  assert.equal(login.confirmation('102'), undefined)
  const other = await redeem(login.issue('102'))
  const otherCookie = other.headers.get('set-cookie').split(';', 1)[0]
  assert.equal((await redeem(approval.url)).status, 403)
  assert.equal((await redeem(approval.url, otherCookie)).status, 403)
  assert.equal(commits, 0)
  assert.equal((await redeem(approval.url, cookie)).status, 204)
  assert.equal((await redeem(approval.url, cookie)).status, 410)
  assert.deepEqual(await state(), { phase: 'verified' })
  assert.deepEqual(await login.requestLogin('101'), { phase: 'verified' })
  assert.equal(commits, 1)
  assert.equal(cancels, 0)
})
