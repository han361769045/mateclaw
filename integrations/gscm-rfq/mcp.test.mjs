import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { exportSPKI, generateKeyPair, SignJWT } from 'jose'

const adapterUrl = new URL('./mcp.mjs', import.meta.url).href
const owner = '9007199254740999'
const audience = 'portal-test-owner'
const execute = promisify(execFile)

test('stdio discovery and per-call authorization for the sales portal', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gscm-mcp-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const keyFile = join(dir, 'public.pem')
  await writeFile(keyFile, await exportSPKI(publicKey))
  const auditFile = join(dir, 'calls.txt')
  const accessFile = join(dir, 'access.json')
  const sourcePage = join(dir, 'upstream.json')
  const access = {
    loginOperators: ['42'],
    sales: {
      [owner]: { customers: ['演练客户甲'], inquiryNumbers: ['D-1'] },
      '43': { inquiryNumbers: ['D-3'] },
    },
  }
  await writeFile(accessFile, JSON.stringify(access))
  const result = {
    status: 'OK', currentPageOnly: true, totalCount: 782, message: 'unfiltered private summary',
    rows: [
      { inquiryNumber: 'D-1', customer: '演练客户乙', portalLink: 'private-test-link' },
      { inquiryNumber: 'D-2', customer: '演练客户甲', status: '开放', raw: 'private-other-data' },
      { inquiryNumber: 'D-3', customer: '演练客户甲' },
      { inquiryNumber: 'D-4', customer: '演练客户甲分公司' },
      { inquiryNumber: 'D-5', customer: '演练客户丙' }, { customer: '演练客户甲' },
      { inquiryNumber: ' d-1' }, {}, null,
    ],
  }
  await writeFile(sourcePage, JSON.stringify(result))
  const source = `
    import { appendFile, readFile, writeFile } from 'node:fs/promises'
    import { serve } from ${JSON.stringify(adapterUrl)}
    const log = (text) => appendFile(process.env.TEST_CALLS, text + '\\n')
    await serve({
      async openLogin() { await log('login'); return { status: 'LOGIN_WINDOW_OPEN', raw: 'unfiltered private data' } },
      async openInquiry(number, permitted) {
        const row = JSON.parse(await readFile(process.env.TEST_PAGE, 'utf8')).rows.find(r => r?.inquiryNumber === number)
        if (!row || !await permitted(row)) return {status:'NOT_ON_PAGE'}
        await log('open')
        return {status:'OK', source:'portal-detail-api', inquiry:row, attachments:['hidden'], materials:['hidden']}
      },
      async listInquiries() {
        await log('list')
        const page = JSON.parse(await readFile(process.env.TEST_PAGE, 'utf8'))
        if (page.nextAccess) await writeFile(process.env.GSCM_ACCESS_FILE, JSON.stringify(page.nextAccess))
        return page
      },
      async close() { await log('close') },
    })
  `
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--input-type=module', '-e', source],
    env: {
      GSCM_ACCESS_FILE: accessFile, GSCM_AUDIENCE: audience, GSCM_PUBLIC_KEY_FILE: keyFile,
      TEST_CALLS: auditFile, TEST_PAGE: sourcePage,
    },
  })
  const client = new Client({ name: 'fixture', version: '1.0.0' })
  await client.connect(transport)
  let closed = false
  t.after(async () => { if (!closed) await client.close() })
  const available = await client.listTools()
  assert.deepEqual(available.tools.map((tool) => tool.name), ['gscm_open_login', 'gscm_list_inquiries','gscm_open_inquiry'])
  for (const tool of available.tools) {
    const fields = { gscm_open_inquiry: ['inquiryNumber', 'filters'], gscm_list_inquiries: ['filters'], gscm_open_login: [] }
    assert.deepEqual(Object.keys(tool.inputSchema.properties), fields[tool.name])
    assert.equal(tool.inputSchema.additionalProperties, false)
    assert.ok(!JSON.stringify(tool).includes('__mateclaw_token__'))
  }
  const now = Math.floor(Date.now() / 1000)
  const claims = {
    iss: 'mateclaw', sub: owner, aud: [audience], iat: now, exp: now + 60,
    trust: 'authenticated', channel_type: 'web',
  }
  function sign(overrides = {}, signingKey = privateKey) {
    return new SignJWT({ ...claims, ...overrides }).setProtectedHeader({ alg: 'RS256' }).sign(signingKey)
  }
  const call = (name, args) => client.callTool({ name, arguments: args })
  const read = async (name, token) => {
    const reply = await call(name, { __mateclaw_token__: token })
    assert.ok(!reply.isError, 'expected successful tool operation')
    return JSON.parse(reply.content[0].text)
  }
  const rejected = async (args, name = 'gscm_list_inquiries') => {
    const result = await call(name, args)
    assert.equal(result.isError, true)
    assert.ok(!JSON.stringify(result).includes('__mateclaw_token__'))
    if (args.__mateclaw_token__) assert.ok(!JSON.stringify(result).includes(args.__mateclaw_token__))
  }
  const token = await sign()
  await rejected({ __mateclaw_token__:token }, 'gscm_open_inquiry')
  await rejected({ __mateclaw_token__:token, inquiryNumber:'D-3' }, 'gscm_open_inquiry')
  await rejected({})
  await rejected({ __mateclaw_user__: owner })
  await rejected({ __mateclaw_token__: 'unverified' })
  await rejected({ __mateclaw_token__: await sign({}, (await generateKeyPair('RS256')).privateKey) })
  for (const invalid of [
    { sub: 'other-sales-id' }, { iss: 'another-issuer' }, { aud: 'another-portal' },
    { aud: [audience, 'another-portal'] }, { exp: now - 1 }, { exp: undefined }, { iat: undefined },
    { trust: 'anonymous' }, { trust: 'external' }, { channel_type: 'api' },
  ]) {
    await rejected({ __mateclaw_token__: await sign(invalid) })
  }
  for (const name of ['gscm_open_login', 'gscm_list_inquiries']) {
    await rejected({ __mateclaw_token__: token, account: 'someone-else' }, name)
    await rejected({}, name)
  }
  await rejected({ __mateclaw_token__: token }, 'unlisted_operation')
  const operatorToken = await sign({ sub: '42' })
  const otherSales = await sign({ sub: '43' })
  await rejected({ __mateclaw_token__: operatorToken })
  await rejected({ __mateclaw_token__: await sign({ sub: 'unknown' }) }, 'gscm_open_login')
  await assert.rejects(readFile(auditFile), { code: 'ENOENT' })
  const opened = await call('gscm_open_inquiry', {__mateclaw_token__:token, inquiryNumber:'D-1'})
  assert.equal(JSON.parse(opened.content[0].text).inquiryNumber,'D-1')
  assert.equal(JSON.stringify(opened).includes('hidden'),false)
  for (const login of [token, operatorToken]) {
    const opened = await read('gscm_open_login', login)
    assert.equal(opened.status, 'LOGIN_WINDOW_OPEN')
    assert.match(opened.message, /适配器所在工作站/)
    assert.deepEqual(Object.keys(opened).sort(), ['message', 'status'])
  }
  const current = await read('gscm_list_inquiries', token)
  assert.deepEqual(Object.keys(current).sort(), ['coverage', 'currentPageOnly', 'message', 'rows', 'status'])
  assert.equal(current.status, 'OK')
  assert.equal(current.currentPageOnly, true)
  assert.equal(current.coverage, 'current_page')
  assert.match(current.message, /其他页可能/)
  assert.deepEqual(current.rows, [
    { inquiryNumber: 'D-1', customer: '演练客户乙' },
    { inquiryNumber: 'D-2', customer: '演练客户甲', status: '开放' },
  ])
  assert.deepEqual((await read('gscm_list_inquiries', otherSales)).rows, [
    { inquiryNumber: 'D-3', customer: '演练客户甲' },
  ])
  await writeFile(sourcePage, JSON.stringify({ ...result, status: 'LOGIN_REQUIRED' }))
  const suspended = await read('gscm_list_inquiries', token)
  assert.equal(suspended.status, 'LOGIN_REQUIRED')
  assert.deepEqual(suspended.rows, [])
  assert.ok(!JSON.stringify(suspended).includes('private'))
  await writeFile(sourcePage, JSON.stringify({ ...result, rows: [] }))
  const empty = await read('gscm_list_inquiries', token)
  assert.equal(empty.status, 'OK')
  assert.deepEqual(empty.rows, [])
  assert.match(empty.message, /当前页/)
  for (const coverage of ['all', 'partial']) {
    await writeFile(sourcePage, JSON.stringify({ ...result, coverage }))
    const paged = await read('gscm_list_inquiries', token)
    assert.equal(paged.coverage, coverage)
    assert.equal(paged.currentPageOnly, false)
    assert.deepEqual(paged.rows, current.rows)
    assert.ok(!JSON.stringify(paged).includes('782'))
    assert.match(paged.message, coverage === 'all' ? /全部页面/ : /其余页面可能/)
  }
  await writeFile(sourcePage, JSON.stringify({ ...result, coverage: 'partial', rows: [] }))
  const partialEmpty = await read('gscm_list_inquiries', token)
  assert.deepEqual(partialEmpty.rows, [])
  assert.match(partialEmpty.message, /其余页面可能/)
  await writeFile(sourcePage, JSON.stringify({ ...result, coverage: 'unknown-private-text' }))
  const badCoverage = await read('gscm_list_inquiries', token)
  assert.equal(badCoverage.status, 'PAGE_CHANGED')
  assert.deepEqual(badCoverage.rows, [])
  assert.ok(!JSON.stringify(badCoverage).includes('private'))
  // Reassigning a previously authorized inquiry takes effect without a server restart.
  access.sales['43'].inquiryNumbers.push('D-1')
  await writeFile(accessFile, JSON.stringify(access))
  await rejected({ __mateclaw_token__: token })
  delete access.sales[owner]
  delete access.loginOperators
  await writeFile(accessFile, JSON.stringify(access))
  await rejected({ __mateclaw_token__: token })
  await writeFile(sourcePage, JSON.stringify(result))
  const reassigned = await read('gscm_list_inquiries', otherSales)
  assert.deepEqual(reassigned.rows.map((row) => row.inquiryNumber), ['D-1', 'D-3'])
  // Change the assignment while the authorized request is reading the portal.
  await writeFile(sourcePage, JSON.stringify({ ...result, nextAccess: { sales: {
    '43': { inquiryNumbers: ['D-3'] }, [owner]: { inquiryNumbers: ['D-1'] },
  } } }))
  const changedDuringRead = await read('gscm_list_inquiries', otherSales)
  assert.deepEqual(changedDuringRead.rows.map((row) => row.inquiryNumber), ['D-3'])
  await writeFile(sourcePage, JSON.stringify({ ...result, nextAccess: { sales: {} } }))
  await rejected({ __mateclaw_token__: otherSales })
  await client.close()
  closed = true
  assert.deepEqual((await readFile(auditFile, 'utf8')).trim().split('\n'),
    ['open', 'login', 'login', ...Array(11).fill('list'), 'close'])
})

test('stdio server requires explicit trusted configuration before opening', async () => {
  const baseEnv = { GSCM_ACCESS_FILE: '/unused.json', GSCM_AUDIENCE: audience, GSCM_PUBLIC_KEY_FILE: '/unused.pem' }
  const source = `import { serve } from ${JSON.stringify(adapterUrl)}; await serve({})`
  for (const missing of Object.keys(baseEnv)) {
    const env = { ...baseEnv }
    delete env[missing]
    await assert.rejects(execute(process.execPath, ['--input-type=module', '-e', source], { env }),
      (error) => error.code === 1 && error.stderr.includes(`缺少配置 ${missing}`))
  }
})

test('personal MCP confines calls to one signed owner and returns only allowlisted portal fields', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gscm-personal-mcp-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const keyFile = join(dir, 'public.pem')
  await writeFile(keyFile, await exportSPKI(publicKey))
  const source = `
    import { serve } from ${JSON.stringify(adapterUrl)}
    const row = { inquiryNumber:'D-1', customer:'演练客户', portalLink:'fixture-hidden-link' }
    await serve({
      async openLogin() { return {status:'LOGIN_WINDOW_OPEN'} },
      async listInquiries() { return {status:'OK',coverage:'all',rows:[row],totalCount:123} },
      async openInquiry(inquiryNumber, permitted) {
        if (inquiryNumber === 'MISMATCH') return {status:'ACCOUNT_MISMATCH'}
        if (inquiryNumber !== row.inquiryNumber || !await permitted(row)) return {status:'NOT_ON_PAGE'}
        return {status:'OK',source:'portal-detail-api',inquiry:row,
          materials:[{line:'1',code:'fixture-part',quantity:'3',notes:'fixture-hidden-notes'}],
          attachments:['fixture-hidden-attachment']}
      },
      async close() {},
    }, undefined, { personalOwner:${JSON.stringify(owner)} })
  `
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--input-type=module', '-e', source],
    env: { GSCM_AUDIENCE: audience, GSCM_PUBLIC_KEY_FILE: keyFile },
  })
  const client = new Client({ name: 'personal-fixture', version: '1.0.0' })
  await client.connect(transport)
  t.after(() => client.close())
  async function call(name, sub = owner, args = {}) {
    const token = await new SignJWT({ trust: 'authenticated', channel_type: 'web' })
      .setProtectedHeader({ alg: 'RS256' }).setSubject(sub).setIssuer('mateclaw').setAudience(audience)
      .setIssuedAt().setExpirationTime('1m').sign(privateKey)
    return client.callTool({name, arguments:{ __mateclaw_token__: token, ...args }})
  }
  for (const [name, args] of [
    ['gscm_open_login', {}], ['gscm_list_inquiries', {}], ['gscm_open_inquiry', {inquiryNumber:'D-1'}],
  ]) assert.equal((await call(name, 'another-owner', args)).isError, true)
  assert.equal((await call('gscm_list_inquiries', owner, {account:'someone-else'})).isError, true)
  const list = await call('gscm_list_inquiries')
  assert.deepEqual(JSON.parse(list.content[0].text).rows, [{inquiryNumber:'D-1',customer:'演练客户'}])
  const detail = await call('gscm_open_inquiry', owner, {inquiryNumber:'D-1'})
  assert.deepEqual(JSON.parse(detail.content[0].text).materials, [{line:'1',code:'fixture-part',quantity:'3'}])
  assert.doesNotMatch(JSON.stringify([list,detail]), /fixture-hidden|123/u)
  const denied = await call('gscm_open_inquiry', owner, {inquiryNumber:'MISMATCH'})
  assert.equal(denied.isError, true)
  assert.match(denied.content[0].text, /账号.*不一致/u)
})
