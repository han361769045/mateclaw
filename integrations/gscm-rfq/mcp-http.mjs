import { createHash, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createMcpServerFactory } from './mcp.mjs'
import { validPortalAccountId, validPortalLoginAccount } from './portal-identity.mjs'

const digest = text => createHash('sha256').update(text).digest()

export async function servePersonalHttp(portal, {
  personalOwner,
  host = process.env.GSCM_HTTP_HOST || '127.0.0.1',
  port = Number(process.env.GSCM_HTTP_PORT || 8765),
  secret = process.env.GSCM_HTTP_SECRET,
  desktop,
  authorizeBrowser = false,
  directApi = false,
  loginCallback,
}) {
  if (!personalOwner?.trim()) throw new Error('缺少配置 GSCM_PERSONAL_OWNER')
  const makeMcpServer = await createMcpServerFactory(portal, { personalOwner, directApi })
  const privateLogin = authorizeBrowser ? async (method, account) => {
    if (method === 'POST') return { status: (await portal.openLogin()).status }
    if (method === 'PATCH') return portal.authorizationStatus(undefined, account.tenantId)
    return portal.authorizationStatus(account)
  } : undefined
  return serveMcpHttp({ makeMcpServer, host, port, secret, upgrade: desktop?.upgrade, privateLogin, loginCallback,
    onClose: async () => { await desktop?.close(); await portal.close() } })
}

export async function serveMcpHttp({ makeMcpServer, host, port, secret, onClose, upgrade, privateLogin, loginCallback }) {
  if (!/^[a-zA-Z0-9_-]{32,128}$/.test(secret ?? '')) throw new Error('缺少有效配置 GSCM_HTTP_SECRET')
  const expected = digest(`Bearer ${secret}`)
  const authorized = req => req.headers.origin === undefined &&
    timingSafeEqual(digest(req.headers.authorization ?? ''), expected)

  const server = createServer(async (req, res) => {
    if (loginCallback && req.url?.split('?')[0] === loginCallback.path) {
      if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET' }).end()
      let status = 'UNAVAILABLE'
      try {
        status = (await loginCallback.complete(new URL(req.url, 'http://adapter.invalid').searchParams)).status
      } catch { /* Callback errors must not disclose authorization material. */ }
      const message = status === 'OK' ? 'GSCM API 授权已确认，可以回到 MateClaw 查单。'
        : status === 'ACCOUNT_MISMATCH' ? 'GSCM 账号与销售绑定不一致，请使用绑定账号重新授权。'
          : 'GSCM API 授权未完成，请回 MateClaw 重新获取授权链接。'
      return res.writeHead(status === 'OK' ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).end(message)
    }
    const login = req.url === '/private-portal-login' && privateLogin
    if (req.url !== '/mcp' && !login) return res.writeHead(404).end()
    if (req.headers.origin !== undefined) return res.writeHead(403).end()
    if (!authorized(req)) {
      return res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end()
    }
    if (login) {
      if (!['GET', 'POST', 'PUT', 'PATCH'].includes(req.method)) return res.writeHead(405).end()
      try {
        let account
        if (req.method === 'PUT' || req.method === 'PATCH') {
          let body = ''
          for await (const chunk of req) {
            body += chunk
            if (body.length > 1024) return res.writeHead(400).end()
          }
          account = JSON.parse(body)
          const valid = req.method === 'PUT' ? validPortalLoginAccount(account?.account) : validPortalAccountId(account?.tenantId)
          if (!valid || Object.keys(account).length !== 1) return res.writeHead(400).end()
        }
        const result = await privateLogin(req.method, account)
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result))
      } catch { return res.writeHead(503).end() }
    }
    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end()

    const mcp = makeMcpServer()
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true })
    res.once('close', () => { void mcp.close().catch(() => {}) })
    try {
      await mcp.connect(transport)
      await transport.handleRequest(req, res)
    } catch {
      if (res.headersSent) res.destroy()
      else res.writeHead(500).end()
    }
  })
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/desktop' || !upgrade || !authorized(req)) return socket.destroy()
    upgrade(req, socket, head)
  })
  server.listen(port, host)
  await once(server, 'listening')
  let closing
  return {
    address: server.address(),
    close() {
      closing ??= Promise.resolve().then(onClose).finally(() => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      }))
      return closing
    },
  }
}
