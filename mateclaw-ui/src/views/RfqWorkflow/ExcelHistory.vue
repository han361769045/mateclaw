<template>
  <details class="rfq-excel">
    <summary>{{ t('rfq.excel.title') }}</summary>
    <p class="rfq-hint">{{ t('rfq.excel.privacy') }}</p>
    <label>{{ t('rfq.excel.chooseFile') }}
      <input type="file" accept=".xlsx" :disabled="loading || disabled" @change="loadFile" />
    </label>
    <p v-if="loading">{{ t('rfq.loading') }}</p>
    <p v-if="error" role="alert" class="rfq-error">{{ error }}</p>
    <template v-if="workbook && setup">
      <details class="rfq-mapping">
        <summary>{{ t('rfq.excel.columns') }}</summary>
        <div class="rfq-actions">
          <label>{{ t('rfq.excel.sheet') }}
            <select v-model="active"><option v-for="item in settings" :key="item.name" :value="item.name">{{ item.name }}</option></select>
          </label>
          <label>{{ t('rfq.excel.headerRow') }}
            <input type="number" min="1" step="1" :max="sheet?.rowCount || 1" :value="setup.row" @change="changeHeader" />
          </label>
          <label class="rfq-check"><input type="checkbox" v-model="setup.enabled" />{{ t('rfq.excel.include') }}</label>
        </div>
        <div class="rfq-map-fields">
          <label v-for="field in columns" :key="field">{{ t('rfq.excel.' + field) }}
            <select v-model="setup.mapping[field]">
              <option :value="0">—</option>
              <option v-for="heading in headings" :key="heading.index" :value="heading.index">{{ heading.text }} ({{ heading.index }})</option>
            </select>
          </label>
        </div>
      </details>
      <p class="rfq-hint">{{ t('rfq.excel.criteria') }}</p>
      <div class="rfq-scroll" v-if="matches.length">
        <table>
          <thead><tr><th>{{ t('rfq.line') }}</th><th>{{ t('rfq.supplier') }}</th><th>{{ t('rfq.excel.source') }}</th>
            <th>{{ t('rfq.excel.date') }}</th><th>{{ t('rfq.excel.price') }}</th><th>{{ t('rfq.excel.tax') }}</th><th>{{ t('rfq.excel.adopt') }}</th>
          </tr></thead>
          <tbody><tr v-for="item in matches" :key="JSON.stringify([item.line,item.sheet,item.sourceRow])">
            <td>{{ item.line }}</td><td>{{ item.supplier }}</td><td>{{ item.sheet }} · {{ item.sourceRow }}</td>
            <td>{{ item.date || '—' }}</td><td>{{ item.unitPrice || '—' }} {{ item.currency || '—' }} / {{ item.unit || '—' }}</td>
            <td>{{ [item.tax, item.rate].filter(Boolean).join(' · ') || '—' }}</td>
            <td><button type="button" class="rfq-button" :disabled="disabled" @click="adopt(item)">{{ t(item.eligible ? 'rfq.excel.usePrice' : 'rfq.excel.supplierOnly') }}</button></td>
          </tr></tbody>
        </table>
      </div>
      <p v-else class="rfq-hint">{{ t('rfq.excel.noMatches') }}</p>
    </template>
  </details>
</template>
<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Workbook } from 'exceljs'
import type { RfqCase, RfqQuote } from '@/api/rfq'
import { columns, detectSheet, headers, historyMatches, mapHeader, type SheetSetup, type ExcelCandidate } from './excelHistory'
const props = defineProps<{work: RfqCase; disabled: boolean}>()
const emit = defineEmits<{adopt: [quote: RfqQuote]}>()
const { t } = useI18n()
const workbook = shallowRef<Workbook>()
const settings = ref<SheetSetup[]>([])
const active = ref('')
const loading = ref(false)
const error = ref('')
const setup = computed(() => settings.value.find(s => s.name === active.value))
const sheet = computed(() => workbook.value?.getWorksheet(active.value))
const headings = computed(() => sheet.value && setup.value ? headers(sheet.value, setup.value.row) : [])
const matches = computed(() => {
  const wb = workbook.value
  if (!wb) return []
  const sources = settings.value.flatMap(s => {
    const current = wb.getWorksheet(s.name)
    return current ? [{ sheet: current, setup: s }] : []
  })
  return historyMatches(props.work, sources, !!wb.properties.date1904)
})
async function loadFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  loading.value = true
  workbook.value = undefined
  error.value = ''
  try {
    const excel = await import('exceljs')
    const book = new excel.Workbook()
    await book.xlsx.load(await file.arrayBuffer())
    const visibleSheets = book.worksheets.filter(ws => ws.state === 'visible' && ws.rowCount > 0)
    if (!visibleSheets.length) throw new Error(t('rfq.excel.emptyFile'))
    settings.value = visibleSheets.map(detectSheet)
    active.value = (settings.value.find(s => s.enabled) ?? settings.value[0]).name
    workbook.value = book
  } catch {
    error.value = t('rfq.excel.readFailed')
  } finally {
    loading.value = false
    input.value = ''
  }
}
function changeHeader(event: Event) {
  if (!sheet.value || !setup.value) return
  const input = event.target as HTMLInputElement
  const row = input.valueAsNumber
  if (!Number.isInteger(row) || row < 1 || row > sheet.value.rowCount) {
    input.value = String(setup.value.row)
    return
  }
  setup.value.row = row
  setup.value.mapping = mapHeader(sheet.value, row)
}
function adopt(item: ExcelCandidate) {
  emit('adopt', { line: item.line, supplier: item.supplier, unitPrice: item.eligible ? item.unitPrice : '' })
}
</script>
