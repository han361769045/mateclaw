import { randomBytes, randomInt } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer, createWebSocketStream } from 'ws'
import { relay } from './desktop.mjs'
import { validPortalAccountId } from './portal-identity.mjs'

const path = '/gscm-login/'
const cookie = '__Secure-gscm-login'
const libraryRoot = fileURLToPath(new URL('../', import.meta.resolve('@novnc/novnc')))
const maxAge = 600
const token = () => randomBytes(32).toString('base64url')

const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>GSCM 登录</title>
<style>
*{box-sizing:border-box}
body{height:100vh;height:100dvh;display:grid;grid-template-rows:auto minmax(0,1fr);
  margin:0;color:#18232f;background:#f5f7fa;font:16px/1.55 system-ui,sans-serif}
header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:.5rem 1rem;
  padding:.75rem clamp(.75rem,2vw,1.5rem);border-bottom:1px solid #dbe2ea}
h1{font-size:1.25rem;margin:0}
p{margin:.25rem 0 0;max-width:72ch;color:#3d4c5b}
output{display:block;font:700 1.5rem/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums;letter-spacing:.1em}
button{min-height:44px;padding:.35rem .8rem;color:#18232f;background:#fff;border:1px solid #a8b5c2;
  border-radius:.35rem;font:inherit;cursor:pointer}
button:hover{background:#eaf1f8}
button:focus-visible{outline:2px solid #075bac;outline-offset:2px}
.actions{display:flex;flex-wrap:wrap;gap:.5rem}
#paste-help{flex-basis:100%}
#paste-input{display:block;width:min(24rem,100%);margin-top:.35rem;padding:.5rem .65rem;
  border:1px solid #a8b5c2;border-radius:.35rem;font:inherit}
#screen{min-width:0;min-height:0;overflow:hidden;background:#151b21}
[hidden]{display:none!important}
</style>
</head><body><header><div><h1>GSCM 官方登录</h1><p id="status" role="status">正在读取登录会话…</p>
<output id="code" aria-label="登录确认码" hidden></output></div>
<div class="actions"><button type="button" id="choose-tenant" hidden>使用当前公司</button>
<button type="button" id="paste" hidden>粘贴到输入框</button>
<button type="button" id="fullscreen" hidden>全屏</button></div>
<label id="paste-help" hidden>点击官网输入框后，在这里按 Ctrl+V 或 ⌘V。
<input id="paste-input" type="password" autocomplete="off" spellcheck="false"></label></header>
<main id="screen" aria-label="GSCM 登录窗口" hidden></main>
<script type="module" src="page.js"></script></body></html>`

const browserScript = `import RFB from './library/core/rfb.js';
import KeyTable from './library/core/input/keysym.js';
const status = document.querySelector('#status');
const screen = document.querySelector('#screen');
const code = document.querySelector('#code');
const fullscreen = document.querySelector('#fullscreen');
const paste = document.querySelector('#paste');
const pasteHelp = document.querySelector('#paste-help');
const pasteInput = document.querySelector('#paste-input');
const chooseTenant = document.querySelector('#choose-tenant');
const next = '请按 GSCM 官网提示完成登录和二次认证，然后留在本页等待确认。';
const phaseMessages = {
  verified: 'GSCM 登录已确认，可以关闭本页并回 MateClaw 查单。',
  approval: 'GSCM 登录成功。请回原 MateClaw 聊天发送「绑定当前 GSCM 账号」，并在同一浏览器打开助理返回的确认链接。',
  already_bound: '当前 GSCM 账号已绑定到另一位 MateClaw 用户。请联系管理员核对。',
  migration_required: '现有 GSCM 绑定需要先升级，升级完成后可新增绑定。',
  mismatch: 'GSCM 账号与当前销售绑定不一致，请重新获取链接并使用绑定账号登录。',
  failed: '授权窗口未能完成登录，请回 MateClaw 重新获取链接。',
  closed: '授权窗口已关闭，请回 MateClaw 重新获取链接。',
};
let phase;
let selectedTenantId;
function showAuthorizationState(state) {
  phase = state.phase;
  selectedTenantId = phase === 'ready' ? state.currentTenant?.id : undefined;
  chooseTenant.hidden = !selectedTenantId;
  if (phase === 'ready' && state.legacyTenant) {
    status.textContent = '这次登录的公司与旧绑定不同。请在 GSCM 窗口点「切换公司」，选择最初绑定的公司完成一次核对。';
  } else if (phase === 'ready' && state.chooseTenant) {
    const company = state.currentTenant?.name ? '当前公司为「' + state.currentTenant.name + '」。' : '';
    const prompt = company + '在 GSCM 窗口点「切换公司」并从列表选择，然后点「使用当前公司」。';
    if (status.textContent !== prompt) status.textContent = prompt;
  }
  if (phase === 'ready' && state.tenantName) status.textContent = next + ' 本次公司为「' + state.tenantName + '」。如门户要求选择公司，请选择这一项。';
  if (!phaseMessages[phase]) return false;
  status.textContent = phaseMessages[phase];
  if (phase === 'verified') window.close();
  // The original login tab stays available until first-time binding is saved.
  return phase !== 'approval';
}
chooseTenant.addEventListener('click', async () => {
  if (!selectedTenantId || chooseTenant.disabled) return;
  chooseTenant.disabled = true;
  try {
    const response = await fetch('choose-tenant', {method:'POST',headers:{'Content-Type':'text/plain'},body:selectedTenantId});
    if (!response.ok) throw new Error();
    chooseTenant.hidden = true;
    status.textContent = '正在核对所选公司的登录状态…';
  } catch {
    status.textContent = '公司尚未确认。等 GSCM 切换完成后，再点「使用当前公司」。';
  } finally { chooseTenant.disabled = false; }
});
async function waitForAuthorization() {
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, 1500));
    const response = await fetch('state');
    if (!response.ok) throw new Error();
    if (showAuthorizationState(await response.json())) return;
  }
}
if (screen.requestFullscreen && document.fullscreenEnabled) {
  fullscreen.addEventListener('click', () => {
    void screen.requestFullscreen().catch(() => {
      status.textContent = '无法进入全屏，可继续在当前窗口登录。';
    });
  });
}
async function login() {
  const ticket = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  if (ticket) {
    const redeemed = await fetch('redeem', {method:'POST', headers:{'Content-Type':'text/plain'}, body:ticket});
    if (redeemed.status === 403) {
      status.textContent = '请在刚才完成 GSCM 登录的同一个浏览器里打开绑定链接。';
      return;
    }
    if (!redeemed.ok) throw new Error();
  }
  let direct = false;
  for (;;) {
    const response = await fetch('state');
    if (!response.ok) throw new Error();
    const state = await response.json();
    if (state.phase === 'ready') { status.textContent = next; showAuthorizationState(state); direct = true; break; }
    if (showAuthorizationState(state)) return;
    if (phase === 'approval') return waitForAuthorization();
    if (state.phase === 'opening') {
      status.textContent = '正在打开独立的 GSCM 官方登录窗口…';
      await new Promise(resolve => setTimeout(resolve, 1200));
      continue;
    }
    if (state.approved) break;
    status.textContent = '在原来的 MateClaw 聊天发送「确认 GSCM 登录」和下方八位码，再回到本页。';
    code.textContent = state.code;
    code.hidden = false;
    await new Promise(resolve => setTimeout(resolve, 1600));
  }
  code.textContent = '';
  code.hidden = true;
  if (!direct) status.textContent = '请在官方窗口完成登录和二次认证，进入「厂商报价」后回聊天查单。';
  screen.hidden = false;
  const stream = new URL('desktop', location.href);
  stream.protocol = 'wss:';
  const desktop = new RFB(screen, stream.href);
  desktop.clipViewport = false;
  desktop.scaleViewport = true;
  let connected = false;
  function sendPaste(text) {
    if (!connected) return;
    if (!text || text.length > 512 || /[\\u0000-\\u001f\\u007f-\\u009f]/.test(text)) {
      status.textContent = '请先复制一项单行内容，再粘贴到官网输入框。';
      return;
    }
    if (/[^\\x20-\\x7e]/.test(text)) {
      status.textContent = '这项内容含有远程键盘无法准确粘贴的字符，请在官网输入框手动输入。';
      return;
    }
    pasteHelp.hidden = true;
    desktop.focus({ preventScroll: true });
    for (const key of [KeyTable.XK_Control_L, KeyTable.XK_Control_R, KeyTable.XK_Meta_L,
      KeyTable.XK_Meta_R, KeyTable.XK_Super_L, KeyTable.XK_Super_R]) desktop.sendKey(key, null, false);
    for (const character of text) desktop.sendKey(character.codePointAt(0), null);
    status.textContent = '已将粘贴操作发送到官网窗口。';
  }
  async function requestPaste() {
    if (!connected) return;
    try {
      sendPaste(await navigator.clipboard.readText());
    } catch {
      if (!connected) return;
      if (document.fullscreenElement === screen) await document.exitFullscreen().catch(() => {});
      if (!connected) return;
      pasteHelp.hidden = false;
      pasteInput.focus();
    }
  }
  paste.addEventListener('click', () => { void requestPaste(); });
  pasteInput.addEventListener('beforeinput', event => event.preventDefault());
  pasteInput.addEventListener('paste', event => {
    event.preventDefault();
    sendPaste(event.clipboardData?.getData('text/plain') || '');
  });
  screen.addEventListener('keydown', event => {
    if (!connected || !(event.ctrlKey || event.metaKey) || event.altKey || event.code !== 'KeyV') return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) void requestPaste();
  }, true);
  desktop.addEventListener('connect', () => {
    connected = true;
    paste.hidden = false;
    fullscreen.hidden = !(screen.requestFullscreen && document.fullscreenEnabled);
  });
  desktop.addEventListener('disconnect', () => {
    connected = false;
    paste.hidden = true;
    pasteHelp.hidden = true;
    if (document.fullscreenElement === screen) void document.exitFullscreen().catch(() => {});
    fullscreen.hidden = true;
    screen.hidden = true;
    if (!phaseMessages[phase]) {
      status.textContent = direct ? '远程画面已断开。如果仍在登录，请刷新本页恢复窗口。'
        : '登录窗口已关闭。你可以回到 MateClaw 查单，或重新获取登录链接。';
    }
  });
  if (direct) await waitForAuthorization();
}
login().catch(() => { status.textContent = '链接已失效，请在 MateClaw 重新获取。'; });`;

export function webLogin({ publicOrigin, openDesktop, fresh, current = async () => true }) {
  const origin = new URL(publicOrigin)
  if (origin.protocol !== 'https:' || origin.origin !== publicOrigin) throw new Error('GSCM_LOGIN_ORIGIN 需要 HTTPS 站点源')
  const issued = new Map()
  const approvals = new Map()
  const browser = new Map()
  const owners = new Map()
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })

  const closeView = session => {
    session.socket?.terminate()
    session.upstream?.terminate()
  }
  const endCandidate = session => {
    if (fresh && ['opening', 'ready', 'approval'].includes(session.phase)) {
      session.phase = 'closed'
      void fresh.cancel(session.owner, session.ticket).catch(() => {})
    }
    closeView(session)
  }
  function revoke(session) {
    clearTimeout(session.timer)
    issued.delete(session.ticket)
    approvals.delete(session.approval)
    browser.delete(session.cookie)
    if (owners.get(session.owner) === session) owners.delete(session.owner)
    endCandidate(session)
  }

  function confirmation(owner) {
    const session = owners.get(owner)
    if (session?.phase !== 'approval') return undefined
    if (!session.approval) {
      session.approval = token()
      approvals.set(session.approval, session)
    }
    return `${publicOrigin}${path}#${session.approval}`
  }

  const address = key => `${publicOrigin}${path}${key ? '#' + key : ''}`

  function issue(owner, worker, tenant) {
    const old = owners.get(owner)
    if (old) revoke(old)
    const session = { owner, worker, tenant, ticket: token() }
    session.timer = setTimeout(() => revoke(session), maxAge * 1000).unref()
    issued.set(session.ticket, session)
    owners.set(owner, session)
    return address(session.ticket)
  }

  async function requestLogin(owner, worker, needsReauthentication = false, tenant, replaceTenant = false) {
    const session = owners.get(owner)
    const changedTenant = (tenant === null) !== (session?.tenant === null) || tenant?.id !== session?.tenant?.id
    if (!fresh || !session || ((replaceTenant || (!session.phase && session.tenant !== null)) && changedTenant)) {
      return { phase: 'new', url: issue(owner, worker, tenant) }
    }
    if (!session.phase) return { phase: 'new', url: address(session.ticket) }
    const { phase } = await freshState(session)
    if (owners.get(owner) !== session) return requestLogin(owner, worker, needsReauthentication, tenant, replaceTenant)
    if (phase === 'approval' && session.committing) return { phase: 'committing' }
    if (phase === 'approval') return { phase, url: confirmation(owner) }
    if (phase === 'verified' && !needsReauthentication) return { phase }
    if (phase === 'opening' || phase === 'ready') return { phase, url: address() }
    return { phase: 'new', url: issue(owner, worker, tenant) }
  }

  function sessionFor(req) {
    const candidates = (req.headers.cookie ?? '').split(';').map(item => item.trim())
      .filter(item => item.startsWith(`${cookie}=`))
    return candidates.length === 1 ? browser.get(candidates[0].slice(cookie.length + 1)) : undefined
  }

  async function approve(owner, code, params) {
    if (fresh) return false
    const session = owners.get(owner)
    if (!session || !session.code || session.approving || session.approved) return false
    if (session.code !== code) {
      session.attempts += 1
      if (session.attempts >= 5) revoke(session)
      return false
    }
    session.approving = true
    try {
      if (!await current(owner, session.worker) || !await openDesktop(session.worker, params) ||
          owners.get(owner) !== session || !await current(owner, session.worker)) return false
      session.approved = true
      return true
    } finally { session.approving = false }
  }

  async function prepare(session) {
    try {
      if (!await current(session.owner, session.worker)) throw new Error('The sales binding changed')
      const candidate = await fresh.start(session.owner, session.ticket, session.tenant)
      if (owners.get(session.owner) !== session || session.phase !== 'opening') {
        void fresh.cancel(session.owner, session.ticket).catch(() => {})
        return
      }
      if (candidate.status === 'migration_required') {
        session.phase = candidate.status
        return
      }
      session.candidate = candidate
      session.phase = 'ready'
    } catch {
      if (session.phase === 'opening') session.phase = 'failed'
      void fresh.cancel(session.owner, session.ticket).catch(() => {})
    }
  }

  async function freshState(session) {
    if (session.phase === 'ready' && session.viewed) {
      session.checking ??= fresh.status(session.owner, session.ticket).then(({ status: phase, tenant }) => {
        session.legacyTenant = phase === 'legacy_tenant'
        session.currentTenant = session.tenant === null && phase === 'choose_tenant' ? tenant : undefined
        if (session.phase === 'ready' && ['verified', 'mismatch', 'failed', 'approval', 'already_bound'].includes(phase)) {
          session.phase = phase
          closeView(session)
        }
      }).catch(() => { session.currentTenant = undefined }).finally(() => { session.checking = undefined })
      await session.checking
    }
    return { phase: session.phase, ...session.phase === 'ready' && session.tenant?.name && { tenantName: session.tenant.name },
      ...session.phase === 'ready' && session.legacyTenant && { legacyTenant: true },
      ...session.phase === 'ready' && session.tenant === null && { chooseTenant: true, currentTenant: session.currentTenant } }
  }

  function security(res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self' " +
      publicOrigin.replace(/^https:/, 'wss:') + "; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
  }

  async function handle(req, res) {
    security(res)
    if (req.method === 'GET') {
      if (req.url === path) return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html)
      if (req.url === `${path}page.js`) return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(browserScript)
      if (req.url === `${path}state`) {
        const session = sessionFor(req)
        if (!session) return res.writeHead(401).end()
        if (fresh) {
          const state = await freshState(session)
          return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(state))
        }
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(
          session.approved ? { approved: true } : { approved: false, code: session.code },
        ))
      }
      const file = /^\/gscm-login\/library\/((?:core|vendor)(?:\/[a-zA-Z0-9_.-]+)+\.js)$/.exec(req.url)
      if (file && !file[1].split('/').some(part => part === '..' || part === '.')) {
        const name = join(libraryRoot, file[1])
        const info = await stat(name).catch(() => null)
        if (info?.isFile()) {
          res.writeHead(200, { 'Content-Type': 'text/javascript', 'Content-Length': info.size })
          const stream = createReadStream(name)
          stream.on('error', () => res.destroy())
          return stream.pipe(res)
        }
      }
    }
    if (req.method === 'POST' && req.url === `${path}choose-tenant`) {
      if (req.headers.origin !== publicOrigin) return res.writeHead(403).end()
      const session = sessionFor(req)
      if (!fresh || session?.tenant !== null || session.phase !== 'ready' || !session.viewed) return res.writeHead(409).end()
      let tenantId = ''
      for await (const chunk of req) {
        tenantId += chunk
        if (tenantId.length > 64) return res.writeHead(400).end()
      }
      if (!validPortalAccountId(tenantId) || tenantId !== session.currentTenant?.id) return res.writeHead(409).end()
      const selection = await fresh.choose(session.owner, session.ticket, tenantId)
      if (selection.status !== 'tenant_selected') return res.writeHead(409).end()
      session.currentTenant = undefined
      return res.writeHead(204).end()
    }
    if (req.method === 'POST' && req.url === `${path}redeem`) {
      if (req.headers.origin !== publicOrigin) return res.writeHead(403).end()
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 43) return res.writeHead(400).end()
      }
      const approval = approvals.get(body)
      if (approval) {
        if (sessionFor(req) !== approval) return res.writeHead(403).end()
        if (approval.phase !== 'approval' || approval.committing) return res.writeHead(410).end()
        approval.committing = true
        approvals.delete(body)
        try {
          const phase = await fresh.commit(approval.owner, approval.ticket)
          approval.phase = ['verified', 'already_bound'].includes(phase) ? phase : 'failed'
        } catch {
          approval.phase = 'failed'
          void fresh.cancel(approval.owner, approval.ticket).catch(() => {})
        }
        return res.writeHead(204).end()
      }
      const session = issued.get(body)
      if (!session) return res.writeHead(410).end()
      issued.delete(session.ticket)
      session.cookie = token()
      if (fresh) {
        session.phase = 'opening'
        void prepare(session)
      } else {
        session.code = String(randomInt(10000000, 100000000))
        session.attempts = 0
      }
      browser.set(session.cookie, session)
      return res.writeHead(204, { 'Set-Cookie': `${cookie}=${session.cookie}; Path=${path}; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}` }).end()
    }
    return res.writeHead(404).end()
  }

  async function upgrade(req, socket, head) {
    if (req.url !== `${path}desktop` || req.headers.origin !== publicOrigin) return socket.destroy()
    const session = sessionFor(req)
    if (!session || !await current(session.owner, session.worker) || (fresh ? session.phase !== 'ready' : !session.approved) ||
        owners.get(session.owner) !== session || session.socket) return socket.destroy()
    const worker = fresh ? session.candidate : session.worker
    sockets.handleUpgrade(req, socket, head, client => {
      session.socket = client
      const upstream = new WebSocket(worker.desktop, {
        headers: { Authorization: `Bearer ${worker.secret}` }, handshakeTimeout: 8000, maxPayload: 1024 * 1024,
      })
      session.upstream = upstream
      const disconnect = () => {
        if (!fresh) return revoke(session)
        if (session.socket !== client) return
        session.socket = undefined
        session.upstream = undefined
        client.terminate()
        upstream.terminate()
      }
      client.once('error', disconnect)
      client.once('close', disconnect)
      upstream.once('error', disconnect)
      upstream.once('close', disconnect)
      upstream.once('open', () => {
        if (client.readyState !== WebSocket.OPEN) return disconnect()
        session.viewed = true
        relay(createWebSocketStream(client), createWebSocketStream(upstream), disconnect)
      })
    })
  }

  return { issue, requestLogin, confirmation, approve, handle, upgrade(req, socket, head) {
    void upgrade(req, socket, head).catch(() => socket.destroy())
  }, close() { for (const session of owners.values()) revoke(session); sockets.close() } }
}
