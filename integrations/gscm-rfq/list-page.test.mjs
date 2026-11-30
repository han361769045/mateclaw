import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { readInquiryPage, readInquiryListing } from './list-page.mjs';

const origin = 'http://portal.invalid';
const list = '/origin/#/sale/inquiry/list';
const headings = ['詢價單號', '客戶', '报价状态', '备注'];
const heading = (fields) => fields.map((field) => `<th>${field}</th>`).join('');
const cells = (fields) => fields.map((field) => `<td>${field}</td>`).join('');
const table = `<div class="el-table"><div class="el-table__header-wrapper">
  <table><thead><tr>${heading(headings)}</tr></thead></table></div>
  <div class="el-table__body-wrapper"><table><tbody><tr>
  ${cells(['INQ-0007', '客户甲', '待报价', 'DO_NOT_EXPORT'])}
  </tr></tbody></table></div></div>`;

test('reads only authorized list surfaces in a synthetic portal', async (t) => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  async function fixture(html, path = list) {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    t.after(() => context.close());
    await context.route('**/*', async (r) => {
      const url = new URL(r.request().url());
      if (url.origin !== origin) return r.abort();
      await r.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    });
    const page = await context.newPage();
    await page.goto(origin + path);
    return page;
  }
  async function pages(rowIds, { start = 1, mode = 'normal' } = {}) {
    return fixture(`<section>${table}<div class="el-pagination"><ul class="el-pager"></ul>
      <button class="btn-next" type="button">下一页</button></div></section>
      <script>
        const groups = ${JSON.stringify(rowIds)};
        const mode = ${JSON.stringify(mode)};
        const tbody = document.querySelector('tbody');
        const pager = document.querySelector('.el-pager');
        const next = document.querySelector('.btn-next');
        let active;
        window.visits = [];
        function show(index, initial) {
          active = index;
          window.visits.push(index);
          next.disabled = index === groups.length;
          pager.replaceChildren(...groups.map((_, i) => {
            const button = document.createElement('li');
            button.className = i + 1 === index ? 'number active' : 'number';
            button.textContent = i + 1;
            button.onclick = () => show(i + 1);
            return button;
          }));
          if (!initial && mode === 'expired') {
            document.querySelector('section').innerHTML = '<form><input type="password"><button>登录</button></form>';
            return;
          }
          const replace = () => {
            tbody.replaceChildren(...groups[index - 1].map((id) => {
              const row = document.createElement('tr');
              for (const field of [id, '客户甲', '待报价', 'PRIVATE']) {
                const cell = row.insertCell();
                cell.textContent = field;
              }
              return row;
            }));
          };
          if (initial) replace();
          else if (mode !== 'stale') setTimeout(replace, mode === 'delayed' ? 520 : 40);
        }
        next.onclick = () => show(active + 1);
        show(${start}, true);
      </script>`);
  }

  await t.test('navigates the customer-inquiry menu and reads only named fields', async () => {
    const page = await fixture(`<nav><a href="${list}" target="_self">客户询价</a></nav>
      <main></main><script>
      addEventListener('hashchange',()=>document.querySelector('main').innerHTML=${JSON.stringify(table)});
      </script>`, '/origin/');
    const result = await readInquiryPage(page, origin);
    assert.equal(result.status, 'OK');
    assert.equal(result.currentPageOnly, true);
    assert.deepEqual(result.rows, [{ inquiryNumber: 'INQ-0007', customer: '客户甲', status: '待报价' }]);
  });
  await t.test('missing customer and hidden rows never acquire a customer identity', async () => {
    const page = await fixture(`<table><thead><tr>${heading(['询价单号', '报价状态'])}</tr></thead>
      <tbody><tr style="display:none">${cells(['OTHER', '报价中'])}</tr><tr>${cells(['INQ-7', '未报价'])}</tr></tbody></table>`);
    assert.deepEqual((await readInquiryPage(page, origin)).rows, [{ inquiryNumber: 'INQ-7', status: '未报价' }]);
  });
  await t.test('aligns split Element UI tables with a header-only scrollbar gutter', async () => {
    const fields = ['', '詢價單號', '客戶', '標題', '報價狀態', '發布時間', '截止時間',
      '當前詢價輪次', '當前輪次報價', '備註', '操作'];
    const values = ['', 'TEST-007', '示例客戶', '示例項目', '待報價', '2026-01-08', '2026-01-20',
      '1', '未報價', '僅供測試', '查看'];
    const markup = (row, gutter) => `<section class="el-table">
      <div class="el-table__header-wrapper"><table class="el-table__header"><thead><tr>
        ${heading(fields)}${gutter}</tr></thead></table></div>
      <div class="el-table__body-wrapper"><table class="el-table__body"><tbody><tr>
        ${cells(row)}</tr></tbody></table></div></section>`;
    const page = await fixture(markup(values, '<th class="gutter" style="display:none"></th>'));
    const incomplete = await fixture(markup(values.slice(0, -1), '<th class="gutter"></th>'));
    const extra = await fixture(markup(values, '<th></th>'));
    const [found, missingCell, unmarked] = await Promise.all([page, incomplete, extra].map(
      (item) => readInquiryPage(item, origin)));
    assert.equal(found.status, 'OK');
    assert.equal(found.currentPageOnly, true);
    assert.deepEqual(found.rows, [{ inquiryNumber: 'TEST-007', customer: '示例客戶', status: '待報價',
      publishedAt: '2026-01-08', deadline: '2026-01-20', round: '1', roundStatus: '未報價' }]);
    for (const rejected of [missingCell, unmarked]) {
      assert.equal(rejected.status, 'PAGE_CHANGED');
      assert.deepEqual(rejected.rows, []);
    }
  });
  await t.test('waits for the loading mask to clear before accepting an empty list', async () => {
    const page = await fixture(`<div class="el-table"><table><thead><tr>${heading(headings)}</tr></thead></table>
      <span class="el-table__empty-text">暂无数据</span><div class="el-loading-mask">正在加载</div></div>
      <script>setTimeout(()=>{document.querySelector('.el-table').outerHTML=${JSON.stringify(table)}},420)</script>`);
    assert.equal((await readInquiryPage(page, origin)).rows[0].inquiryNumber, 'INQ-0007');
  });
  await t.test('recognizes an explicit empty marker after validating table headings', async () => {
    const page = await fixture(`<table><thead><tr>${heading(headings)}</tr></thead><tbody><tr><td colspan="4">暂无数据</td></tr></tbody></table>`);
    const result = await readInquiryPage(page, origin);
    assert.equal(result.status, 'OK');
    assert.deepEqual(result.rows, []);
  });
  await t.test('reads a visible same-origin frame and ignores hidden/foreign frames', async () => {
    const page = await fixture('<main></main>', '/origin/');
    await page.route('**/list-frame*', (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: table }));
    await page.evaluate(() => {
      for (const [src, hidden] of [['/list-frame', false], ['/list-frame?archived', true], ['http://foreign.invalid/list-frame', false]]) {
        const iframe = document.createElement('iframe');
        iframe.src = src;
        iframe.hidden = hidden;
        document.querySelector('main').append(iframe);
      }
    });
    const result = await readInquiryPage(page, origin);
    assert.equal(result.status, 'OK');
    assert.deepEqual(result.rows, [{ inquiryNumber: 'INQ-0007', customer: '客户甲', status: '待报价' }]);
  });
  await t.test('pagination starts at one, verifies delayed rows and removes overlapping IDs', async () => {
    const page = await pages([['101', '102'], ['102', '103'], ['104']], { start: 2, mode: 'delayed' });
    const result = await readInquiryListing(page, origin);
    assert.equal(result.status, 'OK');
    assert.equal(result.coverage, 'all');
    assert.equal(result.currentPageOnly, false);
    assert.deepEqual(result.rows.map((r) => r.inquiryNumber), ['101', '102', '103', '104']);
    assert.deepEqual(await page.evaluate(() => window.visits), [2, 1, 2, 3]);
  });
  await t.test('partial pages, stale results, missing pagination and renewed sign-in are distinguished', async () => {
    const cap = await pages([['1'], ['2'], ['3'], ['4'], ['5'], ['6']]);
    const stuck = await pages([['1'], ['2']], { mode: 'stale' });
    const login = await pages([['1'], ['2']], { mode: 'expired' });
    const single = await fixture(table);
    const [a,b,c,d] = await Promise.all([cap, stuck, login, single].map((p) => readInquiryListing(p, origin)));
    assert.equal(a.coverage, 'partial');
    assert.deepEqual(a.rows.map((r) => r.inquiryNumber), ['1','2','3','4','5']);
    assert.equal(b.coverage, 'partial');
    assert.deepEqual(b.rows.map((r) => r.inquiryNumber), ['1']);
    assert.equal(c.status, 'LOGIN_REQUIRED');
    assert.deepEqual(c.rows, []);
    assert.equal(d.coverage, 'current_page');
    assert.equal(d.currentPageOnly, true);
  });
  await t.test('ignores unsafe links, write buttons and unknown layouts', async () => {
    const page = await fixture(`<nav><a href="#/sale/inquiry/report">客户询价</a></nav>
      <button onclick="window.clicked=true">客户询价</button>`, '/origin/');
    const unknown = await fixture('<table><tr><td>未知布局</td></tr></table>');
    const [menu, changed] = await Promise.all([readInquiryPage(page, origin), readInquiryPage(unknown, origin)]);
    assert.equal(menu.status, 'NEED_NAVIGATION');
    assert.equal(changed.status, 'PAGE_CHANGED');
    assert.equal(await page.evaluate(() => !!window.clicked), false);
    assert.equal(new URL(page.url()).hash, '');
    assert.equal((await readInquiryPage(page, 'http://other.invalid')).status, 'LOGIN_REQUIRED');
  });
  await t.test('an expired-session dialog blocks the underlying cached list', async () => {
    const page = await fixture(table + '<div role="dialog">登录已过期，请重新登录</div>');
    const found = await readInquiryListing(page, origin);
    assert.equal(found.status, 'LOGIN_REQUIRED');
    assert.deepEqual(found.rows, []);
  });
});
