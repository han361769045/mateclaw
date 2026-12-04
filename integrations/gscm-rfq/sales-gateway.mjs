import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createMcpServerFactory } from './mcp.mjs'
import { serveMcpHttp } from './mcp-http.mjs'
import { listingPreferences, readPreferences } from './preferences.mjs'
import { webLogin } from './web-login.mjs'
import { browserControl, workerLogin } from './browser-authorization.mjs'

export function workerMap(rows, allowEmpty = false) {
  if (!Array.isArray(rows) || (!allowEmpty && !rows.length) || rows.length > 100) throw new Error('GSCM 销售配置无效')
  const owners = new Map()
  const endpoints = new Set()
  const secrets = new Set()
  for (const { owner, endpoint, secret } of rows) {
    const url = new URL(endpoint)
    if (!/^[0-9]{1,20}$/.test(owner ?? '') || typeof owner !== 'string' || owners.has(owner) ||
        url.protocol !== 'http:' || url.pathname !== '/mcp' || url.search || url.hash || url.username || url.password ||
        !/^[a-zA-Z0-9_-]{32,128}$/.test(secret ?? '') || typeof secret !== 'string' ||
        endpoints.has(url.origin) || secrets.has(secret)) throw new Error('销售绑定、服务地址和访问密钥须独立有效')
    endpoints.add(url.origin)
    secrets.add(secret)
    owners.set(owner, { endpoint: url, desktop: new URL('/desktop', url.origin.replace(/^http:/, 'ws:')), secret })
  }
  return owners
}

export async function callWorker(worker, params) {
  const client = new Client({ name: 'gscm-sales-gateway', version: '0.8.12' })
  const transport = new StreamableHTTPClientTransport(worker.endpoint, {
    requestInit: { headers: { Authorization: `Bearer ${worker.secret}` } },
  })
  try {
    await client.connect(transport, { timeout: 7000 })
    return await client.callTool(params, undefined, { timeout: 85_000 })
  } finally { await client.close() }
}

const answer = (text, isError = false) => ({ isError, content: [{ type: 'text', text }] })
function resultStatus(result) {
  if (result.structuredContent?.status) return result.structuredContent.status
  try { return JSON.parse(result.content?.[0]?.text)?.status }
  catch { return undefined }
}

export function workflowFileProxy(origin) {
  if (!origin) return undefined
  const destination = new URL(origin)
  if (destination.protocol !== 'http:' || destination.origin !== origin) {
    throw new Error('GSCM 文件代理须指向专用的 Docker 私网 HTTP origin。')
  }
  const requestedHeaders = ['origin', 'sec-fetch-site', 'content-type', 'content-length', 'cookie']
  return (req, res) => {
    const route = /^\/gscm-files\/(?:app\.js|redeem|state|export|xlsx|pdf|upload)?$/
    if (!route.test(req.url ?? '')) return res.writeHead(404).end()
    if (!['GET', 'POST'].includes(req.method)) return res.writeHead(405).end()
    const headers = Object.fromEntries(requestedHeaders.filter(name => req.headers[name] !== undefined)
      .map(name => [name, req.headers[name]]))
    const upstream = request(destination, {
      path: req.url, method: req.method, headers, signal: AbortSignal.timeout(28_000),
    }, result => {
      res.writeHead(result.statusCode, result.headers)
      result.on('error', () => res.destroy())
      result.pipe(res)
    })
    upstream.on('error', () => {
      if (res.headersSent) res.destroy()
      else res.writeHead(502, { 'Cache-Control': 'no-store' }).end()
    })
    res.on('close', () => { if (!res.writableEnded) upstream.destroy() })
    req.on('error', () => upstream.destroy())
    req.pipe(upstream)
  }
}

export async function startSalesGateway({
  publicOrigin = process.env.GSCM_LOGIN_ORIGIN, workers, call = callWorker,
  mcpHost = process.env.GSCM_HTTP_HOST || '127.0.0.1', mcpPort = Number(process.env.GSCM_HTTP_PORT || 8765),
  webHost = process.env.GSCM_WEB_HOST || '127.0.0.1', webPort = Number(process.env.GSCM_WEB_PORT || 8766),
  secret = process.env.GSCM_HTTP_SECRET,
  liveWorkers = process.env.GSCM_WORKERS_LIVE === 'true',
  controlSocket = process.env.GSCM_BROWSER_CONTROL,
  preferencesDirectory = process.env.GSCM_PREFERENCES_DIR,
  workflowWebOrigin = process.env.GSCM_WORKFLOW_WEB_ORIGIN,
  selfEnrollment = Boolean(controlSocket) && process.env.GSCM_SELF_ENROLLMENT === 'true',
} = {}) {
  const proxyFiles = workflowFileProxy(workflowWebOrigin)
  const readWorkers = async () => workerMap(workers ?? JSON.parse(await readFile(process.env.GSCM_WORKERS_FILE, 'utf8')), liveWorkers)
  const initial = await readWorkers()
  const findWorker = async owner => (liveWorkers ? await readWorkers() : initial).get(owner)
  const current = async (owner, worker) => {
    const entry = await findWorker(owner)
    return worker ? entry?.secret === worker.secret && entry.endpoint.href === worker.endpoint.href : selfEnrollment && !entry
  }
  const fresh = controlSocket ? {
    async start(owner, id, tenant) {
      const begun = await browserControl(controlSocket, '/begin', owner, id, tenant)
      if (begun.status === 'migration_required') return begun
      if (begun.status !== 'ready') throw new Error('Could not allocate a private browser')
      if ((await workerLogin(begun.route, 'POST', 45_000)).status !== 'LOGIN_WINDOW_OPEN') throw new Error('Could not open GSCM')
      return workerMap([begun.route]).get(owner)
    },
    status: (owner, id) => browserControl(controlSocket, '/status', owner, id),
    choose: (owner, id, tenantId) => browserControl(controlSocket, '/choose-tenant', owner, id, tenantId),
    commit: async (owner, id) => (await browserControl(controlSocket, '/commit', owner, id)).status,
    cancel: (owner, id) => browserControl(controlSocket, '/cancel', owner, id),
  } : undefined
  const login = webLogin({ publicOrigin, current, fresh, openDesktop: async (worker, { arguments: args }) => {
    const result = await call(worker, { name: 'gscm_open_login', arguments: { __mateclaw_token__: args.__mateclaw_token__ } })
    return !result.isError && resultStatus(result) === 'LOGIN_WINDOW_OPEN'
  } })
  async function link(owner, worker, needsReauthentication, requestedTenant) {
    if (requestedTenant !== undefined && !fresh) return '这个登录入口暂不支持选择租户。'
    // A manual choice bypasses the saved default for this authorization.
    const tenant = requestedTenant === undefined && fresh
      ? (await readPreferences(preferencesDirectory, owner))?.defaultTenant : requestedTenant
    const { phase, url } = await login.requestLogin(owner, worker, needsReauthentication || tenant === null,
      tenant, requestedTenant !== undefined)
    if (phase === 'approval') return `请用刚才完成 GSCM 登录的同一浏览器打开此链接。\n\n[绑定当前 GSCM 账号](${url})`
    if (phase === 'committing') return '正在保存 GSCM 账号绑定。网页确认后，即可回聊天查单。'
    if (phase === 'verified') return 'GSCM 登录已确认，可以直接查单。'
    if (phase === 'opening' || phase === 'ready') {
      return '原登录会话仍有效。请回到原网页，按 GSCM 官网提示完成验证。' +
        `等网页提示下一步。原网页已关闭时，可在同一浏览器[恢复原窗口](${url})。`
    }
    if (tenant === null) return `请打开链接，从 GSCM 提供的公司中点选。网页确认后回聊天查单。\n\n[选择 GSCM 公司](${url})`
    const message = !worker ? '请在 GSCM 官方窗口登录和验证。网页提示绑定时，回原聊天发送「绑定当前 GSCM 账号」。'
      : fresh ? '请打开链接，在 GSCM 官方窗口登录和验证。网页显示登录已确认后，回聊天查单。'
        : '请打开链接，在个人 GSCM 官方窗口完成登录和二次验证。'
    return `${message} 链接 10 分钟内有效。\n\n[登录 GSCM](${url})`
  }
  const makeMcpServer = await createMcpServerFactory(null, { routeTool: async (owner, params) => {
    const worker = await findWorker(owner)
    if (!worker && (!selfEnrollment || !/^[0-9]{1,20}$/.test(owner))) {
      return answer('当前 MateClaw 账号没有绑定个人 GSCM 销售账号。', true)
    }
    if (params.name === 'gscm_open_login') {
      return answer(await link(owner, worker, false, params.arguments.chooseTenant ? null : params.arguments.tenant))
    }
    if (params.name === 'gscm_verify_login') {
      if (fresh) return answer('新登录链接会直接打开官方窗口，请在该网页完成登录。')
      const approved = await login.approve(owner, params.arguments.code, params)
      return approved ? answer('已确认，请回到网页完成 GSCM 官方登录。')
        : answer('确认码或登录窗口不可用。请核对网页上的号码，或重新获取登录链接。', true)
    }
    if (!['gscm_list_inquiries', 'gscm_open_inquiry'].includes(params.name)) return answer('未知工具。', true)
    if (!worker) return answer(await link(owner, worker))
    const prefs = await readPreferences(preferencesDirectory, owner)
    const args = params.arguments
    const listing = params.name === 'gscm_list_inquiries'
    const request = { ...params }
    if (prefs && listing) request.arguments = {
      __mateclaw_token__: args.__mateclaw_token__, ...listingPreferences(prefs, args.filters),
    }
    else if (prefs) request.arguments = { ...args, resetListingDates: true }
    const result = await call(worker, request)
    if (!await current(owner, worker)) return answer('销售绑定已更新，请重新查询。', true)
    if (['LOGIN_REQUIRED', 'IDENTITY_UNVERIFIED', 'ACCOUNT_MISMATCH'].includes(resultStatus(result))) {
      return answer(await link(owner, worker, true))
    }
    if (!prefs || resultStatus(result) !== 'OK') return result
    const body = JSON.parse(result.content[0].text)
    body.presentation = listing ? { columns: prefs.columns, limit: prefs.listLimit }
      : { limit: prefs.detailLimit, quantityDecimals: prefs.quantityDecimals }
    return { ...result, content: [{ type: 'text', text: JSON.stringify(body) }] }
  } })
  const mcp = await serveMcpHttp({ makeMcpServer, host: mcpHost, port: mcpPort, secret })
  const web = createServer((req, res) => {
    if (proxyFiles && req.url?.startsWith('/gscm-files/')) return proxyFiles(req, res)
    void login.handle(req, res).catch(() => {
      if (res.headersSent) res.destroy()
      else res.writeHead(500).end()
    })
  })
  web.on('upgrade', login.upgrade)
  web.listen(webPort, webHost)
  try { await once(web, 'listening') }
  catch (error) { login.close(); await mcp.close(); throw error }
  return { mcp: mcp.address, web: web.address(), async close() {
    login.close()
    const closing = new Promise(resolve => web.close(resolve))
    web.closeAllConnections()
    await Promise.all([mcp.close(), closing])
  } }
}
