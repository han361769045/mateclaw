import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assignedSeller, nonblank } from './access.mjs';
import { saveState } from './state-file.mjs';

function endpointFor(base) {
  const url = URL.parse(base);
  const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
    throw new Error('GSCM_WORKFLOW_BASE_URL 需要使用 HTTPS，或工作站回环地址的 HTTP。');
  }
  url.pathname = url.pathname.replace(/\/$/u, '') + '/api/v1/rfq/ingest';
  return url.href;
}

function roundOf(value) {
  return /^(?:第)?(\d+)(?:轮|輪)?$/u.exec(value || '')?.[1] || String(value || '');
}

function rowKey(row) {
  return JSON.stringify([row.inquiryNumber, roundOf(row.round)]);
}

async function checkpoint(path, endpoint) {
  let state;
  try { state = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('工作流检查点不可读，请核对工作站状态文件。');
  }
  if (state?.version !== 1 || state.endpoint !== endpoint ||
      !Array.isArray(state.seen) || !state.seen.every(key => typeof key === 'string') ||
      !Array.isArray(state.pending) || !state.pending.every(job => typeof job?.row?.inquiryNumber === 'string' && typeof job.row.customer === 'string')) {
    throw new Error('工作流检查点与当前服务不匹配，请核对工作站状态文件。');
  }
  return state;
}

function payloadFor(row, detail) {
  const head = detail?.inquiry;
  if (detail?.source !== 'portal-detail-api' || detail.status !== 'OK' ||
      head?.inquiryNumber !== row.inquiryNumber || head.customer !== row.customer ||
      (row.round && head.round && roundOf(head.round) !== roundOf(row.round)) || !detail.materials?.length) return null;
  return {
    inquiryNumber: head.inquiryNumber, customer:head.customer, title:head.title, currency:head.currency,
    taxIncluded:head.taxIncluded, taxRate:head.taxRate,
    publishedAt:head.publishedAt || row.publishedAt, deadline:head.deadline || row.deadline,
    round:roundOf(row.round),
    lines:detail.materials.map(({line, code, name, spec, quantity, unit, brand}) =>
      ({line, code, name, spec, quantity, unit, brand})),
  };
}

async function loadRoutes(url, key) {
  let reply;
  try {
    reply = await fetch(url, {redirect:'error', signal:AbortSignal.timeout(15_000),
      headers:{'X-RFQ-Adapter-Key':key}, cache:'no-store'});
  } catch { throw new Error('无法获取询价归属配置。'); }
  const result = reply.ok ? await reply.json().catch(() => null) : null;
  const rules = result?.data?.rules;
  if (result?.code !== 200 || !Number.isInteger(result.data?.version) || !Array.isArray(rules)) {
    throw new Error('读取询价归属失败，请检查服务版本与接入密钥。');
  }
  const customers = new Map();
  const inquiryNumbers = new Map();
  for (const rule of rules) {
    const target = rule?.kind === 'CUSTOMER' ? customers : rule?.kind === 'INQUIRY' ? inquiryNumbers : null;
    if (!target || !nonblank(rule.value) || !/^[1-9][0-9]*$/u.test(rule.salesUserId) ||
        typeof rule.salesUserId !== 'string' || target.has(rule.value)) {
      throw new Error('服务器询价归属格式异常。');
    }
    target.set(rule.value,rule.salesUserId);
  }
  return {customers,inquiryNumbers};
}

export async function sendInquiry(endpoint, key, body) {
  let reply;
  try {
    reply = await fetch(endpoint, {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(15_000),
      headers:{'Content-Type':'application/json', 'X-RFQ-Adapter-Key':key},
      body:JSON.stringify(body),
    });
  } catch { throw new Error('工作流摄入请求未获回执。'); }
  // A proxy login page or redirect does not acknowledge delivery.
  if (!reply.ok) throw new Error('工作流摄入返回 HTTP ' + reply.status + '。');
  const result = await reply.json().catch(() => null);
  if (result?.code !== 200 || typeof result?.data?.matched !== 'boolean') {
    throw new Error('工作流摄入回执格式或业务状态异常。');
  }
  return result.data;
}

export class WorkflowMonitor {
  #running;
  #active = false;
  #timer;
  constructor({portal, endpoint, statePath, loadAccess, intervalMs, deliver, log = message => console.error(message)}) {
    Object.assign(this, {portal, endpoint, statePath, loadAccess, intervalMs, deliver, log});
  }

  tick() {
    if (!this.#running) this.#running = this.#poll().finally(() => { this.#running = undefined; });
    return this.#running;
  }

  async #poll() {
    const access = await this.loadAccess();
    let state = await checkpoint(this.statePath, this.endpoint);
    const listing = await this.portal.listInquiries({fullScan:true});
    if (listing?.status === 'EXPIRED_FILTER') this.log('GSCM 列表的发布时间筛选已过期，请将工作站筛选范围调整为含今天。');
    const valid = listing?.status === 'OK' && listing.source === 'portal-api' && Array.isArray(listing.rows);
    if (!state) {
      if (!valid || listing.coverage !== 'all') return {status:'WAITING_FOR_BASELINE'};
      state = {version:1, endpoint:this.endpoint, seen:listing.rows.map(rowKey), pending:[]};
      await saveState(this.statePath, state);
      this.log('GSCM 新单监测已建立基线，共 ' + state.seen.length + ' 条。');
      return {status:'BASELINED', count:state.seen.length};
    }
    const known = new Set([...state.seen, ...state.pending.map(job => rowKey(job.row))]);
    const newRows = valid ? listing.rows.filter(row => !known.has(rowKey(row)) && assignedSeller(access, row)) : [];
    if (newRows.length) {
      state.pending.push(...newRows.map(row => ({row})));
      await saveState(this.statePath, state);
    }

    let delivered = 0;
    let errors = 0;
    // Keep pending rows until MateClaw acknowledges the idempotent ingest. A
    // cached, verified detail can be delivered during a later portal outage.
    for (const job of [...state.pending]) {
      if (!assignedSeller(await this.loadAccess(), job.row)) continue;
      if (!job.payload) {
        if (!valid) continue;
        const detail = await this.portal.workflowDetail(job.row);
        const payload = payloadFor(job.row, detail);
        if (!payload) { errors++; continue; }
        job.payload = payload;
        await saveState(this.statePath, state);
      }
      const salesUserId = assignedSeller(await this.loadAccess(), job.row);
      if (!salesUserId) continue;
      try { await this.deliver({...job.payload, salesUserId}); }
      catch (error) {
        // Continue with other RFQs. One rejected business record must not
        // starve the rest of the queue. Only a sanitized status is logged.
        this.log('GSCM 新单等待重试。' + error.message);
        errors++;
        continue;
      }
      state.seen.push(rowKey(job.row));
      state.pending.splice(state.pending.indexOf(job), 1);
      await saveState(this.statePath, state);
      delivered++;
    }
    return {status:valid && listing.coverage === 'all' ? 'SCANNED' : 'PARTIAL_OR_UNAVAILABLE',
      delivered, pending:state.pending.length, errors};
  }

  start({keepAlive = false} = {}) {
    if (this.#active) return;
    this.#active = true;
    const schedule = delay => {
      if (!this.#active) return;
      this.#timer = setTimeout(async () => {
        try {
          const summary = await this.tick();
          if (summary.status === 'WAITING_FOR_BASELINE') this.log('GSCM 正在等待登录并完成首次全量列表读取。');
          else if (summary.pending || summary.status === 'PARTIAL_OR_UNAVAILABLE') {
            this.log('GSCM 工作流巡检：' + summary.status + '，待处理 ' + summary.pending + ' 条。');
          }
        } catch (error) { this.log('GSCM 工作流巡检失败。' + error.message); }
        finally { schedule(this.intervalMs); }
      }, delay);
      if (!keepAlive) this.#timer.unref();
    };
    schedule(1000);
  }

  async stop() {
    this.#active = false;
    clearTimeout(this.#timer);
    await this.#running?.catch(() => {});
  }
}

export function configureWorkflow(portal, env = process.env) {
  const base = env.GSCM_WORKFLOW_BASE_URL?.trim();
  if (!base && !env.GSCM_WORKFLOW_INGEST_KEY) return null;
  const endpoint = endpointFor(base);
  const key = env.GSCM_WORKFLOW_INGEST_KEY?.trim() || '';
  if (Buffer.byteLength(key) < 32 || /[\r\n]/u.test(key)) throw new Error('GSCM_WORKFLOW_INGEST_KEY 至少需要 32 字节。');
  const routesEndpoint = new URL('adapter/routes', endpoint);
  const interval = Number(env.GSCM_WORKFLOW_POLL_SECONDS ?? 300);
  if (!Number.isInteger(interval) || interval < 30 || interval > 86400) {
    throw new Error('GSCM_WORKFLOW_POLL_SECONDS 需要为 30 至 86400 的整数。');
  }
  return new WorkflowMonitor({portal, endpoint, statePath:join(portal.profile, 'mateclaw-rfq-workflow.json'),
    loadAccess:() => loadRoutes(routesEndpoint,key), intervalMs:interval * 1000, deliver:body => sendInquiry(endpoint, key, body)});
}
