import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { notifyLoginByEmail, notifyPersonalLoginByEmail } from './mail-notify.mjs';

const settings = {
  GSCM_SMTP_HOST: 'mail.fixture.invalid',
  GSCM_MAIL_FROM: 'portal@fixture.invalid',
  GSCM_MAIL_TO: 'sales+shift@fixture.invalid',
};

test('personal reminders only use the explicit personal recipient', async () => {
  const disabled = await notifyPersonalLoginByEmail({
    env: settings, createTransport: () => assert.fail('must not fall back to the shared mailbox'),
  });
  assert.deepEqual(disabled, { status: 'NOT_CONFIGURED' });
  const to = 'seller@fixture.invalid';
  const sent = await notifyPersonalLoginByEmail({
    env: { ...settings, GSCM_PERSONAL_MAIL_TO: to },
    createTransport: () => ({ sendMail(message) {
      assert.equal(message.to, to);
      assert.deepEqual(message.envelope.to, [to]);
      assert.equal(message.subject, '你的 GSCM 账号需要重新验证');
      assert.match(message.text, /你的专用工作站/);
      return { accepted: [to], rejected: [] };
    } }),
  });
  assert.deepEqual(sent, { status: 'SENT' });
});

test('sends only the fixed login notice to one configured group using TLS', async () => {
  for (const port of [undefined, '465', '2525']) {
    const env = {
      ...settings, GSCM_SMTP_PORT: port,
      ...(port === '465' ? { GSCM_SMTP_USER: 'mailer', GSCM_SMTP_PASS: 'fixture-password' } : {}),
      GSCM_PORTAL_URL: 'https://bad.invalid/?sensitive', GSCM_CODE: 'fixture-code',
    };
    let message, options, closed = false;
    const status = await notifyLoginByEmail({ env, createTransport(o) {
      options = o;
      return {
        async sendMail(m) { message = m; return { accepted: [settings.GSCM_MAIL_TO], rejected: [] }; },
        close() { closed = true; },
      };
    } });
    assert.deepEqual(status, { status: 'SENT' });
    assert.equal(closed, true);
    assert.equal(options.host, settings.GSCM_SMTP_HOST);
    assert.equal(options.port, port ? Number(port) : 587);
    assert.equal(options.secure, port === '465');
    assert.equal(options.requireTLS, port !== '465');
    assert.equal(options.tls.rejectUnauthorized, true);
    assert.equal(options.debug, false);
    assert.equal(options.logger, false);
    assert.deepEqual(options.auth, port === '465' ? { user: 'mailer', pass: 'fixture-password' } : undefined);
    assert.equal(message.subject, 'GSCM 共享账号需要重新验证');
    assert.match(message.text, /工作站.*门户提示.*验证/);
    assert.doesNotMatch(message.text, /https?:|fixture|验证码|询价单号/u);
    assert.deepEqual(message.envelope, { from: settings.GSCM_MAIL_FROM, to: [settings.GSCM_MAIL_TO] });
    assert.deepEqual(Object.keys(message).sort(), ['envelope', 'from', 'subject', 'text', 'to']);
  }
});

test('validates the destination, host, port and optional credential pair before any connection', async () => {
  const createTransport = () => assert.fail('unexpected SMTP connection');
  assert.deepEqual(await notifyLoginByEmail({ env: {}, createTransport }), { status: 'NOT_CONFIGURED' });
  assert.deepEqual(await notifyLoginByEmail({ env: { GSCM_MAIL_TO: ' ' }, createTransport }), { status: 'NOT_CONFIGURED' });
  for (const overrides of [
    { GSCM_SMTP_HOST: '' }, { GSCM_SMTP_HOST: 'smtp://user:secret@mail.invalid' },
    { GSCM_SMTP_PORT: '65536' }, { GSCM_SMTP_PORT: '0' }, { GSCM_SMTP_PORT: '0x19' },
    { GSCM_SMTP_USER: 'incomplete' }, { GSCM_SMTP_PASS: 'incomplete' },
    { GSCM_MAIL_TO: '' }, { GSCM_MAIL_FROM: 'a@fixture.invalid\r\nCc: somebody@fixture.invalid' },
    { GSCM_MAIL_TO: 'a@fixture.invalid,b@fixture.invalid' }, { GSCM_MAIL_TO: 'group: someone@fixture.invalid;' },
    { GSCM_MAIL_TO: 'Sales <sales@fixture.invalid>' },
  ]) {
    assert.deepEqual(await notifyLoginByEmail({ env: { ...settings, ...overrides }, createTransport }), { status: 'INVALID_CONFIG' });
  }
});

test('only retries explicit recipient rejection when sendMail resolves without a clean receipt', async () => {
  for (const response of [{ accepted: [] }, { accepted: ['unrelated@fixture.invalid'] },
    { accepted: [settings.GSCM_MAIL_TO], rejected: ['unexpected@fixture.invalid'] }]) {
    const result = await notifyLoginByEmail({
      env: settings, createTransport: () => ({ sendMail: () => response }),
    });
    assert.deepEqual(result, { status: 'DELIVERY_UNKNOWN' });
  }
  const result = await notifyLoginByEmail({
    env: settings, createTransport: () => ({ sendMail: () => ({ accepted: [], rejected: [settings.GSCM_MAIL_TO] }) }),
  });
  assert.deepEqual(result, { status: 'FAILED' });
});

test('SMTP setup and explicit negative replies can be retried, ambiguous DATA or socket failures cannot', async () => {
  for (const [fields, status] of [
    [{ code: 'EDNS' }, 'FAILED'],
    [{ code: 'ESOCKET', command: 'CONN', originalCode: 'ECONNREFUSED' }, 'FAILED'],
    [{ code: 'EAUTH', command: 'AUTH PLAIN' }, 'FAILED'],
    [{ code: 'ETIMEDOUT', command: 'CONN', timeoutType: 'CONNECT_TIMEOUT' }, 'FAILED'],
    [{ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550 }, 'FAILED'],
    [{ code: 'EMESSAGE', command: 'DATA', responseCode: 554 }, 'FAILED'],
    [{ code: 'ETIMEDOUT', command: 'CONN', timeoutType: 'SOCKET_TIMEOUT' }, 'DELIVERY_UNKNOWN'],
    [{ code: 'ECONNECTION', command: 'CONN' }, 'DELIVERY_UNKNOWN'],
    [{ code: 'ESOCKET', command: 'DATA', originalCode: 'ECONNRESET' }, 'DELIVERY_UNKNOWN'],
    [{}, 'DELIVERY_UNKNOWN'],
  ]) {
    const result = await notifyLoginByEmail({
      env: settings, createTransport: () => ({ sendMail() { throw Object.assign(Error('fixture-secret'), fields); } }),
    });
    assert.deepEqual(result, { status });
  }
  assert.deepEqual(await notifyLoginByEmail({
    env: settings, createTransport() { throw Error('bad factory'); },
  }), { status: 'FAILED' });
});

test('loopback-only SMTP relay that refuses STARTTLS never receives a message or credentials', async (t) => {
  const received = [];
  const connections = new Set();
  const server = createServer((socket) => {
    connections.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => connections.delete(socket));
    socket.write('220 local.test ready\r\n');
    const reader = createInterface({ input: socket, terminal: false });
    reader.on('line', (line) => {
      const verb = line.split(' ', 1)[0];
      received.push(verb);
      if (verb === 'EHLO' || verb === 'HELO') socket.write('250 local.test\r\n');
      else if (verb === 'STARTTLS') socket.write('454 TLS unavailable\r\n');
      else socket.end('500 unexpected command\r\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of connections) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const env = {
    ...settings, GSCM_SMTP_HOST: '127.0.0.1', GSCM_SMTP_PORT: String(server.address().port),
    GSCM_SMTP_USER: 'test', GSCM_SMTP_PASS: 'test',
  };
  assert.deepEqual(await notifyLoginByEmail({ env }), { status: 'FAILED' });
  assert.ok(received.includes('EHLO'));
  assert.ok(!received.some((verb) => ['AUTH', 'MAIL', 'RCPT', 'DATA'].includes(verb)));
});
