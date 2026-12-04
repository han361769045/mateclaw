import { readFile } from 'node:fs/promises'
import { importSPKI, jwtVerify } from 'jose'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

import { assignedSeller, nonblank, readAccess, record } from './access.mjs'
import { browserFilterLabels } from './browser-filters.mjs'
import { maxFollowed, tenantInput, validTenant } from './preferences.mjs'
import { validPortalAccountId, validTenantName } from './portal-identity.mjs'

const tokenArgument = '__mateclaw_token__'
const noInputs = { type: 'object', properties: {}, additionalProperties: false }
const tools = [
  {
    name: 'gscm_open_login',
    description: '在适配器所在工作站打开公司的门户窗口，授权销售或登录操作员可手动完成登录。',
    inputSchema: noInputs,
  },
  {
    name: 'gscm_list_inquiries',
    description: '查询公司门户中分配给当前销售的询价单，同时返回本次覆盖的页面范围。',
    inputSchema: noInputs,
  },
  {
    name: 'gscm_open_inquiry',
    description: '在 GSCM 工作站打开分配给当前销售的只读询价明细，供销售在官网核对单号和物料。',
    inputSchema: { type: 'object', properties: { inquiryNumber: { type:'string', minLength:1, maxLength:100 } },
      required:['inquiryNumber'], additionalProperties:false },
  },
]
const verifyLogin = {
  name: 'gscm_verify_login',
  description: '确认当前销售的 GSCM 网页登录。仅在销售本人提供网页上显示的八位确认码时调用。',
  inputSchema: { type: 'object', properties: { code: { type: 'string', pattern: '^[0-9]{8}$' } },
    required: ['code'], additionalProperties: false },
}

function toolError(message) {
  return { isError: true, content: [{ type: 'text', text: message }] }
}

function required(name) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`缺少配置 ${name}`)
  return value
}

const messages = new Map([
  ['OK', '操作已完成。'],
  ['LOGIN_REQUIRED', '请在适配器所在工作站完成门户登录与验证，然后再查询价列表。'],
  ['IDENTITY_UNVERIFIED', '当前门户账号尚未核实。请在专用窗口核对登录状态，重新载入门户后再查。'],
  ['ACCOUNT_MISMATCH', '当前门户账号与本适配器绑定的销售不一致。请退出后用绑定账号登录。'],
  ['NEED_NAVIGATION', '请在适配器所在工作站的浏览器中打开询价列表。'],
  ['LOADING', '列表仍在加载，请稍后重试。'],
  ['PAGE_CHANGED', '门户页面发生变化，请核对询价列表。'],
  ['BUSY', '门户浏览器正在使用，请稍后重试。'],
  ['INVALID_FILTERS', '筛选条件无效。请核对选项、完整的日期范围和门户允许的发布时间跨度。'],
  ['FILTERS_UNAVAILABLE', '未能识别厂商报价的筛选控件，未执行查单。'],
  ['FILTER_NOT_AVAILABLE', '当前 GSCM 账号或页签未提供该筛选选项。'],
  ['UNAVAILABLE', '门户暂不可用。'],
])
const loginMessages = new Map([
  ['LOGIN_WINDOW_OPEN', '门户窗口已在适配器所在工作站打开。请在那里完成登录与验证，然后再查询价列表。'],
  ['BUSY', messages.get('BUSY')],
  ['UNAVAILABLE', messages.get('UNAVAILABLE')],
])
const apiMessages = new Map([
  ['LOGIN_REQUIRED', 'GSCM API 授权已过期或尚未导入。请由经办人从授权来源重新接入。'],
  ['IDENTITY_UNVERIFIED', 'API 未能核实当前 GSCM 账号。'],
  ['ACCOUNT_MISMATCH', 'GSCM API 授权与销售绑定的账号不一致。'],
  ['FORBIDDEN', '当前授权没有这项查询权限。'],
  ['INVALID_FILTERS', '询价筛选条件无效或当前接口未配置该条件。发布时间请使用 YYYY-MM-DD。'],
  ['PAGE_CHANGED', '接口响应、发布时间排序或分页未能核实，请重试。'],
])
const filterInput = fields => ({ type: 'object', properties: { filters: { type: 'object', additionalProperties: false,
  properties: Object.fromEntries(fields.map(field => [field, { type: 'string', minLength: 1, maxLength: 120,
    description: browserFilterLabels[field] ?? field }])),
} }, additionalProperties: false })
const browserList = { ...tools[1], description: '按厂商报价的网页条件查询询价，结果含门户提供的询价人姓名。支持组合单号、询价人、发布时间、截止时间、询价范围、状态、品名和料号。',
  inputSchema: filterInput(Object.keys(browserFilterLabels)) }
const detailDateFilters = ['publishedFrom', 'publishedTo']
const browserDetail = { ...tools[2], description: '按完整询价单号读取只读物料明细。历史单据可附上发布时间范围。',
  inputSchema: { ...tools[2].inputSchema, properties: { ...tools[2].inputSchema.properties, ...filterInput(detailDateFilters).properties } } }
const validFilters = (value, allowed) => record(value) && Object.entries(value).every(([name, entry]) =>
  allowed.includes(name) && typeof entry === 'string' && entry.trim() && entry.length <= 120)
const rowFields = ['inquiryNumber', 'customer', 'inquirer', 'status', 'publishedAt', 'deadline', 'round', 'roundStatus']
const materialFields = ['line', 'code', 'name', 'spec', 'quantity', 'unit', 'brand', 'currency']
const coverageMessages = new Map([
  ['all', '已检查门户当前筛选条件下的全部页面。'],
  ['current_page', '已检查当前页。其他页可能仍有分配给你的询价单。'],
  ['partial', '已检查部分页面。其余页面可能仍有分配给你的询价单。'],
])

function publicFields(item, fields) {
  return Object.fromEntries(fields.filter(field => typeof item[field] === 'string' && item[field] !== '')
    .map(field => [field, item[field]]))
}

function inquiryResult(result, permitRow, personal, directApi) {
  const status = messages.has(result?.status) || (directApi && apiMessages.has(result?.status)) ? result.status : 'UNAVAILABLE'
  // Older drivers read just the current page. Only the declared enum can attest full coverage.
  const coverage = result?.coverage === undefined ? 'current_page' : result.coverage
  if (status !== 'OK' || !coverageMessages.has(coverage) || !Array.isArray(result?.rows)) {
    const failure = status === 'OK' ? 'PAGE_CHANGED' : status
    return { status: failure, coverage: 'current_page', currentPageOnly: true, rows: [],
      ...(result?.perInquirer ? { perInquirer: result.perInquirer } : {}),
      message: ((directApi && apiMessages.get(failure)) || messages.get(failure)) +
        (directApi ? ' 本次未能核实询价单。' : ' 本次未能核实是否有分配给你的询价单。') }
  }
  const rows = []
  for (const row of result.rows) {
    if (!record(row) || !nonblank(row.inquiryNumber) || !permitRow(row)) continue
    rows.push(publicFields(row, rowFields))
  }
  const message = (rows.length || result.perInquirer && coverage !== 'all' ? '' : personal ? '已检查的页面内没有当前账号可见的询价单。'
    : '已检查的页面内没有分配给你的询价单。') + coverageMessages.get(coverage)
  return { status, coverage, currentPageOnly: coverage === 'current_page', rows,
    ...personal && validPortalAccountId(result.tenantId) && { tenantId: result.tenantId },
    ...personal && validTenantName(result.tenantName) && { tenantName: result.tenantName },
    ...(result.perInquirer ? { perInquirer: result.perInquirer } : {}), message }
}

export async function mateclawIdentity(keyPath = required('GSCM_PUBLIC_KEY_FILE'), audience = required('GSCM_AUDIENCE')) {
  const key = await importSPKI(await readFile(keyPath, 'utf8'), 'RS256')
  return async token => {
    const { payload } = await jwtVerify(token, key, {
      algorithms: ['RS256'], issuer: 'mateclaw', audience,
      requiredClaims: ['sub', 'iat', 'exp', 'trust', 'channel_type'],
    })
    if ((Array.isArray(payload.aud) && payload.aud.length !== 1) ||
        payload.trust !== 'authenticated' || payload.channel_type !== 'web' || !nonblank(payload.sub)) {
      throw new Error('无法验证 MateClaw 身份。')
    }
    return payload.sub
  }
}

export async function createMcpServerFactory(portal, { personalOwner, routeTool, directApi = false } = {}) {
  const personal = personalOwner !== undefined
  if (personal && !nonblank(personalOwner)) throw new Error('个人 Adapter 必须配置 MateClaw 销售用户 ID。')
  const audience = required('GSCM_AUDIENCE')
  const keyPath = required('GSCM_PUBLIC_KEY_FILE')
  const accessPath = personal || routeTool ? null : required('GSCM_ACCESS_FILE')
  const verifyIdentity = await mateclawIdentity(keyPath, audience)
  const loadAccess = () => accessPath ? readAccess(accessPath) : null
  await loadAccess()
  const isSeller = (access, owner) => personal ? owner === personalOwner : access.sellers.has(owner)
  const permitRow = (access, owner, row) => personal ? owner === personalOwner : assignedSeller(access, row) === owner
  const allowedFilters = directApi ? portal.filterFields : Object.keys(browserFilterLabels)
  const advertised = directApi ? [
    { ...tools[0], description: '生成供当前销售本人完成 GSCM API 授权的官方链接。' },
    { ...tools[1], description: '按发布时间从新到旧查询询价。可传单号、询价人和发布时间起止日期等已配置的筛选条件。',
      inputSchema: filterInput(portal.filterFields) },
    { ...tools[2], description: '按询价单号读取当前账号可见的只读明细和物料行。' },
  ] : routeTool ? [{ ...tools[0], description: '生成 GSCM 登录链接。需在官网点选公司时传 chooseTenant=true，已知租户时可指定 tenant。',
    inputSchema: { ...noInputs, properties: { tenant: tenantInput, chooseTenant: { type: 'boolean', enum: [true] } } } },
    browserList, browserDetail, verifyLogin] : personal ? [
    { ...tools[0], description: '在适配器所在的专用销售桌面打开 GSCM 官方登录窗口，由销售本人完成验证。' },
    browserList,
    browserDetail,
  ] : [tools[0], browserList, browserDetail]
  async function callTool({ params }) {
    // The host adds this reserved argument after the model has selected a tool.
    const args = params.arguments ?? {}
    if (!Object.hasOwn(args, tokenArgument) || typeof args[tokenArgument] !== 'string') {
      return toolError('需要销售本人在 MateClaw 控制台调用此工具。')
    }
    if (routeTool && params.name === verifyLogin.name) {
      if (Object.keys(args).length !== 2 || !/^[0-9]{8}$/.test(args.code ?? '') || typeof args.code !== 'string') {
        return toolError('请提供网页显示的八位登录确认码。')
      }
    } else if (routeTool && params.name === 'gscm_open_login') {
      if (Object.keys(args).some(key => ![tokenArgument, 'tenant', 'chooseTenant'].includes(key)) ||
          (Object.hasOwn(args, 'tenant') && (!validTenant(args.tenant) || Object.hasOwn(args, 'chooseTenant'))) ||
          (Object.hasOwn(args, 'chooseTenant') && args.chooseTenant !== true)) return toolError('请打开公司选择，或指定准确的 GSCM 租户。')
    } else if (params.name === 'gscm_open_inquiry') {
      if (Object.keys(args).some(key => key !== tokenArgument && key !== 'inquiryNumber' && (directApi || key !== 'filters') &&
          !(personal && !directApi && key === 'resetListingDates' && args[key] === true)) ||
          typeof args.inquiryNumber !== 'string' ||
          !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/u.test(args.inquiryNumber)) return toolError('请输入完整的询价单号。')
      if (Object.hasOwn(args, 'filters') && !validFilters(args.filters, detailDateFilters)) return toolError(messages.get('INVALID_FILTERS'))
    } else if (params.name === 'gscm_list_inquiries') {
      const batch = personal && !directApi && args.inquirers !== undefined
      if (Object.keys(args).some(name => name !== tokenArgument && name !== 'filters' && !(batch && name === 'inquirers')) ||
          (batch && (!Array.isArray(args.inquirers) || !args.inquirers.length || args.inquirers.length > maxFollowed ||
            args.inquirers.some(name => typeof name !== 'string' || !name.trim() || name.length > 120))) ||
          (Object.hasOwn(args, 'filters') && !validFilters(args.filters, allowedFilters))) {
        return toolError((directApi ? apiMessages : messages).get('INVALID_FILTERS'))
      }
    } else if (Object.keys(args).length !== 1) return toolError('此工具无需输入参数。')

    let owner
    try {
      owner = await verifyIdentity(args[tokenArgument])
    } catch {
      return toolError('无法验证销售身份或访问授权。')
    }
    if (personal && owner !== personalOwner) return toolError('此个人 Adapter 只允许绑定的销售操作。')

    if (routeTool) {
      try { return await routeTool(owner, params) }
      catch { return toolError('GSCM 服务暂不可用，请稍后重试。') }
    }

    let access
    try {
      access = await loadAccess()
    } catch {
      return toolError('门户授权配置不可用，请联系管理员。')
    }
    try {
      let result
      switch (params.name) {
        case 'gscm_open_inquiry': {
          if (!isSeller(access, owner)) return toolError('当前用户没有询价访问权限。')
          const permitted = async row => permitRow(await loadAccess(), owner, row)
          const opened = await portal.openInquiry(args.inquiryNumber, permitted, args.filters, !args.resetListingDates)
          if (opened?.source !== 'portal-detail-api' || opened?.status !== 'OK' ||
              opened?.inquiry?.inquiryNumber !== args.inquiryNumber || !await permitted(opened.inquiry)) {
            const failure = opened?.status
            const message = (directApi ? apiMessages.get(failure) :
              ['LOGIN_REQUIRED','NEED_NAVIGATION','BUSY','IDENTITY_UNVERIFIED','ACCOUNT_MISMATCH','PAGE_CHANGED','INVALID_FILTERS','FILTERS_UNAVAILABLE',
                'FILTER_NOT_AVAILABLE'].includes(failure) && messages.get(failure)) ||
              '在当前列表中未能打开分配给你的这张询价单。'
            return { ...toolError(message), structuredContent: { status: opened?.status ?? 'UNAVAILABLE' } }
          }
          result = {status:'OK', inquiryNumber:args.inquiryNumber, customer:opened.inquiry.customer,
            message:directApi ? '已读取本单的官方只读明细。' : '工作站已打开本单的官方只读明细。报价由销售在门户中核对和处理。'}
          if (personal) {
            if (validPortalAccountId(opened.tenantId)) result.tenantId = opened.tenantId
            result.inquiry = publicFields(opened.inquiry,
              ['inquiryNumber', 'customer', 'round', 'currency', 'paymentTerms', 'deadline'])
            result.materials = (Array.isArray(opened.materials) ? opened.materials : [])
              .filter(item => record(item) && nonblank(item.line)).map(item => publicFields(item, materialFields))
          }
          break
        }
        case 'gscm_open_login': {
          if (!isSeller(access, owner) && (personal || !access.loginOperators.has(owner))) {
            return toolError('当前用户没有操作门户登录窗口的权限。')
          }
          if (directApi) {
            const opened = await portal.openLogin()
            if (opened.status !== 'LOGIN_WINDOW_OPEN') return toolError(apiMessages.get('LOGIN_REQUIRED'))
            return { content: [{ type: 'text', text: `请在浏览器完成 GSCM 授权。\n\n[打开 GSCM 授权](${opened.authorizationUrl})` }] }
          }
          const opened = await portal.openLogin()
          const status = loginMessages.has(opened?.status) ? opened.status : 'UNAVAILABLE'
          result = { status, message: loginMessages.get(status) }
          break
        }
        case 'gscm_list_inquiries': {
          if (!isSeller(access, owner)) return toolError('当前用户没有询价列表访问权限。')
          const listing = await portal.listInquiries(directApi ? args.filters : { filters: args.filters, ...(args.inquirers ? { inquirers: args.inquirers } : {}) })
          // Browser navigation can take several seconds. A transfer or revocation
          // during this request must apply before any rows are sent to the caller.
          try {
            access = await loadAccess()
          } catch {
            return toolError('门户授权配置不可用，请联系管理员。')
          }
          if (!isSeller(access, owner)) return toolError('当前用户没有询价列表访问权限。')
          result = inquiryResult(listing, row => permitRow(access, owner, row), personal, directApi)
          break
        }
        default:
          return toolError('未知工具。')
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    } catch {
      return toolError('门户操作未完成。请检查浏览器中的登录状态和询价列表后重试。')
    }
  }

  return () => {
    const server = new Server({ name: 'gscm-rfq', version: '0.8.12' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: advertised }))
    server.setRequestHandler(CallToolRequestSchema, callTool)
    return server
  }
}

export async function serve(portal, onClose, options) {
  const newServer = await createMcpServerFactory(portal, options)
  const server = newServer()
  const stop = () => { void server.close().catch(() => {}) }
  server.onclose = () => {
    process.stdin.off('end', stop)
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
    void Promise.resolve().then(() => onClose?.()).finally(() => portal.close()).catch(() => {})
  }
  await server.connect(new StdioServerTransport())
  process.stdin.once('end', stop)
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  return server
}
