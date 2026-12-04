import { once } from 'node:events'
import { chmod, chown, unlink } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { validTenant } from './preferences.mjs'
import { validPortalAccountId } from './portal-identity.mjs'

export async function listenBrowserControl(socketPath, group, dispatch) {
  await unlink(socketPath).catch(error => { if (error.code !== 'ENOENT') throw error })
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !['/begin', '/status', '/choose-tenant', '/commit', '/cancel'].includes(req.url)) return res.writeHead(404).end()
    try {
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 1024) return res.writeHead(400).end()
      }
      const { owner, id, tenant } = JSON.parse(body)
      const validTarget = req.url === '/begin' ? tenant == null || validTenant(tenant)
        : req.url === '/choose-tenant' ? validPortalAccountId(tenant) : tenant === undefined
      if (typeof owner !== 'string' || !/^[0-9]{1,20}$/.test(owner) ||
          typeof id !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(id) || !validTarget) return res.writeHead(400).end()
      const result = await dispatch(req.url, owner, id, tenant)
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result))
    } catch {
      return res.writeHead(503).end()
    }
  })
  server.listen(socketPath)
  await once(server, 'listening')
  await chown(socketPath, 0, group)
  await chmod(socketPath, 0o660)
  return () => {
    server.close()
    server.closeAllConnections()
  }
}

export function browserControl(socketPath, path, owner, id, tenant) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ owner, id, tenant })
    const client = request({ socketPath, path, method: 'POST', signal: AbortSignal.timeout(20_000),
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, async res => {
      try {
        if (res.statusCode !== 200) throw new Error('Browser authorization unavailable')
        let body = ''
        for await (const chunk of res) body += chunk
        resolve(JSON.parse(body))
      } catch (error) { reject(error) }
    })
    client.on('error', reject)
    client.end(payload)
  })
}

export async function workerLogin(route, method, timeout, account) {
  const endpoint = new URL('/private-portal-login', route.endpoint)
  const response = await fetch(endpoint, { method, headers: { Authorization: `Bearer ${route.secret}` },
    body: account && JSON.stringify(account), signal: AbortSignal.timeout(timeout) })
  if (!response.ok) throw new Error('Browser worker is not available')
  return response.json()
}
