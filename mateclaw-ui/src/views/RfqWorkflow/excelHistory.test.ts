import { describe, expect, it } from 'vitest'
import { Workbook } from 'exceljs'
import { detectSheet, historyMatches, shanghaiDay } from './excelHistory'
import type { RfqCase } from '@/api/rfq'

const work = {
  lines: [{ line: '1', name: 'AP', code: 'ID-001', brand: 'Brand', spec: 'Model-X', quantity: '1', unit: '臺' }],
  currency: 'CNY', taxIncluded: '含税', taxRate: '13%',
} as RfqCase

function source() {
  const book = new Workbook()
  const sheet = book.addWorksheet('Supplier prices')
  sheet.addRow(['Internal history'])
  sheet.addRow(['料号', '品牌', '型号', '供应商', '报价日期', '单价', '币种', '单位', '是否含税', '税率'])
  return { book, sheet }
}
const base = ['ID-001', 'Brand', 'Model-X', 'Vendor', '2026-10-30', '9.0200', 'RMB', '台', '含稅', '13%']

describe('local procurement workbook', () => {
  it('reads a round-tripped xlsx and keeps sheet and row provenance; includes the 30th day', async () => {
    const { book, sheet } = source()
    const record = sheet.addRow(base)
    record.getCell(10).value = 0.13
    record.getCell(10).numFmt = '0%'
    const parsed = new Workbook()
    await parsed.xlsx.load(await book.xlsx.writeBuffer())
    const input = parsed.getWorksheet(sheet.name)!
    const setup = detectSheet(input)
    expect(setup.row).toBe(2)
    expect(setup.enabled).toBe(true)
    expect(historyMatches(work, [{ sheet: input, setup }], false, '2026-11-29')).toEqual([
      expect.objectContaining({ sourceRow: 3, sheet: sheet.name, line: '1', supplier: 'Vendor', rate: '13%', unitPrice: '9.0200', eligible: true }),
    ])
  })
  it('retains suppliers without applying old, future, mismatched or unknown terms and formula prices', () => {
    const { sheet } = source()
    const changes = [[4, '2026-10-29'], [4, '2026-11-30'], [4, '2026-01-32'], [5, { formula: '1+2', result: 3 }],
      [6, 'USD'], [7, '件'], [8, '未税'], [8, ''], [9, '9%'], [9, 0.13]] as const
    for (const [index,value] of changes) {
      const next = sheet.addRow([...base])
      next.getCell(index + 1).value = value
    }
    const matches = historyMatches(work, [{ sheet, setup: detectSheet(sheet) }], false, '2026-11-29')
    expect(matches).toHaveLength(changes.length)
    expect(matches.every(item => !item.eligible)).toBe(true)
  })
  it('requires material code or brand and model, and rejects conflicting explicit identifiers', () => {
    const { sheet } = source()
    for (const [code, brand, model] of [['', 'Brand', 'Model-X'], ['WRONG', 'Brand', 'Model-X'], ['ID-001', '', 'Other'], ['', '', 'Model-X']]) {
      sheet.addRow([code, brand, model, ...base.slice(3)])
    }
    expect(historyMatches(work, [{ sheet, setup: detectSheet(sheet) }], false, '2026-11-29').map(m => m.sourceRow)).toEqual([3])
    expect(shanghaiDay(new Date('2026-11-28T16:01:00Z'))).toBe('2026-11-29')
  })
})
