import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { SharedPortal, profileDirectory } from './portal.mjs';

async function listen(handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { origin: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}

const apiPath = '/mmcloud-rfq/bid/info/page';
const listPath = '/origin/#/sale/inquiry/list';
const list = '<form onsubmit="event.preventDefault(); runSearch()"><button type="submit">搜索</button></form>' +
  '<table><thead><tr><th>询价单号</th><th>报价状态</th></tr></thead>' +
  '<tbody><tr><td>DOM-STALE-ROW</td><td>待报价</td></tr></tbody></table>';
const searchScript = `async function runSearch() {
  const response = await fetch('${apiPath}?current=1&size=10');
  if (response.status === 401) location.assign('/expired');
  else await response.json();
}`;

function sendPage(res, documentId) {
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
    code: 200, success: true, data: { records: [{ sourceBillNo: documentId,
      inquiryCompanyName: '演练客户', status: -1 }], total: 1, pages: 1, current: 1, size: 10 },
  }));
}

test('a shared browser preserves a pending verification, reuses the login and detects expiry', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'gscm-portal-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  let verifications = 0;
  let listLoads = 0;
  let allowLogin = false;
  let generation = 1;
  let documentId = 'DEMO-01';
  let portalOrigin;
  const idp = await listen((req, res) => {
    if (req.url === '/verify') {
      verifications++;
      res.setHeader('Content-Type', 'text/html');
      res.end('<script>setInterval(async()=>{if(await (await fetch("/done")).text()==="yes")' +
        'location.assign(' + JSON.stringify(portalOrigin + '/signed-in') + ')},150)</script>');
    } else res.end(allowLogin ? 'yes' : 'no');
  });
  t.after(idp.close);
  const site = await listen((req, res) => {
    if (req.url === '/signed-in' && allowLogin) {
      res.writeHead(302, { 'Set-Cookie': 'demo=' + generation + '; Path=/; HttpOnly; Max-Age=600', Location: listPath }).end();
    } else if (req.url === '/favicon.ico') {
      res.writeHead(204).end();
    } else if (req.url.startsWith(apiPath + '?')) {
      if (req.headers.cookie === 'demo=' + generation) sendPage(res, documentId);
      else res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"code":401}');
    } else if (req.headers.cookie !== 'demo=' + generation) {
      res.writeHead(302, { Location: idp.origin + '/verify' }).end();
    } else {
      listLoads++;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(list + '<script>' + searchScript + '</script>');
    }
  });
  portalOrigin = site.origin;
  t.after(site.close);
  const options = { profile: profileDirectory({ GSCM_PROFILE_DIR: temp }), entry: site.origin + listPath,
    apiOrigin: site.origin, headless: true, maintenance: { settleMs: 250, trustedLoginOrigins: [idp.origin] } };
  const portal = new SharedPortal(options);
  try {
    const outcomes = await Promise.all([portal.openLogin(), portal.openLogin(), portal.listInquiries()]);
    assert.deepEqual(outcomes.map(r => r.status), ['LOGIN_WINDOW_OPEN','LOGIN_WINDOW_OPEN','LOGIN_REQUIRED']);
    assert.equal(verifications, 1);
    allowLogin = true;
    let data;
    for (let i = 0; i < 40; i++) {
      await delay(100);
      data = await portal.listInquiries();
      if (data.status === 'OK') break;
    }
    assert.equal(data.source, 'portal-api');
    assert.equal(data.rows[0]?.inquiryNumber, documentId);
    documentId = 'DEMO-02';
    assert.equal((await portal.listInquiries()).rows[0].inquiryNumber, documentId);
    assert.equal(listLoads, 1);
    assert.equal(verifications, 1);
  } finally { await portal.close(); }
  // An issuer permitting a persistent session can survive a browser/adapter restart.
  allowLogin = false;
  const restarted = new SharedPortal(options);
  try {
    assert.equal((await restarted.listInquiries()).rows[0].inquiryNumber, 'DEMO-02');
    generation++;
    assert.equal((await restarted.listInquiries()).status, 'LOGIN_REQUIRED');
    await restarted.openLogin();
    for (let i = 0; i < 40 && verifications < 2; i++) await delay(50);
    assert.equal(verifications, 2);
  } finally { await restarted.close(); }
});

test('queries from the verified welcome page use the vendor quotation hash route', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'gscm-welcome-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  let switches = 0;
  let title = '首页-全球供应链管理';
  let overlay = '';
  const site = await listen((req, res) => {
    if (req.url.startsWith(apiPath + '?')) { sendPage(res, 'DEMO-WELCOME'); return; }
    if (req.url === '/list-opened') { switches++; res.writeHead(204).end(); return; }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<title>' + title + '</title><button><i>\ue798</i> 返回工作台</button>' +
      '<span>切换公司</span>' + overlay + `<script>
        ${searchScript}
        window.addEventListener('hashchange', () => {
          if (location.hash !== '#/sale/inquiry/list') return;
          fetch('/list-opened');
          document.body.innerHTML = ${JSON.stringify(list)};
        });
      </script>`);
  });
  t.after(site.close);
  async function query() {
    const portal = new SharedPortal({
      profile: profileDirectory({ GSCM_PROFILE_DIR: temp }), entry: site.origin + '/origin/#/wel/index',
      apiOrigin: site.origin, headless: true, maintenance: { settleMs: 250 }
    });
    try { return await portal.listInquiries(); } finally { await portal.close(); }
  }
  assert.equal((await query()).rows[0]?.inquiryNumber, 'DEMO-WELCOME');
  title = '门户';
  assert.equal((await query()).status, 'NEED_NAVIGATION');
  title = '首页-全球供应链管理';
  overlay = '<div role="dialog"><p>登录已过期</p></div>';
  assert.equal((await query()).status, 'LOGIN_REQUIRED');
  assert.equal(switches, 1);
});

test('workstation detail command matches the case-sensitive inquiry and returns a safe download report', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'gscm-workstation-detail-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const number = 'Unit-Ab3';
  const internal = 'ABC';
  const detailPath = '/mmcloud-rfq/bid/info/inquiry/detail';
  let includeFile = false;
  let reads = 0;
  const site = await listen((req, res) => {
    if (req.url?.startsWith(detailPath + '?')) {
      reads++;
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        success: true, code: 200, data: {
          sourceBillNo: number, billNo: internal, companyName: '演练客户',
          inquiryFileList: includeFile ? [{ name: '演练.pdf', fileUrl: 'https://invalid.example/file' }] : [],
          productList: [{ item: 1, productName: '探头', productCode: 'P-1', inquiryQty: 3, unitName: '支' }],
        },
      }));
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`
      <div class="el-table"><div class="el-table__header-wrapper"><table><thead><tr>
      <th>客戶</th><th>询价单号</th></tr></thead></table></div>
      <div class="el-table__body-wrapper"><table><tbody><tr><td>演练客户</td>
      <td><span class="alink" id="link">${number}</span></td></tr></tbody></table></div></div>
      <h2 class="page-title">客户询价详情</h2>
      <div class="detail-box">
        ${[['询价单号',number],['询价编号',internal],['客户','演练客户']].map(([label, value]) =>
          '<div class="el-form-item"><span class="el-form-item__label">' + label +
          '：</span><span class="el-form-item__content">' + value + '</span></div>').join('')}
      </div>
      <script>
        function readDetail() { fetch('${detailPath}?inquiryBillNo=${internal}').then(r=>r.json()) }
        document.getElementById('link').onclick=()=>{location.hash='/sale/inquiry/detail?id=${internal}';readDetail()};
        if(location.hash.startsWith('#/sale/inquiry/detail')) readDetail();
      </script>`);
  });
  t.after(site.close);
  const portal = new SharedPortal({ profile: join(temp, 'profile'), entry: site.origin + listPath,
    apiOrigin: site.origin, headless: true, maintenance: { enabled: false, settleMs: 10 } });
  t.after(() => portal.close());

  const target = join(temp, 'download');
  assert.equal((await portal.inquiryDetail(number.toLowerCase(), target)).status, 'NOT_ON_PAGE');
  assert.equal(reads, 0);
  const first = await portal.inquiryDetail(number, target);
  assert.equal(first.status, 'OK');
  assert.equal(first.materials[0].quantity, '3');
  assert.deepEqual(first.files, []);
  assert.deepEqual(first.failures, []);
  await assert.rejects(access(target), { code: 'ENOENT' });

  includeFile = true;
  const second = await portal.inquiryDetail(number, target);
  assert.equal(second.status, 'OK');
  assert.deepEqual(second.failures, [
    { name: '演练.pdf', line: null, scope: 'inquiry', reason: 'UNRECOGNIZED_FILE_LINK' },
  ]);
  assert.equal(JSON.stringify(second).includes('invalid.example'), false);
  assert.equal(Object.hasOwn(second, 'attachments'), false);
  assert.equal(reads, 2);
});

test('workflow reads exact detail, waits for its DOM and restores the polling list after each item', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'gscm-poller-'));
  t.after(() => rm(temp, {recursive:true, force:true}));
  let readDetails = 0;
  let writes = 0;
  const site = await listen((req, res) => {
    if (req.method !== 'GET') { writes++; res.writeHead(405).end(); return; }
    if (req.url.startsWith(apiPath + '?')) {sendPage(res,'RFQ-001'); return;}
    if (req.url.startsWith('/mmcloud-rfq/bid/info/inquiry/detail?')) {
      readDetails++;
      res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({
        success:true, code:200, data:{sourceBillNo:'RFQ-001', billNo:'ABC', companyName:'演练客户',
          productList:[{item:'1',productName:'配件',inquiryQty:'1',unitName:'个'}]}
      }));
      return;
    }
    res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}).end(`
      <button id="search">搜索</button>
      <div class="el-table"><div class="el-table__header-wrapper"><table><thead><tr><th>客戶</th><th>询价单号</th></tr></thead></table></div>
      <div class="el-table__body-wrapper"><table><tbody><tr><td>演练客户</td><td><span class="alink">RFQ-001</span></td></tr></tbody></table></div></div>
      <section hidden id="details"><h2 class="page-title">客户询价详情</h2><div class="detail-box">
      ${[['询价单号','RFQ-001'],['询价编号','ABC'],['客户','演练客户']].map(([key,val])=>'<div class="el-form-item"><label class="el-form-item__label">'+key+'：</label><span class="el-form-item__content">'+val+'</span></div>').join('')}
      </div></section>
      <script>
      document.querySelector('#search').onclick=()=>fetch('${apiPath}?current=1&size=10');
      document.querySelector('.alink').onclick=async()=>{
        location.hash='/sale/inquiry/detail?id=ABC';
        await fetch('/mmcloud-rfq/bid/info/inquiry/detail?inquiryBillNo=ABC');
        setTimeout(()=>document.querySelector('#details').hidden=false,180);
      };
      onhashchange=()=>{if(location.hash.endsWith('/list')) document.querySelector('#details').hidden=true};
      </script>`);
  });
  t.after(site.close);
  const portal = new SharedPortal({profile:join(temp,'profile'), entry:site.origin+listPath, apiOrigin:site.origin,
    headless:true, maintenance:{enabled:false, settleMs:20}});
  t.after(()=>portal.close());
  const listing = await portal.listInquiries({fullScan:true});
  const result = await portal.workflowDetail(listing.rows[0]);
  assert.equal(result.source,'portal-detail-api');
  assert.equal(result.materials[0].name,'配件');
  assert.equal((await portal.listInquiries({fullScan:true})).status,'OK');
  assert.equal(readDetails,1);
  assert.equal(writes,0);
});
