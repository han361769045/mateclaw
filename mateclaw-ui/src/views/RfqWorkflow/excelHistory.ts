import type { CellValue, Worksheet } from 'exceljs'
import type { RfqCase, RfqLine, RfqQuote } from '@/api/rfq'

const aliases = {
  code: ['料号', '料號', '物料编号', '物料編號', '物料编码', '物料代碼', '客户料号', '客户料號', 'partnumber', 'materialcode', 'sku'],
  brand: ['品牌', '厂牌', '廠牌', 'brand', 'manufacturer'],
  spec: ['规格型号', '規格型號', '型号', '型號', '规格', '規格', 'model', 'specification', 'manufacturermodel'],
  supplier: ['供应商', '供應商', '供应商名称', '供應商名稱', '廠商', '厂商', 'supplier', 'vendor'],
  date: ['日期', '报价日期', '報價日期', '询价日期', '報價時間', '报价时间', 'quotedate', 'date', 'quotedat'],
  price: ['单价', '單價', '报价单价', '報價單價', '供应商单价', '含税单价', '未税单价', '含稅單價', '未稅單價', 'unitprice', 'price'],
  currency: ['币种', '幣種', '货币', '幣別', '币别', 'currency'],
  unit: ['单位', '單位', '计价单位', '報價單位', 'unit', 'uom'],
  tax: ['税口径', '稅口徑', '是否含税', '是否含稅', '含税标志', '税别', '稅別', 'taxbasis', 'taxincluded'],
  rate: ['税率', '稅率', '增值税率', 'taxrate', 'vatrate'],
}
export type Column = keyof typeof aliases
export const columns = Object.keys(aliases) as Column[]
export type Mapping = Record<Column, number>
export interface SheetSetup {
  name: string
  row: number
  enabled: boolean
  mapping: Mapping
}
export interface ExcelCandidate extends RfqQuote {
  sheet: string
  sourceRow: number
  date: string
  currency: string
  unit: string
  tax: string
  rate: string
  eligible: boolean
}

function text(value: CellValue): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value).trim()
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10)
  if (value && typeof value === 'object' && 'richText' in value) return value.richText.map(part => part.text).join('').trim()
  return ''
}
const norm = (value = '') => value.normalize('NFKC').trim().toUpperCase()
const headerKey = (value: string) => norm(value).replace(/[\s_()（）/-]+/g, '')
export function headers(sheet: Worksheet, row: number) {
  const result: { index: number; text: string }[] = []
  sheet.getRow(row).eachCell({ includeEmpty: false }, (cell, index) => {
    const value = text(cell.value)
    if (value) result.push({ index, text: value })
  })
  return result
}
export function mapHeader(sheet: Worksheet, row: number): Mapping {
  const named = headers(sheet, row)
  const mapping = {} as Mapping
  for (const key of columns) {
    const names = aliases[key].map(headerKey)
    mapping[key] = named.find(h => names.includes(headerKey(h.text)))?.index ?? 0
  }
  return mapping
}
export function detectSheet(sheet: Worksheet): SheetSetup {
  let row = 1
  let mapping = mapHeader(sheet, row)
  let score = Object.values(mapping).filter(Boolean).length
  for (let i = 2; i <= Math.min(50, sheet.rowCount); i++) {
    const found = mapHeader(sheet, i)
    const matches = Object.values(found).filter(Boolean).length
    if (matches > score) { row = i; mapping = found; score = matches }
  }
  return { name: sheet.name, row, enabled: Boolean(mapping.supplier && (mapping.code || mapping.spec)), mapping }
}

const dayMs = 86400000
export function shanghaiDay(now = new Date()): string {
  return new Date(now.getTime() + 8 * 3600000).toISOString().slice(0, 10)
}
function quoteDate(value: CellValue, date1904: boolean): string {
  if (value instanceof Date) return text(value)
  if (typeof value === 'number' && value > 0 && value < 3000000) {
    return new Date(Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : 30) + Math.floor(value) * dayMs).toISOString().slice(0, 10)
  }
  const match = /^(\d{4})[-年/](\d{1,2})[-月/](\d{1,2})(?:日|$|[T ])/u.exec(text(value))
  if (!match) return ''
  const iso = match[1] + '-' + match[2].padStart(2, '0') + '-' + match[3].padStart(2, '0')
  const date = new Date(iso + 'T00:00:00Z')
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : ''
}
function currency(value: string) {
  const x = norm(value)
  return ({ RMB: 'CNY', 人民币: 'CNY', 人民幣: 'CNY', 美元: 'USD', 美金: 'USD', 新台币: 'TWD', 新台幣: 'TWD' } as Record<string,string>)[x] ?? x
}
function unit(value: string) {
  const x = norm(value)
  return ({ 臺: '台', 個: '个', 套裝: '套装' } as Record<string,string>)[x] ?? x
}
function taxBasis(value: string) {
  const x = norm(value)
  if (['未税','未稅','不含税','不含稅','否','税外','EXCLUSIVE','EXCL','NO','0'].includes(x)) return 'exclusive'
  if (['含税','含稅','是','税内','INCLUSIVE','INCL','YES','1'].includes(x)) return 'inclusive'
  return ''
}
function rateKey(value: string): string {
  const clean = value.trim().replace(/%$/, '')
  if (!/^\d+(\.\d+)?$/.test(clean)) return ''
  const number = Number(clean)
  // An unmarked rate between zero and one may mean either a fraction or a percent.
  if (number > 0 && number < 1 && !value.trim().endsWith('%')) return ''
  return String(number)
}
function match(row: Record<Column, string>, line: RfqLine) {
  const brand = norm(row.brand)
  const spec = norm(row.spec)
  if (row.code && line.code) {
    return norm(row.code) === norm(line.code) &&
      (!brand || !line.brand || brand === norm(line.brand)) && (!spec || !line.spec || spec === norm(line.spec))
  }
  return Boolean(brand && spec && brand === norm(line.brand) && spec === norm(line.spec))
}

export function historyMatches(work: RfqCase, sources: { sheet: Worksheet; setup: SheetSetup }[],
  date1904: boolean, today = shanghaiDay()): ExcelCandidate[] {
  const result: ExcelCandidate[] = []
  const byCode = new Map<string, RfqLine[]>()
  const byModel = new Map<string, RfqLine[]>()
  const add = (index: Map<string, RfqLine[]>, key: string, line: RfqLine) => {
    if (key) index.set(key, [...(index.get(key) ?? []), line])
  }
  for (const line of work.lines) {
    add(byCode, norm(line.code), line)
    if (line.brand && line.spec) add(byModel, JSON.stringify([norm(line.brand), norm(line.spec)]), line)
  }
  for (const { sheet, setup } of sources) {
    const map = setup.mapping
    if (!setup.enabled || !map.supplier || !(map.code || (map.brand && map.spec))) continue
    sheet.eachRow((row, sourceRow) => {
      if (sourceRow <= setup.row || row.hidden) return
      const fields = {} as Record<Column, string>
      for (const field of columns) fields[field] = map[field] ? text(row.getCell(map[field]).value) : ''
      if (!fields.supplier) return
      const potential = new Set([...(byCode.get(norm(fields.code)) ?? []),
        ...(byModel.get(JSON.stringify([norm(fields.brand), norm(fields.spec)])) ?? [])])
      if (!potential.size) return
      const date = map.date ? quoteDate(row.getCell(map.date).value, date1904) : ''
      const age = (Date.parse(today) - Date.parse(date)) / dayMs
      const basis = taxBasis(fields.tax)
      const rateCell = map.rate ? row.getCell(map.rate) : undefined
      if (rateCell && typeof rateCell.value === 'number' && rateCell.numFmt?.includes('%')) {
        fields.rate = String(Math.round(rateCell.value * 1e8) / 1e6) + '%'
      }
      const sameTax = basis && basis === taxBasis(work.taxIncluded ?? '') &&
        (basis === 'exclusive' || (rateKey(fields.rate) !== '' && rateKey(fields.rate) === rateKey(work.taxRate ?? '')))
      for (const line of potential) {
        if (!match(fields, line)) continue
        const eligible = Boolean(age >= 0 && age <= 30 && fields.currency && currency(fields.currency) === currency(work.currency) &&
          fields.unit && unit(fields.unit) === unit(line.unit) && sameTax &&
          /^\d{1,12}(?:\.\d{1,6})?$/.test(fields.price) && /[1-9]/.test(fields.price))
        result.push({ line: line.line, sheet: sheet.name, sourceRow, supplier: fields.supplier,
          unitPrice: fields.price, currency: fields.currency, unit: fields.unit, tax: fields.tax, rate: fields.rate, date, eligible })
      }
    })
  }
  return result.sort((a,b) => Number(b.eligible) - Number(a.eligible) || b.date.localeCompare(a.date))
}
