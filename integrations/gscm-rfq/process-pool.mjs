import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmod, chown, lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { validPortalAccountId, validPortalLoginAccount } from './portal-identity.mjs'
import { validTenant } from './preferences.mjs'
import { listenBrowserControl, workerLogin } from './browser-authorization.mjs'

const execute = promisify(execFile)
const firstUid = 20000
const lastUid = 59999
const gatewayUid = 1000
const workerLimit = 100
const sha256 = value => createHash('sha256').update(value).digest('hex')
const alternateProfile = profile => sha256(`login-slot:${profile}`).slice(0, 32)
const enrolledProfile = owner => sha256(`self-enrollment:${owner}`).slice(0, 32)

export function bindingsFor(rows) {
  if (!Array.isArray(rows) || rows.length > workerLimit) throw new Error('销售绑定格式无效')
  const owners = new Map()
  const accounts = new Set()
  const pairs = new Set()
  const fingerprints = new Set()
  const salts = new Set()
  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.owner !== 'string' ||
        !/^[0-9]{1,20}$/.test(row.owner) || owners.has(row.owner)) throw new Error('销售账号重复或无效')
    const { owner, account, tenantId, id, proof } = row
    const binding = {}
    if (account !== undefined) {
      if (!validPortalLoginAccount(account) || tenantId !== undefined || id !== undefined || proof !== undefined) {
        throw new Error('GSCM 登录账号无效')
      }
      if (accounts.has(account)) throw new Error('GSCM 账号重复绑定')
      accounts.add(account)
      binding.GSCM_PERSONAL_ACCOUNT = account
    } else if (proof !== undefined) {
      if (tenantId !== undefined || id !== undefined || typeof proof !== 'string' ||
          !/^[a-f0-9]{32}:[a-f0-9]{24}$/.test(proof) || fingerprints.has(proof)) throw new Error('GSCM 账号指纹重复或无效')
      fingerprints.add(proof)
      salts.add(proof.split(':')[0])
      binding.GSCM_PERSONAL_IDENTITY_PROOF = proof
    } else {
      if (!validPortalAccountId(tenantId) || !validPortalAccountId(id)) throw new Error('GSCM 账号标识无效')
      const pair = JSON.stringify(['pair', tenantId, id])
      if (pairs.has(pair)) throw new Error('GSCM 账号重复绑定')
      pairs.add(pair)
      binding.GSCM_PERSONAL_TENANT_ID = tenantId
      binding.GSCM_PERSONAL_ACCOUNT_ID = id
    }
    owners.set(owner, { owner, binding, profile: sha256(JSON.stringify([owner, binding])).slice(0, 32) })
  }
  if (salts.size > 1) throw new Error('历史 GSCM 指纹必须使用同一验证盐')
  for (const salt of salts) {
    for (const pair of pairs) {
      if (fingerprints.has(`${salt}:${sha256(`gscm-id-check:${salt}:${pair}`).slice(0, 24)}`)) throw new Error('GSCM 账号重复绑定')
    }
  }
  return owners
}

async function directory(path, uid, mode) {
  await mkdir(path, { mode }).catch(error => { if (error.code !== 'EEXIST') throw error })
  const info = await lstat(path)
  if (!info.isDirectory()) throw new Error('Adapter 私有目录无效')
  if (info.uid !== uid || info.gid !== uid) await chown(path, uid, uid)
  if ((info.mode & 0o777) !== mode) await chmod(path, mode)
}

async function save(path, data, gid = 0) {
  const pending = `${path}.${randomBytes(8).toString('hex')}`
  await writeFile(pending, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 })
  if (gid) {
    await chown(pending, 0, gid)
    await chmod(pending, 0o640)
  }
  await rename(pending, path)
}

function runAs(uid, command, args, env) {
  const child = spawn('/usr/bin/setpriv', [
    '--reuid', String(uid), '--regid', String(uid), '--clear-groups', '--no-new-privs', '--', command, ...args,
  ], { env, stdio: ['ignore', 'inherit', 'inherit'] })
  child.once('error', () => { child.failed = true })
  return child
}

const alive = child => child.pid !== undefined && !child.failed && child.exitCode === null && child.signalCode === null

async function available(httpPort, child) {
  for (let attempt = 0; attempt < 50 && alive(child); attempt += 1) {
    try {
      const result = await fetch(`http://127.0.0.1:${httpPort}/mcp`, { signal: AbortSignal.timeout(400) })
      if (result.status === 401) return true
    } catch { /* The worker may still be starting its X display. */ }
    await delay(200)
  }
  return false
}

async function stopUid(uid) {
  async function signal(name) {
    try { await execute('/usr/bin/pkill', [`-${name}`, '-u', String(uid), '.']) }
    catch (error) { if (error.code !== 1) throw error }
  }
  await signal('TERM')
  await delay(800)
  await signal('KILL')
}

async function stopWorker({ child, uid }) {
  if (alive(child)) {
    const stopped = once(child, 'exit', { signal: AbortSignal.timeout(6000) }).catch(() => {})
    child.kill('SIGTERM')
    await stopped
  }
  await stopUid(uid)
}

export async function serveSingleContainer() {
  if (process.platform !== 'linux' || process.getuid() !== 0) throw new Error('单容器模式需要 Linux 容器的启动进程')
  const root = process.env.GSCM_PROFILE_DIR
  const bindingsFile = process.env.GSCM_BINDINGS_FILE
  if (!root || !isAbsolute(root) || !bindingsFile || !isAbsolute(bindingsFile)) throw new Error('缺少单容器目录配置')
  await directory(root, 0, 0o711)
  const profiles = join(root, 'profiles')
  await directory(profiles, 0, 0o711)
  const state = join(root, 'uid-registry.json')
  const selections = join(root, 'authorized-profiles.json')
  const enrolledFile = join(root, 'sales-bindings.json')
  const selfEnrollment = process.env.GSCM_SELF_ENROLLMENT === 'true'
  const runtime = '/run/gscm-single'
  await directory(runtime, 0, 0o755)
  const routing = join(runtime, 'workers.json')
  const socket = join(runtime, 'login-control.sock')
  const entries = JSON.parse(await readFile(state, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return '{}' }))
  const allocated = new Map(Object.entries(entries))
  const uids = [...allocated.values()]
  if (new Set(uids).size !== uids.length || uids.some(uid => !Number.isInteger(uid) || uid < firstUid || uid > lastUid) ||
      [...allocated.keys()].some(key => !/^[a-f0-9]{32}$/.test(key))) throw new Error('Adapter 私有用户注册表无效')
  let nextUid = Math.max(firstUid - 1, ...uids) + 1
  const workers = new Map()
  const candidates = new Map()
  const selected = new Map(Object.entries(JSON.parse(await readFile(selections, 'utf8')
    .catch(error => { if (error.code !== 'ENOENT') throw error; return '{}' }))))
  for (const [binding, slot] of selected) {
    if (!/^[a-f0-9]{32}$/.test(binding) || (slot !== binding && slot !== alternateProfile(binding))) {
      throw new Error('Adapter 授权浏览器注册表无效')
    }
  }
  const baseEnv = Object.fromEntries(['PATH', 'LANG', 'TZ', 'GSCM_AUDIENCE', 'GSCM_PUBLIC_KEY_FILE']
    .filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]))
  const publish = () => save(routing, [...workers.values()].filter(worker => worker.ready).map(worker => worker.route), gatewayUid)

  async function startWorker(config, slot, fresh = false, enrolling = false, tenant) {
    if (!allocated.has(slot)) {
      if (nextUid > lastUid) throw new Error('Adapter 私有用户编号已用尽')
      allocated.set(slot, nextUid++)
      await save(state, Object.fromEntries(allocated))
    }
    const uid = allocated.get(slot)
    const profile = join(profiles, slot)
    await directory(profile, 0, 0o711)
    const home = join(profile, 'home')
    const data = join(profile, 'data')
    const privateRun = join(profile, 'run')
    await Promise.all([directory(home, uid, 0o700), directory(data, uid, 0o700), directory(privateRun, uid, 0o700)])
    const secret = randomBytes(32).toString('hex')
    const child = runAs(uid, '/bin/sh', ['/opt/gscm-rfq/start-http-container.sh', 'cli.mjs', 'personal-mcp-http'], {
      ...baseEnv, ...config.binding, HOME: home, USER: `gscm-${uid}`, XDG_RUNTIME_DIR: privateRun,
      GSCM_PROFILE_DIR: data, GSCM_PERSONAL_OWNER: config.owner, GSCM_DESKTOP_ENABLED: 'true',
      GSCM_DISPLAY: `:${uid - firstUid + 100}`, GSCM_XAUTHORITY: join(privateRun, 'Xauthority'),
      GSCM_SCREEN_WIDTH: '1600', GSCM_SCREEN_HEIGHT: '900',
      GSCM_RECOVER_CHROME_LOCKS: process.env.GSCM_VOLUME_LOCK_HELD === 'true' ? 'true' : 'false',
      GSCM_FRESH_LOGIN: fresh ? 'true' : 'false',
      GSCM_ENROLL_PORTAL_ACCOUNT: enrolling ? 'true' : 'false',
      ...tenant === null && { GSCM_CHOOSE_LOGIN_TENANT: 'true' },
      ...tenant && { GSCM_LOGIN_TENANT_ID: tenant.id, ...tenant.name && { GSCM_LOGIN_TENANT_NAME: tenant.name } },
      GSCM_HTTP_HOST: '127.0.0.1', GSCM_HTTP_PORT: String(uid), GSCM_HTTP_SECRET: secret,
    })
    const route = { owner: config.owner, endpoint: `http://127.0.0.1:${uid}/mcp`, secret }
    return { uid, child, profile: config.profile, slot, route, ready: await available(uid, child) }
  }

  let lastText = await readFile(bindingsFile, 'utf8')
  let manual = JSON.parse(lastText)
  let enrolled = JSON.parse(await readFile(enrolledFile, 'utf8')
    .catch(error => { if (error.code !== 'ENOENT') throw error; return '[]' }))
  function combined(manualRows, enrolledRows) {
    if (!Array.isArray(manualRows) || !Array.isArray(enrolledRows)) throw new Error('销售绑定格式无效')
    const all = bindingsFor([...manualRows, ...enrolledRows])
    for (const { owner, account } of enrolledRows) {
      const config = all.get(owner)
      config.profile = enrolledProfile(owner)
      config.legacyEnrollment = account === undefined
    }
    return all
  }
  let wanted = combined(manual, enrolled)
  let queue = Promise.resolve()
  const serial = action => {
    const pending = queue.then(action)
    queue = pending.catch(() => {})
    return pending
  }
  const activeSlot = config => selected.get(config.profile) ?? config.profile

  async function discard(owner, candidate) {
    candidates.delete(owner)
    await stopWorker(candidate.worker)
  }

  const closeControl = await listenBrowserControl(socket, gatewayUid, (action, owner, id, tenant) => serial(async () => {
    const config = wanted.get(owner)
    const previous = candidates.get(owner)
    if (action === '/begin') {
      const enrolling = !config
      if (enrolling ? !selfEnrollment || wanted.size >= workerLimit : !workers.get(owner)?.ready) return { status: 'failed' }
      if (enrolling && [...wanted.values()].some(existing => !existing.binding.GSCM_PERSONAL_ACCOUNT)) {
        return { status: 'migration_required' }
      }
      if (previous?.id === id) return { status: 'ready', route: previous.worker.route }
      if (previous) await discard(owner, previous)
      if (enrolling && candidates.size >= 8) return { status: 'failed' }
      const target = config ?? { owner, profile: enrolledProfile(owner) }
      const slot = enrolling ? target.profile : activeSlot(config) === config.profile ? alternateProfile(config.profile) : config.profile
      const worker = await startWorker(target, slot, true, enrolling, tenant)
      if (!worker.ready) {
        await stopWorker(worker)
        return { status: 'failed' }
      }
      candidates.set(owner, { id, worker, enrolling, chooseTenant: tenant === null, expiresAt: Date.now() + 600_000 })
      return { status: 'ready', route: worker.route }
    }
    if (!previous || previous.id !== id) return { status: 'failed' }
    if (action === '/cancel' || Date.now() >= previous.expiresAt || !alive(previous.worker.child) ||
        (previous.enrolling ? config !== undefined : previous.worker.profile !== config?.profile)) {
      await discard(owner, previous)
      return { status: 'failed' }
    }
    const candidate = previous.worker
    if (action === '/choose-tenant') {
      if (!previous.chooseTenant) return { status: 'failed' }
      return workerLogin(candidate.route, 'PATCH', 5500, { tenantId: tenant })
    }
    if (action === '/commit') {
      if (!previous.enrolling || !previous.account) return { status: 'failed' }
      const updated = [...enrolled, { owner, ...previous.account }]
      let next
      try { next = combined(manual, updated) }
      catch {
        await discard(owner, previous)
        return { status: 'already_bound' }
      }
      try {
        const result = await workerLogin(candidate.route, 'PUT', 5500, previous.account)
        if (result.status !== 'verified') throw new Error('Portal account no longer matches')
        await save(enrolledFile, updated)
      } catch {
        await discard(owner, previous)
        return { status: 'failed' }
      }
      enrolled = updated
      wanted = next
      candidates.delete(owner)
      workers.set(owner, candidate)
      await publish()
      return { status: 'verified' }
    }
    const result = await workerLogin(candidate.route, 'GET', 5500).catch(() => ({ status: 'pending' }))
    if (result.status === 'legacy_tenant') return { status: 'legacy_tenant' }
    if (previous.chooseTenant && result.status === 'choose_tenant' && validTenant(result.tenant)) {
      return { status: 'choose_tenant', tenant: result.tenant }
    }
    if (previous.enrolling && result.status === 'approval' && validPortalLoginAccount(result.account?.account)) {
      previous.account = { account: result.account.account }
      return { status: 'approval' }
    }
    if (!previous.enrolling && result.status === 'verified') {
      if (config.legacyEnrollment && validPortalLoginAccount(result.account?.account)) {
        const account = { account: result.account.account }
        const updated = enrolled.map(row => row.owner === owner ? { owner, ...account } : row)
        let next
        try { next = combined(manual, updated) }
        catch {
          await discard(owner, previous)
          return { status: 'already_bound' }
        }
        try {
          const confirmed = await workerLogin(candidate.route, 'PUT', 5500, account)
          if (confirmed.status !== 'verified') {
            await discard(owner, previous)
            return { status: 'mismatch' }
          }
          await save(enrolledFile, updated)
        } catch {
          await discard(owner, previous)
          return { status: 'failed' }
        }
        enrolled = updated
        wanted = next
      }
      selected.set(config.profile, candidate.slot)
      await save(selections, Object.fromEntries(selected))
      const old = workers.get(owner)
      candidates.delete(owner)
      workers.set(owner, candidate)
      await publish()
      if (old) await stopWorker(old)
      return { status: 'verified' }
    }
    if (result.status === 'mismatch') {
      await discard(owner, previous)
      return { status: 'mismatch' }
    }
    return { status: 'pending' }
  }))
  await publish()
  const gateway = runAs(gatewayUid, process.execPath, ['cli.mjs', 'sales-gateway'], {
    ...baseEnv, HOME: '/home/node', GSCM_WORKERS_FILE: routing, GSCM_WORKERS_LIVE: 'true',
    GSCM_BROWSER_CONTROL: socket,
    GSCM_SELF_ENROLLMENT: selfEnrollment ? 'true' : 'false',
    GSCM_HTTP_HOST: process.env.GSCM_HTTP_HOST || '0.0.0.0',
    GSCM_HTTP_PORT: process.env.GSCM_HTTP_PORT || '8765', GSCM_WEB_HOST: process.env.GSCM_WEB_HOST || '0.0.0.0',
    GSCM_WEB_PORT: process.env.GSCM_WEB_PORT || '8766', GSCM_HTTP_SECRET: process.env.GSCM_HTTP_SECRET,
    GSCM_LOGIN_ORIGIN: process.env.GSCM_LOGIN_ORIGIN,
    ...process.env.GSCM_WORKFLOW_WEB_ORIGIN && { GSCM_WORKFLOW_WEB_ORIGIN: process.env.GSCM_WORKFLOW_WEB_ORIGIN },
    ...process.env.GSCM_PREFERENCES_DIR && { GSCM_PREFERENCES_DIR: process.env.GSCM_PREFERENCES_DIR },
  })
  let running = true
  const stop = () => { running = false }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)

  async function reconcile() {
    const text = await readFile(bindingsFile, 'utf8').catch(() => lastText)
    if (text !== lastText) {
      lastText = text
      try {
        const next = JSON.parse(text)
        wanted = combined(next, enrolled)
        manual = next
      }
      catch { console.error('GSCM 销售绑定无效，继续使用最近一次有效配置。') }
    }
    const stopping = []
    for (const [owner, candidate] of candidates) {
      const config = wanted.get(owner)
      if ((candidate.enrolling ? !config : config?.profile === candidate.worker.profile) && alive(candidate.worker.child) &&
          Date.now() < candidate.expiresAt) continue
      candidates.delete(owner)
      stopping.push(candidate.worker)
    }
    for (const [owner, worker] of workers) {
      if (wanted.get(owner)?.profile === worker.profile && worker.ready && alive(worker.child)) continue
      workers.delete(owner)
      stopping.push(worker)
    }
    if (stopping.length) {
      await publish()
      await Promise.all(stopping.map(stopWorker))
    }
    const starting = [...wanted.values()].filter(config => !workers.has(config.owner))
    if (starting.length) {
      for (const config of starting) workers.set(config.owner, await startWorker(config, activeSlot(config)))
      await publish()
    }
  }

  try {
    while (running && alive(gateway)) {
      await serial(reconcile)
      await delay(1500)
    }
    if (running) throw new Error('Adapter 网关已停止')
  } finally {
    closeControl()
    await queue
    await Promise.all([...workers.values(), ...[...candidates.values()].map(candidate => candidate.worker)].map(stopWorker))
    if (alive(gateway)) gateway.kill()
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
