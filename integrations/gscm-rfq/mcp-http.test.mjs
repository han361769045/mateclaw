import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { exportSPKI, generateKeyPair, SignJWT } from 'jose'
import { servePersonalHttp } from './mcp-http.mjs'

test('HTTP MCP keeps the personal portal alive and verifies the caller on every request', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gscm-http-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const keyFile = join(directory, 'public.pem')
  await writeFile(keyFile, await exportSPKI(publicKey))
  const owner = 'pilot-sales'
  const audience = 'gscm-pilot'
  const secret = randomBytes(32).toString('base64url')
  const previous = { GSCM_AUDIENCE: process.env.GSCM_AUDIENCE, GSCM_PUBLIC_KEY_FILE: process.env.GSCM_PUBLIC_KEY_FILE }
  Object.assign(process.env, { GSCM_AUDIENCE: audience, GSCM_PUBLIC_KEY_FILE: keyFile })
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  let portalCalls = 0
  let shutdowns = 0
  const http = await servePersonalHttp({
    async listInquiries() {
      portalCalls += 1
      return { status: 'OK', coverage: 'all', rows: [
        { inquiryNumber: 'RFQ-1', inquirer: '演练询价人', inquiryPublishUser: 'hidden-account', raw: 'hidden' },
        { inquiryNumber: 'RFQ-2', inquiryPublishUser: 'hidden-account' },
      ] }
    },
    async close() { shutdowns += 1 },
  }, { personalOwner: owner, host: '127.0.0.1', port: 0, secret })
  t.after(() => http.close())
  const url = new URL(`http://127.0.0.1:${http.address.port}/mcp`)
  const headers = { Authorization: `Bearer ${secret}` }
  assert.equal((await fetch(url)).status, 401)
  assert.equal((await fetch(url, { headers: { ...headers, Origin: 'https://example.test' } })).status, 403)
  assert.equal((await fetch(url, { headers })).status, 405)

  async function token(subject) {
    return new SignJWT({ trust: 'authenticated', channel_type: 'web' })
      .setProtectedHeader({ alg: 'RS256' }).setIssuer('mateclaw').setAudience(audience)
      .setSubject(subject).setIssuedAt().setExpirationTime('1m').sign(privateKey)
  }
  const client = new Client({ name: 'fixture', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }))
  try {
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name),
      ['gscm_open_login', 'gscm_list_inquiries', 'gscm_open_inquiry'])
    const list = args => client.callTool({ name: 'gscm_list_inquiries', arguments: args })
    assert.equal((await list({})).isError, true)
    assert.equal((await list({ __mateclaw_token__: await token('another-sales-account') })).isError, true)
    assert.equal(portalCalls, 0)
    for (let call = 0; call < 2; call += 1) {
      const result = await list({ __mateclaw_token__: await token(owner) })
      assert.deepEqual(JSON.parse(result.content[0].text).rows,
        [{ inquiryNumber: 'RFQ-1', inquirer: '演练询价人' }, { inquiryNumber: 'RFQ-2' }])
    }
  } finally {
    await client.close()
  }
  assert.equal(portalCalls, 2)
  assert.equal(shutdowns, 0)
  await http.close()
  assert.equal(shutdowns, 1)
})
