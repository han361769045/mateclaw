import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { parsePage, readInquiryApiListing, verifyDirectInquiryApi } from './api-list.mjs';

const portal = 'http://portal.invalid';
const api = 'http://rfq.invalid';
const list = portal + '/origin/#/sale/inquiry/list';
const path = '/mmcloud-rfq/bid/info/page';

function record(id) {
  return { sourceBillNo: id, inquiryBillNo: 'NOT_THE_DISPLAY_NUMBER', billNo: 'NOT_THE_DISPLAY_NUMBER',
    inquiryCompanyName: '演练客户', status: -1, inquiryPublishTime: '2026-01-01 09:00:00',
    inquiryEndDate: '2026-01-02 09:00:00', round: 2, roundBidStatus: 0,
    inquiryPublishUserName: '  演练询价人  ', inquiryPublishUser: 'PRIVATE_ACCOUNT', productList: ['PRIVATE_FIELD'] };
}

test('a missing or unusable inquirer name is omitted even when the portal sends an account ID', () => {
  const records = [undefined, null, ' ', 123, '名'.repeat(241)].map((name, index) =>
    ({ ...record('RFQ-' + index), inquiryPublishUserName: name }));
  const requested = { current: 1, size: 10 };
  const result = parsePage({ code: 200, success: true,
    data: { ...requested, total: records.length, pages: 1, records } }, requested);
  assert.equal(result.status, 'OK');
  assert.equal(result.rows.length, records.length);
  assert.ok(result.rows.every(row => !Object.hasOwn(row, 'inquirer') && !Object.hasOwn(row, 'inquiryPublishUser')));
});

test('direct inquiry probe uses a supplied token without a browser, cookies or redirects', async () => {
  const accessToken = 'simulated-access-token';
  const result = await verifyDirectInquiryApi({ accessToken, request: async (url, options) => {
    assert.equal(url.href, 'https://scapi.foxconn.com/mmcloud-rfq/bid/info/page?current=1&size=10');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(options.headers, { Accept: 'application/json', Authorization: `Bearer ${accessToken}` });
    return Response.json({ code: 200, success: true, data: {
      records: [record('MOCK-RFQ')], total: 1, pages: 1, current: 1, size: 10,
    } });
  } });
  assert.deepEqual(result, { status: 'OK', current: 1, size: 10, total: 1, rowCount: 1 });
  for (const [httpStatus, status] of [[401, 'LOGIN_REQUIRED'], [403, 'FORBIDDEN'], [302, 'UNAVAILABLE']]) {
    assert.deepEqual(await verifyDirectInquiryApi({ accessToken,
      request: async () => new Response(null, { status: httpStatus }),
    }), { status });
  }
  await assert.rejects(verifyDirectInquiryApi({ accessToken, tokenHeader: 'Cookie' }), /API 授权头配置无效/);
});

test('read structured results from fresh portal GET requests only', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  async function fixture(t, { groups = [['RFQ-1']], size = 1, reply, pager = true, filtersChange = false,
    stale = false, interfere = false, body = '' } = {}) {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    t.after(() => context.close());
    const page = await context.newPage();
    const queries = [];
    let releaseStale;
    let sawStale;
    const staleStarted = new Promise(resolve => { sawStale = resolve; });
    const staleRelease = new Promise(resolve => { releaseStale = resolve; });
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin === portal) {
        await route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html><button id="search"> 搜索</button>
          ${body}${pager ? '<div class="el-pagination"><ul class="el-pager"><li class="number active">1</li></ul><button class="btn-next">下一页</button></div>' : ''}
          <script>
            let current = 1;
            async function query(n, source = 'selected') {
              const params = new URLSearchParams({current:n,size:${size},inquiryStatus:'4',
                filter:${filtersChange} && n>1 ? 'other' : source});
              const json=await (await fetch('${api + path}?' + params)).json();
              if (source==='stale') return;
              current=n; const active=document.querySelector('.active');
              if (active) active.textContent=n;
            }
            document.querySelector('#search').onclick=()=>{
              void query(1);
              if (${interfere}) void query(1,'overlap');
            };
            document.querySelector('.btn-next')?.addEventListener('click',()=>query(current+1));
          </script>` });
      } else if (url.origin === api && url.pathname === path) {
        assert.equal(route.request().method(), 'GET');
        const n = Number(url.searchParams.get('current'));
        const filter = url.searchParams.get('filter');
        queries.push([n, filter]);
        if (filter === 'stale') { sawStale(); await staleRelease; }
        else if (stale) releaseStale();
        const json = { code: 200, success: true, data: {
          records: (groups[n - 1] || []).map(record), size, pages: groups.length, current: n,
          total: groups.flat().length } };
        if (filter === 'stale') json.data.records = [record('STALE')];
        const response = reply ? reply(json, n) : { json };
        await route.fulfill({ ...response, headers: { 'access-control-allow-origin': '*' } });
      } else await route.abort();
    });
    await page.goto(list);
    if (stale) {
      await page.evaluate(() => { void query(1, 'stale'); });
      await staleStarted;
    }
    return { page, queries, read: options => readInquiryApiListing(page, portal, api, options) };
  }

  await t.test('all 57 on the existing page size and no fields outside the sales list', async t => {
    const ids = Array.from({ length: 57 }, (_, index) => 'RFQ-' + (index + 1));
    const { read, queries } = await fixture(t, { groups: [ids], size: 100 });
    const result = await read();
    assert.deepEqual(queries, [[1, 'selected']]);
    assert.equal(result.coverage, 'all');
    assert.equal(result.source, 'portal-api');
    assert.equal(result.total, 57);
    assert.deepEqual(result.rows.map(r => r.inquiryNumber), ids);
    assert.deepEqual(result.rows[0], { inquiryNumber: 'RFQ-1', customer: '演练客户', inquirer: '演练询价人', status: '待报价',
      publishedAt: '2026-01-01 09:00:00', deadline: '2026-01-02 09:00:00', round: '第2轮', roundStatus: '未报价' });
  });

  await t.test('never accepts an older in-flight response, then follows the native pager', async t => {
    const { read, queries, page } = await fixture(t, { groups: [['A'], ['B']], stale: true });
    const original = page.listenerCount('request');
    const data = await read();
    assert.deepEqual(data.rows.map(r => r.inquiryNumber), ['A', 'B']);
    assert.equal(data.coverage, 'all');
    assert.deepEqual(queries, [[1, 'stale'], [1, 'selected'], [2, 'selected']]);
    assert.equal(page.listenerCount('request'), original);
  });

  await t.test('empty result with coherent zero total', async t => {
    const data = await (await fixture(t, { groups: [] })).read();
    assert.equal(data.coverage, 'all');
    assert.deepEqual(data.rows, []);
    assert.equal(data.total, 0);
  });

  await t.test('an exact inquiry lookup can scan beyond five pages and stop on the matching page', async t => {
    const groups = Array.from({length:7}, (_, n) => ['RFQ-' + (n + 1)]);
    const {read, queries} = await fixture(t, {groups});
    assert.equal((await read({fullScan:true})).coverage, 'all');
    assert.equal(queries.length,7);
    const single = await read({fullScan:true, stopAtNumber:'RFQ-3'});
    assert.equal(single.coverage,'partial');
    assert.deepEqual(queries.slice(7).map(([page]) => page),[1,2,3]);
  });

  await t.test('five-page cap reports partial, never infers records beyond checked pages', async t => {
    const groups = Array.from({length: 6}, (_, i) => [String(i)]);
    const { read, queries } = await fixture(t, { groups });
    const data = await read();
    assert.equal(data.coverage, 'partial');
    assert.equal(data.rows.length, 5);
    assert.equal(queries.length, 5);
  });

  await t.test('unavailable pager preserves verified partial coverage', async t => {
    const data = await (await fixture(t, { groups: [['A'], ['B']], pager: false })).read();
    assert.equal(data.coverage, 'partial');
    assert.equal(data.rows.length, 1);
  });

  for (const [description, options] of [
    ['duplicate inquiry numbers', { groups: [['A'], ['A']] }],
    ['changing filters', { groups: [['A'], ['B']], filtersChange: true }],
    ['concurrent list queries', { interfere: true }],
    ['changed total or inconsistent page size', { reply: (json) => { json.data.size++; return {json}; } }],
  ]) {
    await t.test(description + ' fails closed', async t => {
      const result = await (await fixture(t, options)).read();
      assert.equal(result.status, 'PAGE_CHANGED');
      assert.deepEqual(result.rows, []);
    });
  }

  await t.test('portal session expired in middle of pagination', async t => {
    const {read} = await fixture(t, { groups: [['A'], ['B']], reply: (json, n) => n === 1 ? {json} : {status: 401, json: {} } });
    const data = await read();
    assert.equal(data.status, 'LOGIN_REQUIRED');
    assert.deepEqual(data.rows, []);
  });

  await t.test('another interactive login prompt or a detail route never triggers search', async t => {
    const { read, queries, page } = await fixture(t, { body: '<div role="dialog">请重新登录</div>' });
    assert.equal((await read()).status, 'LOGIN_REQUIRED');
    await page.evaluate(() => { location.hash='/sale/inquiry/detail'; });
    assert.equal((await read()).status, 'NEED_NAVIGATION');
    assert.deepEqual(queries, []);
  });
});
