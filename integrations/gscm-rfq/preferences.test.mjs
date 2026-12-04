import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { clearPreferences, listFollowedInquiries, listingPreferences, readPreferences, writePreferences } from './preferences.mjs'

test('signed sales identities select separate defaults, explicit names override only one request', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gscm-preferences-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const first = await writePreferences(directory, '1001', { followed: ['张三', '李四'], filters: { quoteStatus: '已报价' } })
  const second = await writePreferences(directory, '1002', { followed: ['王五'], quantityDecimals: 2 })
  assert.deepEqual(await readPreferences(directory, '1001'), first)
  assert.deepEqual(await readPreferences(directory, '1002'), second)
  assert.deepEqual(listingPreferences(first), { filters: { quoteStatus: '已报价' }, inquirers: ['张三', '李四'] })
  assert.deepEqual(listingPreferences(first, { inquirer: '王五', productCode: '007' }),
    { filters: { quoteStatus: '已报价', inquirer: '王五', productCode: '007' } })
  assert.deepEqual(listingPreferences(first, { inquiryNumber: 'RFQ-1' }), { filters: { inquiryNumber: 'RFQ-1' } })
  assert.deepEqual(listingPreferences(await readPreferences(directory, '1001')), listingPreferences(first))
  const defaultTenant = { id: '9007199254740999', name: '演练公司' }
  const withTenant = await writePreferences(directory, '1001', { defaultTenant })
  assert.deepEqual(withTenant, { ...first, defaultTenant })
  assert.deepEqual(await readPreferences(directory, '1001'), withTenant)
  assert.deepEqual(await readPreferences(directory, '1002'), second)
  await assert.rejects(writePreferences(directory, '1001', { defaultTenant: { ...defaultTenant, id: 1 } }))
  assert.deepEqual((await writePreferences(directory, '1001', { defaultTenant: { id: defaultTenant.id } })).defaultTenant,
    { id: defaultTenant.id })
  assert.deepEqual(await writePreferences(directory, '1001', { defaultTenant: null }), first)
  await assert.rejects(writePreferences(directory, '1001', { filters: { publishedFrom: '昨天' } }))
  await clearPreferences(directory, '1001')
  assert.equal(await readPreferences(directory, '1001'), null)
  assert.deepEqual(await readPreferences(directory, '1002'), second)
})

test('batch merges only verified pages by inquiry and round and reports missing coverage', async () => {
  const older = { inquiryNumber: 'RFQ-1', round: '1', publishedAt: '2026-10-01' }
  const newer = { inquiryNumber: 'RFQ-1', round: '2', publishedAt: '2026-12-01' }
  const checked = []
  const result = await listFollowedInquiries({ inquirers: ['张三', '李四', '王五'] }, async ({ filters }) => {
    checked.push(filters.inquirer)
    if (filters.inquirer === '李四') return { status: 'PAGE_CHANGED' }
    return { status: 'OK', coverage: 'all', rows: filters.inquirer === '张三' ? [older, newer] : [older] }
  }, Date.now() + 50_000)
  assert.deepEqual(checked, ['张三', '李四', '王五'])
  assert.deepEqual(result.rows, [newer, older])
  assert.equal(result.coverage, 'partial')
  assert.equal(result.perInquirer[1].status, 'PAGE_CHANGED')
  const expired = await listFollowedInquiries({ inquirers: ['张三'] }, () => assert.fail('deadline expired'), Date.now())
  assert.equal(expired.coverage, 'partial')
  assert.equal(expired.perInquirer[0].status, 'NOT_CHECKED')
  let tenantId = 0
  const switched = await listFollowedInquiries({ inquirers: ['张三', '李四'] }, async () =>
    ({ status: 'OK', coverage: 'all', rows: [older], tenantId: String(++tenantId) }), Date.now() + 50_000)
  assert.deepEqual(switched, { status: 'PAGE_CHANGED' })
})
