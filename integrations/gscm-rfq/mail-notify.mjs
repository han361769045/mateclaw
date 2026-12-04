import { isIP } from 'node:net';
import nodemailer from 'nodemailer';

const sharedSubject = 'GSCM 共享账号需要重新验证';
const sharedText = '请一位销售同事在 MateClaw 中对数字员工说“打开 GSCM 登录页”，在适配器所在工作站按门户提示完成验证，然后重新查询客户询价单。';

function hostname(value) {
  if (isIP(value)) return true;
  return value.length <= 253 && value.split('.').every((part) =>
    /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/iu.test(part));
}

// Accept one plain mailbox. Groups, display names and multiple recipients are
// deliberately configured at the company's mail server as a distribution alias.
function mailbox(value) {
  const parts = value.split('@');
  if (parts.length !== 2 || value.length > 254) return false;
  const [local, domain] = parts;
  return local.length <= 64 && /^[A-Z\d!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Z\d!#$%&'*+/=?^_`{|}~-]+)*$/iu.test(local)
    && hostname(domain);
}

function smtpRefused(error) {
  // Nodemailer may also label a post-DATA socket loss as command CONN.
  // Only a known pre-delivery stage or an explicit negative DATA reply is retryable.
  const preconnect = ['EDNS', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH'];
  if (preconnect.includes(error?.code) || preconnect.includes(error?.originalCode)) return true;
  if (['CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT'].includes(error?.timeoutType)) return true;
  if (['EAUTH', 'ETLS', 'EREQUIRETLS'].includes(error?.code)) return true;
  const command = error?.command;
  if (['EHLO', 'HELO', 'STARTTLS', 'MAIL FROM', 'RCPT TO'].includes(command)) return true;
  return command === 'DATA' && Number.isInteger(error.responseCode) &&
    error.responseCode >= 400 && error.responseCode < 600;
}

export async function notifyLoginByEmail({
  env = process.env, createTransport = nodemailer.createTransport, subject = sharedSubject, text = sharedText,
} = {}) {
  const fields = ['GSCM_SMTP_HOST', 'GSCM_SMTP_PORT', 'GSCM_SMTP_USER', 'GSCM_SMTP_PASS', 'GSCM_MAIL_FROM', 'GSCM_MAIL_TO'];
  const values = fields.map((field) => env[field] ?? '');
  if (values.every((s) => typeof s === 'string' && !s.trim())) return { status: 'NOT_CONFIGURED' };
  if (values.some((s) => typeof s !== 'string' || /[\x00-\x1f\x7f]/u.test(s))) return { status: 'INVALID_CONFIG' };
  const host = values[0].trim();
  const portText = values[1].trim() || '587';
  const port = Number(portText);
  const user = values[2].trim();
  const pass = values[3];
  const from = values[4].trim();
  const to = values[5].trim();
  if (!hostname(host) || !/^\d{1,5}$/u.test(portText) || port < 1 || port > 65535
    || !!user !== !!pass || !mailbox(from) || !mailbox(to)) return { status: 'INVALID_CONFIG' };
  let transport;
  try {
    transport = createTransport({
      host, port, secure: port === 465, requireTLS: port !== 465,
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
      ...(user ? { auth: { user, pass } } : {}),
      dnsTimeout: 5000, connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000,
      logger: false, debug: false,
    });
    const response = await transport.sendMail({
      from, to, subject, text, envelope: { from, to: [to] },
    });
    const [accepted] = response.accepted || [];
    const delivered = response.accepted?.length === 1 && typeof accepted === 'string'
      && accepted.toLowerCase() === to.toLowerCase() && !response.rejected?.length;
    if (delivered) return { status: 'SENT' };
    const refused = !response.accepted?.length && response.rejected?.some(address =>
      typeof address === 'string' && address.toLowerCase() === to.toLowerCase());
    return { status: refused ? 'FAILED' : 'DELIVERY_UNKNOWN' };
  } catch (error) {
    return { status: !transport || smtpRefused(error) ? 'FAILED' : 'DELIVERY_UNKNOWN' };
  } finally {
    // An accepted message stays accepted even if the socket is already closed.
    try { await transport?.close?.(); } catch { /* No SMTP details go to the log. */ }
  }
}

export async function notifyPersonalLoginByEmail({ env = process.env, createTransport } = {}) {
  const to = env.GSCM_PERSONAL_MAIL_TO;
  if (!to) return { status: 'NOT_CONFIGURED' };
  return notifyLoginByEmail({
    env: { ...env, GSCM_MAIL_TO: to },
    createTransport,
    subject: '你的 GSCM 账号需要重新验证',
    text: '请在 MateClaw 中对销售助理说“打开 GSCM 登录页”，在你的专用工作站按官方门户提示完成验证，再查询询价单。',
  });
}
