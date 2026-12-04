import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { isOwner } from './preferences.mjs'
import { validPortalAccountId } from './portal-identity.mjs'

export class WorkflowInputError extends Error {}
const fail = message => { throw new WorkflowInputError(message) }
const tradingFields = ['contact', 'quoteBy', 'delivery', 'paymentTerms', 'validity', 'notes']
const numberPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/
const linePattern = /^[A-Za-z0-9_.-]{1,60}$/

function string(value, limit = 300) {
  return typeof value === 'string' && value.length <= limit && !/[\x00-\x08\x0b-\x1f\x7f]/.test(value) ? value.trim() : ''
}

function decimal(value, scale, maximum) {
  if (typeof value !== 'string' || !/^\d{1,9}(?:\.\d{1,6})?$/.test(value)) fail('数量、价格和税率须为非负十进制数。')
  const [integer, fraction = ''] = value.split('.')
  if (fraction.length > scale) fail('金额或税率的小数位超过允许范围。')
  const scaled = BigInt(integer + fraction.padEnd(scale, '0'))
  if (maximum !== undefined && scaled > maximum) fail('税率超过 100%。')
  return scaled
}

function format(value, scale) {
  const digits = value.toString().padStart(scale + 1, '0')
  return digits.slice(0, -scale) + '.' + digits.slice(-scale)
}

const roundHalfUp = (number, divisor) => (number + divisor / 2n) / divisor

export function normalizeInquiry(result, requested) {
  const { inquiry, materials, tenantId } = result
  const round = string(inquiry?.round, 20)
  const customer = string(inquiry?.customer)
  if (result.status !== 'OK' || inquiry?.inquiryNumber !== requested || !numberPattern.test(requested) ||
      (tenantId !== undefined && !validPortalAccountId(tenantId)) ||
      !round || !customer || !Array.isArray(materials) || !materials.length || materials.length > 500) {
    fail('未取得可核实的询价客户、轮次或物料行。请重新查询 GSCM。')
  }
  const seen = new Set()
  const lines = materials.map(item => {
    const line = string(item.line, 60)
    const quantity = string(item.quantity, 25)
    const code = string(item.code)
    const name = string(item.name)
    const unit = string(item.unit, 40)
    if (!linePattern.test(line) || seen.has(line) || (!code && !name) || !unit || decimal(quantity, 6) === 0n) {
      fail('询价物料行号、数量或单位无法核实。')
    }
    seen.add(line)
    return { line, code, name, unit, quantity, spec: string(item.spec), currency: string(item.currency, 10) }
  })
  return { inquiryNumber: requested, round, customer, lines, ...tenantId && { tenantId }, currency: string(inquiry.currency, 10),
    paymentTerms: string(inquiry.paymentTerms), deadline: string(inquiry.deadline, 40) }
}

function parsePrices(entries, data) {
  if (!Array.isArray(entries) || !entries.length || entries.length > data.source.lines.length) fail('请提供要录入的物料行及价格。')
  const lines = new Set(data.source.lines.map(line => line.line))
  const seen = new Set()
  return Object.fromEntries(entries.map(entry => {
    const { line, unitPrice, taxRate, currency, taxBasis, notes } = entry
    if (!lines.has(line) || seen.has(line) || !['exclusive', 'inclusive'].includes(taxBasis) || !/^[A-Z]{3}$/.test(currency ?? '')) {
      fail('请核对物料行、重复行、币种以及含税或未税口径。')
    }
    seen.add(line)
    return [line, {
      unitPrice: format(decimal(unitPrice, 6), 6),
      taxRate: format(decimal(taxRate, 4, 1_000_000n), 4), currency, taxBasis, notes: string(notes),
    }]
  }))
}

export function finalAmounts(lines, prices) {
  const missing = lines.filter(row => !Object.hasOwn(prices, row.line)).map(row => row.line)
  if (missing.length) fail('缺少价格的物料行：' + missing.join('、'))
  const currencies = new Set(lines.map(row => prices[row.line].currency))
  if (currencies.size !== 1) fail('一份正式报价须使用同一币种。')
  let net = 0n, gross = 0n
  const amounts = lines.map(row => {
    const { unitPrice, currency, taxRate, taxBasis } = prices[row.line]
    const scaled = decimal(unitPrice, 6) * decimal(row.quantity, 6)
    const rate = decimal(taxRate, 4)
    const exclusive = taxBasis === 'exclusive'
    // Compute with exact decimals, then round each monetary amount to cents once.
    const netCents = roundHalfUp(scaled * (exclusive ? 1n : 1_000_000n),
      10_000_000_000n * (exclusive ? 1n : 1_000_000n + rate))
    const grossCents = roundHalfUp(scaled * (exclusive ? 1_000_000n + rate : 1n),
      10_000_000_000n * (exclusive ? 1_000_000n : 1n))
    if (grossCents > 999_999_999_999_999n) fail('单行金额超过 Excel 的精确显示范围。')
    net += netCents
    gross += grossCents
    return { ...row, unitPrice, currency, taxRate, taxBasis, net: format(netCents, 2),
      tax: format(grossCents - netCents, 2), gross: format(grossCents, 2) }
  })
  if (gross > 999_999_999_999_999n) fail('总金额超过 Excel 的精确显示范围。')
  return { lines: amounts, currency: [...currencies][0], totalNet: format(net, 2), totalTax: format(gross - net, 2), totalGross: format(gross, 2) }
}

export function actorDirectory(config) {
  if (!Array.isArray(config)) throw new Error('工作区参与人配置无效。')
  const directory = new Map()
  for (const { id, name, role, email, canStamp = false } of config) {
    if (!isOwner(id) || directory.has(id) || !string(name, 120) || !['sales', 'buyer'].includes(role) ||
        typeof canStamp !== 'boolean' || role === 'buyer' && (canStamp || typeof email !== 'string' ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw new Error('工作区参与人配置无效。')
    directory.set(id, { id, name, role, email, canStamp })
  }
  return directory
}

export function quoteCases(databasePath, directory) {
  const db = new DatabaseSync(databasePath)
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS cases (
      id TEXT PRIMARY KEY, seller TEXT NOT NULL, buyer TEXT, inquiry TEXT NOT NULL, round TEXT NOT NULL, body TEXT NOT NULL,
      UNIQUE(seller,inquiry,round));
    CREATE TABLE IF NOT EXISTS quotes (
      id TEXT PRIMARY KEY, case_id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, xlsx BLOB, pdf BLOB,
      UNIQUE(case_id,revision));
    CREATE TABLE IF NOT EXISTS quote_downloads (
      quote_id TEXT NOT NULL, actor TEXT NOT NULL, format TEXT NOT NULL, downloaded_at TEXT NOT NULL);`)
  function read(actor, id) {
    const found = db.prepare('SELECT * FROM cases WHERE id=?').get(id)
    if (!found || (actor.role === 'sales' ? found.seller !== actor.id : found.buyer !== actor.id)) fail('未找到当前账号可访问的询价草稿。')
    return JSON.parse(found.body)
  }
  const save = data => db.prepare('UPDATE cases SET buyer=?, body=? WHERE id=?')
    .run(data.buyer ?? null, JSON.stringify(data), data.id)
  function transact(action) {
    db.exec('BEGIN IMMEDIATE')
    try { const result = action(); db.exec('COMMIT'); return result }
    catch (error) { db.exec('ROLLBACK'); throw error }
  }
  function current(data, revision) {
    if (revision !== data.revision) fail('草稿版本已更新，请核对最新版本后再操作。')
  }
  function view(actor, data) {
    if (actor.role === 'sales') return data
    const { id, revision, source, buyerPrices, buyerSubmittedAt } = data
    return { id, revision, source, buyerPrices, buyerSubmittedAt }
  }
  function getQuote(actor, caseId, quoteId) {
    if (actor.role !== 'sales') fail('当前账号没有访问正式报价单的权限。')
    read(actor, caseId)
    const found = db.prepare('SELECT body, xlsx IS NOT NULL AND pdf IS NOT NULL AS ready FROM quotes WHERE case_id=? AND id=?')
      .get(caseId, quoteId)
    if (!found) fail('报价版本不存在。')
    return { ...JSON.parse(found.body), ready: Boolean(found.ready) }
  }

  return {
    close: () => db.close(),
    buyers: () => [...directory.values()].filter(item => item.role === 'buyer').map(({ id, name }) => ({ id, name })),
    create(actor, source) {
      if (actor.role !== 'sales') fail('只有销售可以整理 GSCM 询价。')
      return transact(() => {
        const inquiry = source.tenantId ? `${source.tenantId}:${source.inquiryNumber}` : source.inquiryNumber
        const found = db.prepare('SELECT body FROM cases WHERE seller=? AND inquiry=? AND round=?')
          .get(actor.id, inquiry, source.round)
        if (found) return JSON.parse(found.body)
        const data = { id: randomUUID(), seller: actor.id, revision: 1, source, sellerPrices: {}, buyerPrices: {}, terms: {} }
        db.prepare('INSERT INTO cases (id,seller,inquiry,round,body) VALUES (?,?,?,?,?)')
          .run(data.id, actor.id, inquiry, source.round, JSON.stringify(data))
        return data
      })
    },
    list(actor) {
      const query = actor.role === 'sales' ? 'seller' : 'buyer'
      return db.prepare(`SELECT body FROM cases WHERE ${query}=? ORDER BY rowid DESC LIMIT 100`).all(actor.id)
        .map(({ body }) => {
          const { id, revision, source, buyer, buyerSubmittedAt, quoteId } = JSON.parse(body)
          const { inquiryNumber, round, customer, deadline, tenantId } = source
          return { id, revision, inquiryNumber, round, customer, deadline, buyerSubmittedAt, ...tenantId && { tenantId },
            ...(actor.role === 'sales' ? { buyer, quoteId } : {}) }
        })
    },
    get: (actor, id) => view(actor, read(actor, id)),
    handoff(actor, id, revision, buyer) {
      return transact(() => {
        if (actor.role !== 'sales' || directory.get(buyer)?.role !== 'buyer') fail('请选择已配置的指定采购。')
        const data = read(actor, id)
        if (data.buyer === buyer) return { data, notify: false }
        current(data, revision)
        if (data.buyer || data.quoteId) fail('当前草稿已有采购或已生成正式报价。')
        data.buyer = buyer
        data.handoffAt = new Date().toISOString()
        data.mailStatus = 'SENDING'
        data.revision++
        save(data)
        return { data, notify: true, recipient: directory.get(buyer) }
      })
    },
    mailStatus(actor, id, status) {
      return transact(() => {
        const data = read(actor, id)
        if (data.mailStatus === 'SENDING') { data.mailStatus = status; save(data) }
        return data
      })
    },
    prices(actor, id, revision, entries) {
      return transact(() => {
        const data = read(actor, id)
        current(data, revision)
        if (actor.role === 'buyer' && data.buyerSubmittedAt) fail('该采购回价已提交。')
        const field = actor.role === 'sales' ? 'sellerPrices' : 'buyerPrices'
        data[field] = { ...data[field], ...parsePrices(entries, data) }
        data.revision++
        save(data)
        return view(actor, data)
      })
    },
    submitBuyer(actor, id, revision) {
      if (actor.role !== 'buyer') fail('只有指定采购可以提交回价。')
      return transact(() => {
        const data = read(actor, id)
        if (data.buyerSubmittedAt) return view(actor, data)
        current(data, revision)
        const missing = data.source.lines.filter(line => !Object.hasOwn(data.buyerPrices, line.line))
        if (missing.length) fail('缺少采购回价的物料行：' + missing.map(line => line.line).join('、'))
        data.buyerSubmittedAt = new Date().toISOString()
        data.revision++
        save(data)
        return view(actor, data)
      })
    },
    terms(actor, id, revision, fields) {
      return transact(() => {
        if (actor.role !== 'sales') fail('只有销售可以设置对客条件。')
        const data = read(actor, id)
        current(data, revision)
        for (const [key, entry] of Object.entries(fields)) {
          if (!tradingFields.includes(key) || typeof entry !== 'string' || entry !== '' && !string(entry, 600)) fail('对客条件无效。')
          data.terms[key] = string(entry, 600)
        }
        data.revision++
        save(data)
        return data
      })
    },
    preview(actor, id, revision) {
      if (actor.role !== 'sales') fail('只有销售可以预览正式报价。')
      const data = read(actor, id)
      current(data, revision)
      if (data.buyer && !data.buyerSubmittedAt) fail('指定采购尚未提交回价。')
      const { inquiryNumber, round, customer, lines, paymentTerms } = data.source
      return { caseId: id, revision, inquiryNumber, round, customer,
        terms: { quoteBy: actor.name, paymentTerms, ...data.terms }, ...finalAmounts(lines, data.sellerPrices) }
    },
    approve(actor, preview, template) {
      if (actor.role !== 'sales' || !actor.canStamp) fail('当前销售没有正式报价用章权限。')
      return transact(() => {
        const data = read(actor, preview.caseId)
        const existing = db.prepare('SELECT body FROM quotes WHERE case_id=? AND revision=?').get(preview.caseId, preview.revision)
        if (existing) return JSON.parse(existing.body)
        current(data, preview.revision)
        const id = 'QT-' + randomUUID()
        const approvedAt = new Date().toISOString()
        const quote = { ...preview, id, approvedAt, confirmedBy: actor.id, template }
        db.prepare('INSERT INTO quotes (id,case_id,revision,body) VALUES (?,?,?,?)')
          .run(id, data.id, data.revision, JSON.stringify(quote))
        data.quoteId = id
        save(data)
        return quote
      })
    },
    getQuote,
    storeFiles(quote, excel, pdf) {
      db.prepare('UPDATE quotes SET xlsx=?, pdf=? WHERE id=? AND xlsx IS NULL AND pdf IS NULL').run(excel, pdf, quote.id)
    },
    download(actor, caseId, quoteId, format) {
      const quote = getQuote(actor, caseId, quoteId)
      if (!quote.ready || !['xlsx', 'pdf'].includes(format)) fail('两份正式文件尚未生成。')
      const content = db.prepare(`SELECT ${format} AS value FROM quotes WHERE id=?`).get(quoteId).value
      db.prepare('INSERT INTO quote_downloads VALUES (?,?,?,?)').run(quoteId, actor.id, format, new Date().toISOString())
      return content
    },
  }
}
