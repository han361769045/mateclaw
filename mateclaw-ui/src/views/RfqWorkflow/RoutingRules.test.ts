import { afterEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import { createI18n } from 'vue-i18n'
import { rfqApi, type RfqRouteRule } from '@/api/rfq'
import en from '@/i18n/locales/en-US'
import RoutingRules from './RoutingRules.vue'

const workspace = '9223372036854775800'
const seller = '9223372036854775801'
const buyer = '9223372036854775802'
const members = [
  { userId: seller, username: 'sales', role: 'admin' },
  { userId: buyer, username: 'buyer', role: 'member' },
  { userId: '999', username: 'observer', role: 'viewer' },
]
let app: App
afterEach(() => { app?.unmount(); document.body.innerHTML = ''; vi.restoreAllMocks() })
const tick = async () => { await Promise.resolve(); await nextTick(); await nextTick() }
const rule: RfqRouteRule = { kind: 'CUSTOMER', value: 'Sample Co', salesUserId: seller, buyerUserId: buyer }
const button = (root: HTMLElement, name: string) => [...root.querySelectorAll('button')].find(b => b.textContent === name)!
async function mount(rules: RfqRouteRule[]) {
  vi.spyOn(rfqApi, 'routes').mockResolvedValue({ version: 10, rules })
  const container = document.createElement('div')
  document.body.append(container)
  app = createApp({ render: () => h(RoutingRules, { workspace, members }) })
  app.use(createI18n({ legacy: false, locale: 'en', messages: { en } }))
  app.mount(container)
  await tick()
  return container
}
function set(el: HTMLInputElement | HTMLSelectElement, value: string) {
  el.value = value
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input'))
}

it('adds a number assignment, filters viewers and preserves string member ids and the fetched revision', async () => {
  const root = await mount([])
  expect(root.textContent).toContain(en.rfq.routing.empty)
  const added: RfqRouteRule = {kind:'INQUIRY', value:'RFQ-234', salesUserId:seller, buyerUserId:buyer}
  const save = vi.spyOn(rfqApi, 'saveRoutes').mockResolvedValue({ version: 11, rules: [added] })
  button(root, en.rfq.routing.add).click()
  await tick()
  const [kind, sales, purchasing] = root.querySelectorAll('select')
  expect(sales.textContent).not.toContain('observer')
  set(kind, added.kind)
  set(root.querySelector('input')!, '  RFQ-234  ')
  set(sales, seller)
  await tick()
  expect([...purchasing.options].map(o => o.value)).not.toContain(seller)
  set(purchasing, buyer)
  await tick()
  root.querySelector('form')!.dispatchEvent(new Event('submit', {cancelable: true}))
  await tick()
  expect(save.mock.calls).toEqual([[workspace, { version:10, rules:[added] }]])
  expect(button(root, en.rfq.routing.save).disabled).toBe(true)
})

it('rejects duplicate grants and does not overwrite a concurrently changed assignment after a conflict', async () => {
  const root = await mount([rule])
  button(root, en.rfq.routing.add).click()
  await tick()
  const rows = root.querySelectorAll('.rfq-rule')
  set(rows[1].querySelector('input')!, rule.value)
  set(rows[1].querySelectorAll('select')[1], seller)
  await tick()
  expect(button(root, en.rfq.routing.save).disabled).toBe(true)
  expect(root.querySelector('[role=alert]')?.textContent).toContain(rule.value)
  button(rows[0] as HTMLElement, en.rfq.routing.remove).click()
  await tick()
  const save = vi.spyOn(rfqApi, 'saveRoutes').mockRejectedValue(Object.assign(new Error('stale'), {code:409}))
  root.querySelector('form')!.dispatchEvent(new Event('submit', {cancelable: true}))
  await tick()
  expect(root.textContent).toContain(en.rfq.routing.conflict)
  expect(button(root, en.rfq.routing.save).disabled).toBe(true)
  root.querySelector('form')!.dispatchEvent(new Event('submit', {cancelable: true}))
  expect(save).toHaveBeenCalledTimes(1)
  vi.mocked(rfqApi.routes).mockResolvedValue({version:11, rules:[]})
  button(root,en.rfq.routing.reloadConflict).click()
  await tick()
  expect(root.textContent).toContain(en.rfq.routing.empty)
})
