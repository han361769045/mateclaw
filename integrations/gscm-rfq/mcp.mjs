import { readFile } from 'node:fs/promises'
import { importSPKI, jwtVerify } from 'jose'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

import { assignedSeller, nonblank, readAccess, record } from './access.mjs'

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
  ['NEED_NAVIGATION', '请在适配器所在工作站的浏览器中打开询价列表。'],
  ['LOADING', '列表仍在加载，请稍后重试。'],
  ['PAGE_CHANGED', '门户页面发生变化，请核对询价列表。'],
  ['BUSY', '门户浏览器正在使用，请稍后重试。'],
  ['UNAVAILABLE', '门户暂不可用。'],
])
const loginMessages = new Map([
  ['LOGIN_WINDOW_OPEN', '门户窗口已在适配器所在工作站打开。请在那里完成登录与验证，然后再查询价列表。'],
  ['BUSY', messages.get('BUSY')],
  ['UNAVAILABLE', messages.get('UNAVAILABLE')],
])
const rowFields = ['inquiryNumber', 'customer', 'status', 'publishedAt', 'deadline', 'round', 'roundStatus']
const coverageMessages = new Map([
  ['all', '已检查门户当前筛选条件下的全部页面。'],
  ['current_page', '已检查当前页。其他页可能仍有分配给你的询价单。'],
  ['partial', '已检查部分页面。其余页面可能仍有分配给你的询价单。'],
])

function inquiryResult(result, access, owner) {
  const status = messages.has(result?.status) ? result.status : 'UNAVAILABLE'
  // Older drivers read just the current page. Only the declared enum can attest full coverage.
  const coverage = result?.coverage === undefined ? 'current_page' : result.coverage
  if (status !== 'OK' || !coverageMessages.has(coverage) || !Array.isArray(result?.rows)) {
    const failure = status === 'OK' ? 'PAGE_CHANGED' : status
    return { status: failure, coverage: 'current_page', currentPageOnly: true, rows: [],
      message: messages.get(failure) + ' 本次未能核实是否有分配给你的询价单。' }
  }
  const rows = []
  for (const row of result.rows) {
    if (!record(row) || !nonblank(row.inquiryNumber)) continue
    const assigned = assignedSeller(access, row)
    if (assigned !== owner) continue
    // The upstream list can contain other salespeople's records, totals, and links.
    const safe = {}
    for (const field of rowFields) {
      if (typeof row[field] === 'string' && row[field] !== '') safe[field] = row[field]
    }
    rows.push(safe)
  }
  const message = (rows.length ? '' : '已检查的页面内没有分配给你的询价单。') + coverageMessages.get(coverage)
  return { status, coverage, currentPageOnly: coverage === 'current_page', rows, message }
}

export async function serve(portal, onClose) {
  const audience = required('GSCM_AUDIENCE')
  const keyPath = required('GSCM_PUBLIC_KEY_FILE')
  const accessPath = required('GSCM_ACCESS_FILE')
  const key = await importSPKI(await readFile(keyPath, 'utf8'), 'RS256')
  await readAccess(accessPath)
  const server = new Server(
    { name: 'gscm-rfq', version: '0.5.1' },
    { capabilities: { tools: {} } },
  )

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    // The host adds this reserved argument after the model has selected a tool.
    const args = params.arguments ?? {}
    if (!Object.hasOwn(args, tokenArgument) || typeof args[tokenArgument] !== 'string') {
      return toolError('需要销售本人在 MateClaw 控制台调用此工具。')
    }
    if (params.name === 'gscm_open_inquiry') {
      if (Object.keys(args).length !== 2 || typeof args.inquiryNumber !== 'string' ||
          !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/u.test(args.inquiryNumber)) return toolError('请输入完整的询价单号。')
    } else if (Object.keys(args).length !== 1) return toolError('此工具无需输入参数。')

    let owner
    try {
      const { payload } = await jwtVerify(args[tokenArgument], key, {
        algorithms: ['RS256'],
        issuer: 'mateclaw',
        audience,
        requiredClaims: ['sub', 'iat', 'exp', 'trust', 'channel_type'],
      })
      if (Array.isArray(payload.aud) && payload.aud.length !== 1) {
        return toolError('无法验证销售身份或访问授权。')
      }
      if (payload.trust !== 'authenticated' || payload.channel_type !== 'web' || !nonblank(payload.sub)) {
        return toolError('仅允许已授权的销售通过 MateClaw 控制台调用。')
      }
      owner = payload.sub
    } catch {
      return toolError('无法验证销售身份或访问授权。')
    }

    let access
    try {
      access = await readAccess(accessPath)
    } catch {
      return toolError('门户授权配置不可用，请联系管理员。')
    }
    try {
      let result
      switch (params.name) {
        case 'gscm_open_inquiry': {
          if (!access.sellers.has(owner)) return toolError('当前用户没有询价访问权限。')
          const permitted = async row => assignedSeller(await readAccess(accessPath), row) === owner
          const opened = await portal.openInquiry(args.inquiryNumber, permitted)
          if (opened?.source !== 'portal-detail-api' || opened?.status !== 'OK' ||
              opened?.inquiry?.inquiryNumber !== args.inquiryNumber || !await permitted(opened.inquiry)) {
            const message = ['LOGIN_REQUIRED','NEED_NAVIGATION','BUSY'].includes(opened?.status)
              ? messages.get(opened.status) : '在当前列表中未能打开分配给你的这张询价单。'
            return toolError(message)
          }
          result = {status:'OK', inquiryNumber:args.inquiryNumber, customer:opened.inquiry.customer,
            message:'工作站已打开本单的官方只读明细。报价由销售在门户中核对和处理。'}
          break
        }
        case 'gscm_open_login': {
          if (!access.loginOperators.has(owner) && !access.sellers.has(owner)) {
            return toolError('当前用户没有操作门户登录窗口的权限。')
          }
          const opened = await portal.openLogin()
          const status = loginMessages.has(opened?.status) ? opened.status : 'UNAVAILABLE'
          result = { status, message: loginMessages.get(status) }
          break
        }
        case 'gscm_list_inquiries': {
          if (!access.sellers.has(owner)) return toolError('当前用户没有询价列表访问权限。')
          const listing = await portal.listInquiries()
          // Browser navigation can take several seconds. A transfer or revocation
          // during this request must apply before any rows are sent to the caller.
          try {
            access = await readAccess(accessPath)
          } catch {
            return toolError('门户授权配置不可用，请联系管理员。')
          }
          if (!access.sellers.has(owner)) return toolError('当前用户没有询价列表访问权限。')
          result = inquiryResult(listing, access, owner)
          break
        }
        default:
          return toolError('未知工具。')
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    } catch {
      return toolError('门户操作未完成。请检查浏览器中的登录状态和询价列表后重试。')
    }
  })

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
