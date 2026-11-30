import { setTimeout as delay } from 'node:timers/promises';

const portal = 'https://gscm.foxconn.com';
const api = 'https://scapi.foxconn.com';
const route = '/sale/inquiry/list';
const endpoint = '/mmcloud-rfq/bid/info/page';
const statusNames = new Map([
  [-1, '待报价'], [0, '作废'], [1, '草稿'], [2, '已报价'], [3, '发布退回'],
  [4, '已过期'], [5, '已中标'], [6, '部分中标'], [7, '未中标'],
]);

const notices = {
  LOGIN_REQUIRED: '门户要求验证，请在当前工作站窗口完成后再查。',
  NEED_NAVIGATION: '请打开客户询价下的厂商报价列表后再查。',
  BUSY: '请先完成当前窗口操作，再查询询价单。',
  LOADING: '本次门户查询未取得完整响应，请稍后再查。',
  PAGE_CHANGED: '询价响应、筛选条件或分页已变化，请重新查询。',
  UNAVAILABLE: '门户暂时未能返回询价数据，请稍后再查。',
  EXPIRED_FILTER: '门户列表的发布时间筛选已经结束，请恢复包含今天的监测范围。',
};

function failure(status) {
  return { status, message: notices[status], rows: [], currentPageOnly: true };
}

function onList(url, origin) {
  const location = URL.parse(url);
  return location?.origin === origin && /^\/origin\/?$/u.test(location.pathname)
    && location.hash.slice(1).split('?')[0] === route;
}

// Executes in the visible portal. Only the list's own search and pager initiate requests.
function listControl({ origin, route, previous, click }) {
  if (location.origin !== origin || !/^\/origin\/?$/u.test(location.pathname)
      || location.hash.slice(1).split('?')[0] !== route) return 'NEED_NAVIGATION';
  const shown = el => !el.closest('[hidden],[inert],[aria-hidden="true"]')
    && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  const text = el => (el.innerText || '').replace(/[\s\p{Co}]+/gu, '');
  const dialogs = [...document.querySelectorAll('dialog[open],[role="dialog"],[role="alertdialog"],.el-message-box,.el-dialog')].filter(shown);
  if (dialogs.some(el => /重新登[录入]|登录已过期|登入已過期/u.test(text(el)))
      || [...document.querySelectorAll('input[type="password"],input[autocomplete="one-time-code"]')].some(shown)) return 'LOGIN_REQUIRED';
  if (dialogs.length || document.activeElement?.matches('textarea,input:not([readonly]),[contenteditable="true"]')) return 'BUSY';
  if (!click) return 'READY';
  if ([...document.querySelectorAll('.el-loading-mask,[aria-busy="true"]')].some(shown)) return 'WAIT';
  let candidates;
  if (previous === 0) {
    candidates = [...document.querySelectorAll('button,[role="button"]')]
      .filter(el => shown(el) && ['搜索', '搜尋', '查詢', '查询'].includes(text(el)));
  } else {
    const pagers = [...document.querySelectorAll('.el-pagination')].filter(shown);
    if (pagers.length !== 1) return 'NO_CONTROL';
    const active = [...pagers[0].querySelectorAll('.el-pager .active,.el-pager .is-active,.el-pager [aria-current="page"]')].filter(shown);
    if (active.length !== 1 || text(active[0]) !== String(previous)) return 'WAIT';
    candidates = [...pagers[0].querySelectorAll('button.btn-next')].filter(shown);
  }
  if (candidates.length !== 1) return 'NO_CONTROL';
  const button = candidates[0];
  if (button.matches(':disabled,[aria-disabled="true"],.is-disabled,.disabled')) return 'WAIT';
  button.click();
  return 'CLICKED';
}

function requestPage(request, page, portalOrigin, apiOrigin) {
  if (request.method() !== 'GET' || !['xhr', 'fetch'].includes(request.resourceType())) return;
  const url = URL.parse(request.url());
  if (url?.origin !== apiOrigin || url.pathname !== endpoint || url.username || url.password || url.hash) return;
  if (request.frame() !== page.mainFrame() || !onList(page.url(), portalOrigin)) return;
  const params = url.searchParams;
  if ([...params.keys()].some(name => /token|password|credential|secret|authorization/iu.test(name))) return;
  if (params.getAll('current').length !== 1 || params.getAll('size').length !== 1) return;
  const current = Number(params.get('current'));
  const size = Number(params.get('size'));
  if (!Number.isSafeInteger(current) || current < 1 || !Number.isSafeInteger(size) || size < 1 || size > 500) return;
  params.delete('current');
  params.sort();
  return { current, size, filters: params.toString() };
}

function parsePage(json, requested) {
  if (json?.code === 401) return failure('LOGIN_REQUIRED');
  if (json?.success !== true || json.code !== 200) return failure('UNAVAILABLE');
  const data = json.data;
  if (!data || data.current !== requested.current || data.size !== requested.size
      || !Number.isSafeInteger(data.total) || data.total < 0 || data.pages !== Math.ceil(data.total / data.size)
      || data.current > Math.max(1, data.pages) || !Array.isArray(data.records)
      || data.records.length !== Math.min(data.size, data.total - (data.current - 1) * data.size)) return failure('PAGE_CHANGED');
  const rows = [];
  for (const record of data.records) {
    const clean = value => typeof value === 'string' && value.trim().length <= 240 ? value.trim() : '';
    const inquiryNumber = clean(record?.sourceBillNo);
    const customer = clean(record?.inquiryCompanyName);
    if (!inquiryNumber || !customer) return failure('PAGE_CHANGED');
    const row = { inquiryNumber, customer };
    if (statusNames.has(record.status)) row.status = statusNames.get(record.status);
    if (clean(record.inquiryPublishTime)) row.publishedAt = clean(record.inquiryPublishTime);
    if (clean(record.inquiryEndDate)) row.deadline = clean(record.inquiryEndDate);
    if (Number.isSafeInteger(record.round) && record.round > 0) row.round = `第${record.round}轮`;
    if (record.roundBidStatus === 0 || record.roundBidStatus === 1) row.roundStatus = record.roundBidStatus ? '已报价' : '未报价';
    rows.push(row);
  }
  return { status: 'OK', total: data.total, pages: data.pages, rows, ...requested };
}

// GSCM sends its Shanghai business timestamps as "YYYY-MM-DD HH:mm:ss".
// The portal's default end is the start of the following day. An open tab
// can keep yesterday's cutoff, silently returning only older inquiries.
export function publishingWindowEnded(filters, now = Date.now()) {
  const cutoff = new URLSearchParams(filters).get('publishEndTime');
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u.test(cutoff || '')) return false;
  return Date.parse(cutoff.replace(' ', 'T') + '+08:00') <= now;
}

// Pair each response with a new request issued by this tab after the chosen
// control is armed. An older in-flight response cannot satisfy a new query.
async function collectPage(page, portalOrigin, apiOrigin, previousPage, end) {
  const expected = (previousPage?.current ?? 0) + 1;
  let armed = false;
  let pending;
  let finish;
  let timer;
  let invalid = false;
  const responseReady = new Promise(resolve => { finish = resolve; });
  const onRequest = request => {
    if (!armed) return;
    let spec;
    try { spec = requestPage(request, page, portalOrigin, apiOrigin); } catch { return; }
    if (!spec) return;
    if (pending || spec.current !== expected || (previousPage && spec.filters !== previousPage.filters)) {
      invalid = true;
      finish(failure('PAGE_CHANGED'));
    } else {
      pending = { request, spec };
    }
  };
  const onResponse = async response => {
    if (response.request() !== pending?.request || invalid) return;
    try {
      if (response.status() === 401) return finish(failure('LOGIN_REQUIRED'));
      if (response.status() !== 200) return finish(failure('UNAVAILABLE'));
      finish(parsePage(await response.json(), pending.spec));
    } catch { finish(failure('PAGE_CHANGED')); }
  };
  const onFailed = request => { if (request === pending?.request) finish(failure('UNAVAILABLE')); };
  const onClose = () => finish(failure('UNAVAILABLE'));
  page.on('request', onRequest);
  page.on('response', onResponse);
  page.on('requestfailed', onFailed);
  page.on('close', onClose);
  try {
    timer = setTimeout(() => finish(failure('LOADING')), Math.max(0, end - Date.now()));
    const args = { origin: portalOrigin, route, previous: expected - 1 };
    while (Date.now() < end) {
      if (!onList(page.url(), portalOrigin)) return failure('NEED_NAVIGATION');
      armed = true;
      const state = await page.evaluate(listControl, { ...args, click: true });
      if (state === 'CLICKED') {
        const result = await responseReady;
        if (invalid) return failure('PAGE_CHANGED');
        if (result.status !== 'OK' && result.status !== 'LOADING') return result;
        const after = await page.evaluate(listControl, { ...args, click: false });
        return after === 'READY' ? result : failure(after);
      }
      armed = false;
      if (pending || invalid) return failure('PAGE_CHANGED');
      if (state !== 'WAIT' && state !== 'NO_CONTROL') return failure(state);
      if (state === 'NO_CONTROL' && previousPage) return failure('LOADING');
      await delay(120);
    }
    return failure('LOADING');
  } catch { return failure('UNAVAILABLE'); }
  finally {
    clearTimeout(timer);
    armed = false;
    page.off('request', onRequest);
    page.off('response', onResponse);
    page.off('requestfailed', onFailed);
    page.off('close', onClose);
  }
}

export async function readInquiryApiListing(page, portalOrigin = portal, apiOrigin = api,
  { fullScan = false, stopAtNumber } = {}) {
  // Interactive sales queries are bounded. The background scanner follows all
  // pages of a stable result, still applying the timeout to each individual page.
  const end = fullScan ? Infinity : Date.now() + 42_000;
  const rows = new Map();
  let previous;
  let coverage = 'partial';
  for (let index = 0; (fullScan || index < 5) && Date.now() < end; index++) {
    const result = await collectPage(page, portalOrigin, apiOrigin, previous, Math.min(end, Date.now() + 12_000));
    if (result.status !== 'OK') {
      if (previous && result.status === 'LOADING') break;
      return result;
    }
    if (fullScan && !stopAtNumber && publishingWindowEnded(result.filters)) return failure('EXPIRED_FILTER');
    if (previous && result.total !== previous.total) return failure('PAGE_CHANGED');
    for (const row of result.rows) {
      if (rows.has(row.inquiryNumber)) return failure('PAGE_CHANGED');
      rows.set(row.inquiryNumber, row);
    }
    previous = result;
    if (result.current >= result.pages) {
      if (rows.size !== result.total) return failure('PAGE_CHANGED');
      coverage = 'all';
      break;
    }
    if (stopAtNumber && rows.has(stopAtNumber)) break;
  }
  if (!previous || !onList(page.url(), portalOrigin)) return failure('NEED_NAVIGATION');
  try {
    const state = await page.evaluate(listControl, { origin: portalOrigin, route, click: false });
    if (state !== 'READY') return failure(state);
  } catch { return failure('UNAVAILABLE'); }
  return { status: 'OK', source: 'portal-api', coverage, currentPageOnly: previous.current === 1,
    total: previous.total, rows: [...rows.values()], message: coverage === 'all'
      ? `已读取询价接口的全部 ${rows.size} 条记录。` : `已读取询价接口的 ${rows.size} 条记录，共 ${previous.total} 条。` };
}
