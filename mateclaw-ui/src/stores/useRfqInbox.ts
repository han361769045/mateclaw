import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { rfqApi, type RfqNotice } from '@/api/rfq'

export const useRfqInbox = defineStore('rfq-inbox', () => {
  const notices = ref<RfqNotice[]>([])
  const initialized = ref(false)
  const unread = computed(() => notices.value.filter(item => !item.read).length)
  const error = ref('')
  let workspace = ''
  let generation = 0
  let fetching = false
  const acknowledged = new Set<string>()

  function switchWorkspace(id: string) {
    generation++
    workspace = id
    fetching = false
    notices.value = []
    error.value = ''
    initialized.value = false
    acknowledged.clear()
  }

  async function refresh(): Promise<RfqNotice[]> {
    if (!workspace || fetching) return []
    const request = generation
    fetching = true
    try {
      const target = workspace
      const latest = await rfqApi.notices(target)
      if (request !== generation) return []
      const known = new Set(notices.value.map(item => item.id))
      let added = latest
      if (initialized.value && latest.length === 50 && !latest.some(item => known.has(item.id))) {
        // A burst can fill the entire newest page between two polls. Recover the gap by cursor.
        let cursor = notices.value[0]?.id ?? '0'
        const missed: RfqNotice[] = []
        for (;;) {
          const next = await rfqApi.notices(target, cursor)
          if (request !== generation) return []
          missed.push(...next)
          if (next.length < 50) break
          const end = next[next.length - 1].id
          if (end === cursor) throw new Error('RFQ notification cursor did not advance')
          cursor = end
        }
        added = missed.reverse()
      }
      const incoming = initialized.value ? added.filter(item => !item.read && !known.has(item.id)) : []
      const merged = new Map([...added, ...latest, ...notices.value].map(item => [item.id, item]))
      for (const row of [...added, ...latest]) {
        if (row.read) acknowledged.delete(row.id)
        merged.set(row.id, acknowledged.has(row.id) ? { ...row, read: true } : row)
      }
      notices.value = [...merged.values()]
      error.value = ''
      initialized.value = true
      return incoming
    } catch (cause) {
      if (request === generation) error.value = cause instanceof Error ? cause.message : String(cause)
      return []
    } finally {
      if (request === generation) fetching = false
    }
  }

  async function read(id: string) {
    const request = generation
    await rfqApi.markRead(workspace, id)
    if (request !== generation) return
    acknowledged.add(id)
    notices.value = notices.value.map(item => item.id === id ? { ...item, read: true } : item)
  }
  return { notices, initialized, unread, error, switchWorkspace, refresh, read }
})
