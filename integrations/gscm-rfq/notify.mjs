import { notifyLoginByEmail } from './mail-notify.mjs';

const notice = 'GSCM 共享账号需要重新验证。请一位销售在 MateClaw 中对数字员工说“打开 GSCM 登录页”，然后在适配器所在工作站按门户提示扫码或完成验证，再查询询价单。';

function isWeComWebhook(url) {
  return url.origin === 'https://qyapi.weixin.qq.com' && !url.username && !url.password &&
    !url.hash && url.pathname === '/cgi-bin/webhook/send' && url.searchParams.size === 1 &&
    /^[a-z0-9_-]+$/i.test(url.searchParams.get('key') ?? '');
}

// These outcomes are safe to log. The webhook URL itself contains a credential.
export async function notifyLoginRequired({
  env = process.env, fetchImpl = globalThis.fetch, sendByEmail = notifyLoginByEmail,
} = {}) {
  const channel = env.GSCM_NOTIFY_CHANNEL?.trim().toLowerCase() || 'wecom';
  if (channel === 'email') {
    try {
      return await sendByEmail({ env });
    } catch {
      return { status: 'DELIVERY_UNKNOWN' };
    }
  }
  if (channel !== 'wecom') return { status: 'INVALID_CONFIG' };
  const configured = env.GSCM_NOTIFY_WEBHOOK_URL?.trim();
  if (!configured) return { status: 'NOT_CONFIGURED' };
  if (!URL.canParse(configured)) return { status: 'INVALID_CONFIG' };
  const url = new URL(configured);
  if (!isWeComWebhook(url)) return { status: 'INVALID_CONFIG' };
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ msgtype: 'text', text: { content: notice } }),
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
  } catch (error) {
    const preconnect = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'];
    const failed = preconnect.includes(error?.code) || preconnect.includes(error?.cause?.code);
    return { status: failed ? 'FAILED' : 'DELIVERY_UNKNOWN' };
  }
  if (!response.ok) {
    try { await response.body?.cancel(); } catch { /* Status is already available. */ }
    return { status: response.status >= 400 && response.status < 500 ? 'FAILED' : 'DELIVERY_UNKNOWN' };
  }
  try {
    const acknowledgement = await response.json();
    if (!Number.isSafeInteger(acknowledgement?.errcode)) return { status: 'DELIVERY_UNKNOWN' };
    return { status: acknowledgement.errcode === 0 ? 'SENT' : 'FAILED' };
  } catch {
    return { status: 'DELIVERY_UNKNOWN' };
  }
}
