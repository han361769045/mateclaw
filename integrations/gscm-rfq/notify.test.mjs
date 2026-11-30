import assert from 'node:assert/strict';
import test from 'node:test';
import { notifyLoginRequired } from './notify.mjs';

// Synthetic references. Every test supplies a mock transport.
const wecom = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fixture-key';
const notify = (url, fetchImpl) => notifyLoginRequired({ env: { GSCM_NOTIFY_WEBHOOK_URL: url }, fetchImpl });

test('an email choice never sends a second group message, including on failure', async () => {
  let mailCalls = 0;
  let webhookCalls = 0;
  const env = { GSCM_NOTIFY_CHANNEL: 'email', GSCM_NOTIFY_WEBHOOK_URL: wecom };
  const options = {
    env, fetchImpl: async () => { webhookCalls++; },
    sendByEmail: async (args) => {
      assert.equal(args.env, env);
      mailCalls++;
      return { status: 'SENT' };
    },
  };
  assert.deepEqual(await notifyLoginRequired(options), { status: 'SENT' });
  assert.equal(mailCalls, 1);
  assert.deepEqual(await notifyLoginRequired({ ...options, sendByEmail: async () => { throw new Error(); } }),
    { status: 'DELIVERY_UNKNOWN' });
  assert.deepEqual(await notifyLoginRequired({ ...options, env: { ...env, GSCM_NOTIFY_CHANNEL: 'unknown' } }),
    { status: 'INVALID_CONFIG' });
  assert.equal(mailCalls, 1);
  assert.equal(webhookCalls, 0);
});

test('notifies the configured sales group with only the fixed login instructions', async () => {
  const sent = await notify(wecom, async (url, request) => {
    assert.equal(url.href, wecom);
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.ok(request.signal instanceof AbortSignal);
    const message = JSON.parse(request.body);
    const wecomText = message.text.content;
    assert.match(wecomText, /打开 GSCM 登录页/);
    assert.match(wecomText, /工作站.*扫码/);
    assert.doesNotMatch(wecomText, /https?:|fixture/);
    assert.deepEqual(message, { msgtype: 'text', text: { content: wecomText } });
    return Response.json({ errcode: 0, errmsg: 'ok' });
  });
  assert.deepEqual(sent, { status: 'SENT' });
});

test('missing or unsupported destinations never make a request', async () => {
  let attempts = 0;
  const fetchImpl = async () => { attempts++; return Response.json({ code: 0 }); };
  for (const url of [undefined, '  ']) assert.deepEqual(await notify(url, fetchImpl), { status: 'NOT_CONFIGURED' });
  for (const url of [
    'not a URL', wecom.replace('https:', 'http:'), wecom.replace('qyapi.weixin.qq.com', '127.0.0.1'),
    wecom.replace('qyapi.weixin.qq.com', 'qyapi.weixin.qq.com.example.test'),
    wecom.replace('qyapi.weixin.qq.com', 'user@qyapi.weixin.qq.com'),
    wecom.replace('qyapi.weixin.qq.com', 'qyapi.weixin.qq.com:9000'),
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send', wecom + '&key=second',
    wecom.replace('/cgi-bin/webhook/send', '/other'), wecom + '&extra=1', wecom + '#fragment',
  ]) assert.deepEqual(await notify(url, fetchImpl), { status: 'INVALID_CONFIG' });
  assert.equal(attempts, 0);
});

test('recognizes explicit refusal and connection failures before sending', async () => {
  for (const response of [
    Response.json({ errcode: 93000, errmsg: 'fixture-secret' }),
    Response.json({}, { status: 403 }),
    Response.json({}, { status: 429 }),
  ]) assert.deepEqual(await notify(wecom, async () => response), { status: 'FAILED' });
  for (const cause of [{ code: 'ENOTFOUND' }, { code: 'ECONNREFUSED' }, { code: 'UND_ERR_CONNECT_TIMEOUT' }]) {
    assert.deepEqual(await notify(wecom, async () => { throw new TypeError('fetch failed', { cause }); }),
      { status: 'FAILED' });
  }
});

test('treats lost, malformed, and ambiguous acknowledgements as unknown', async () => {
  for (const response of [
    Response.json({ code: 0 }),
    Response.json({ errcode: '0' }),
    Response.json({ errcode: 0 }, { status: 500 }),
    new Response('invalid-json'),
    Response.redirect('https://example.test/'),
  ]) assert.deepEqual(await notify(wecom, async () => response), { status: 'DELIVERY_UNKNOWN' });
  assert.deepEqual(await notify(wecom, async () => { throw new Error(wecom); }), { status: 'DELIVERY_UNKNOWN' });
  assert.deepEqual(await notify(wecom, async () => {
    throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
  }), { status: 'DELIVERY_UNKNOWN' });
});

test('bounds request and response time with an abort signal', async (t) => {
  let budget;
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    budget = ms;
    return AbortSignal.abort(new DOMException('Timed out', 'TimeoutError'));
  });
  assert.deepEqual(await notify(wecom, async (_url, { signal }) => {
    signal.throwIfAborted();
  }), { status: 'DELIVERY_UNKNOWN' });
  assert.equal(budget, 5_000);
});
