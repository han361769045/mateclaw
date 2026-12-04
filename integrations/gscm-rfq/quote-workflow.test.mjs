import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { actorDirectory, normalizeInquiry, quoteCases } from './quote-cases.mjs'
import { quoteFiles } from './quote-files.mjs'
import { quoteFileWeb } from './quote-file-web.mjs'
import { workflowMcp } from './quote-workflow.mjs'

const directory = actorDirectory([
  { id: '1001', name: '销售甲', role: 'sales', canStamp: true },
  { id: '1002', name: '销售乙', role: 'sales' },
  { id: '2001', name: '采购甲', role: 'buyer', email: 'a@example.invalid' },
  { id: '2002', name: '采购乙', role: 'buyer', email: 'b@example.invalid' },
])
const sales = directory.get('1001')
const otherSales = directory.get('1002')
const buyer = directory.get('2001')
const otherBuyer = directory.get('2002')
const origin = 'https://adapter.test'
const price = (line, unitPrice = '100.00', taxRate = '13', taxBasis = 'exclusive') =>
  ({ line, unitPrice, taxRate, taxBasis, currency: 'CNY' })
function official(inquiryNumber, count = 2) {
  return { status: 'OK', inquiry: { inquiryNumber, round: '2', customer: 'TEST CUSTOMER' },
    materials: Array.from({ length: count }, (_, index) => ({
      line: String(index + 1).padStart(3, '0'), name: 'Test material', code: '0001', quantity: '2', unit: 'EA',
    })) }
}

test('direct pricing, authorized handoff, stale versions and sales final amounts', async t => {
  const path = await mkdtemp(join(tmpdir(), 'gscm-cases-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  const db = join(path, 'cases.sqlite')
  const cases = quoteCases(db, directory)
  try {
    const direct = cases.create(sales, normalizeInquiry(official('RFQ-DIRECT'), 'RFQ-DIRECT'))
    assert.equal(cases.create(sales, direct.source).id, direct.id)
    assert.throws(() => cases.get(otherSales, direct.id))
    assert.throws(() => cases.get(buyer, direct.id))
    assert.throws(() => cases.prices(sales, direct.id, 1, [price('001'), price('001')]))
    const priced = cases.prices(sales, direct.id, 1, [price('001'), price('002', '110', '10', 'inclusive')])
    assert.throws(() => cases.prices(sales, direct.id, 1, [price('001')]), /版本/)
    const directPreview = cases.preview(sales, direct.id, priced.revision)
    assert.equal(directPreview.totalNet, '400.00')
    assert.equal(directPreview.totalTax, '46.00')
    assert.equal(directPreview.totalGross, '446.00')
    const approval = cases.approve(sales, directPreview, { version: 'q1' })
    assert.equal(cases.approve(sales, directPreview, { version: 'q1' }).id, approval.id)
    assert.equal(cases.getQuote(sales, direct.id, approval.id).ready, false)
    cases.storeFiles(approval, Buffer.from('xlsx'), Buffer.from('pdf'))
    assert.equal(cases.getQuote(sales, direct.id, approval.id).ready, true)
    assert.equal(Buffer.from(cases.download(sales, direct.id, approval.id, 'pdf')).toString(), 'pdf')
    const repriced = cases.prices(sales, direct.id, priced.revision, [price('001', '101')])
    const newApproval = cases.approve(sales, cases.preview(sales, direct.id, repriced.revision), { version: 'q1' })
    assert.notEqual(newApproval.id, approval.id)
    assert.equal(cases.list(buyer).length, 0)
    assert.throws(() => cases.approve(otherSales, directPreview, {}), /用章权限/)

    const requested = cases.create(sales, normalizeInquiry(official('RFQ-BUYER'), 'RFQ-BUYER'))
    const dispatched = cases.handoff(sales, requested.id, 1, buyer.id)
    assert.equal(dispatched.notify, true)
    assert.equal(cases.handoff(sales, requested.id, 1, buyer.id).notify, false)
    assert.throws(() => cases.handoff(sales, requested.id, 2, otherBuyer.id))
    assert.equal(cases.list(buyer).length, 1)
    assert.equal(cases.list(otherBuyer).length, 0)
    assert.throws(() => cases.get(otherBuyer, requested.id))
    assert.throws(() => cases.submitBuyer(buyer, requested.id, 2), /缺少/)
    assert.throws(() => cases.preview(sales, requested.id, 2), /尚未提交/)
    const cost = cases.prices(buyer, requested.id, 2, [price('001', '3'), price('002', '4')])
    const submitted = cases.submitBuyer(buyer, requested.id, cost.revision)
    assert.throws(() => cases.prices(buyer, requested.id, submitted.revision, [price('001', '5')]), /已提交/)
    const adjusted = cases.prices(sales, requested.id, submitted.revision, [price('001', '20'), price('002', '30')])
    assert.equal(cases.preview(sales, requested.id, adjusted.revision).totalGross, '113.00')
    assert.equal(cases.get(buyer, requested.id).sellerPrices, undefined)
    assert.equal(cases.get(buyer, requested.id).quoteId, undefined)
  } finally { cases.close() }
  const restarted = quoteCases(db, directory)
  try { assert.equal(restarted.list(sales).length, 2); assert.equal(restarted.list(buyer).length, 1) }
  finally { restarted.close() }
})

test('drafts with the same inquiry number and round stay separate across tenants', () => {
  const cases = quoteCases(':memory:', directory)
  try {
    const inquiryNumber = 'RFQ-REUSED'
    const received = official(inquiryNumber)
    const legacy = cases.create(sales, normalizeInquiry(received, inquiryNumber))
    const source = normalizeInquiry({ ...received, tenantId: '9007199254740991' }, inquiryNumber)
    const first = cases.create(sales, source)
    const second = cases.create(sales, normalizeInquiry({ ...received, tenantId: '9007199254740992' }, inquiryNumber))
    assert.equal(cases.create(sales, source).id, first.id)
    assert.equal(new Set([legacy.id, first.id, second.id]).size, 3)
    assert.equal(cases.get(sales, legacy.id).source.tenantId, undefined)
    assert.equal(cases.get(sales, second.id).source.tenantId, '9007199254740992')
  } finally { cases.close() }
})

test('MCP uses caller identity and browser file grants need a same-user confirmation', async t => {
  const preferencesDirectory = await mkdtemp(join(tmpdir(), 'gscm-workflow-'))
  t.after(() => rm(preferencesDirectory, { recursive: true, force: true }))
  const cases = quoteCases(':memory:', directory)
  t.after(() => cases.close())
  const files = {
    exportPrices: async () => Buffer.from('test-excel'),
    importPrices: async () => [price('001')],
    officialTemplate: () => ({ version: 'v1' }),
    renderOfficial: async () => { throw new Error('simulated renderer outage') },
  }
  const web = quoteFileWeb({ origin, cases, files })
  const http = createServer(web.handle)
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => http.close())
  const base = 'http://127.0.0.1:' + http.address().port + '/gscm-files/'
  let notifications = 0
  const make = workflowMcp({ cases, files, web, directory, preferencesDirectory, verify: async token => token,
    source: async args => official(args.inquiryNumber), enableApprovals: true,
    notify: async () => { notifications++; return { status: 'SENT' } } })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const mcp = make()
  const client = new Client({ name: 'test', version: '1' })
  await mcp.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(() => client.close())
  const raw = (owner, name, args = {}) => client.callTool({ name, arguments: { ...args, __mateclaw_token__: owner } })
  const call = async (...args) => {
    const response = await raw(...args)
    assert.equal(response.isError, undefined, response.content[0].text)
    try { return JSON.parse(response.content[0].text) } catch { return response.content[0].text }
  }

  assert.equal((await raw('2001', 'gscm_create_case', { inquiryNumber: 'RFQ-MCP' })).isError, true)
  const defaultTenant = { id: '9007199254740999', name: '演练公司' }
  assert.deepEqual((await call('1001', 'gscm_set_preferences', { followed: ['张三'], defaultTenant })).defaultTenant, defaultTenant)
  assert.deepEqual((await call('1001', 'gscm_preferences')).saved.defaultTenant, defaultTenant)
  assert.equal((await call('1001', 'gscm_set_preferences', { defaultTenant: null })).defaultTenant, undefined)
  assert.equal((await call('1002', 'gscm_preferences')).saved, null)
  const draft = await call('1001', 'gscm_create_case', { inquiryNumber: 'RFQ-MCP' })
  const args = { caseId: draft.id, revision: draft.revision, buyer: '2001' }
  await call('1001', 'gscm_confirm_handoff', args)
  await call('1001', 'gscm_confirm_handoff', args)
  assert.equal(notifications, 1)
  const task = (await call('2001', 'gscm_cases'))[0]
  const fileLink = await call('2001', 'gscm_price_file_link', { caseId: task.id, revision: task.revision })
  const ticket = fileLink.match(/#([A-Za-z0-9_-]{43})/)[1]
  const redeemed = await fetch(base + 'redeem', { method: 'POST', headers: { Origin: origin }, body: ticket })
  assert.equal(redeemed.status, 204)
  assert.equal((await fetch(base + 'redeem', { method: 'POST', headers: { Origin: origin }, body: ticket })).status, 403)
  const cookie = redeemed.headers.get('set-cookie').split(';')[0]
  const code = (await (await fetch(base + 'state', { headers: { cookie } })).json()).code
  assert.equal((await raw('2002', 'gscm_confirm_file_link', { code })).isError, true)
  assert.equal((await fetch(base + 'export', { headers: { cookie } })).status, 403)
  await call('2001', 'gscm_confirm_file_link', { code })
  assert.equal(await (await fetch(base + 'export', { headers: { cookie } })).text(), 'test-excel')
  const upload = { method: 'POST', headers: { cookie, Origin: origin, 'Content-Type': 'application/octet-stream' }, body: 'fake' }
  assert.equal((await fetch(base + 'upload', { ...upload, headers: { ...upload.headers, Origin: 'https://other.test' } })).status, 403)
  assert.equal((await fetch(base + 'upload', upload)).status, 200)
  assert.equal((await fetch(base + 'upload', upload)).status, 409)
  const direct = await call('1001', 'gscm_create_case', { inquiryNumber: 'RFQ-FAIL' })
  await call('1001', 'gscm_set_prices', { caseId: direct.id, revision: 1, entries: [price('001'), price('002')] })
  const failed = await call('1001', 'gscm_confirm_quote', { caseId: direct.id, revision: 2 })
  assert.equal(failed.status, 'RENDER_FAILED')
  assert.equal((await raw('1001', 'gscm_quote_file_link', { caseId: direct.id, quoteId: failed.quoteId })).isError, true)
})

test('real workbook roundtrip and stamped Letter PDF use identical official amounts', { skip: !process.env.GSCM_TEST_PYTHON }, async t => {
  const python = process.env.GSCM_TEST_PYTHON
  const folder = await mkdtemp(join(tmpdir(), 'gscm-docs-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const config = JSON.parse(await readFile(new URL('../../deploy/gscm-rfq/workflow.example.json', import.meta.url)))
  execFileSync(python, ['-c', `
from openpyxl import Workbook
from PIL import Image, ImageDraw
from pathlib import Path
import sys
folder = Path(sys.argv[1])
for name in ('sales', 'supplier', 'official'):
    book = Workbook()
    sheet = book.active
    sheet['A1'] = 'TEST ONLY'
    if name == 'official':
        sheet['A19'] = 'LINE'
        sheet['A20'] = '-'
        sheet['L20'] = '-'
        sheet['A34'] = 'End'
        sheet.merge_cells('A27:D27')
    else:
        sheet['A6'] = '-'
        sheet['K6'] = '-'
    book.save(folder / (name + '.xlsx'))
seal = Image.new('RGB', (100, 100), 'white')
draw = ImageDraw.Draw(seal)
draw.ellipse((2, 2, 97, 97), outline='red', width=4)
draw.text((19, 42), 'TEST ONLY', fill='red')
seal.save(folder / 'approved-seal.png')
`, folder])
  const files = await quoteFiles({ config: config.templates, directory: folder, secret: 'Z'.repeat(32), python })
  const cases = quoteCases(':memory:', directory)
  t.after(() => cases.close())
  const record = cases.create(sales, normalizeInquiry(official('RFQ-XLSX', 85), 'RFQ-XLSX'))
  const input = join(folder, 'upload.xlsx')
  await writeFile(input, await files.exportPrices(sales, record))
  execFileSync(python, ['-c', `
from openpyxl import load_workbook
import sys
p = sys.argv[1]
book = load_workbook(p)
sheet = book.active
for row in range(6, 91):
    assert sheet[f'B{row}'].value == '0001'
    sheet[f'G{row}'], sheet[f'H{row}'] = 123.45, 'CNY'
    sheet[f'I{row}'], sheet[f'J{row}'] = 13, 'exclusive'
book.save(p)
`, input])
  const sourceBytes = await readFile(input)
  await assert.rejects(files.importPrices(otherSales, record, sourceBytes))
  await assert.rejects(files.importPrices(sales, { ...record, revision: 2 }, sourceBytes))
  const entries = await files.importPrices(sales, record, sourceBytes)
  assert.equal(entries.length, 85)
  assert.equal(entries[0].line, '001')
  execFileSync(python, ['-c', `
from openpyxl import load_workbook
import sys
p = sys.argv[1]
book = load_workbook(p)
book.active['E6'] = 999
book.save(p)
`, input])
  await assert.rejects(files.importPrices(sales, record, await readFile(input)))
  const updated = cases.prices(sales, record.id, record.revision, entries)
  const preview = cases.preview(sales, record.id, updated.revision)
  assert.equal(preview.totalGross, '23715.00')
  const finalized = cases.approve(sales, preview, files.officialTemplate())
  const rendered = await files.renderOfficial(finalized)
  await writeFile(join(folder, 'output.xlsx'), rendered.excel)
  await writeFile(join(folder, 'output.pdf'), rendered.pdf)
  const single = cases.create(sales, normalizeInquiry(official('RFQ-SINGLE', 1), 'RFQ-SINGLE'))
  const pricedSingle = cases.prices(sales, single.id, single.revision, [price('001')])
  const confirmedSingle = cases.approve(sales, cases.preview(sales, single.id, pricedSingle.revision), files.officialTemplate())
  const renderedSingle = await files.renderOfficial(confirmedSingle)
  await writeFile(join(folder, 'single.pdf'), renderedSingle.pdf)
  execFileSync(python, ['-c', `
from openpyxl import load_workbook
from pypdf import PdfReader
from pathlib import Path
import sys
folder = Path(sys.argv[1])
book = load_workbook(folder / 'output.xlsx', data_only=True)
assert len(book.worksheets) == 1
assert len(book.active._images) == 1
assert book.active['J107'].value == 23715
pdf = PdfReader(folder / 'output.pdf')
assert len(pdf.pages) > 1
assert all(float(page.mediabox.width) == 612 and float(page.mediabox.height) == 792 for page in pdf.pages)
assert any(page.images for page in pdf.pages)
text = ''.join(page.extract_text() for page in pdf.pages)
assert '23715.00' in text.replace(',', '')
assert 'TEST CUSTOMER' in text
single = PdfReader(folder / 'single.pdf')
assert len(single.pages) == 1 and single.pages[0].images
assert '226.00' in single.pages[0].extract_text()
`, folder])
})

test('signed MCP crosses the HTTP service boundary without changing the sales identity', async t => {
  const { exportSPKI, generateKeyPair, SignJWT } = await import('jose')
  const { callWorker, startSalesGateway } = await import('./sales-gateway.mjs')
  const { servePersonalHttp } = await import('./mcp-http.mjs')
  const { startWorkflow } = await import('./quote-workflow.mjs')
  const folder = await mkdtemp(join(tmpdir(), 'gscm-signed-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const audience = 'gscm-fixture'
  const keyFile = join(folder, 'public.pem')
  const config = join(folder, 'workflow.json')
  await writeFile(keyFile, await exportSPKI(publicKey))
  await writeFile(config, JSON.stringify({ chatOrigin: 'https://chat.test', actors: [...directory.values()], templates: {} }))
  process.env.GSCM_PUBLIC_KEY_FILE = keyFile
  process.env.GSCM_AUDIENCE = audience
  const preferencesDirectory = join(folder, 'preferences')
  const workerSecret = 'p'.repeat(32)
  const adapters = new Map()
  const worker = await servePersonalHttp({
    async openInquiry(inquiryNumber) { return { ...official(inquiryNumber), source: 'portal-detail-api' } },
    async listInquiries(options) {
      adapters.set(sales.id, options)
      return { status: 'OK', coverage: 'all', rows: [{ inquiryNumber: 'RFQ-SIGNED' }] }
    },
    async close() {},
  }, { personalOwner: sales.id, host: '127.0.0.1', port: 0, secret: workerSecret })
  t.after(() => worker.close())
  const workerEndpoint = 'http://127.0.0.1:' + worker.address.port + '/mcp'
  const gatewaySecret = 'g'.repeat(32)
  const gateway = await startSalesGateway({ workers: [{ owner: sales.id, endpoint: workerEndpoint, secret: workerSecret }],
    publicOrigin: origin, secret: gatewaySecret, mcpPort: 0, webPort: 0, preferencesDirectory })
  t.after(() => gateway.close())
  const gatewayEndpoint = new URL('http://127.0.0.1:' + gateway.mcp.port + '/mcp')
  const workflowSecret = 'w'.repeat(32)
  const workflow = await startWorkflow({
    GSCM_WORKFLOW_CONFIG: config, GSCM_WORKFLOW_DB: join(folder, 'data', 'workflow.sqlite'),
    GSCM_WORKFLOW_ASSETS: folder, GSCM_PREFERENCES_DIR: preferencesDirectory, GSCM_PUBLIC_KEY_FILE: keyFile,
    GSCM_WORKFLOW_FILE_KEY: 'k'.repeat(32), GSCM_WORKFLOW_MCP_SECRET: workflowSecret, GSCM_AUDIENCE: audience,
    GSCM_SOURCE_MCP: gatewayEndpoint.href, GSCM_SOURCE_SECRET: gatewaySecret, GSCM_WORKFLOW_ORIGIN: origin,
    GSCM_WORKFLOW_WEB_PORT: '0', GSCM_WORKFLOW_MCP_PORT: '0',
  })
  t.after(() => workflow.close())
  const workflowEndpoint = new URL('http://127.0.0.1:' + workflow.mcp.port + '/mcp')
  async function invoke(endpoint, secret, actor, name, args = {}, aud = audience) {
    const jwt = await new SignJWT({ trust: 'authenticated', channel_type: 'web' }).setProtectedHeader({ alg: 'RS256' })
      .setIssuer('mateclaw').setAudience(aud).setSubject(actor).setIssuedAt().setExpirationTime('60s').sign(privateKey)
    return callWorker({ endpoint, secret }, { name, arguments: { ...args, __mateclaw_token__: jwt } })
  }
  const create = args => invoke(workflowEndpoint, workflowSecret, args.actor, 'gscm_create_case',
    { inquiryNumber: 'RFQ-SIGNED' }, args.aud)
  assert.equal((await create({ actor: otherSales.id })).isError, true)
  assert.equal((await create({ actor: sales.id, aud: 'wrong-tool' })).isError, true)
  const drafted = await create({ actor: sales.id })
  assert.equal(drafted.isError, undefined, drafted.content[0].text)
  const draft = JSON.parse(drafted.content[0].text)
  assert.equal(draft.seller, sales.id)
  assert.equal(draft.source.lines.length, 2)
  assert.equal((await invoke(workflowEndpoint, workflowSecret, sales.id, 'gscm_confirm_handoff',
    { caseId: draft.id, revision: draft.revision, buyer: buyer.id })).isError, true)
  await invoke(workflowEndpoint, workflowSecret, sales.id, 'gscm_set_preferences', { followed: ['张三', '李四'] })
  await invoke(gatewayEndpoint, gatewaySecret, sales.id, 'gscm_list_inquiries')
  assert.deepEqual(adapters.get(sales.id).inquirers, ['张三', '李四'])
  assert.equal((await invoke(workflowEndpoint, workflowSecret, buyer.id, 'gscm_cases')).content[0].text, '[]')
})
