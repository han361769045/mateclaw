import { once } from 'node:events'
import { chmod, mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { serveMcpHttp } from './mcp-http.mjs'
import { mateclawIdentity } from './mcp.mjs'
import { notifyLoginByEmail } from './mail-notify.mjs'
import { callWorker } from './sales-gateway.mjs'
import { actorDirectory, normalizeInquiry, quoteCases, WorkflowInputError } from './quote-cases.mjs'
import { quoteFiles } from './quote-files.mjs'
import { quoteFileWeb } from './quote-file-web.mjs'
import { clearPreferences, readPreferences, writePreferences, listColumns, maxFollowed, tenantInput } from './preferences.mjs'
import { browserFilterLabels } from './browser-filters.mjs'

const tokenArgument = '__mateclaw_token__'
const sales = ['sales']
const buyer = ['buyer']
const both = ['sales', 'buyer']
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const str = (maxLength = 120, pattern) => ({ type: 'string', maxLength, ...(pattern ? { pattern } : {}) })
const int = (minimum, maximum) => ({ type: 'integer', minimum, maximum })
const array = (items, maxItems) => ({ type: 'array', items, maxItems })
const caseFields = { caseId: str(36, '^[a-f0-9-]{36}$'), revision: int(1, 1_000_000) }
const tradingFields = ['contact', 'quoteBy', 'delivery', 'paymentTerms', 'validity', 'notes']
const filterSchema = keys => object(Object.fromEntries(keys.map(key => [key, { ...str(), description: browserFilterLabels[key] }])))
const work = (description, roles, inputSchema, run) => ({ description, roles, inputSchema, run })
const editing = object(caseFields, ['caseId', 'revision'])
const prices = object({ line: str(60), unitPrice: str(25), taxRate: str(10), currency: str(3, '^[A-Z]{3}$'),
  taxBasis: { enum: ['exclusive', 'inclusive'] }, notes: str(300) }, ['line', 'unitPrice', 'taxRate', 'currency', 'taxBasis'])

function matches(value, schema) {
  if (schema.anyOf) return schema.anyOf.some(option => matches(value, option))
  if (schema.type === 'null') return value === null
  if (schema.enum && !schema.enum.includes(value)) return false
  if (schema.type === 'object') return value && typeof value === 'object' && !Array.isArray(value) &&
    schema.required.every(key => Object.hasOwn(value, key)) && Object.entries(value)
      .every(([key, item]) => Object.hasOwn(schema.properties, key) && matches(item, schema.properties[key]))
  if (schema.type === 'array') return Array.isArray(value) && value.length <= schema.maxItems &&
    value.every(item => matches(item, schema.items))
  if (schema.type === 'integer') return Number.isInteger(value) && value >= schema.minimum && value <= schema.maximum
  if (schema.type === 'string') return typeof value === 'string' && value.length <= schema.maxLength &&
    (!schema.pattern || new RegExp(schema.pattern).test(value)) && !/[\x00-\x08\x0b-\x1f\x7f]/.test(value)
  return true
}

const result = value => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] })
const failure = message => ({ ...result(message), isError: true })

export function workflowMcp({ cases, files, web, source, notify, preferencesDirectory, verify,
  enableApprovals, directory }) {
  const rendering = new Map()
  const preferenceUpdates = new Map()
  function changePreferences(owner, action) {
    const previous = preferenceUpdates.get(owner) ?? Promise.resolve()
    const updating = previous.catch(() => {}).then(action)
    preferenceUpdates.set(owner, updating)
    return updating.finally(() => {
      if (preferenceUpdates.get(owner) === updating) preferenceUpdates.delete(owner)
    })
  }
  function approvedActionsEnabled() {
    if (!enableApprovals) throw new WorkflowInputError('管理员尚未启用转交及正式报价审批。')
  }
  async function completeQuote(actor, caseId, quoteId) {
    if (!actor.canStamp) throw new WorkflowInputError('当前销售没有正式报价用章权限。')
    let quote = cases.getQuote(actor, caseId, quoteId)
    if (!quote.ready) {
      if (!rendering.has(quoteId)) {
        if (rendering.size >= 2) return { quoteId, status: 'RENDER_QUEUE_BUSY' }
        const generating = Promise.resolve().then(() => files.renderOfficial(quote))
          .then(({ excel, pdf }) => cases.storeFiles(quote, excel, pdf))
          .finally(() => rendering.delete(quoteId))
        rendering.set(quoteId, generating)
      }
      try { await rendering.get(quoteId) }
      catch { return { quoteId, status: 'RENDER_FAILED', message: '已保存确认版本。两份文件均未发布，可重试生成原版本。' } }
      quote = cases.getQuote(actor, caseId, quoteId)
    }
    return { quoteId, revision: quote.revision, status: 'READY' }
  }
  const handlers = {
    gscm_preferences: work('查看当前销售自己的默认筛选与显示设置。', sales, object({}),
      async actor => ({ saved: await readPreferences(preferencesDirectory, actor.id), availableColumns: listColumns })),
    gscm_set_preferences: work('保存当前销售自己的默认租户、关注询价人、默认筛选和显示设置。filters 传完整默认筛选。defaultTenant 传 null 清除。', sales,
      object({ followed: array(str(), maxFollowed), filters: filterSchema(Object.keys(browserFilterLabels)
        .filter(key => !['inquiryNumber', 'inquirer'].includes(key))),
        columns: array({ enum: listColumns }, listColumns.length), listLimit: int(1, 50),
        detailLimit: int(1, 100), quantityDecimals: int(0, 6), defaultTenant: { anyOf: [tenantInput, { type: 'null' }] } }),
      (actor, args) => changePreferences(actor.id, async () => {
        try { return await writePreferences(preferencesDirectory, actor.id, args) }
        catch { throw new WorkflowInputError('无法保存个人设置，请核对租户、筛选条件、列和行数。') }
      })),
    gscm_clear_preferences: work('清除当前销售自己的个人设置。', sales, object({}),
      (actor) => changePreferences(actor.id, async () => {
        await clearPreferences(preferencesDirectory, actor.id)
        return '个人设置已清除。'
      })),
    gscm_create_case: work('从已授权 GSCM 明细整理询价草稿，按当前销售、租户、单号和轮次复用已有草稿。', sales,
      object({ inquiryNumber: str(100, '^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$'),
        filters: filterSchema(['publishedFrom', 'publishedTo']) }, ['inquiryNumber']),
      async (actor, args, token) => {
        const official = await source(args, token)
        return cases.create(actor, normalizeInquiry(official, args.inquiryNumber))
      }),
    gscm_cases: work('查询当前销售自己的草稿，或当前采购本人收到的任务。', both, object({}),
      actor => cases.list(actor)),
    gscm_case: work('查看当前用户有权访问的草稿或采购任务。', both, object({ caseId: caseFields.caseId }, ['caseId']),
      (actor, args) => cases.get(actor, args.caseId)),
    gscm_buyers: work('列出可指定的真人采购姓名及 ID。', sales, object({}), () => cases.buyers()),
    gscm_confirm_handoff: work('按销售确认和 MateClaw 工具审批，把当前草稿转给一位指定采购，触发公司邮箱提醒。', sales,
      object({ ...caseFields, buyer: str(20, '^[0-9]{1,20}$') }, ['caseId', 'revision', 'buyer']),
      async (actor, args) => {
        approvedActionsEnabled()
        const handoff = cases.handoff(actor, args.caseId, args.revision, args.buyer)
        if (!handoff.notify) return handoff.data
        let status
        try { ({ status } = await notify(handoff.recipient, handoff.data.source.inquiryNumber)) }
        catch { status = 'DELIVERY_UNKNOWN' }
        return cases.mailStatus(actor, args.caseId, status)
      }),
    gscm_set_prices: work('录入部分或全部物料行。销售录最终售价，采购录采购价。taxRate 是百分数，例如 13 表示 13%。', both,
      object({ ...caseFields, entries: array(prices, 500) }, ['caseId', 'revision', 'entries']),
      (actor, args) => cases.prices(actor, args.caseId, args.revision, args.entries)),
    gscm_submit_buyer_prices: work('指定采购提交当前版本的完整回价给销售。', buyer, editing,
      (actor, args) => cases.submitBuyer(actor, args.caseId, args.revision)),
    gscm_set_quote_terms: work('销售设置正式报价的联系人、报价人、交付、付款、有效期和备注。', sales,
      object({ ...caseFields, terms: object(Object.fromEntries(tradingFields.map(key => [key, str(600)]))) }, ['caseId', 'revision', 'terms']),
      (actor, args) => cases.terms(actor, args.caseId, args.revision, args.terms)),
    gscm_preview_quote: work('核算当前销售报价版本并预览客户、物料、售价及税费合计。', sales, editing,
      (actor, args) => cases.preview(actor, args.caseId, args.revision)),
    gscm_confirm_quote: work('仅在销售确认已预览的版本且 MateClaw 工具审批通过后确认用章，生成同版 Excel 和 PDF。', sales, editing,
      (actor, args) => {
        approvedActionsEnabled()
        const preview = cases.preview(actor, args.caseId, args.revision)
        const quote = cases.approve(actor, preview, files.officialTemplate())
        return completeQuote(actor, args.caseId, quote.id)
      }),
    gscm_retry_quote_files: work('为已确认的报价重新生成两种格式，沿用原报价版本与用章记录。', sales,
      object({ caseId: caseFields.caseId, quoteId: str(39, '^QT-[a-f0-9-]{36}$') }, ['caseId', 'quoteId']),
      (actor, args) => {
        approvedActionsEnabled()
        return completeQuote(actor, args.caseId, args.quoteId)
      }),
    gscm_price_file_link: work('打开当前版本的统一 Excel 下载和录价上传入口。', both, editing,
      (actor, args) => {
        const item = cases.get(actor, args.caseId)
        if (item.revision !== args.revision) throw new WorkflowInputError('草稿版本已更新。')
        const url = web.issue({ actor, caseId: args.caseId, revision: args.revision, kind: 'prices' })
        return `[打开统一 Excel 文件入口](${url})\n按网页提示在原聊天确认文件，之后可以下载或上传。`
      }),
    gscm_quote_file_link: work('打开已经生成的正式报价文件下载入口。', sales,
      object({ caseId: caseFields.caseId, quoteId: str(39, '^QT-[a-f0-9-]{36}$') }, ['caseId', 'quoteId']),
      (actor, args) => {
        const quote = cases.getQuote(actor, args.caseId, args.quoteId)
        if (!quote.ready) throw new WorkflowInputError('两份文件尚未生成。')
        return `[打开带章 Excel 和 PDF](${web.issue({ actor, ...args, kind: 'official' })})`
      }),
    gscm_confirm_file_link: work('用户给出文件页上的八位确认码后，授权该浏览器的这次上传或下载。', both,
      object({ code: str(8, '^[0-9]{8}$') }, ['code']),
      (actor, args) => {
        web.confirm(actor, args.code)
        return '文件访问已确认，请回刚才的网页。'
      }),
  }
  return () => {
    const server = new Server({ name: 'gscm-quote-workflow', version: '0.1.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: Object.entries(handlers).map(([name, { description, inputSchema }]) => ({ name, description, inputSchema })),
    }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const { [tokenArgument]: token, ...args } = params.arguments ?? {}
      let actor
      try { actor = typeof token === 'string' && directory.get(await verify(token)) }
      catch { return failure('无法验证 MateClaw 身份。') }
      const handler = Object.hasOwn(handlers, params.name) && handlers[params.name]
      if (!actor || !handler?.roles.includes(actor.role)) return failure('当前 MateClaw 用户无权调用此工具。')
      if (!matches(args, handler.inputSchema)) return failure('请核对工具输入、单据及版本。')
      try { return result(await handler.run(actor, args, token)) }
      catch (error) {
        return failure(error instanceof WorkflowInputError ? error.message : '操作暂未完成，请核对当前草稿状态或联系管理员。')
      }
    })
    return server
  }
}

export async function startWorkflow(env = process.env) {
  const config = JSON.parse(await readFile(env.GSCM_WORKFLOW_CONFIG, 'utf8'))
  const preferencesDirectory = env.GSCM_PREFERENCES_DIR
  if (![preferencesDirectory, env.GSCM_WORKFLOW_DB, env.GSCM_WORKFLOW_ASSETS].every(path => path && isAbsolute(path))) {
    throw new Error('工作流存储须配置为独立的绝对路径。')
  }
  const verify = await mateclawIdentity(env.GSCM_PUBLIC_KEY_FILE, env.GSCM_AUDIENCE)
  const directory = actorDirectory(config.actors)
  const files = await quoteFiles({ config: config.templates, directory: env.GSCM_WORKFLOW_ASSETS, secret: env.GSCM_WORKFLOW_FILE_KEY })
  const endpoint = new URL(env.GSCM_SOURCE_MCP)
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.pathname !== '/mcp' || endpoint.search ||
      endpoint.username || endpoint.password || endpoint.hash || !/^[A-Za-z0-9_-]{32,128}$/.test(env.GSCM_SOURCE_SECRET ?? '')) {
    throw new Error('GSCM 源 Adapter 配置无效。')
  }
  const chat = new URL(config.chatOrigin)
  if (chat.protocol !== 'https:' || chat.origin !== config.chatOrigin) throw new Error('MateClaw 聊天域名须为 HTTPS origin。')
  await mkdir(dirname(env.GSCM_WORKFLOW_DB), { recursive: true, mode: 0o700 })
  await mkdir(preferencesDirectory, { recursive: true, mode: 0o700 })
  const cases = quoteCases(env.GSCM_WORKFLOW_DB, directory)
  await chmod(env.GSCM_WORKFLOW_DB, 0o600)
  const publicFiles = quoteFileWeb({ origin: env.GSCM_WORKFLOW_ORIGIN, cases, files })
  const source = async (args, token) => {
    const response = await callWorker({ endpoint, secret: env.GSCM_SOURCE_SECRET },
      { name: 'gscm_open_inquiry', arguments: { ...args, [tokenArgument]: token } })
    try { return JSON.parse(response.content[0].text) }
    catch { throw new WorkflowInputError('GSCM 未返回可核实的明细。请先在销售助理中确认能查到该单。') }
  }
  const notify = (recipient, inquiryNumber) => notifyLoginByEmail({
    env: { ...env, GSCM_MAIL_TO: recipient.email },
    subject: '你收到一条 GSCM 采购询价任务',
    text: `询价单 ${inquiryNumber} 已转给你。请登录 ${chat.origin} 并在「GSCM 采购助理」查看你的待办。`,
  })
  const mcp = await serveMcpHttp({ host: env.GSCM_WORKFLOW_HOST || '127.0.0.1',
    port: Number(env.GSCM_WORKFLOW_MCP_PORT || 8770), secret: env.GSCM_WORKFLOW_MCP_SECRET,
    makeMcpServer: workflowMcp({ cases, files, web: publicFiles, source, notify, preferencesDirectory,
      verify, directory, enableApprovals: env.GSCM_ENABLE_APPROVED_ACTIONS === 'true' }) })
  const web = createServer(publicFiles.handle)
  web.requestTimeout = 20_000
  try {
    web.listen(Number(env.GSCM_WORKFLOW_WEB_PORT || 8771), env.GSCM_WORKFLOW_HOST || '127.0.0.1')
    await once(web, 'listening')
  } catch (error) { await mcp.close(); cases.close(); throw error }
  return { mcp: mcp.address, web: web.address(), async close() {
    await Promise.all([mcp.close(), new Promise(resolve => { web.close(resolve); web.closeAllConnections() })])
    cases.close()
  } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const running = await startWorkflow()
  const stop = () => { void running.close().finally(() => process.exit()) }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}
