import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { inspectPortalSession } from './session-page.mjs';

const portal = 'http://session-portal.invalid';
const sso = 'http://session-sso.invalid';
const outside = 'http://other.invalid';
const options = { portalOrigin: portal, trustedLoginOrigins: [sso], settleMs: 500 };
const authTable = '<table><thead><tr><th>询价单号</th><th>报价状态</th></tr></thead></table>';
const signIn = '<form><input type="password"><button type="button">登录</button></form>';
const sms = '<form><input autocomplete="one-time-code"><button type="button">获取短信验证码</button></form>';
const qr = '<h2>扫码登录</h2><canvas></canvas>';
const probe = async (p, opts = options) => (await inspectPortalSession(p, opts)).state;

test('observes only confirmed session UI in a synthetic browser', async (t) => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  async function fixture(assets) {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    t.after(() => context.close());
    await context.route('**/*', async (route) => {
      const body = assets[route.request().url()];
      if (body === undefined) return route.abort();
      await route.fulfill({ contentType: 'text/html; charset=utf-8', body });
    });
    const page = await context.newPage();
    return { page, context };
  }

  await t.test('password, SMS and QR challenges require action only at trusted origins', async () => {
    await Promise.all([[sso, signIn], [sso, sms], [portal, qr], [outside, signIn]].map(async ([origin, html]) => {
      const url = origin + '/prompt';
      const { page } = await fixture({ [url]: html });
      await page.goto(url);
      assert.equal(await probe(page), origin === outside ? 'UNKNOWN' : 'INTERACTIVE_LOGIN');
    }));
  });
  await t.test('a portal table or signed-in navigation indicates authentication', async () => {
    for (const html of [authTable, '<nav><a>客户询价</a><button>退出登录</button></nav>']) {
      const url = portal + '/home';
      const { page } = await fixture({ [url]: html });
      await page.goto(url);
      assert.equal(await probe(page), 'AUTHENTICATED');
    }
  });
  await t.test('expired dialog and visible SSO iframe take precedence over a stale table', async () => {
    const u = portal + '/home', login = sso + '/check';
    await Promise.all([
      ['<div role="dialog"><p>登录已过期，请重新登录</p><button>确定</button></div>', 'INTERACTIVE_LOGIN'],
      [`<iframe src="${login}"></iframe>`, 'INTERACTIVE_LOGIN'],
      [`<div hidden><iframe src="${login}"></iframe></div>`, 'AUTHENTICATED'],
    ].map(async ([extra, expected]) => {
      const { page } = await fixture({ [u]: authTable + extra, [login]: sms });
      await page.goto(u);
      assert.equal(await probe(page), expected);
    }));
  });
  await t.test('automatic SSO return is observed before reporting an interactive login', async () => {
    const u = portal + '/home', login = sso + '/continue';
    const { page } = await fixture({ [u]: authTable, [login]: signIn + `<script>setTimeout(()=>location.replace('${u}'),160)</script>` });
    await page.goto(login);
    assert.equal(await probe(page, { ...options, settleMs: 850 }), 'AUTHENTICATED');
  });
  await t.test('loading, missing login evidence and network failures remain unknown', async () => {
    const u = portal + '/manual', loading = sso + '/loading', settings = portal + '/change-phone';
    const { page } = await fixture({
      [u]: '<section>客户详情<canvas></canvas></section><aside><h2>扫码登录帮助</h2></aside>',
      [loading]: '<progress></progress>', [settings]: '<h2>修改手机号码</h2>' + sms,
    });
    for (const url of [u, loading, settings, portal + '/missing']) {
      await page.goto(url).catch(() => {});
      assert.deepEqual(await inspectPortalSession(page, options), { state: 'UNKNOWN' });
    }
  });
  await t.test('a new tab doing verification is not hidden by an older portal table', async () => {
    const u = portal + '/home', login = sso + '/check', unrelated = outside + '/workspace';
    const { context, page } = await fixture({ [u]: authTable, [login]: sms, [unrelated]: '<main>Other work</main>' });
    await page.goto(u);
    const foreground = await context.newPage();
    await foreground.goto(login);
    await foreground.bringToFront();
    assert.equal(await probe(page), 'INTERACTIVE_LOGIN');
    await foreground.goto(unrelated);
    assert.equal(await probe(page), 'UNKNOWN');
    await foreground.close();
    assert.equal(await probe(page), 'AUTHENTICATED');
  });
});
