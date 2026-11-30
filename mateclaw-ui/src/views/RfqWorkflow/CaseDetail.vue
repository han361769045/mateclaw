<template>
  <section class="rfq-detail" :aria-label="t('rfq.details')">
    <header class="rfq-heading">
      <div>
        <span class="rfq-status">{{ t('rfq.status.' + work.status) }}</span>
        <h2>{{ work.inquiryNumber }}</h2>
        <p>{{ work.title }}</p>
      </div>
      <button class="rfq-button" type="button" :disabled="busy" @click="emit('close')">{{ t('rfq.back') }}</button>
    </header>
    <dl class="rfq-facts">
      <div><dt>{{ t('rfq.customer') }}</dt><dd>{{ work.customer }}</dd></div>
      <div><dt>{{ t('rfq.deadline') }}</dt><dd>{{ work.deadline || '—' }}</dd></div>
      <div><dt>{{ t('rfq.currency') }}</dt><dd>{{ work.currency || '—' }}</dd></div>
      <div><dt>{{ t('rfq.excel.tax') }}</dt><dd>{{ [work.taxIncluded, work.taxRate].filter(Boolean).join(' · ') || '—' }}</dd></div>
      <div><dt>{{ t('rfq.buyer') }}</dt><dd>{{ memberName(work.buyerUserId) }}</dd></div>
    </dl>
    <ExcelHistory v-if="isSourcing && isBuyer" :key="work.id" :work="work" :disabled="busy" @adopt="useImportedQuote" />
    <h3>{{ t('rfq.materials') }}</h3>
    <div class="rfq-scroll">
      <table>
        <thead><tr>
          <th>{{ t('rfq.line') }}</th><th>{{ t('rfq.material') }}</th><th>{{ t('rfq.quantity') }}</th>
          <th v-if="showQuotes">{{ t('rfq.supplier') }}</th>
          <th v-if="showCost">{{ t('rfq.cost') }}</th>
          <th v-if="showQuotes">{{ isSourcing ? t('rfq.cost') : t('rfq.salePrice') }}</th>
        </tr></thead>
        <tbody><tr v-for="(line, index) in work.lines" :key="line.line">
          <td>{{ line.line }}</td><td><strong>{{ line.name }}</strong><small>{{ [line.code, line.brand, line.spec].filter(Boolean).join(' · ') }}</small></td>
          <td>{{ line.quantity }} {{ line.unit }}</td>
          <td v-if="showQuotes">
            <input v-if="canEdit && isSourcing" v-model="rows[index].supplier" :aria-label="t('rfq.supplierLine', { n: line.line })" />
            <span v-else>{{ rows[index].supplier || '—' }}</span>
            <template v-if="isBuyer && isSourcing">
              <button v-for="candidate in candidates.filter(c => c.line === line.line)"
                :key="candidate.supplier" type="button" class="rfq-candidate"
                :disabled="busy" @click="applyCandidate(index, candidate)">
                {{ candidate.supplier }} · {{ candidate.recent && candidate.unitPrice ? candidate.unitPrice + ' ' + candidate.currency : t('rfq.requestPrice') }}
                <small>{{ t('rfq.historyDate', { date: candidate.quotedAt }) }}</small>
              </button>
            </template>
          </td>
          <td v-if="showCost">{{ procurementByLine.get(line.line)?.unitPrice ?? '—' }}</td>
          <td v-if="showQuotes">
            <input v-if="canEdit" v-model="rows[index].unitPrice" inputmode="decimal" :aria-label="t('rfq.priceLine', { n: line.line })" />
            <span v-else>{{ rows[index].unitPrice || '—' }}</span>
          </td>
        </tr></tbody>
      </table>
    </div>

    <div v-if="isSales && work.status === 'SALES_NEW'" class="rfq-actions">
      <label>{{ t('rfq.buyer') }}
        <select v-model="buyer"><option value="">{{ t('rfq.chooseBuyer') }}</option>
          <option v-for="person in buyers" :key="person.userId" :value="person.userId">{{ memberName(person.userId) }}</option>
        </select>
      </label>
      <button class="rfq-button primary" :disabled="busy || !buyer" @click="act('handoff', { buyerUserId: buyer })">{{ t('rfq.handoff') }}</button>
    </div>

    <div v-if="isSourcing && isBuyer" class="rfq-actions">
      <button type="button" class="rfq-button" @click="copyLines('supplier')">{{ t('rfq.copyRequest') }}</button>
      <button class="rfq-button primary" :disabled="busy || !valid" @click="act('return-quote', { quotes: trimmedRows() })">{{ t('rfq.sendQuotes') }}</button>
    </div>
    <p v-if="candidateFailure" class="rfq-error" role="alert">{{ candidateFailure }} <button class="rfq-link" @click="loadCandidates">{{ t('rfq.reload') }}</button></p>

    <template v-if="isSales && (work.status === 'SALES_REVIEW' || work.status === 'DRAFT_CONFIRMED')">
      <div v-if="canEdit" class="rfq-actions">
        <button class="rfq-button" :disabled="busy || !dirty || !valid" @click="act('save-draft', { quotes: trimmedRows() })">{{ t('rfq.saveDraft') }}</button>
        <button v-if="work.status === 'SALES_REVIEW'" class="rfq-button primary" :disabled="busy || dirty || !valid" @click="act('confirm-draft')">{{ t('rfq.confirmDraft') }}</button>
        <button v-else class="rfq-button" :disabled="busy" @click="reset">{{ t('rfq.cancel') }}</button>
      </div>
      <p v-if="work.status === 'SALES_REVIEW'" class="rfq-hint">{{ dirty ? t('rfq.saveBeforeConfirm') : t('rfq.confirmHint') }}</p>
      <div v-if="work.status === 'DRAFT_CONFIRMED' && !revising" class="rfq-actions">
        <button class="rfq-button" :disabled="busy || authorizing" @click="revising = true">{{ t('rfq.revise') }}</button>
        <button type="button" class="rfq-button" :disabled="busy" @click="copyLines('customer')">{{ t('rfq.copy') }}</button>
        <button v-if="!authorizing" class="rfq-button primary" :disabled="busy" @click="authorizing = true">{{ t('rfq.startAuthorization') }}</button>
      </div>
      <form v-if="work.status === 'DRAFT_CONFIRMED' && authorizing" class="rfq-confirm" @submit.prevent="authorize">
        <label>{{ t('rfq.confirmNumber', { number: work.inquiryNumber }) }}
          <input v-model="confirmation" autocomplete="off" spellcheck="false" required />
        </label>
        <p class="rfq-hint">{{ t('rfq.authorizationHint') }}</p>
        <div class="rfq-actions">
          <button class="rfq-button primary" type="submit" :disabled="busy || confirmation !== work.inquiryNumber">{{ t('rfq.authorize') }}</button>
          <button class="rfq-button" type="button" :disabled="busy" @click="authorizing = false; confirmation = ''">{{ t('rfq.cancel') }}</button>
        </div>
      </form>
    </template>

    <template v-if="work.status === 'SUBMIT_AUTHORIZED' && isSales">
      <div class="rfq-actions">
        <a class="rfq-button" href="https://gscm.foxconn.com/origin/" target="_blank" rel="noopener noreferrer">{{ t('rfq.openPortal') }}</a>
        <button class="rfq-button" @click="copyLines('customer')">{{ t('rfq.copy') }}</button>
      </div>
      <form class="rfq-confirm" @submit.prevent="recordReceipt">
        <label>{{ t('rfq.receipt') }}<input v-model.trim="receipt" required /></label>
        <p class="rfq-hint">{{ t('rfq.receiptHint') }}</p>
        <button class="rfq-button primary" type="submit" :disabled="busy || !receipt">{{ t('rfq.record') }}</button>
      </form>
    </template>
    <label v-if="copyFallback" class="rfq-confirm">{{ t('rfq.copyManually') }}
      <textarea readonly rows="4" :value="copyFallback" @focus="selectText" />
    </label>
    <p v-if="work.portalReceipt">{{ t('rfq.receipt') }} · {{ work.portalReceipt }}</p>
    <p v-if="failure" role="alert" class="rfq-error">{{ failure }} <button type="button" class="rfq-link" @click="emit('reload')">{{ t('rfq.reload') }}</button></p>
  </section>
</template>
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { rfqApi, type RfqAction, type RfqActionInput, type RfqCase, type RfqQuote, type SupplierCandidate } from '@/api/rfq'
import { mcToast } from '@/composables/useMcToast'
import { completeQuotes, externalLines, quoteRows } from './quote'
import type { RfqMember } from './member'
import ExcelHistory from './ExcelHistory.vue'

const props = defineProps<{ work: RfqCase; workspace: string; members: RfqMember[]; currentUser: string }>()
const emit = defineEmits<{ close: []; reload: []; changed: [value: RfqCase] }>()
const { t } = useI18n()
const rows = ref<RfqQuote[]>([])
const buyer = ref('')
const busy = ref(false)
const failure = ref('')
const revising = ref(false)
const authorizing = ref(false)
const confirmation = ref('')
const receipt = ref('')
const copyFallback = ref('')
const candidates = ref<SupplierCandidate[]>([])
const candidateFailure = ref('')

const isSales = computed(() => props.work.salesUserId === props.currentUser)
const isBuyer = computed(() => props.work.buyerUserId === props.currentUser)
const isSourcing = computed(() => props.work.status === 'BUYER_SOURCING')
const showQuotes = computed(() => props.work.status !== 'SALES_NEW')
const canEdit = computed(() => !busy.value && (isBuyer.value && isSourcing.value ||
  isSales.value && (props.work.status === 'SALES_REVIEW' || revising.value)))
const showCost = computed(() => !isSourcing.value && (props.work.procurementQuotes?.length ?? 0) > 0)
const procurementByLine = computed(() => new Map((props.work.procurementQuotes ?? []).map(row => [row.line, row])))
const buyers = computed(() => props.members.filter(m => ['owner', 'admin', 'member'].includes(m.role) && m.userId !== props.currentUser))
const valid = computed(() => completeQuotes(rows.value))
const dirty = computed(() => JSON.stringify(rows.value) !== JSON.stringify(quoteRows(props.work)))
function memberName(id: string | null) {
  const member = props.members.find(m => m.userId === id)
  return member?.nickname || member?.username || id || '—'
}
function trimmedRows() {
  return rows.value.map(row => ({ line: row.line, supplier: row.supplier.trim(), unitPrice: row.unitPrice.trim() }))
}
function reset() {
  rows.value = quoteRows(props.work)
  buyer.value = props.work.buyerUserId ?? ''
  failure.value = ''
  revising.value = false
  authorizing.value = false
  confirmation.value = ''
  receipt.value = ''
  copyFallback.value = ''
}
watch(() => [props.work.id, props.work.version], reset, { immediate: true })
async function loadCandidates() {
  candidates.value = []
  candidateFailure.value = ''
  const id = props.work.id
  if (!isBuyer.value || !isSourcing.value) return
  try {
    const result = await rfqApi.candidates(props.workspace, id)
    if (props.work.id === id && isSourcing.value) candidates.value = result
  } catch (error) {
    if (props.work.id === id && isSourcing.value) candidateFailure.value = error instanceof Error ? error.message : String(error)
  }
}
watch(() => [props.work.id, props.work.status], loadCandidates, { immediate: true })
function applyCandidate(index: number, candidate: SupplierCandidate) {
  rows.value[index] = { line: candidate.line, supplier: candidate.supplier, unitPrice: candidate.recent ? candidate.unitPrice : '' }
}
function useImportedQuote(quote: RfqQuote) {
  const index = rows.value.findIndex(row => row.line === quote.line)
  if (index >= 0 && isSourcing.value && isBuyer.value && !busy.value) rows.value[index] = quote
}
async function act(action: RfqAction, data: Omit<RfqActionInput, 'version'> = {}) {
  if (busy.value) return
  busy.value = true
  failure.value = ''
  try {
    const work = await rfqApi.act(props.workspace, props.work.id, action, { version: props.work.version, ...data })
    emit('changed', work)
  } catch (error) {
    failure.value = error instanceof Error ? error.message : String(error)
  } finally {
    busy.value = false
  }
}
function authorize() {
  if (authorizing.value && confirmation.value === props.work.inquiryNumber) {
    void act('authorize-submit', { confirmation: confirmation.value })
  }
}
function recordReceipt() {
  if (receipt.value.trim()) void act('record-submitted', { portalReceipt: receipt.value.trim() })
}
function selectText(event: FocusEvent) {
  if (event.target instanceof HTMLTextAreaElement) event.target.select()
}
async function copyLines(audience: 'customer' | 'supplier') {
  const columns = ['line', 'excel.code', 'material', 'excel.brand', 'excel.spec', 'quantity', 'excel.unit']
  if (audience === 'customer') {
    columns.unshift('number')
    columns.push('currency', 'excel.tax', 'excel.rate', 'salePrice')
  }
  const content = externalLines(props.work, audience, columns.map(field => t('rfq.' + field)))
  try {
    await navigator.clipboard.writeText(content)
    mcToast.success(t('rfq.copied'))
  } catch {
    copyFallback.value = content
  }
}
</script>
