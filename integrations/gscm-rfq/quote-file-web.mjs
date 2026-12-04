import { randomBytes, randomInt } from 'node:crypto'
import { WorkflowInputError } from './quote-cases.mjs'

const prefix = '/gscm-files/'
const lifetime = 5 * 60_000
const maxBytes = 3_000_000
const ticketPattern = /^[A-Za-z0-9_-]{43}$/
const token = () => randomBytes(32).toString('base64url')
const script = `
const base = '/gscm-files/';
const key = location.hash.slice(1);
const status = document.querySelector('#status');
const file = document.querySelector('#file');
const upload = document.querySelector('#upload');
const links = document.querySelector('#links');
const actions = {
  prices: [['下载统一录价 Excel', 'export']],
  official: [['下载带章 Excel', 'xlsx'], ['下载带章 PDF', 'pdf']],
};
async function refresh() {
  const response = await fetch(base + 'state', {cache:'no-store'});
  if (!response.ok) {
    status.textContent = '授权已失效，请回原聊天重新打开文件入口。';
    upload.hidden = links.hidden = true;
    return;
  }
  const result = await response.json();
  if (!result.approved) {
    status.textContent = '请回到原 MateClaw 聊天发送「确认 GSCM 文件 ' + result.code + '」。确认后回此页。';
    setTimeout(refresh, 1500);
    return;
  }
  status.textContent = '文件已授权。';
  for (const [label, action] of actions[result.kind]) {
    const link = document.createElement('a');
    link.href = base + action;
    link.textContent = label;
    links.append(link, document.createElement('br'));
  }
  links.hidden = false;
  upload.hidden = result.kind !== 'prices';
}
async function start() {
  if (key) {
    history.replaceState(null, '', base);
    const response = await fetch(base + 'redeem', {method:'POST', body:key});
    if (!response.ok) {
      status.textContent = '链接已使用或已过期，请回原聊天重新获取。';
      return;
    }
  }
  await refresh();
}
upload.onsubmit = async event => {
  event.preventDefault();
  const submit = upload.querySelector('button');
  submit.disabled = true;
  try {
    const selected = file.files[0];
    if (!selected || selected.size > 3000000) {
      status.textContent = '请选择不超过 3 MB 的统一 Excel。';
      return;
    }
    const response = await fetch(base + 'upload', {method:'POST', body:selected,
      headers:{'Content-Type':'application/octet-stream'}});
    status.textContent = await response.text();
    if (response.ok) file.value = '';
  } catch { status.textContent = '上传未完成，请回聊天查看当前版本。'; }
  finally { submit.disabled = false; }
};
start().catch(() => { status.textContent = '文件入口暂不可用。'; });
`
const page = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>GSCM 询价文件</title>
<script src="${prefix}app.js" defer></script></head><body><main>
<h1>GSCM 询价文件</h1><p id="status" role="status">正在核对文件授权。</p>
<div id="links" hidden></div>
<form id="upload" hidden><p><label>录价 Excel <input type="file" id="file" accept=".xlsx" required></label>
<button type="submit">上传</button></p></form></main></body></html>`
const contentTypes = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
}

async function body(req, limit) {
  const size = Number(req.headers['content-length'] ?? 0)
  if (!Number.isFinite(size) || size > limit) throw new WorkflowInputError('文件超过上传大小。')
  const chunks = []
  let length = 0
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    length += part.length
    if (length > limit) throw new WorkflowInputError('文件超过上传大小。')
    chunks.push(part)
  }
  return Buffer.concat(chunks)
}

export function quoteFileWeb({ origin, cases, files }) {
  const publicUrl = new URL(origin)
  if (publicUrl.protocol !== 'https:' || publicUrl.origin !== origin) throw new Error('文件入口需要独立的 HTTPS origin。')
  const links = new Map()
  const sessions = new Map()
  function purge() {
    const now = Date.now()
    for (const map of [links, sessions]) {
      for (const [key, value] of map) if (now >= value.expires) map.delete(key)
    }
  }
  const expired = res => res.writeHead(403).end('请从原 MateClaw 聊天重新打开文件入口。')

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    const action = req.url?.startsWith(prefix) ? req.url.slice(prefix.length) : null
    if (action === '' && req.method === 'GET') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page)
    if (action === 'app.js' && req.method === 'GET') return res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }).end(script)
    if (req.method === 'POST' && (req.headers.origin !== origin || req.headers['sec-fetch-site'] === 'cross-site')) return expired(res)
    purge()
    if (action === 'redeem' && req.method === 'POST') {
      const key = (await body(req, 43)).toString('utf8')
      const grant = links.get(key)
      if (!grant) return expired(res)
      if (sessions.size >= 500) return res.writeHead(503).end('文件入口繁忙。')
      links.delete(key)
      const id = token()
      grant.code = String(randomInt(10000000, 100000000))
      sessions.set(id, grant)
      return res.writeHead(204, { 'Set-Cookie':
        `__Secure-gscm-files=${id}; Secure; HttpOnly; SameSite=Strict; Path=${prefix}; Max-Age=300` }).end()
    }
    if (action === null || !['state', 'export', 'xlsx', 'pdf', 'upload'].includes(action)) return res.writeHead(404).end()
    const id = (req.headers.cookie ?? '').split(';').map(value => value.trim())
      .find(value => value.startsWith('__Secure-gscm-files='))?.slice('__Secure-gscm-files='.length)
    const grant = ticketPattern.test(id ?? '') && sessions.get(id)
    if (!grant) return expired(res)
    if (action === 'state' && req.method === 'GET') {
      const { kind, code, approved } = grant
      return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify(approved ? { kind, approved } : { code, approved: false }))
    }
    if (!grant.approved) return expired(res)
    if (action === 'upload' && req.method === 'POST' && grant.kind === 'prices') {
      if (req.headers['content-type'] !== 'application/octet-stream') return res.writeHead(415).end('请选择 Excel 文件。')
      const item = cases.get(grant.actor, grant.caseId)
      if (item.revision !== grant.revision) return res.writeHead(409).end('草稿已更新，请回聊天重新获取该版本的 Excel。')
      const uploaded = await body(req, maxBytes)
      const entries = await files.importPrices(grant.actor, item, uploaded).catch(() => {
        throw new WorkflowInputError('Excel 与当前账号、草稿版本或统一模板不符，请检查行号、数量及编辑列。')
      })
      const updated = cases.prices(grant.actor, grant.caseId, grant.revision, entries)
      return res.writeHead(200).end(`已导入 ${entries.length} 行。请回 MateClaw 查看草稿版本 ${updated.revision}。`)
    }
    if (req.method !== 'GET') return res.writeHead(405).end()
    let bytes, name, format
    if (action === 'export' && grant.kind === 'prices') {
      const item = cases.get(grant.actor, grant.caseId)
      if (item.revision !== grant.revision) return res.writeHead(409).end('草稿已更新，请回聊天重新获取文件入口。')
      bytes = await files.exportPrices(grant.actor, item)
      format = 'xlsx'
      name = item.source.inquiryNumber + '-v' + item.revision
    } else if (['xlsx', 'pdf'].includes(action) && grant.kind === 'official') {
      bytes = cases.download(grant.actor, grant.caseId, grant.quoteId, action)
      format = action
      name = grant.quoteId
    } else return expired(res)
    return res.writeHead(200, { 'Content-Type': contentTypes[format],
      'Content-Disposition': `attachment; filename="${name}.${format}"` }).end(bytes)
  }

  return {
    issue(data) {
      purge()
      if (links.size >= 500) throw new WorkflowInputError('文件入口繁忙。')
      const key = token()
      links.set(key, { ...data, expires: Date.now() + lifetime, approved: false })
      return origin + prefix + '#' + key
    },
    confirm(actor, code) {
      purge()
      const matching = [...sessions.values()].filter(item => item.actor.id === actor.id && item.code === code)
      if (matching.length !== 1) throw new WorkflowInputError('文件确认码无效或已过期。')
      matching[0].approved = true
    },
    handle(req, res) {
      return handle(req, res).catch(error => {
        if (res.headersSent) res.destroy()
        else res.writeHead(error instanceof WorkflowInputError ? 400 : 503)
          .end(error instanceof WorkflowInputError ? error.message : '暂时无法处理文件，请回聊天核对草稿状态。')
      })
    },
  }
}
