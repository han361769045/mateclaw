import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { exportSPKI, generateKeyPair, SignJWT } from 'jose'
import { createApiAuthorization } from './api-authorization.mjs'
import { directInquiryRequest, inquiryListEndpoint } from './api-list.mjs'
import { createApiPortal } from './api-portal.mjs'
import { detailEndpoint } from './detail.mjs'
import { servePersonalHttp } from './mcp-http.mjs'
import { loginInfoPath } from './portal-identity.mjs'

test('direct API defaults use the Vendor Quotation dates, filters and detail reference', async () => {
  const requests = []
  const api = async (_access, path, params) => {
    requests.push({ path, params })
    if (path === detailEndpoint) return { status: 'OK', json: {
      code: 200, success: true, data: { sourceBillNo: 'RFQ-1', billNo: 'INQUIRY-1', companyName: '演练客户', productList: [] },
    } }
    return { status: 'OK', json: { code: 200, success: true, data: { current: 1, size: 10, total: 1, pages: 1,
      records: [{ sourceBillNo: 'RFQ-1', inquiryCompanyName: '演练客户', inquiryPublishTime: '2026-11-15 09:30:00',
        inquiryBillNo: 'INQUIRY-1', billNo: 'NOT-THE-DETAIL-REFERENCE' }],
    } } }
  }
  const portal = createApiPortal({ api, authorization: { withAccess: run => run('fixture-token') },
    clock: () => Date.parse('2026-11-30T17:00:00Z') })
  assert.equal((await portal.listInquiries()).status, 'OK')
  assert.deepEqual(requests[0].params, { publishStartTime: '2026-11-01 00:00:00', publishEndTime: '2026-12-02 00:00:00',
    isPublic: '0', inquiryStatus: '4', roundBidStatus: '0', current: 1, size: 10 })
  assert.equal((await portal.listInquiries({ inquirer: '演练询价人', publishedFrom: '2026-11-01', publishedTo: '2026-11-20',
    deadlineFrom: '2026-11-02T15:30:00', deadlineTo: '2026-11-20', productCode: 'ITEM-1', productName: '演练物料' })).status, 'OK')
  assert.deepEqual(requests[1].params, { ...requests[0].params, inquiryPublishUser: '演练询价人',
    publishEndTime: '2026-11-20 23:59:59', deadlineStartTime: '2026-11-02 15:30:00', deadlineEndTime: '2026-11-20 23:59:59',
    productCode: 'ITEM-1', productName: '演练物料' })
  assert.equal((await portal.listInquiries({ publishedFrom: '2026-07-01', publishedTo: '2026-12-01' })).status, 'INVALID_FILTERS')
  assert.equal((await portal.openInquiry('RFQ-1', () => true)).status, 'OK')
  assert.equal(requests[2].params.sourceBillNo, 'RFQ-1')
  assert.deepEqual(requests[3], { path: detailEndpoint, params: { inquiryBillNo: 'INQUIRY-1' } })
})

test('API MCP filters, opens material details and refreshes an encrypted authorization after restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gscm-direct-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const keys = await generateKeyPair('RS256')
  const publicKey = join(directory, 'mateclaw.pem')
  await writeFile(publicKey, await exportSPKI(keys.publicKey))
  const config = { GSCM_PUBLIC_KEY_FILE: publicKey, GSCM_AUDIENCE: 'gscm-rfq-api-test' }
  const originalEnv = new Map(Object.keys(config).map(name => [name, process.env[name]]))
  Object.assign(process.env, config)
  t.after(() => {
    for (const [name, value] of originalEnv) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  const account = { tenantId: '9', id: '901' }
  const mapping = { filters: { inquiryNumber: 'fixtureNumber', inquirer: 'fixtureInquirer',
    publishedFrom: 'fixtureStart', publishedTo: 'fixtureEnd' }, order: { fixtureSort: 'date-desc' }, detailId: 'billNo' }
  const now = { time: 1700000000000 }
  const records = Array.from({ length: 11 }, (_, index) => {
    const number = 11 - index
    return { sourceBillNo: `TEST-${number}`, inquiryCompanyName: '演练客户', billNo: `INNER-${number}`,
      inquiryPublishTime: `2026-12-${String(number).padStart(2, '0')} 10:00:00`, status: -1 }
  })
  let refreshes = 0
  let details = 0
  let badlySorted = false
  let authorizationCodeExchanges = 0
  let challenge
  const searched = []
  const request = async (url, options) => {
    assert.equal(options.redirect, 'error')
    if (url.origin === 'https://sso.foxconn.com') {
      assert.equal(url.pathname, '/fixture/token')
      assert.equal(options.method, 'POST')
      assert.equal(options.body.get('client_id'), 'fixture-client')
      if (options.body.get('grant_type') === 'authorization_code') {
        assert.equal(options.body.get('code'), 'fixture-authorization-code')
        assert.equal(options.body.get('redirect_uri'), 'https://adapter.invalid/gscm-api/callback')
        assert.equal(createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'), challenge)
        authorizationCodeExchanges++
        return Response.json({ code: 200, data: {
          access_token: 'after-code-access', refresh_token: 'after-code-refresh', expires_in: 100,
        } })
      }
      assert.equal(options.body.get('grant_type'), 'refresh_token')
      assert.equal(options.body.get('refresh_token'), refreshes === 0 ? 'refresh-old' : 'refresh-rotated')
      refreshes++
      return Response.json({ code: 200, data: {
        access_token: 'fresh-access', refresh_token: 'refresh-rotated', expires_in: 50,
      } })
    }
    assert.equal(url.origin, 'https://scapi.foxconn.com')
    const { Authorization } = options.headers
    if (url.pathname === loginInfoPath) {
      assert.equal(options.method, 'POST')
      const user = Authorization === 'Bearer different-person' ? { ...account, id: '902' } : account
      return Response.json({ code: 200, success: true, data: { user } })
    }
    assert.equal(options.method, 'GET')
    assert.equal(Authorization, authorizationCodeExchanges ? 'Bearer after-code-access' :
      refreshes ? 'Bearer fresh-access' : 'Bearer first-access')
    if (url.pathname === inquiryListEndpoint) {
      const params = Object.fromEntries(url.searchParams)
      searched.push(params)
      assert.equal(params.fixtureSort, 'date-desc')
      const filtered = params.fixtureNumber ? records.filter(row => row.sourceBillNo === params.fixtureNumber) :
        params.fixtureInquirer ? records.slice(0, 1) : badlySorted ? records.toReversed() : records
      const current = Number(params.current)
      const size = Number(params.size)
      return Response.json({ code: 200, success: true, data: { current, size, total: filtered.length,
        pages: Math.ceil(filtered.length / size), records: filtered.slice((current - 1) * size, current * size) } })
    }
    assert.equal(url.pathname, detailEndpoint)
    assert.equal(url.searchParams.get('inquiryBillNo'), 'INNER-11')
    details++
    return Response.json({ code: 200, success: true, data: { sourceBillNo: 'TEST-11', billNo: 'INNER-11',
      companyName: '演练客户', productList: [{ item: 1, productCode: 'MAT-1', inquiryQty: 2, unitName: '件' }] } })
  }
  const api = directInquiryRequest({ request })
  const options = { owner: '101', expectedIdentity: account, directory, key: randomBytes(32), tokenUrl: 'https://sso.foxconn.com/fixture/token',
    authorizationUrl: 'https://sso.foxconn.com/fixture/authorize', redirectUri: 'https://adapter.invalid/gscm-api/callback',
    clientId: 'fixture-client', api, request, clock: () => now.time }
  const authorization = createApiAuthorization(options)
  assert.deepEqual(await authorization.importTokens({ access_token: 'different-person', refresh_token: 'wrong-refresh' }), { status: 'ACCOUNT_MISMATCH' })
  await assert.rejects(authorization.importTokens({ code: 401, data: {
    access_token: 'denied-access', refresh_token: 'denied-refresh',
  } }), /令牌响应格式无效/)
  assert.deepEqual(await authorization.importTokens({ access_token: 'first-access', refresh_token: 'refresh-old', expires_in: 1 }), { status: 'OK' })
  const authorizationFile = join(directory, (await readdir(directory)).find(name => name.endsWith('.json')))
  assert.equal((await stat(authorizationFile)).mode & 0o777, 0o600)
  assert.doesNotMatch(await readFile(authorizationFile, 'utf8'), /first-access|refresh-old/)

  const portal = createApiPortal({ api, authorization, mapping })
  assert.equal((await portal.listInquiries()).rows.length, 11)
  assert.deepEqual(searched.map(params => params.current), ['1', '2'])
  badlySorted = true
  assert.equal((await portal.listInquiries()).status, 'PAGE_CHANGED')
  badlySorted = false

  now.time += 2000
  const restoredAuthorization = createApiAuthorization(options)
  const restoredPortal = createApiPortal({ api, authorization: restoredAuthorization, mapping })
  const secret = randomBytes(32).toString('hex')
  const server = await servePersonalHttp(restoredPortal, { personalOwner: '101', directApi: true,
    loginCallback: restoredAuthorization.callback, host: '127.0.0.1', port: 0, secret })
  t.after(() => server.close())
  const client = new Client({ name: 'gscm-api-test', version: '1' })
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address.port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${secret}` } },
  })
  await client.connect(transport)
  t.after(() => client.close())
  const tools = (await client.listTools()).tools
  assert.ok(tools.find(item => item.name === 'gscm_list_inquiries').inputSchema.properties.filters.properties.inquirer)
  async function call(name, args, owner = '101') {
    const token = await new SignJWT({ trust: 'authenticated', channel_type: 'web' })
      .setProtectedHeader({ alg: 'RS256' }).setIssuer('mateclaw').setSubject(owner).setAudience(config.GSCM_AUDIENCE)
      .setIssuedAt().setExpirationTime('30s').sign(keys.privateKey)
    return client.callTool({ name, arguments: { ...args, __mateclaw_token__: token } })
  }
  let response = await call('gscm_list_inquiries', { filters: {
    inquirer: '演练询价人', publishedFrom: '2026-12-01', publishedTo: '2026-12-11',
  } })
  assert.deepEqual(JSON.parse(response.content[0].text).rows.map(row => row.inquiryNumber), ['TEST-11'])
  assert.deepEqual(searched.at(-1), { fixtureSort: 'date-desc', fixtureInquirer: '演练询价人',
    fixtureStart: '2026-12-01', fixtureEnd: '2026-12-11', current: '1', size: '10' })
  response = await call('gscm_open_inquiry', { inquiryNumber: 'TEST-11' })
  assert.deepEqual(JSON.parse(response.content[0].text).materials.map(row => row.code), ['MAT-1'])
  assert.equal(searched.at(-1).fixtureNumber, 'TEST-11')
  assert.equal((await call('gscm_open_inquiry', { inquiryNumber: 'TEST-11' }, '102')).isError, true)
  assert.equal((await call('gscm_open_inquiry', { inquiryNumber: 'TEST-999' })).isError, true)
  assert.equal(details, 1)
  assert.equal(refreshes, 1)
  assert.equal(JSON.parse((await call('gscm_list_inquiries', { filters: { publishedFrom: '2026-02-31' } })).content[0].text).status, 'INVALID_FILTERS')
  now.time += 51_000
  const restarted = createApiPortal({ api, authorization: createApiAuthorization(options), mapping })
  assert.equal((await restarted.listInquiries()).status, 'OK')
  assert.equal(refreshes, 2)
  assert.doesNotMatch(await readFile(authorizationFile, 'utf8'), /fresh-access|refresh-rotated/)

  const login = await call('gscm_open_login', {})
  const link = new URL(/\]\((https:[^)]+)\)/u.exec(login.content[0].text)[1])
  assert.equal(link.href.split('?')[0], options.authorizationUrl)
  assert.equal(link.searchParams.get('response_type'), 'code')
  assert.equal(link.searchParams.get('code_challenge_method'), 'S256')
  challenge = link.searchParams.get('code_challenge')
  const state = link.searchParams.get('state')
  const callbackUrl = `http://127.0.0.1:${server.address.port}/gscm-api/callback?code=fixture-authorization-code&state=`
  assert.equal((await fetch(callbackUrl + 'wrong')).status, 400)
  assert.equal((await fetch(callbackUrl + state)).status, 200)
  assert.equal((await fetch(callbackUrl + state)).status, 400)
  assert.equal(authorizationCodeExchanges, 1)
  assert.equal(JSON.parse((await call('gscm_list_inquiries', {})).content[0].text).rows.length, 11)
  assert.doesNotMatch(await readFile(authorizationFile, 'utf8'), /after-code-access|after-code-refresh/)
})
