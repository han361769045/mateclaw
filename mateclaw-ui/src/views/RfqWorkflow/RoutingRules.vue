<template>
  <section class="rfq-routing" :aria-label="t('rfq.routes')">
    <header class="rfq-heading">
      <p class="rfq-hint">{{ t('rfq.routing.order') }}</p>
      <button v-if="!dirty" class="rfq-button" type="button" :disabled="busy" @click="load">{{ t('rfq.reload') }}</button>
    </header>
    <p v-if="failure" class="rfq-error" role="alert">
      {{ failure }}
      <button v-if="conflict" type="button" class="rfq-link" @click="load">{{ t('rfq.routing.reloadConflict') }}</button>
    </p>
    <p v-if="!original && busy">{{ t('rfq.loading') }}</p>
    <form v-if="original" @submit.prevent="save">
      <fieldset :disabled="busy">
        <p v-if="!rows.length" class="rfq-empty">{{ t('rfq.routing.empty') }}</p>
        <div v-for="row in rows" :key="row.key" class="rfq-rule">
          <label>{{ t('rfq.routing.kind') }}
            <select v-model="row.kind">
              <option value="CUSTOMER">{{ t('rfq.customer') }}</option>
              <option value="INQUIRY">{{ t('rfq.number') }}</option>
            </select>
          </label>
          <label>{{ row.kind === 'CUSTOMER' ? t('rfq.routing.customerName') : t('rfq.number') }}
            <input v-model="row.value" required :maxlength="row.kind === 'CUSTOMER' ? 240 : 128" />
          </label>
          <label>{{ t('rfq.routing.sales') }}
            <select v-model="row.salesUserId" required @change="clearSameBuyer(row)">
              <option disabled value="">{{ t('rfq.routing.chooseSales') }}</option>
              <option v-if="missing(row.salesUserId)" :value="row.salesUserId" disabled>{{ t('rfq.routing.unavailable', { id: row.salesUserId }) }}</option>
              <option v-for="member in eligible" :key="member.userId" :value="member.userId">{{ person(member) }}</option>
            </select>
          </label>
          <label>{{ t('rfq.routing.buyer') }}
            <select v-model="row.buyerUserId">
              <option :value="null">{{ t('rfq.routing.defaultBuyer') }}</option>
              <option v-if="missing(row.buyerUserId)" :value="row.buyerUserId" disabled>{{ t('rfq.routing.unavailable', { id: row.buyerUserId }) }}</option>
              <option v-for="member in eligible.filter(m => m.userId !== row.salesUserId)" :key="member.userId" :value="member.userId">{{ person(member) }}</option>
            </select>
          </label>
          <button class="rfq-link" type="button" @click="remove(row.key)">{{ t('rfq.routing.remove') }}</button>
        </div>
        <p v-if="duplicate" class="rfq-error" role="alert">{{ t('rfq.routing.duplicate', { value: duplicate }) }}</p>
        <div class="rfq-actions">
          <button class="rfq-button" type="button" @click="add">{{ t('rfq.routing.add') }}</button>
          <button class="rfq-button primary" type="submit" :disabled="!canSave">{{ t('rfq.routing.save') }}</button>
          <button v-if="dirty && !conflict" class="rfq-link" type="button" @click="reset(original)">{{ t('rfq.cancel') }}</button>
        </div>
      </fieldset>
    </form>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { rfqApi, type RfqRouteRule, type RfqRoutes } from '@/api/rfq'
import { mcToast } from '@/composables/useMcToast'
import type { RfqMember } from './member'

interface DraftRule extends RfqRouteRule { key: number }
const props = defineProps<{ workspace: string; members: RfqMember[] }>()
const { t } = useI18n()
const original = ref<RfqRoutes | null>(null)
const rows = ref<DraftRule[]>([])
const busy = ref(false)
const failure = ref('')
const conflict = ref(false)
let nextKey = 0
const eligible = computed(() => props.members.filter(m => ['member', 'admin', 'owner'].includes(m.role)))
const memberIds = computed(() => new Set(eligible.value.map(m => m.userId)))
const missing = (id: string | null) => !!id && !memberIds.value.has(id)
const person = (m: RfqMember) => m.nickname && m.nickname !== m.username ? m.nickname + ' (' + m.username + ')' : m.username
const rules = computed<RfqRouteRule[]>(() => rows.value.map(({ kind, value, salesUserId, buyerUserId }) =>
  ({ kind, value: value.trim(), salesUserId, buyerUserId })))
const dirty = computed(() => original.value !== null && JSON.stringify(rules.value) !== JSON.stringify(original.value.rules))
const duplicate = computed(() => {
  const seen = new Set<string>()
  for (const rule of rules.value) {
    if (!rule.value) continue
    const key = JSON.stringify([rule.kind, rule.value])
    if (seen.has(key)) return rule.value
    seen.add(key)
  }
  return ''
})
const canSave = computed(() => dirty.value && !conflict.value && !duplicate.value && rules.value.every(rule =>
  rule.value && memberIds.value.has(rule.salesUserId) && !missing(rule.buyerUserId) && rule.salesUserId !== rule.buyerUserId))

function reset(snapshot: RfqRoutes) {
  original.value = snapshot
  rows.value = snapshot.rules.map(rule => ({ ...rule, key: ++nextKey }))
  failure.value = ''
  conflict.value = false
}
function add() {
  rows.value.push({ key: ++nextKey, kind: 'CUSTOMER', value: '', salesUserId: '', buyerUserId: null })
}
function remove(key: number) { rows.value = rows.value.filter(row => row.key !== key) }
function clearSameBuyer(row: DraftRule) {
  if (row.buyerUserId === row.salesUserId) row.buyerUserId = null
}
function message(cause: unknown) { return cause instanceof Error ? cause.message : String(cause) }
async function load() {
  if (busy.value) return
  busy.value = true
  try { reset(await rfqApi.routes(props.workspace)) } catch (cause) {
    failure.value = message(cause)
  } finally { busy.value = false }
}
async function save() {
  if (busy.value || !original.value || !canSave.value) return
  busy.value = true
  try {
    reset(await rfqApi.saveRoutes(props.workspace, { version: original.value.version, rules: rules.value }))
    mcToast.success(t('rfq.routing.saved'))
  } catch (cause) {
    const err = cause as { code?: number; response?: { status?: number; data?: { code?: number } } }
    conflict.value = [err.code, err.response?.status, err.response?.data?.code].includes(409)
    failure.value = conflict.value ? t('rfq.routing.conflict') : message(cause)
  } finally { busy.value = false }
}
onMounted(load)
</script>
