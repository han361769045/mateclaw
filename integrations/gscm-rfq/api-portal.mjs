import { inquiryListEndpoint, parsePage } from './api-list.mjs'
import { detailEndpoint, parseInquiryDetail } from './detail.mjs'

const requiredFields = ['inquiryNumber', 'inquirer', 'publishedFrom', 'publishedTo']
const vendorQuotationMapping = {
  filters: {
    inquiryNumber: 'sourceBillNo', inquirer: 'inquiryPublishUser',
    publishedFrom: 'publishStartTime', publishedTo: 'publishEndTime',
    deadlineFrom: 'deadlineStartTime', deadlineTo: 'deadlineEndTime',
    productName: 'productName', productCode: 'productCode',
    inquiryStatus: 'inquiryStatus', roundBidStatus: 'roundBidStatus', isPublic: 'isPublic',
  },
  order: {},
  detailId: 'inquiryBillNo',
}
const safeKey = value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_.[\]-]{0,79}$/.test(value) &&
  !/token|password|credential|secret|authorization|^(?:current|size|__proto__|constructor|prototype)$/i.test(value)

function date(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(value + 'T00:00:00Z')
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value
}

function dateTime(value, endOfDay) {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[ T]((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d))?$/.exec(value)
  if (!match || !date(match[1])) return undefined
  return `${match[1]} ${match[2] ?? (endOfDay ? '23:59:59' : '00:00:00')}`
}

function defaultPublicationRange(now) {
  const today = new Date(now + 8 * 3_600_000)
  const start = new Date(today)
  start.setUTCMonth(start.getUTCMonth() - 1)
  today.setUTCDate(today.getUTCDate() + 1)
  return { publishStartTime: start.toISOString().slice(0, 10) + ' 00:00:00',
    publishEndTime: today.toISOString().slice(0, 10) + ' 00:00:00' }
}

function publicationTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value)) return NaN
  const text = value.replace(' ', 'T')
  return Date.parse(/Z$|[+-]\d{2}:?\d{2}$/i.test(text) ? text : `${text}+08:00`)
}

function queryConfig(config) {
  const webpage = config === undefined
  const { filters, order, detailId } = config ?? vendorQuotationMapping
  if (!filters || typeof filters !== 'object' || Array.isArray(filters) ||
      !order || typeof order !== 'object' || Array.isArray(order) ||
      !['billNo', 'inquiryBillNo'].includes(detailId) ||
      !requiredFields.every(field => Object.hasOwn(filters, field)) ||
      Object.entries(filters).some(([field, key]) => !/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(field) || !safeKey(field) || !safeKey(key)) ||
      Object.entries(order).some(([key, value]) => !safeKey(key) || typeof value !== 'string' || !value.trim() || value.length > 100)) {
    throw new Error('需要已核实的 GSCM 接口筛选、发布时间降序和详情 ID 配置。')
  }
  const keys = [...Object.values(filters), ...Object.keys(order)]
  if (new Set(keys).size !== keys.length) throw new Error('GSCM API 查询参数配置重复。')
  return { filters, order, detailId, webpage }
}

function queryParameters(input, { filters, order, webpage }, now) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const parameters = webpage ? { ...defaultPublicationRange(now), isPublic: '0', inquiryStatus: '4', roundBidStatus: '0' } : { ...order }
  for (const [field, value] of Object.entries(input)) {
    if (!Object.hasOwn(filters, field) || typeof value !== 'string' || !value.trim() || value.length > 120 || /[\x00-\x1f]/.test(value)) return null
    if (field === 'inquiryNumber' && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(value)) return null
    const isDate = ['publishedFrom', 'publishedTo', 'deadlineFrom', 'deadlineTo'].includes(field)
    const parameter = isDate ? webpage ? dateTime(value.trim(), field.endsWith('To'))
      : date(value) ? value : undefined : value.trim()
    if (parameter === undefined) return null
    parameters[filters[field]] = parameter
  }
  for (const [from, to] of [['publishedFrom', 'publishedTo'], ['deadlineFrom', 'deadlineTo']]) {
    const start = parameters[filters[from]], end = parameters[filters[to]]
    if (start && end && start > end) return null
  }
  if (webpage) {
    const lastDay = new Date(parameters.publishStartTime.replace(' ', 'T') + 'Z')
    lastDay.setUTCMonth(lastDay.getUTCMonth() + 3)
    lastDay.setUTCDate(lastDay.getUTCDate() + 1)
    if (Date.parse(parameters.publishEndTime.replace(' ', 'T') + 'Z') > lastDay.valueOf()) return null
  }
  return parameters
}

export function createApiPortal({ authorization, api, mapping, clock = Date.now }) {
  const config = queryConfig(mapping)

  async function list(access, filters, target) {
    const query = queryParameters(filters, config, clock())
    if (!query) return { status: 'INVALID_FILTERS' }
    const rows = []
    const seen = new Set()
    let lastTime = Infinity
    let total
    let pages
    for (let current = 1; current <= 5; current++) {
      const requested = { current, size: 10 }
      const input = await api(access, inquiryListEndpoint, { ...query, ...requested })
      if (input.status !== 'OK') return input
      const page = parsePage(input.json, requested)
      if (page.status !== 'OK') return page
      if (total !== undefined && (page.total !== total || page.pages !== pages)) return { status: 'PAGE_CHANGED' }
      total = page.total
      pages = page.pages
      for (const [index, row] of page.rows.entries()) {
        const published = publicationTime(row.publishedAt)
        if (!Number.isFinite(published) || published > lastTime || seen.has(row.inquiryNumber)) return { status: 'PAGE_CHANGED' }
        lastTime = published
        seen.add(row.inquiryNumber)
        rows.push(row)
        if (target && row.inquiryNumber === target) {
          const internalNumber = input.json.data.records[index][config.detailId]
          if (typeof internalNumber !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(internalNumber)) {
            return { status: 'PAGE_CHANGED' }
          }
          return { status: 'OK', row, internalNumber }
        }
      }
      if (current >= pages) break
    }
    if (target) return { status: 'NOT_ON_PAGE' }
    const coverage = rows.length === total ? 'all' : 'partial'
    return { status: 'OK', coverage, total, rows }
  }

  return {
    filterFields: Object.keys(config.filters),
    openLogin: authorization.openLogin,
    listInquiries: (filters = {}) => authorization.withAccess(access => list(access, filters)),
    openInquiry: (number, authorized) => authorization.withAccess(async access => {
      const item = await list(access, { inquiryNumber: number }, number)
      if (item.status !== 'OK') return item
      if (!await authorized(item.row)) return { status: 'NOT_ON_PAGE' }
      const result = await api(access, detailEndpoint, { inquiryBillNo: item.internalNumber })
      if (result.status !== 'OK') return result
      return parseInquiryDetail(result.json, number, item.internalNumber, item.row.customer)
    }),
    close: async () => {},
  }
}
