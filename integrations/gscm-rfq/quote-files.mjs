import { createHash, createHmac } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const workbookScript = fileURLToPath(new URL('./quote-workbook.py', import.meta.url))
const purposes = ['sales', 'supplier', 'official']
const col = /^[A-Z]{1,2}$/
const cell = /^[A-Z]{1,2}[1-9][0-9]{0,3}$/
const base = ['line', 'code', 'name', 'spec', 'quantity', 'unit']
const prices = ['unitPrice', 'currency', 'taxRate', 'taxBasis', 'notes']
const headers = ['id', 'revision', 'inquiryNumber', 'round', 'customer', 'date', 'contact', 'quoteBy', 'delivery',
  'paymentTerms', 'validity', 'notes', 'currency', 'totalNet', 'totalTax', 'totalGross']

function validate(purpose, entry) {
  const required = purpose === 'official' ? ['line', 'code', 'name', 'quantity', 'unit', 'unitPrice', 'taxRate', 'taxBasis', 'net', 'tax', 'gross']
    : ['line', 'quantity', 'unit', ...prices]
  if (!entry || typeof entry.file !== 'string' || !entry.file.endsWith('.xlsx') ||
      typeof entry.version !== 'string' || !/^[A-Za-z0-9_.-]{1,60}$/.test(entry.version) ||
      !Number.isInteger(entry.row) || entry.row < 1 || entry.row > 200 ||
      !entry.fields || !entry.columns || !required.every(key => Object.hasOwn(entry.columns, key)) ||
      !(purpose === 'official' ? ['id', 'revision', 'inquiryNumber', 'round', 'customer', 'date', 'currency', 'totalNet', 'totalTax', 'totalGross']
        : purpose === 'sales' ? ['inquiryNumber', 'round', 'customer'] : ['inquiryNumber', 'round']).every(key => Object.hasOwn(entry.fields, key)) ||
      Object.entries(entry.columns).some(([key, value]) =>
        ![...base, ...prices, 'net', 'tax', 'gross'].includes(key) || typeof value !== 'string' || !col.test(value)) ||
      new Set(Object.values(entry.columns)).size !== Object.keys(entry.columns).length ||
      Object.entries(entry.fields).some(([key, value]) =>
        !headers.includes(key) || typeof value !== 'string' || !cell.test(value) || Number(value.match(/\d+/)[0]) === entry.row) ||
      new Set(Object.values(entry.fields)).size !== Object.keys(entry.fields).length) throw new Error('模板字段映射无效。')
  if (purpose === 'official') {
    const { seal, print } = entry
    if (!seal || typeof seal.file !== 'string' || !seal.file.endsWith('.png') || !cell.test(seal.cell) ||
        ![seal.width, seal.height].every(size => Number.isInteger(size) && size >= 30 && size <= 350) ||
        !print || !cell.test(print.start) || !cell.test(print.end) ||
        print.repeat !== undefined && !/^[1-9]\d*:[1-9]\d*$/.test(print.repeat)) throw new Error('正式模板的盖章或打印位置无效。')
    const endRow = Number(print.end.match(/\d+/)[0])
    const sealRow = Number(seal.cell.match(/\d+/)[0])
    if (sealRow <= entry.row || sealRow >= endRow || endRow <= entry.row) throw new Error('印章须在物料区后的打印区域内。')
  } else if (entry.seal) throw new Error('内部模板不能配置对客印章。')
}

const digest = content => createHash('sha256').update(content).digest('hex')

export async function quoteFiles({ config, directory, secret, python = process.env.GSCM_WORKFLOW_PYTHON || 'python3',
  soffice = process.env.GSCM_WORKFLOW_SOFFICE || 'soffice' }) {
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(secret ?? '')) throw new Error('文件校验密钥无效。')
  const configured = new Map()
  for (const [purpose, entry] of Object.entries(config)) {
    if (!purposes.includes(purpose)) throw new Error('模板用途无效。')
    validate(purpose, entry)
    const localFile = name => {
      if (!/^[A-Za-z0-9_.-]{1,100}$/.test(name)) throw new Error('模板只接受受控目录内的文件。')
      return resolve(directory, name)
    }
    const template = { ...entry, file: localFile(entry.file),
      ...(entry.seal ? { seal: { ...entry.seal, file: localFile(entry.seal.file) } } : {}) }
    const excel = await readFile(template.file)
    const seal = template.seal ? await readFile(template.seal.file) : null
    if (excel.length > 8_000_000 || seal?.length > 1_000_000 ||
        (seal && !seal.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))) throw new Error('模板或印章格式无效。')
    const identity = { version: entry.version, digest: digest(JSON.stringify([entry, digest(excel), seal ? digest(seal) : null])) }
    configured.set(purpose, { template, identity, excel, seal })
  }
  const get = purpose => {
    const entry = configured.get(purpose)
    if (!entry) throw new Error('管理员尚未登记此用途的统一模板。')
    return entry
  }
  async function usingWorkbook(entry, data, run) {
    const folder = await mkdtemp(join(tmpdir(), 'gscm-quote-'))
    try {
      const input = join(folder, 'input.json')
      const xlsx = join(folder, 'quote.xlsx')
      const template = { ...entry.template, file: join(folder, 'template.xlsx') }
      await writeFile(template.file, entry.excel, { mode: 0o600 })
      if (entry.seal) {
        template.seal = { ...template.seal, file: join(folder, 'seal.png') }
        await writeFile(template.seal.file, entry.seal, { mode: 0o600 })
      }
      await writeFile(input, JSON.stringify({ ...data, template }), { mode: 0o600 })
      return await run({ folder, input, xlsx })
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  }
  function priceBook(actor, item) {
    const { identity } = get(actor.role === 'sales' ? 'sales' : 'supplier')
    const manifest = createHmac('sha256', secret).update(JSON.stringify([
      actor.id, item.id, item.revision, identity.digest])).digest('hex')
    const saved = actor.role === 'sales' ? item.sellerPrices : item.buyerPrices
    return { manifest,
      fields: { ...item.source, revision: item.revision },
      lines: item.source.lines.map(row => ({ ...row, currency: /^[A-Z]{3}$/.test(row.currency) ? row.currency : '',
        ...Object.hasOwn(saved, row.line) ? saved[row.line] : {} })),
    }
  }
  const render = (input, out) => execute(python, [workbookScript, 'render', input, out], { timeout: 12_000 })
  return {
    officialTemplate: () => get('official').identity,
    exportPrices: (actor, item) => usingWorkbook(get(actor.role === 'sales' ? 'sales' : 'supplier'), priceBook(actor, item), async ({ input, xlsx }) => {
      await render(input, xlsx)
      return readFile(xlsx)
    }),
    importPrices: (actor, item, data) => usingWorkbook(get(actor.role === 'sales' ? 'sales' : 'supplier'), priceBook(actor, item), async ({ input, xlsx }) => {
      await writeFile(xlsx, data, { mode: 0o600 })
      const { stdout } = await execute(python, [workbookScript, 'read', input, xlsx], { timeout: 12_000, maxBuffer: 512_000 })
      return JSON.parse(stdout)
    }),
    renderOfficial: quote => {
      const entry = get('official')
      if (quote.template.digest !== entry.identity.digest) throw new Error('原报价模板或用章版本需要恢复。')
      return usingWorkbook(entry, { lines: quote.lines,
        fields: { ...quote, ...quote.terms, date: new Intl.DateTimeFormat('sv-SE', {
          timeZone: 'Asia/Shanghai', dateStyle: 'short',
        }).format(new Date(quote.approvedAt)) } }, async ({ input, xlsx, folder }) => {
        await render(input, xlsx)
        await execute(soffice, ['-env:UserInstallation=' + pathToFileURL(join(folder, 'profile')).href,
          '--headless', '--convert-to', 'pdf', '--outdir', folder, xlsx], { timeout: 28_000, maxBuffer: 64_000 })
        const pdf = join(folder, 'quote.pdf')
        if ((await stat(pdf)).size > 8_000_000 || (await stat(xlsx)).size > 8_000_000) throw new Error('正式文件超过发布大小。')
        const [excel, document] = await Promise.all([readFile(xlsx), readFile(pdf)])
        if (document.subarray(0, 5).toString() !== '%PDF-') throw new Error('未生成有效的 PDF。')
        return { excel, pdf: document }
      })
    },
  }
}
