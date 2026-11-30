import { afterEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import { createI18n } from 'vue-i18n'
import CaseDetail from './CaseDetail.vue'
import { rfqApi, type RfqCase, type RfqStatus } from '@/api/rfq'
import { completeQuotes, externalLines } from './quote'
import en from '@/i18n/locales/en-US'

const sale = '9223372036854775801'
const buyer = '9223372036854775802'
const workspace = '9223372036854775803'
const inquiry: RfqCase = {
  id: 'case-id', inquiryNumber: 'RFQ-100', title: 'Test inquiry', customer: 'Customer',
  salesUserId: sale, buyerUserId: buyer, status: 'SALES_REVIEW', version: 3,
  lines: [{ line: '1', code: '=formula', name: 'AP', quantity: '2', unit: 'pcs' }],
  procurementQuotes: [{ line: '1', supplier: 'Private supplier', unitPrice: '88.25' }],
  quotes: [{ line: '1', supplier: 'Private supplier', unitPrice: '90.50' }],
  currency: 'CNY', round: '', publishedAt: '', deadline: '', updatedAt: '', portalReceipt: null,
}
let app: App
const mount = (status: RfqStatus = 'SALES_REVIEW', user = sale) => {
  const work = ref({ ...inquiry, status })
  const root = document.createElement('div')
  document.body.appendChild(root)
  app = createApp(() => h(CaseDetail, {
    work: work.value, workspace, members: [], currentUser: user,
    onChanged: updated => { work.value = updated },
  }))
  app.use(createI18n({ legacy: false, locale: 'en', messages: { en: { rfq: en.rfq } } }))
  app.mount(root)
  return root
}
const tick = async () => { await Promise.resolve(); await nextTick() }
const button = (root: HTMLElement, label: string) => Array.from(root.querySelectorAll('button')).find(b => b.textContent === label)
afterEach(() => { app?.unmount(); document.body.innerHTML = ''; vi.restoreAllMocks() })

it('confirms contents first and requires retyping the inquiry number to authorize a separate request', async () => {
  const act = vi.spyOn(rfqApi, 'act').mockResolvedValueOnce({ ...inquiry, version: 4, status: 'DRAFT_CONFIRMED' })
    .mockResolvedValueOnce({ ...inquiry, version: 5, status: 'SUBMIT_AUTHORIZED' })
  const root = mount()
  button(root, en.rfq.confirmDraft)!.click()
  await tick()
  expect(act.mock.calls).toEqual([[workspace, inquiry.id, 'confirm-draft', { version: 3 }]])
  expect(root.querySelector('a[href*="foxconn"]')).toBeNull()
  button(root, en.rfq.startAuthorization)!.click()
  await tick()
  const form = root.querySelector('form')!
  form.dispatchEvent(new Event('submit', { cancelable: true }))
  expect(act).toHaveBeenCalledTimes(1)
  const input = form.querySelector('input')!
  input.value = inquiry.inquiryNumber
  input.dispatchEvent(new Event('input'))
  form.dispatchEvent(new Event('submit', { cancelable: true }))
  await tick()
  expect(act).toHaveBeenLastCalledWith(workspace, inquiry.id, 'authorize-submit', { version: 4, confirmation: inquiry.inquiryNumber })
  expect(root.querySelector('a[href*="foxconn"]')).not.toBeNull()
  expect(act).toHaveBeenCalledTimes(2)
})

it('requires draft edits to be saved before sales confirms a price and withholds sales actions from procurement', async () => {
  const root = mount()
  const input = root.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!
  input.value = '100.11'
  input.dispatchEvent(new Event('input'))
  await tick()
  expect(button(root, en.rfq.confirmDraft)?.disabled).toBe(true)
  expect(button(root, en.rfq.saveDraft)?.disabled).toBe(false)
  app.unmount()
  const other = mount('DRAFT_CONFIRMED', buyer)
  expect(button(other, en.rfq.startAuthorization)).toBeUndefined()
})

it('separates supplier inquiry and customer pricing exports, preserves decimals and neutralizes spreadsheet formulas', () => {
  const customer = externalLines(inquiry, 'customer')
  expect(customer).toContain("'=formula")
  expect(customer).toContain('90.50')
  expect(customer).not.toContain('88.25')
  expect(customer).not.toContain('Private supplier')
  const supplier = externalLines(inquiry, 'supplier')
  expect(supplier).not.toContain('90.50')
  expect(supplier).not.toContain(inquiry.customer)
  expect(completeQuotes([{ line: '1', supplier: 'S', unitPrice: '0.000001' }])).toBe(true)
  expect(completeQuotes([{ line: '1', supplier: 'S', unitPrice: '0.0000001' }])).toBe(false)
})
