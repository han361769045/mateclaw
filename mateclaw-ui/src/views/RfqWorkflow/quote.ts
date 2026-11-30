import type { RfqCase, RfqQuote } from '../../api/rfq'

export function quoteRows(work: RfqCase): RfqQuote[] {
  const quotes = new Map((work.quotes ?? []).map(row => [row.line, row]))
  return work.lines.map(({ line }) => ({
    line,
    supplier: quotes.get(line)?.supplier ?? '',
    unitPrice: quotes.get(line)?.unitPrice ?? '',
  }))
}

export function completeQuotes(rows: RfqQuote[]): boolean {
  return rows.length > 0 && rows.every(({ supplier, unitPrice }) =>
    supplier.trim() !== '' && supplier.trim().length <= 240 &&
    /^\d{1,12}(?:\.\d{1,6})?$/.test(unitPrice.trim()) && /[1-9]/.test(unitPrice))
}

export function externalLines(work: RfqCase, audience: 'customer' | 'supplier', header?: string[]): string {
  const prices = new Map((work.quotes ?? []).map(row => [row.line, row.unitPrice]))
  // The copied rows may be pasted into a spreadsheet.
  const cell = (text?: string) => {
    const value = (text ?? '').replace(/[\t\r\n]+/g, ' ')
    return /^\s*[=+@-]/.test(value) ? "'" + value : value
  }
  const body = work.lines.map(line => {
    const fields = [line.line, line.code, line.name, line.brand, line.spec, line.quantity, line.unit]
    if (audience === 'customer') {
      fields.unshift(work.inquiryNumber)
      fields.push(work.currency, work.taxIncluded, work.taxRate, prices.get(line.line))
    }
    return fields.map(cell).join('\t')
  })
  return (header ? [header.map(cell).join('\t'), ...body] : body).join('\n')
}
