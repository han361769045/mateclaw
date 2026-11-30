import { setTimeout as delay } from 'node:timers/promises';

const portalOrigin = 'https://gscm.foxconn.com';
const listRoute = '/sale/inquiry/list';
const headers = {
  询价单号: 'inquiryNumber', 詢價單號: 'inquiryNumber',
  客户: 'customer', 客戶: 'customer',
  报价状态: 'status', 報價狀態: 'status',
  发布时间: 'publishedAt', 發布時間: 'publishedAt',
  截止时间: 'deadline', 截止時間: 'deadline',
  当前询价轮次: 'round', 當前詢價輪次: 'round',
  当前轮次报价: 'roundStatus', 當前輪次報價: 'roundStatus',
};

const messages = {
  OK: '仅返回当前页显示的询价记录。',
  NEED_NAVIGATION: '请在门户中打开“客户询价”列表，再次运行查询。',
  LOADING: '列表仍在加载。请等待列表显示后重试。',
  PAGE_CHANGED: '未能确认列表表头、行或空表提示。请核对当前页面。',
  LOGIN_REQUIRED: '请在专用浏览器中完成门户验证，再次运行查询。',
};

// Runs inside one frame. Only the named table columns may leave the browser.
function inspectList({ origin, headers, route, turn }) {
  if (location.origin !== origin) return { state: 'OTHER_ORIGIN' };
  const path = (location.hash.replace(/^#\!?/, '') || location.pathname).split('?')[0];
  if (path.startsWith('/sale/inquiry/') && path !== route) return { state: 'NO_TABLE' };
  const visible = (el) => el && el.getClientRects().length > 0
    && getComputedStyle(el).visibility !== 'hidden' && el.getAttribute('aria-hidden') !== 'true';
  const clean = (el) => (el?.innerText || '').replace(/\s+/gu, ' ').trim();
  // A timed-out SPA may keep yesterday's rows visible beneath a sign-in dialog.
  const expired = [...document.querySelectorAll('[role="dialog"], .el-message-box')].some((box) =>
    visible(box) && /登录已过期|重新登录|重新登入|登入已過期/u.test(clean(box)));
  if (expired) return { state: 'AUTH' };
  const roots = [...document.querySelectorAll('.el-table, table, [role="grid"], [role="table"]')]
    .filter((el) => visible(el) && !el.parentElement?.closest('.el-table, table, [role="grid"], [role="table"]'));
  const tables = [];
  for (const root of roots) {
    // Element UI renders the header and body in separate tables; ignore its fixed-column clones.
    const head = root.querySelector('.el-table__header-wrapper') || root;
    const body = root.querySelector('.el-table__body-wrapper') || root;
    const labels = [...head.querySelectorAll('thead tr:last-child th, [role="columnheader"]')];
    const keys = labels.map((el) => {
      const name = clean(el).replace(/\s/gu, '');
      return visible(el) && Object.hasOwn(headers, name) ? headers[name] : null;
    });
    if (!keys.includes('inquiryNumber') || !keys.some((key) => ['status', 'publishedAt', 'deadline', 'round', 'roundStatus'].includes(key))) continue;
    if (new Set(keys.filter(Boolean)).size !== keys.filter(Boolean).length) return { state: 'INVALID' };
    // Element UI may add a trailing header-only spacer for its vertical scrollbar.
    const last = labels.at(-1);
    const headerGutter = root.matches('.el-table') && last.matches('th.gutter:last-child')
      && !!last.closest('.el-table__header-wrapper, table.el-table__header') && !last.textContent.trim();
    tables.push({ root, body, keys, headerGutter });
  }
  if (tables.length > 1) return { state: 'INVALID' };
  if (!tables.length) {
    const login = [...document.querySelectorAll('form')].some((form) =>
      visible(form) && !!form.querySelector('input[type="password"], input[autocomplete="one-time-code"]')
      && [...form.querySelectorAll('button, [role="button"]')].some((el) =>
        visible(el) && /^(?:登录|登入|登錄|重新登录|重新登入|Sign in|Log in)$/iu.test(clean(el))));
    if (login) return { state: 'AUTH' };
    if (!path.endsWith(route)) return { state: 'NO_TABLE' };
    const spinner = [...document.querySelectorAll('.el-loading-mask, [aria-busy="true"]')].some(visible);
    return { state: spinner ? 'BUSY' : 'INVALID' };
  }
  const { root, body, keys, headerGutter } = tables[0];
  if (root.closest('[aria-busy="true"]') || [...root.querySelectorAll('.el-loading-mask, [aria-busy="true"]')].some(visible)) return { state: 'BUSY' };
  if (root.parentElement && [...root.parentElement.children].some((el) => el.matches('.el-loading-mask') && visible(el))) return { state: 'BUSY' };
  const isEmpty = (s) => ['暂无数据', '暫無資料', '暫無數據', '暂无记录', '暫無記錄', 'No data', 'No Data'].includes(s);
  const explicitEmpty = [...root.querySelectorAll('.el-table__empty-text, td[colspan], [role="status"]')]
    .some((el) => visible(el) && isEmpty(clean(el)));
  const rows = [];
  const items = [...body.querySelectorAll('tbody > tr, [role="row"]')].filter(visible);
  for (const tr of items) {
    const cells = [...tr.children].filter((el) => el.matches('td, [role="cell"], [role="gridcell"]'));
    if (!cells.length || (explicitEmpty && cells.length === 1 && isEmpty(clean(cells[0])))) continue;
    const aligned = cells.length === keys.length || (headerGutter && cells.length === keys.length - 1);
    if (!aligned || cells.some((el) => el.colSpan > 1 || el.rowSpan > 1)) return { state: 'INVALID' };
    const row = {};
    for (const [i, key] of keys.entries()) {
      if (!key || !visible(cells[i])) continue;
      const field = clean(cells[i]);
      if (field.length > 240) return { state: 'INVALID' };
      if (field) row[key] = field;
    }
    if (!row.inquiryNumber) return { state: 'INVALID' };
    rows.push(row);
  }
  if (rows.length && explicitEmpty) return { state: 'BUSY' };
  if (!rows.length && !explicitEmpty) return { state: 'UNREADY' };
  if (rows.length > 500) return { state: 'INVALID' };
  // Bind a pager to its table's local wrapper, not to another widget on the page.
  let pager;
  for (let scope = root.parentElement, depth = 0; scope && scope !== document.body && depth < 4; scope = scope.parentElement, depth++) {
    if (roots.filter((el) => scope.contains(el)).length !== 1) break;
    const pagers = [...scope.querySelectorAll('.el-pagination')].filter(visible);
    if (pagers.length === 1) pager = pagers[0];
    if (pagers.length) break;
  }
  if (!pager) return { state: 'READY', rows };
  const numbers = [...pager.querySelectorAll('.el-pager > li.number')].filter(visible);
  const selected = numbers.filter((el) => el.matches('.active, .is-active, [aria-current="page"]'));
  const next = [...pager.querySelectorAll('button.btn-next')].filter(visible);
  const pageNumber = selected.length === 1 && /^\d+$/u.test(clean(selected[0])) ? Number(clean(selected[0])) : 0;
  if (!pageNumber || next.length !== 1) return { state: 'READY', rows };
  const disabled = (el) => el.matches(':disabled, .disabled, .is-disabled, [aria-disabled="true"]');
  const paging = { pageNumber, last: disabled(next[0]) };
  if (!turn) return { state: 'READY', rows, paging };
  if (pageNumber !== turn.from || JSON.stringify(rows.map((row) => row.inquiryNumber).sort()) !== turn.oldIds) return { state: 'INVALID' };
  const control = turn.to === pageNumber + 1 ? next[0] : numbers.find((el) => clean(el) === String(turn.to));
  if (!control || disabled(control)) return { state: 'BLOCKED' };
  control.click();
  return { state: 'TURNED' };
}

function sameOrigin(url, origin) {
  try { return new URL(url).origin === origin; } catch { return false; }
}

async function followListMenu(frame, origin, expanded) {
  const target = frame.locator('a[href], [role="menuitem"], .el-menu-item')
    .filter({ hasText: /^\s*(客户询价|客戶詢價)\s*$/u });
  // A non-anchor is only accepted as a menu item. Never select a similarly named action button.
  for (const item of await target.all()) {
    if (!await item.isVisible()) continue;
    const safe = await item.evaluate((el, { origin, route }) => {
      if (location.origin !== origin) return false;
      const anchor = el.closest('a[href]') || el.querySelector('a[href]');
      if (!anchor) return true;
      const url = new URL(anchor.getAttribute('href'), location.href);
      const targetPath = (url.hash.replace(/^#\!?/, '') || url.pathname).split('?')[0];
      return url.origin === origin && (!anchor.target || anchor.target === '_self') && targetPath === route;
    }, { origin, route: listRoute });
    if (!safe) continue;
    await item.click({ timeout: 600 });
    return 'LIST';
  }
  if (expanded) return null;
  // Expand only a collapsed sales navigation group, never arbitrary page text.
  const group = frame.locator('[role="menuitem"][aria-expanded="false"]:not(a)')
    .filter({ hasText: /^\s*(销售管理|銷售管理|销售|銷售)\s*$/u });
  if (await group.count() === 1 && await group.isVisible()) {
    await group.click({ timeout: 600 });
    return 'GROUP';
  }
  return null;
}

function result(status, rows = []) {
  return { status, currentPageOnly: true, rows, message: messages[status] };
}

async function readStablePage(page, origin, { end = Date.now() + 4000, fixedFrame, targetPage, oldIds } = {}) {
  let previous;
  let triedList = false;
  let expanded = false;
  let lastState = 'NO_TABLE';
  while (Date.now() < end) {
    if (!sameOrigin(page.url(), origin)) return result('LOGIN_REQUIRED');
    const frames = page.frames().filter((frame) => sameOrigin(frame.url(), origin));
    const snapshots = [];
    for (const frame of frames) {
      try {
        if (frame !== page.mainFrame() && !await (await frame.frameElement()).isVisible()) continue;
        snapshots.push([frame, await frame.evaluate(inspectList, { origin, headers, route: listRoute })]);
      } catch { /* A frame may detach during normal SPA navigation. */ }
    }
    if (snapshots.some(([, snapshot]) => snapshot.state === 'AUTH')) return result('LOGIN_REQUIRED');
    const ready = snapshots.filter(([frame, snapshot]) => (!fixedFrame || frame === fixedFrame) && snapshot.state === 'READY');
    if (ready.length > 1) return result('PAGE_CHANGED');
    if (ready.length === 1) {
      const [frame, snapshot] = ready[0];
      const current = JSON.stringify([snapshot.rows, snapshot.paging]);
      const newPage = !targetPage || (targetPage === snapshot.paging?.pageNumber
        && snapshot.rows.length > 0 && ids(snapshot.rows) !== oldIds);
      if (newPage && current === previous) {
        return { ...result('OK', snapshot.rows), frame, paging: snapshot.paging };
      }
      previous = newPage ? current : undefined;
      lastState = newPage ? 'READY' : 'STALLED';
    } else {
      previous = undefined;
      const states = snapshots.map(([, snapshot]) => snapshot.state);
      lastState = states.includes('BUSY') ? 'BUSY' : states.includes('INVALID') ? 'INVALID'
        : states.includes('UNREADY') ? 'UNREADY' : 'NO_TABLE';
      if (lastState === 'NO_TABLE' && !triedList && !fixedFrame) {
        for (const [frame] of snapshots) {
          try {
            const moved = await followListMenu(frame, origin, expanded);
            if (!moved) continue;
            if (moved === 'LIST') triedList = true;
            else expanded = true;
            break;
          } catch { /* A menu can disappear as the page finishes loading. */ }
        }
      }
    }
    await delay(200);
  }
  if (lastState === 'INVALID') return result('PAGE_CHANGED');
  if (lastState === 'STALLED') return result('STALLED');
  if (lastState === 'BUSY' || lastState === 'UNREADY' || triedList) return result('LOADING');
  return result('NEED_NAVIGATION');
}

export async function readInquiryPage(page, allowedOrigin = portalOrigin) {
  const { status, rows } = await readStablePage(page, new URL(allowedOrigin).origin);
  return result(status, rows);
}

const ids = (rows) => JSON.stringify(rows.map((row) => row.inquiryNumber).sort());

async function turnPage(page, origin, current, to) {
  if (!sameOrigin(page.url(), origin)) return 'LOGIN_REQUIRED';
  try {
    const change = await current.frame.evaluate(inspectList, {
      origin, headers, route: listRoute, turn: { from: current.paging.pageNumber, to, oldIds: ids(current.rows) },
    });
    if (change.state === 'AUTH') return 'LOGIN_REQUIRED';
    if (change.state === 'INVALID' || change.state === 'OTHER_ORIGIN') return 'PAGE_CHANGED';
    if (change.state === 'TURNED') return 'TURNED';
    return 'BLOCKED';
  } catch { return 'BLOCKED'; }
}

function listing(rows, coverage, pagesRead) {
  const descriptions = {
    all: '已读当前筛选条件下的全部分页。',
    current_page: '仅核对了当前页。未识别到与询价表关联的分页控件。',
    partial: '仅核对了部分分页。未找到记录不能证明该询价单不存在。',
  };
  return { ...result('OK', rows), currentPageOnly: pagesRead === 1, coverage, message: descriptions[coverage] };
}

// Scan at most five pages. Leave the browser on the last visited page; the next
// scan explicitly starts from page one. Pagination never drives an external frame.
export async function readInquiryListing(page, allowedOrigin = portalOrigin) {
  const end = Date.now() + 10000;
  const origin = new URL(allowedOrigin).origin;
  let current = await readStablePage(page, origin);
  if (current.status !== 'OK') return result(current.status);
  if (!current.paging) return listing(current.rows, 'current_page', 1);
  const rows = new Map();
  let pagesRead = 0;
  let previousPage = current;
  let target = 1;
  while (pagesRead < 5 && Date.now() < end) {
    if (current.paging.pageNumber !== target) {
      const moved = await turnPage(page, origin, current, target);
      if (moved === 'LOGIN_REQUIRED' || moved === 'PAGE_CHANGED') return result(moved);
      if (moved !== 'TURNED') break;
      previousPage = current;
      current = await readStablePage(page, origin, {
        end: Math.min(end, Date.now() + 2600), fixedFrame: previousPage.frame,
        targetPage: target, oldIds: ids(previousPage.rows),
      });
      if (current.status === 'STALLED') break;
      if (current.status !== 'OK') return result(current.status);
    }
    pagesRead++;
    for (const row of current.rows) {
      const existing = rows.get(row.inquiryNumber);
      if (existing && existing.customer !== row.customer) return result('PAGE_CHANGED');
      if (!existing) rows.set(row.inquiryNumber, row);
    }
    if (current.paging.last) return listing([...rows.values()], 'all', pagesRead);
    target++;
  }
  if (!sameOrigin(page.url(), origin)) return result('LOGIN_REQUIRED');
  return pagesRead ? listing([...rows.values()], 'partial', pagesRead)
    : listing(previousPage.rows, 'partial', 1);
}
