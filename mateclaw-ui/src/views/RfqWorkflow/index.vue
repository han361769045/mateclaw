<template>
  <main class="mc-page-shell rfq">
    <div class="mc-page-frame">
      <div class="mc-page-inner">
        <header class="mc-page-header">
          <div><h1 class="mc-page-title">{{ t('rfq.title') }}</h1></div>
          <button v-if="tab !== 'routes'" type="button" class="rfq-button" @click="reload" :disabled="loading">{{ t('rfq.reload') }}</button>
        </header>
        <nav class="rfq-tabs" :aria-label="t('rfq.title')">
          <button v-for="item in visibleTabs" :key="item" type="button" :aria-current="tab === item ? 'page' : undefined" @click="openTab(item)">
            {{ t('rfq.' + item) }}<span v-if="item === 'inbox' && inbox.unread"> · {{ inbox.unread }}</span>
          </button>
        </nav>
        <p v-if="error" class="rfq-error" role="alert">{{ error }}</p>
        <RoutingRules v-if="tab === 'routes'" :key="workspace" :workspace="workspace" :members="members" />
        <section v-else-if="tab === 'preference'">
          <form v-if="pref" class="rfq-form" @submit.prevent="saveSettings">
            <label class="rfq-check"><input type="checkbox" v-model="pref.enabled" />{{ t('rfq.enable') }}</label>
            <label>{{ t('rfq.matchCustomer') }}<input v-model.trim="pref.customer" :placeholder="t('rfq.any')" /></label>
            <label>{{ t('rfq.matchKeyword') }}<input v-model.trim="pref.keyword" :placeholder="t('rfq.any')" /></label>
            <label>{{ t('rfq.defaultBuyer') }}
              <select v-model="pref.buyerUserId"><option :value="null">{{ t('rfq.buyerAtHandoff') }}</option>
                <option v-for="member in buyers" :key="member.userId" :value="member.userId">{{ member.nickname || member.username }}</option>
              </select>
            </label>
            <p class="rfq-hint">{{ t('rfq.matchHint') }}</p>
            <button class="rfq-button primary" type="submit" :disabled="saving">{{ t('rfq.save') }}</button>
          </form>
          <p v-else-if="loading">{{ t('rfq.loading') }}</p>
        </section>
        <section v-else-if="tab === 'inbox'">
          <p v-if="inbox.error" class="rfq-error" role="alert">{{ inbox.error }}</p>
          <p v-if="!inbox.notices.length" class="rfq-empty">{{ inbox.initialized ? t('rfq.emptyInbox') : t('rfq.loading') }}</p>
          <button v-for="notice in inbox.notices" :key="notice.id" type="button" class="rfq-notice" @click="openNotice(notice)">
            <span><b v-if="!notice.read">{{ t('rfq.unread') }} · </b>{{ notice.message }}</span>
            <small>{{ notice.createdAt }}</small>
          </button>
        </section>
        <template v-else-if="caseId">
          <p v-if="selected && newerVersion" class="rfq-hint">{{ t('rfq.newVersion') }} <button type="button" class="rfq-link" @click="loadDetail">{{ t('rfq.reload') }}</button></p>
          <CaseDetail v-if="selected" :work="selected" :workspace="workspace" :members="members" :current-user="currentUser"
            @close="openTab('cases')" @reload="loadDetail" @changed="onChanged" />
          <p v-else-if="detailLoading">{{ t('rfq.loading') }}</p>
          <button v-else class="rfq-button" @click="openTab('cases')">{{ t('rfq.back') }}</button>
        </template>
        <section v-else>
          <p v-if="!cases.length" class="rfq-empty">{{ loading ? t('rfq.loading') : t('rfq.emptyCases') }}</p>
          <div class="rfq-scroll" v-else>
            <table>
              <thead><tr><th>{{ t('rfq.number') }}</th><th>{{ t('rfq.customer') }}</th><th>{{ t('rfq.stage') }}</th><th>{{ t('rfq.deadline') }}</th></tr></thead>
              <tbody><tr v-for="work in cases" :key="work.id">
                <td><router-link :to="{ path: '/rfq-workflow', query: { id: work.id } }">{{ work.inquiryNumber }}</router-link><small>{{ work.title }}</small></td>
                <td>{{ work.customer }}</td><td><span class="rfq-status">{{ t('rfq.status.' + work.status) }}</span></td><td>{{ work.deadline || '—' }}</td>
              </tr></tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  </main>
</template>
<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { workspaceTeamApi } from '@/api'
import { rfqApi, type RfqCase, type RfqNotice, type RfqPreference } from '@/api/rfq'
import { mcToast } from '@/composables/useMcToast'
import { useWorkspaceStore } from '@/stores/useWorkspaceStore'
import { useRfqInbox } from '@/stores/useRfqInbox'
import CaseDetail from './CaseDetail.vue'
import RoutingRules from './RoutingRules.vue'
import type { RfqMember } from './member'
import './style.css'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const workspaceStore = useWorkspaceStore()
const workspace = computed(() => workspaceStore.currentWorkspaceId ?? '')
const currentUser = localStorage.getItem('userId') ?? ''
const inbox = useRfqInbox()
const tabs = ['cases', 'inbox', 'preference'] as const
type Tab = typeof tabs[number] | 'routes'
const visibleTabs = computed<readonly Tab[]>(() => {
  const active = workspaceStore.currentWorkspace
  return active?.id === workspace.value && (active.memberRole === 'admin' || active.memberRole === 'owner')
    ? [...tabs, 'routes'] : tabs
})
const tab = computed<Tab>(() => visibleTabs.value.find(key => key === route.query.tab) ?? 'cases')
const caseId = computed(() => typeof route.query.id === 'string' && tab.value === 'cases' ? route.query.id : '')
const cases = ref<RfqCase[]>([])
const selected = ref<RfqCase | null>(null)
const members = ref<RfqMember[]>([])
const buyers = computed(() => members.value.filter(m => ['member', 'admin', 'owner'].includes(m.role) && m.userId !== currentUser))
const pref = ref<RfqPreference | null>(null)
const loading = ref(false)
const detailLoading = ref(false)
const saving = ref(false)
const error = ref('')
const newerVersion = computed(() => !!selected.value && cases.value.some(c => c.id === selected.value?.id && c.version > selected.value.version))
let detailRequest = 0
let listRequest = 0
const message = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)

async function loadCases() {
  const request = ++listRequest
  const records = await rfqApi.cases(workspace.value)
  if (request === listRequest) cases.value = records
}
async function loadDetail() {
  const id = caseId.value
  const request = ++detailRequest
  selected.value = null
  detailLoading.value = !!id
  if (!id || !workspace.value) return
  error.value = ''
  try {
    const record = await rfqApi.getCase(workspace.value, id)
    if (request === detailRequest) selected.value = record
  } catch (cause) {
    if (request === detailRequest) error.value = message(cause)
  } finally {
    if (request === detailRequest) detailLoading.value = false
  }
}
async function loadPreference() {
  pref.value = await rfqApi.preference(workspace.value)
}
async function reload() {
  if (!workspace.value || loading.value) return
  error.value = ''
  loading.value = true
  try {
    await Promise.all([
      loadCases(),
      workspaceTeamApi.listMembers(workspace.value).then(result => { members.value = result.data }),
      tab.value === 'preference' ? loadPreference() : Promise.resolve(),
      caseId.value ? loadDetail() : Promise.resolve(),
      inbox.refresh(),
    ])
  } catch (cause) {
    error.value = message(cause)
  } finally {
    loading.value = false
  }
}
function openTab(next: Tab) {
  void router.push({ path: '/rfq-workflow', query: next === 'cases' ? {} : { tab: next } })
}
async function openNotice(notice: RfqNotice) {
  void router.push({ path: '/rfq-workflow', query: { id: notice.caseId } })
  if (!notice.read) {
    try { await inbox.read(notice.id) } catch (cause) { mcToast.error(message(cause)) }
  }
}
async function saveSettings() {
  if (!pref.value || saving.value) return
  saving.value = true
  try {
    await rfqApi.savePreference(workspace.value, pref.value)
    mcToast.success(t('rfq.saved'))
  } catch (cause) {
    mcToast.error(message(cause))
  } finally { saving.value = false }
}
function onChanged(record: RfqCase) {
  if (record.id !== caseId.value) return
  ++listRequest
  selected.value = record
  cases.value = cases.value.map(item => item.id === record.id ? record : item)
  void inbox.refresh()
  mcToast.success(t('rfq.status.' + record.status))
}
onMounted(reload)
watch(caseId, loadDetail)
watch(tab, async value => {
  error.value = ''
  if (value === 'preference' && !pref.value) {
    try { await loadPreference() } catch (cause) { error.value = message(cause) }
  }
})
watch(() => inbox.notices[0]?.id, async id => {
  if (!id || !workspace.value) return
  try { await loadCases() } catch (cause) { error.value = message(cause) }
})
</script>
