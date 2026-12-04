import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { SharedPortal, clearChromeLocks, profileDirectory } from './portal.mjs';

test('Chrome lock recovery unlinks only ephemeral singleton markers', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'gscm-stale-lock-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const preferences = join(profile, 'Preferences');
  await writeFile(preferences, 'retained browser state');
  await symlink('old-container-307', join(profile, 'SingletonLock'));
  await symlink(preferences, join(profile, 'SingletonSocket'));
  await writeFile(join(profile, 'SingletonCookie'), 'unexpected regular file');
  await clearChromeLocks(profile);
  assert.equal(await readFile(preferences, 'utf8'), 'retained browser state');
  assert.equal(await readFile(join(profile, 'SingletonCookie'), 'utf8'), 'unexpected regular file');
  for (const name of ['SingletonLock', 'SingletonSocket']) {
    await assert.rejects(lstat(join(profile, name)), { code: 'ENOENT' });
  }
});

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

test('personal portal releases inquiries only after the expected account is observed in the current browser', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'gscm-personal-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const identityPath = '/blade-user/v2/client/login-info';
  const expected = { tenantId: '101', id: '9007199254740999' };
  const different = { ...expected, id: '9007199254740998' };
  const login = { account: 'seller-one' };
  const salt = 'e4210bf03748db62c08925f753a1c4d8';
  const fingerprint = createHash('sha256').update(`gscm-id-check:${salt}:`)
    .update(JSON.stringify(['pair', expected.tenantId, expected.id])).digest('hex').slice(0, 24);
  const proof = { proof: `${salt}:${fingerprint}` };
  let identityData = { user: expected };
  let switchDuringSearch = false;
  let searches = 0;
  const site = await listen((req, res) => {
    if (req.url === identityPath && req.method === 'POST') {
      const data = req.headers['x-fixture-switch'] ? { user: different } : identityData;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 200, success: true, data }));
    } else if (req.url.startsWith(apiPath + '?')) {
      searches++;
      sendPage(res, 'PERSONAL-01');
    } else if (req.url === '/origin/') {
      const search = switchDuringSearch ? searchScript.replace(
        'const response =', 'await fetch(' + JSON.stringify(identityPath) +
          ", {method:'POST',headers:{'X-Fixture-Switch':'1'}}); const response =") : searchScript;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(list +
        '<script>fetch(' + JSON.stringify(identityPath) + ", {method:'POST'});" + search + '</script>');
    } else res.writeHead(404).end();
  });
  t.after(site.close);
  const options = { profile: profileDirectory({ GSCM_PROFILE_DIR: temp }), entry: site.origin + listPath,
    apiOrigin: site.origin, headless: true, expectedIdentity: expected, maintenance: { settleMs: 250 } };
  for (const [profileData, wanted, readCount, switching, expectedIdentity = expected] of [
    [{ user: expected }, 'OK', 1, false],
    [{ ...expected, user: different }, 'ACCOUNT_MISMATCH', 1, false],
    [{ user: { ...expected, id: Number(expected.id) } }, 'IDENTITY_UNVERIFIED', 1, false],
    [expected, 'IDENTITY_UNVERIFIED', 1, false],
    [{ user: expected }, 'IDENTITY_UNVERIFIED', 2, true],
    [{ user: expected }, 'OK', 3, false, proof],
    [{ user: different }, 'ACCOUNT_MISMATCH', 3, false, proof],
    [{ user: { ...different, tenantId: '202', account: login.account } }, 'OK', 4, false, login],
    [{ user: { ...expected, account: 'seller-two' } }, 'ACCOUNT_MISMATCH', 4, false, login],
    [{ user: expected }, 'IDENTITY_UNVERIFIED', 4, false, login],
  ]) {
    identityData = profileData;
    switchDuringSearch = switching;
    const portal = new SharedPortal({ ...options, expectedIdentity });
    try {
      assert.equal((await portal.openLogin()).status, 'LOGIN_WINDOW_OPEN');
      let observed;
      for (let i = 0; i < 6; i++) {
        await delay(120);
        observed = await portal.listInquiries();
        if (observed.status === wanted && searches === readCount) break;
      }
      assert.equal(observed.status, wanted);
      assert.deepEqual(observed.rows.map(row => row.inquiryNumber), wanted === 'OK' ? ['PERSONAL-01'] : []);
      assert.equal(searches, readCount);
    } finally { await portal.close(); }
  }
});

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

test('web authorization opens vendor quotation after sign-in, without a manual click', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'gscm-login-navigation-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const identityPath = '/blade-user/v2/client/login-info';
  const account = { account: 'seller-one' };
  const identity = { ...account, tenantId: '11', id: '901', corpName: '演练第一公司' };
  const target = { id: '22', name: '演练第二公司' };
  let activeIdentity = identity;
  let listingVisits = 0;
  let overlay = '';
  const site = await listen((req, res) => {
    if (req.url === '/list-opened') { listingVisits++; return res.writeHead(204).end(); }
    if (req.url === '/switch-company') {
      activeIdentity = { ...identity, tenantId: target.id, id: '902' };
      return res.writeHead(204).end();
    }
    if (req.url === identityPath) {
      return res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ code: 200, success: true, data: { user: activeIdentity } }));
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
      '<nav><a href="#/sale/inquiry/list">客户询价</a></nav><button>退出登录</button>' + overlay + `<script>
        const fetchIdentity = () => fetch('${identityPath}', { method: 'POST' });
        fetchIdentity();
        document.querySelector('[data-demo-switch]')?.addEventListener('click', async () => {
          await fetch('/switch-company');
          document.querySelector('[role=dialog]').remove();
          await fetchIdentity();
        });
        window.addEventListener('hashchange', () => {
          if (location.hash !== '#/sale/inquiry/list') return;
          fetch('/list-opened');
          document.body.innerHTML = ${JSON.stringify(list)};
        });
      </script>`);
  });
  t.after(site.close);
  const options = { entry: site.origin + '/origin/#/workbench/index', apiOrigin: site.origin,
    headless: true, maintenance: { enabled: false, settleMs: 250 } };
  async function status(profile, expectedIdentity, expected, testOverlay = '', loginTenant, upgrade) {
    overlay = testOverlay;
    activeIdentity = identity;
    const portal = new SharedPortal({ ...options, profile: join(temp, profile), expectedIdentity, enrollment: !expectedIdentity, loginTenant });
    try {
      assert.equal((await portal.openLogin()).status, 'LOGIN_WINDOW_OPEN');
      let result;
      for (let attempt = 0; attempt < 5; attempt++) {
        await delay(100);
        result = await portal.authorizationStatus();
        if (result.status !== 'pending') break;
      }
      assert.deepEqual(result, expected);
      if (expected.status === 'approval' || upgrade) {
        assert.deepEqual(await portal.authorizationStatus({ account: 'different' }), { status: 'mismatch' });
        assert.deepEqual(await portal.authorizationStatus(account), { status: 'verified' });
        assert.deepEqual(await portal.authorizationStatus(), { status: 'verified' });
      }
      if (expected.status === 'choose_tenant') {
        assert.deepEqual(await portal.authorizationStatus(undefined, target.id), { status: 'pending' });
        assert.deepEqual(await portal.authorizationStatus(undefined, identity.tenantId), { status: 'tenant_selected' });
        assert.deepEqual(await portal.authorizationStatus(), { status: 'verified' });
      }
    } finally { await portal.close(); }
  }
  await status('existing', account, { status: 'verified' });
  await status('new', undefined, { status: 'approval', account });
  await status('other', { account: 'different' }, { status: 'mismatch' });
  await status('challenge', account, { status: 'pending' }, '<div role="dialog"><p>登录已过期</p></div>');
  await status('company', account, { status: 'pending' }, '<div role="dialog">请选择公司</div>');
  await status('legacy', { tenantId: identity.tenantId, id: identity.id }, { status: 'verified', account }, '', undefined, true);
  await status('legacy-other-company', { tenantId: target.id, id: identity.id }, { status: 'legacy_tenant' });
  await status('legacy-other-user', { tenantId: identity.tenantId, id: '903' }, { status: 'mismatch' });
  await status('wrong-tenant', account, { status: 'pending' }, '', target);
  await status('preferred-tenant', account, { status: 'verified' },
    `<div role="dialog"><h2>请选择公司</h2><button data-demo-switch><span>${target.name}</span></button></div>`, target);
  await status('manual-tenant', account, { status: 'choose_tenant', tenant: { id: identity.tenantId, name: identity.corpName } }, '', null);
  assert.equal(listingVisits, 5);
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

test('authorized detail waits for the list and the next query reads a fresh list in the same portal tab', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'gscm-listed-detail-'));
  t.after(() => rm(temp, {recursive:true, force:true}));
  let readDetails = 0;
  let writes = 0;
  let documentId = 'RFQ-001';
  const site = await listen((req, res) => {
    if (req.method !== 'GET') { writes++; res.writeHead(405).end(); return; }
    if (req.url.startsWith(apiPath + '?')) {sendPage(res, documentId); return;}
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
      <div class="el-loading-mask" hidden>加载中</div>
      <div class="el-table"><div class="el-table__header-wrapper"><table><thead><tr><th>客戶</th><th>询价单号</th></tr></thead></table></div>
      <div class="el-table__body-wrapper"><table><tbody><tr><td>演练客户</td><td><span class="alink">RFQ-001</span></td></tr></tbody></table></div></div>
      <script>
      const mask = document.querySelector('.el-loading-mask');
      function showList() {
        const atList = location.hash === '#/sale/inquiry/list';
        document.querySelector('#search').hidden = !atList;
        document.querySelector('.el-table').hidden = !atList;
      }
      window.addEventListener('hashchange', showList);
      showList();
      document.querySelector('#search').onclick=async()=>{
        mask.hidden=false;
        await fetch('${apiPath}?current=1&size=10');
        setTimeout(()=>mask.hidden=true,450);
      };
      document.querySelector('.alink').onclick=async()=>{
        location.hash='/sale/inquiry/detail?id=ABC';
        await fetch('/mmcloud-rfq/bid/info/inquiry/detail?inquiryBillNo=ABC');
      };
      </script>`);
  });
  t.after(site.close);
  const portal = new SharedPortal({profile:join(temp,'profile'), entry:site.origin+listPath, apiOrigin:site.origin,
    headless:true, maintenance:{enabled:false, settleMs:20}});
  t.after(()=>portal.close());
  assert.deepEqual((await portal.listInquiries()).rows.map(row => row.inquiryNumber), ['RFQ-001']);
  assert.equal((await portal.openInquiry('RFQ-001', () => false)).status,'NOT_ON_PAGE');
  assert.equal(readDetails,0);
  const result = await portal.openInquiry('RFQ-001', row => row.customer === '演练客户');
  assert.equal(result.source,'portal-detail-api');
  assert.equal(result.materials[0].name,'配件');
  documentId = 'RFQ-002';
  const latest = await portal.listInquiries();
  assert.equal(latest.status, 'OK');
  assert.deepEqual(latest.rows.map(row => row.inquiryNumber), ['RFQ-002']);
  assert.equal(readDetails,1);
  assert.equal(writes,0);
});

test('opening the official login route selects Simplified Chinese', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'gscm-language-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  let selections = 0;
  let locale;
  const site = await listen((req, res) => {
    if (req.url === '/locale/zh') { selections++; return res.writeHead(204).end(); }
    locale = req.headers['accept-language'];
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`
      <div class="ln-lang">English</div>
      <div class="el-dropdown-menu" hidden><button>中文简体</button></div>
      <script>
        const trigger = document.querySelector('.ln-lang');
        const menu = document.querySelector('.el-dropdown-menu');
        trigger.onmouseenter = () => { menu.hidden = false };
        menu.querySelector('button').onclick = () => {
          trigger.textContent = '中文简体';
          menu.hidden = true;
          fetch('/locale/zh');
        };
      </script>`);
  });
  t.after(site.close);
  const portal = new SharedPortal({ profile: join(temp, 'profile'), entry: site.origin + '/origin/#/login/index',
    headless: true, maintenance: { enabled: false } });
  t.after(() => portal.close());
  assert.equal((await portal.openLogin()).status, 'LOGIN_WINDOW_OPEN');
  assert.equal((await portal.openLogin()).status, 'LOGIN_WINDOW_OPEN');
  assert.match(locale, /^zh-CN(?:\b|,)/i);
  assert.equal(selections, 1);
});

test('the signed-in portal applies all native filters across pages and can open details from other portal routes', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'gscm-browser-filters-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const identity = { tenantId: '11', id: '901' };
  const identityPath = '/blade-user/v2/client/login-info';
  const detailPath = '/mmcloud-rfq/bid/info/inquiry/detail';
  const requests = [];
  const send = (res, data) => res.writeHead(200, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ code: 200, success: true, data }));
  const site = await listen((req, res) => {
    const url = new URL(req.url, 'http://local.invalid');
    if (url.pathname === identityPath) return send(res, { user: identity });
    if (url.pathname === apiPath) {
      const params = Object.fromEntries(url.searchParams);
      requests.push(params);
      const current = Number(params.current);
      const rows = params.sourceBillNo ? [params.sourceBillNo] : ['RFQ-1', 'RFQ-2'];
      return send(res, { current, size: 1, pages: rows.length, total: rows.length, records: [{
        sourceBillNo: rows[current - 1], inquiryCompanyName: '演练客户', status: 2,
      }] });
    }
    if (url.pathname === detailPath) {
      const id = url.searchParams.get('inquiryBillNo');
      return send(res, { sourceBillNo: id.replace('INNER-', ''), billNo: id, companyName: '演练客户',
        productList: [{ item: 1, productCode: 'M-2', unitName: '件', inquiryQty: 2 }] });
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`
      <section id="workspace">演练门户页面</section>
      <section class="fyx-main" hidden>
        <button id="search">搜索</button>
        <div class="el-table"><div class="el-table__header-wrapper"><table><thead><tr>
          <th>客户</th><th>询价单号</th><th>报价状态</th></tr></thead></table></div>
          <div class="el-table__body-wrapper"><table><tbody><tr><td>演练客户</td>
          <td><span class="alink"></span></td><td>已报价</td></tr></tbody></table></div></div>
        <div class="el-pagination"><ol class="el-pager"><li class="active">1</li></ol><button class="btn-next">下一页</button></div>
      </section>
      <script>
        const section = document.querySelector('.fyx-main');
        const workspace = document.querySelector('#workspace');
        const link = document.querySelector('.alink');
        const pageNumber = document.querySelector('.el-pager .active');
        const searchColumn = prop => ({ prop, search: true });
        const option = value => ({ value });
        const vm = {
          $options: { name: 'saleInquiryList' }, $el: section,
          $set(target, key, value) { target[key] = value }, $nextTick() { return Promise.resolve() },
          tableOption: { dicUrl: '/api/mmcloud-rfq/bid/info/page', column: [
            ...['sourceBillNo', 'productName', 'productCode'].map(searchColumn),
            { ...searchColumn('inquiryPublishUserName'), searchProp: 'inquiryPublishUser' },
            { ...searchColumn('inquiryPublishTime'), searchDate: { start: 'publishStartTime', end: 'publishEndTime' } },
            { ...searchColumn('inquiryEndDate'), searchDate: { start: 'deadlineStartTime', end: 'deadlineEndTime' } },
            { ...searchColumn('roundBidStatus'), dicData: ['', 0, 1].map(option) },
            { ...searchColumn('isPublic'), dicData: [0].map(option) },
            { prop: 'status', search: false, dicData: [2].map(option) },
          ] },
          tabList: ['', 4].map(option), search: { companyId: 'fixture-company', inquiryStatus: 4, roundBidStatus: 0, isPublic: 0,
            inquiryPublishTime: ['2026-11-01 00:00:00','2026-12-02 00:00:00'] },
        };
        section.__vue__ = vm;
        function showRoute() {
          section.hidden = location.hash !== '#/sale/inquiry/list';
          workspace.hidden = !section.hidden;
        }
        showRoute();
        window.addEventListener('hashchange', showRoute);
        async function search(current) {
          const { inquiryPublishTime, inquiryEndDate, ...filters } = vm.search;
          const params = new URLSearchParams({ current, size: 1 });
          for (const [key, value] of Object.entries(filters)) {
            if (value !== undefined && value !== '' && value !== '忽略此条件') params.set(key, value);
          }
          for (const [range, keys] of [[inquiryPublishTime,['publishStartTime','publishEndTime']],
            [inquiryEndDate,['deadlineStartTime','deadlineEndTime']]]) keys.forEach((key,index)=>{
              if (range?.[index]) params.set(key,range[index]);
            });
          const result = await (await fetch('${apiPath}?' + params)).json();
          pageNumber.textContent = current;
          link.textContent = result.data.records[0].sourceBillNo;
        }
        document.querySelector('#search').onclick = () => search(1);
        document.querySelector('.btn-next').onclick = () => search(Number(pageNumber.textContent) + 1);
        link.onclick = () => {
          const id = 'INNER-' + link.textContent;
          location.hash = '/sale/inquiry/detail?id=' + id;
          fetch('${detailPath}?inquiryBillNo=' + id);
        };
        fetch('${identityPath}', { method: 'POST' });
      </script>`);
  });
  t.after(site.close);
  const portal = new SharedPortal({ profile: join(temp, 'profile'), entry: site.origin + '/origin/#/inventory/list',
    expectedIdentity: identity, apiOrigin: site.origin, headless: true, maintenance: { enabled: false, settleMs: 250 } });
  t.after(() => portal.close());
  assert.equal((await portal.openLogin()).status, 'LOGIN_WINDOW_OPEN');
  const query = { inquirer: '演练询价人', publishedFrom: '2026-11-05', publishedTo: '2026-11-25',
    deadlineFrom: '2026-11-10 09:30:00', deadlineTo: '2026-12-02', inquiryScope: '定向询价', inquiryStatus: '全部',
    quoteStatus: '已报价', roundBidStatus: '已报价', productName: '演练物料', productCode: 'M-2' };
  const filtered = await portal.listInquiries({ filters: query });
  assert.deepEqual(filtered.rows.map(row => row.inquiryNumber), ['RFQ-1', 'RFQ-2']);
  assert.equal(filtered.coverage, 'all');
  const expected = { size: '1', companyId: 'fixture-company', inquiryPublishUser: '演练询价人',
    publishStartTime: '2026-11-05 00:00:00', publishEndTime: '2026-11-25 23:59:59',
    deadlineStartTime: '2026-11-10 09:30:00', deadlineEndTime: '2026-12-02 23:59:59',
    isPublic: '0', status: '2', roundBidStatus: '1', productName: '演练物料', productCode: 'M-2' };
  assert.deepEqual(requests.slice(0, 2), [{ ...expected, current: '1' }, { ...expected, current: '2' }]);
  assert.equal((await portal.listInquiries({ filters: { inquiryScope: '公开询价' } })).status, 'FILTER_NOT_AVAILABLE');
  assert.equal(requests.length, 2);
  const details = await portal.openInquiry('RFQ-2', () => true);
  assert.deepEqual(details.materials.map(row => row.code), ['M-2']);
  assert.equal(requests.at(-1).sourceBillNo, 'RFQ-2');
  assert.equal(requests.at(-1).inquiryPublishUser, undefined);
  assert.equal(requests.at(-1).publishStartTime, expected.publishStartTime);
  assert.equal(requests.at(-1).publishEndTime, expected.publishEndTime);
  assert.equal((await portal.openInquiry('RFQ-2', () => true, undefined, false)).status, 'OK');
  assert.equal(requests.at(-1).publishStartTime, '2026-11-01 00:00:00');
  assert.equal((await portal.openInquiry('RFQ-1', () => true,
    { publishedFrom: '2026-10-01', publishedTo: '2026-10-15' })).status, 'OK');
  assert.equal(requests.at(-1).publishStartTime, '2026-10-01 00:00:00');
  assert.equal((await portal.listInquiries()).status, 'OK');
  assert.equal(requests.at(-1).sourceBillNo, undefined);
  assert.equal(requests.at(-1).inquiryStatus, '4');
  assert.equal((await portal.listInquiries({ filters: { inquirer: '忽略此条件' } })).status, 'PAGE_CHANGED');
});
