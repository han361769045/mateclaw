import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { validApiToken } from './api-list.mjs'
import { loginInfoPath, validPortalAccountId, verifyExpectedIdentity } from './portal-identity.mjs'

const issuerHosts = new Set(['sso.foxconn.com', 'scapi.foxconn.com', 'gscm.foxconn.com'])
const secureUrl = value => {
  const url = URL.parse(value ?? '')
  return url?.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash ? url : undefined
}

function credentials(payload, lastRefresh, now) {
  const wrapped = payload?.code !== undefined
  const tokens = wrapped ? payload.data : payload
  const access = tokens?.access_token
  const refresh = tokens?.refresh_token ?? lastRefresh
  const expires = tokens?.expires_in === undefined ? null : Number(tokens.expires_in)
  if ((wrapped && (payload.code !== 200 || payload.success === false)) || !validApiToken(access) || !validApiToken(refresh) ||
      (expires !== null && (!Number.isSafeInteger(expires) || expires < 1 || expires > 31_536_000))) {
    throw new Error('API 令牌响应格式无效。')
  }
  return { access, refresh, expiresAt: expires === null ? null : now + expires * 1000 }
}

export function createApiAuthorization({ owner, expectedIdentity, directory, key,
  tokenUrl, clientId, clientSecret, authorizationUrl, redirectUri, scope: claimScope, api, request = fetch, clock = Date.now }) {
  const matches = verifyExpectedIdentity(expectedIdentity)
  const endpoint = secureUrl(tokenUrl)
  const authorizeEndpoint = secureUrl(authorizationUrl)
  const callback = secureUrl(redirectUri)
  if (!/^[0-9]{1,20}$/.test(owner ?? '') || !isAbsolute(directory ?? '') || !Buffer.isBuffer(key) || key.length !== 32 ||
      !endpoint || !issuerHosts.has(endpoint.hostname) || endpoint.port || !validApiToken(clientId) ||
      (clientSecret !== undefined && !validApiToken(clientSecret)) ||
      ((authorizationUrl || redirectUri) && (!authorizeEndpoint || !issuerHosts.has(authorizeEndpoint.hostname) ||
        authorizeEndpoint.port || !callback || callback.pathname === '/' || callback.pathname === '/mcp')) ||
      (claimScope !== undefined && (typeof claimScope !== 'string' || !/^[\x20-\x7e]{1,500}$/.test(claimScope)))) {
    throw new Error('GSCM API 授权配置无效。')
  }
  const scope = JSON.stringify([owner, expectedIdentity])
  const file = join(directory, `${createHash('sha256').update(owner).digest('hex')}.json`)

  async function read() {
    const info = await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (!info) return undefined
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 100_000) throw new Error('API 授权文件权限或格式无效。')
    const { iv, tag, data } = JSON.parse(await readFile(file, 'utf8'))
    const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'))
    cipher.setAAD(Buffer.from(scope))
    cipher.setAuthTag(Buffer.from(tag, 'base64'))
    return JSON.parse(Buffer.concat([cipher.update(Buffer.from(data, 'base64')), cipher.final()]).toString('utf8'))
  }

  async function save(state) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const info = await lstat(directory)
    if (!info.isDirectory() || (info.mode & 0o077) !== 0) throw new Error('API 授权目录必须为私有目录。')
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from(scope))
    const data = Buffer.concat([cipher.update(JSON.stringify(state)), cipher.final()])
    const temp = `${file}.${randomBytes(8).toString('hex')}`
    try {
      await writeFile(temp, JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'),
        data: data.toString('base64') }), { mode: 0o600, flag: 'wx' })
      await rename(temp, file)
    } finally { await unlink(temp).catch(() => {}) }
  }

  async function identify(access) {
    const result = await api(access, loginInfoPath)
    if (result.status !== 'OK') return result.status
    const user = result.json?.data?.user
    if ((result.json?.success !== true && result.json?.code !== 200) || result.json?.success === false ||
        !validPortalAccountId(user?.tenantId) || !validPortalAccountId(user?.id)) return 'IDENTITY_UNVERIFIED'
    return matches(user) ? 'OK' : 'ACCOUNT_MISMATCH'
  }

  async function exchange(parameters) {
    const body = new URLSearchParams(parameters)
    const headers = { Accept: 'application/json' }
    if (clientSecret) {
      const formValue = value => new URLSearchParams({ value }).toString().slice(6)
      headers.Authorization = `Basic ${Buffer.from(`${formValue(clientId)}:${formValue(clientSecret)}`).toString('base64')}`
    } else body.set('client_id', clientId)
    let response, payload
    try {
      response = await request(endpoint, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(8000) })
      payload = await response.json()
    } catch { return { status: 'UNAVAILABLE' } }
    if (response.status === 400 && payload?.error === 'invalid_grant') return { status: 'LOGIN_REQUIRED' }
    if (!response.ok) return { status: 'UNAVAILABLE' }
    return { status: 'OK', payload }
  }

  async function refresh(state) {
    const result = await exchange({ grant_type: 'refresh_token', refresh_token: state.refresh })
    if (result.status !== 'OK') return result
    try {
      const updated = credentials(result.payload, state.refresh, clock())
      // Persist a rotated refresh token before a later network call can fail. All
      // requests still verify the account with the current token before reading RFQs.
      await save(updated)
      return { status: 'OK', state: updated }
    } catch { return { status: 'UNAVAILABLE' } }
  }

  let queue = Promise.resolve()
  const serial = run => {
    const next = queue.then(run)
    queue = next.catch(() => {})
    return next
  }

  const importTokens = payload => serial(async () => {
    const state = credentials(payload, undefined, clock())
    const status = await identify(state.access)
    if (status === 'OK') await save(state)
    return { status }
  })

  let pending
  function openLogin() {
    if (!authorizeEndpoint || !callback) return { status: 'LOGIN_REQUIRED' }
    if (!pending || pending.expiresAt <= clock()) {
      pending = { state: randomBytes(32).toString('base64url'), verifier: randomBytes(32).toString('base64url'),
        expiresAt: clock() + 600_000 }
    }
    const url = new URL(authorizeEndpoint)
    url.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: callback.href,
      state: pending.state, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(pending.verifier).digest('base64url') })
    if (claimScope) url.searchParams.set('scope', claimScope)
    return { status: 'LOGIN_WINDOW_OPEN', authorizationUrl: url.href }
  }

  async function completeLogin(parameters) {
    const attempt = pending
    if (!attempt || attempt.expiresAt <= clock() || parameters.getAll('state').length !== 1 ||
        parameters.get('state') !== attempt.state) return { status: 'LOGIN_REQUIRED' }
    pending = undefined
    const code = parameters.get('code')
    if (parameters.has('error') || parameters.getAll('code').length !== 1 || !validApiToken(code)) return { status: 'LOGIN_REQUIRED' }
    const result = await exchange({ grant_type: 'authorization_code', code, redirect_uri: callback.href, code_verifier: attempt.verifier })
    if (result.status !== 'OK') return result
    return importTokens(result.payload)
  }

  return {
    importTokens, openLogin,
    callback: callback && { path: callback.pathname, complete: completeLogin },
    withAccess: run => serial(async () => {
      try {
        const stored = await read()
        if (!stored) return { status: 'LOGIN_REQUIRED' }
        const use = async state => {
          const status = await identify(state.access)
          return status === 'OK' ? run(state.access) : { status }
        }
        if (stored.expiresAt === null || stored.expiresAt > clock()) {
          const result = await use(stored)
          if (result.status !== 'LOGIN_REQUIRED') return result
        }
        const result = await refresh(stored)
        return result.status === 'OK' ? await use(result.state) : { status: result.status }
      } catch { return { status: 'UNAVAILABLE' } }
    }),
  }
}
