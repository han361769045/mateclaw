import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SharedPortal } from './portal.mjs';

async function localSite(handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}

async function until(check) {
  const end = Date.now() + 7000;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail('loopback fixture did not reach the expected state');
}

async function fixture(t, { editing = false, pollMs = 30_000 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'gscm-maintenance-test-'));
  const profile = join(root, 'portal-profile');
  const control = { now: 1000, visits: 0, version: 0, prompts: 0, notices: 0,
    needsHuman: false, approve: false, offline: false };
  let site;
  const idp = await localSite((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/prompt') {
      control.prompts++;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end('<h2>扫码登录</h2><canvas></canvas><script>setInterval(async()=>{' +
        'if(await (await fetch("/operator")).text()==="done")location.assign(' +
        JSON.stringify(site.origin + '/verified') + ')},75)</script>');
    } else if (req.url === '/operator') {
      res.end(control.approve ? 'done' : 'pending');
    } else { res.writeHead(404).end(); }
  });
  site = await localSite((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/verified' && control.approve) {
      control.approve = false;
      control.needsHuman = false;
      res.writeHead(302, {
        'Set-Cookie': 'fixture_version=' + control.version + '; Path=/; HttpOnly; Max-Age=600',
        Location: '/origin/#/sale/inquiry/list',
      }).end();
      return;
    }
    if (req.url.startsWith('/mmcloud-rfq/bid/info/page?')) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        code: 200, success: true, data: { total: 1, current: 1, size: 10, pages: 1,
          records: [{ sourceBillNo: 'RFQ-' + control.version, inquiryCompanyName: '演练客户', status: -1 }] },
      }));
      return;
    }
    if (req.url !== '/origin/') { res.writeHead(404).end(); return; }
    control.visits++;
    if (control.offline) { res.writeHead(503).end('Service temporarily unavailable'); return; }
    if (control.needsHuman || (control.version > 0 && req.headers.cookie !== 'fixture_version=' + control.version)) {
      res.writeHead(302, { Location: idp.origin + '/prompt' }).end();
      return;
    }
    // Only this synthetic issuer rotates its session. The adapter observes
    // its new revision in the page’s next normal inquiry response.
    control.version++;
    res.writeHead(200, {
      'Set-Cookie': 'fixture_version=' + control.version + '; Path=/; HttpOnly; Max-Age=600',
      'Content-Type': 'text/html; charset=utf-8',
    }).end('<table><thead><tr><th>询价单号</th><th>报价状态</th></tr></thead>' +
      '<tbody><tr><td>DOM-STUB</td><td>待报价</td></tr></tbody></table>' +
      '<form onsubmit="event.preventDefault();fetch(\'/mmcloud-rfq/bid/info/page?current=1&amp;size=10\').then(r=>r.json())"><button>搜索</button></form>' +
      (editing ? '<input type="text" autofocus aria-label="查询条件">' : ''));
  });
  t.after(async () => { await site.close(); await idp.close(); await rm(root, { recursive: true, force: true }); });
  const options = {
    profile, entry: site.origin + '/origin/#/sale/inquiry/list', apiOrigin: site.origin, headless: true,
    maintenance: {
      enabled: true, clock: () => control.now, renewAfterMs: 100, retryMs: 20, confirmMs: 30, quietMs: 0,
      settleMs: 250, pollMs, trustedLoginOrigins: [idp.origin],
      notify: async () => { control.notices++; return { status: 'SENT' }; },
    },
  };
  return { control, profile, makePortal: () => new SharedPortal(options) };
}

test('normal list renewal rotates the synthetic issuer session and one reminder survives restart until recovery', async (t) => {
  const { control: c, makePortal } = await fixture(t);
  let portal = makePortal();
  try {
    assert.equal((await portal.openLogin()).status, 'LOGIN_WINDOW_OPEN');
    assert.equal((await portal.checkSession()).nextRenewAt, 1100);
    const first = await portal.listInquiries();
    assert.equal(first.status, 'OK', first.message);
    assert.deepEqual(first.rows.map(row => row.inquiryNumber), ['RFQ-1']);
    c.now = 1099;
    assert.equal((await portal.checkSession()).observed, 'AUTHENTICATED');
    assert.equal(c.visits, 1);
    c.now = 1100;
    assert.equal((await portal.checkSession()).observed, 'AUTHENTICATED');
    assert.equal(c.version, 2);
    assert.equal(c.prompts, 0);
    assert.deepEqual((await portal.listInquiries()).rows.map((r) => r.inquiryNumber), ['RFQ-2']);

    c.needsHuman = true;
    c.now = 1200;
    assert.equal((await portal.checkSession()).observed, 'INTERACTIVE_LOGIN');
    assert.equal(c.notices, 0);
    assert.equal(c.prompts, 1);
    c.now = 1229;
    assert.equal((await portal.checkSession()).notification, 'PENDING');
    c.now = 1230;
    assert.equal((await portal.checkSession()).notification, 'SENT');
    c.now = 5000;
    assert.equal((await portal.checkSession()).notification, 'SENT');
    assert.equal(c.notices, 1);
    assert.equal(c.prompts, 1);

    await portal.close();
    portal = makePortal();
    assert.equal((await portal.checkSession()).notification, 'SENT');
    const visitsAfterRestart = c.visits;
    const promptsAfterRestart = c.prompts;
    await portal.checkSession();
    assert.equal(c.notices, 1);
    assert.equal(c.visits, visitsAfterRestart);
    assert.equal(c.prompts, promptsAfterRestart);
    c.approve = true;
    await until(() => c.version === 3);
    assert.equal((await portal.checkSession()).observed, 'AUTHENTICATED');
    assert.equal((await portal.listInquiries()).rows[0].inquiryNumber, 'RFQ-3');
    c.needsHuman = true;
    c.now = 5100;
    assert.equal((await portal.checkSession()).notification, 'PENDING');
    c.now += 30;
    assert.equal((await portal.checkSession()).notification, 'SENT');
    assert.equal(c.notices, 2);
  } finally { await portal.close(); }
});

test('an active input defers renewal and a service outage does not prompt a user', async (t) => {
  for (const editing of [true, false]) {
    const { control: c, makePortal } = await fixture(t, { editing });
    const portal = makePortal();
    try {
      await portal.openLogin();
      assert.equal((await portal.checkSession()).observed, 'AUTHENTICATED');
      c.offline = !editing;
      c.now += 100;
      const outcome = await portal.checkSession();
      assert.equal(outcome.observed, editing ? 'DEFERRED' : 'UNKNOWN');
      assert.equal(c.visits, editing ? 1 : 2);
      c.now += 120;
      await portal.checkSession();
      assert.equal(c.visits, editing ? 1 : 2);
      assert.equal(c.prompts, 0);
      assert.equal(c.notices, 0);
    } finally { await portal.close(); }
  }
});

test('discovery is idle until a profile is in use, then scheduled renewal starts and stops', async t => {
  const { control: c, profile, makePortal } = await fixture(t, { pollMs: 50 });
  const portal = makePortal();
  const saved = join(profile, 'mateclaw-session-watch.json');
  try {
    portal.startMaintenance();
    portal.startMaintenance();
    await delay(160);
    assert.equal(c.visits, 0);
    await assert.rejects(readFile(saved), { code: 'ENOENT' });
    await portal.openLogin();
    await until(async () => {
      try { return JSON.parse(await readFile(saved, 'utf8')).nextRenewAt === 1100; }
      catch (err) { if (err.code === 'ENOENT') return false; throw err; }
    });
    c.now = 1100;
    await until(() => c.version === 2);
    assert.equal(c.notices, 0);
  } finally {
    await portal.close();
  }
  c.now += 1000;
  await delay(170);
  assert.equal(c.visits, 2);
});
