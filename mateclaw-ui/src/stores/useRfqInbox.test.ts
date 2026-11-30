import { beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useRfqInbox } from './useRfqInbox'
import { rfqApi, type RfqNotice } from '@/api/rfq'
const row = (n: number): RfqNotice => ({ id: (9007199254740993000n + BigInt(n)).toString(),
  caseId: 'c-' + n, message: '', createdAt: '', read: false })
beforeEach(() => { setActivePinia(createPinia()); vi.restoreAllMocks() })
it('recovers every new notice when more than one server page arrived between polls', async () => {
  const recent = Array.from({ length: 53 }, (_, i) => row(i + 2))
  const api = vi.spyOn(rfqApi, 'notices').mockResolvedValueOnce([row(1)])
    .mockResolvedValueOnce(recent.slice(-50).reverse()).mockResolvedValueOnce(recent.slice(0, 50)).mockResolvedValueOnce(recent.slice(50))
  const inbox = useRfqInbox()
  inbox.switchWorkspace('one')
  expect(await inbox.refresh()).toEqual([])
  expect(await inbox.refresh()).toHaveLength(53)
  expect(api.mock.calls.slice(2)).toEqual([['one', row(1).id], ['one', row(51).id]])
  expect(inbox.notices.map(item => item.id)).toEqual([...recent].reverse().map(item => item.id).concat(row(1).id))
})
it('drops a response that completes after switching workspaces', async () => {
  let resolve!: (value: RfqNotice[]) => void
  vi.spyOn(rfqApi, 'notices').mockReturnValue(new Promise(done => { resolve = done }))
  const inbox = useRfqInbox()
  inbox.switchWorkspace('one')
  const pending = inbox.refresh()
  inbox.switchWorkspace('two')
  resolve([row(1)])
  await pending
  expect(inbox.notices).toEqual([])
})
