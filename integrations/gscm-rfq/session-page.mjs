import { setTimeout as delay } from 'node:timers/promises';

const portalDefault = 'https://gscm.foxconn.com';
const loginDefaults = ['https://sso.foxconn.com'];
const unknown = 'UNKNOWN';

function originOf(url) {
  try { return new URL(url).origin; } catch { return ''; }
}

// Read only fixed UI characteristics. No input values, cookies, images, response
// bodies, raw page text or credentials are inspected or passed back to Node.
function classifyFrame({ portalOrigin, loginOrigins }) {
  const onPortal = location.origin === portalOrigin;
  if (navigator.onLine === false) return 'UNKNOWN';
  if (!onPortal && !loginOrigins.includes(location.origin)) return 'UNKNOWN';
  const shown = (el) => !!el && !el.closest('[hidden], [inert], [aria-hidden="true"]')
    && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const controls = (root, selector) => [...root.querySelectorAll(selector)].filter(shown);
  const label = (el) => (el.getAttribute('aria-label') || el.innerText || '').replace(/\s+/gu, ' ').trim();
  const shortLabels = (root, selector) => controls(root, selector)
    .filter((el) => !el.querySelector('input, textarea, table, [role="grid"]'))
    .map(label).filter((s) => s && s.length <= 100);
  const hasLabel = (root, selector, pattern) => shortLabels(root, selector).some((s) => pattern.test(s));
  const button = 'button, [role="button"], a';
  const heading = 'h1, h2, h3, h4, [role="heading"], legend, label, .login-title';
  const submit = /^(?:立即|确认|確認|重新)?(?:登录|登入|登錄)$|^(?:sign in|log in|login)$/iu;
  const expire = /(?:登录|登入|登錄|认证|認證|会话|工作階段|會話).{0,8}(?:已过期|已過期|超时|逾時|失效)|(?:请|請|需要)重新(?:登录|登入|登錄)|session (?:has )?expired|sign in again/iu;
  for (const dialog of controls(document, 'dialog[open], [role="dialog"], [role="alertdialog"], .el-message-box, .el-dialog')) {
    const dialogLabel = dialog.getAttribute('aria-label') || '';
    // Modal copy can be one text node or a short paragraph beside the buttons.
    if (expire.test(dialogLabel) || hasLabel(dialog, 'h1, h2, h3, p, span, div:not(:has(*)), button', expire)
      || (!dialog.children.length && expire.test(label(dialog)))) return 'INTERACTIVE_LOGIN';
  }

  const forms = controls(document, 'form, [role="form"], [role="dialog"], .login-form');
  for (const form of forms) {
    const password = controls(form, 'input[type="password"]').length > 0;
    const otp = controls(form, 'input[autocomplete="one-time-code"], input[placeholder*="验证码"], input[placeholder*="驗證碼"]').length > 0;
    const login = hasLabel(form, button, submit) || (
      controls(form, 'input[type="submit"], button[type="submit"]').length > 0
      && hasLabel(document, heading, /账号登录|帳號登入|统一身份认证|單一登入|企业登录|sign in/iu));
    const smsAction = hasLabel(form, button, /^(?:发送|获取|發送|獲取)(?:短信|簡訊)?(?:验证码|驗證碼)$|^(?:verify|驗證|验证)$/iu);
    const loginHeading = hasLabel(form, heading, /登录|登入|登錄|sign in|log in/iu);
    if ((password && login) || (otp && (login || (smsAction && (!onPortal || loginHeading))))) return 'INTERACTIVE_LOGIN';
  }

  // A portal can display QR sign-in outside <form>. A visible QR graphic plus
  // an explicit login caption is stronger evidence than a generic “扫码” link.
  const qr = 'canvas, img[alt*="二维码"], img[alt*="二維碼"], img[alt*="QR" i], img[class*="qrcode" i], [id*="qrcode" i] img, svg[aria-label*="QR" i]';
  const qrCaption = /(?:扫码|掃碼|掃描|扫描).{0,16}(?:登录|登入|登錄)|(?:登录|登入|登錄).{0,10}(?:二维码|二維碼)|scan.{0,18}(?:sign in|log in)/iu;
  for (const graphic of controls(document, qr)) {
    const panel = graphic.closest('form, [role="dialog"], [role="tabpanel"], [class*="login" i], [id*="login" i], section') || graphic.parentElement;
    if (panel && hasLabel(panel, heading + ', p, span:not(:has(*)), div:not(:has(*)), [role="tab"]', qrCaption)) return 'INTERACTIVE_LOGIN';
  }
  if (!onPortal) return 'UNKNOWN';

  for (const table of controls(document, '.el-table, table, [role="table"], [role="grid"]')) {
    const fields = shortLabels(table, 'thead th, [role="columnheader"]').map((s) => s.replace(/\s/gu, ''));
    if (fields.some((s) => ['询价单号', '詢價單號'].includes(s))
        && fields.some((s) => ['报价状态', '報價狀態', '发布时间', '發布時間', '截止时间', '截止時間', '当前询价轮次', '當前詢價輪次'].includes(s))) {
      return 'AUTHENTICATED';
    }
  }
  const nav = 'nav a, [role="menuitem"], .el-menu-item';
  const inquiryMenu = hasLabel(document, nav, /^(?:客户询价|客戶詢價)$/u);
  if (inquiryMenu && hasLabel(document, button + ', [role="menuitem"]', /^(?:退出登录|退出登入|登出|sign out|log out)$/iu)) return 'AUTHENTICATED';
  return 'UNKNOWN';
}

export async function foregroundPage(requested) {
  const tabs = requested.context().pages().filter((p) => !p.isClosed());
  // Chromium occasionally reports several visible pages (multiple windows or
  // a background/headless workstation). Prefer the most recent foreground tab.
  const states = await Promise.all(tabs.map(async (page) => {
    try {
      const focus = await page.evaluate(() => ({ visible: !document.hidden, focused: document.hasFocus() }));
      return { page, ...focus };
    } catch { return { page }; }
  }));
  const foreground = states.filter((s) => s.visible && s.focused).at(-1)
    || states.filter((s) => s.visible).at(-1);
  return foreground?.page || tabs.at(-1);
}

async function observe(requested, portalOrigin, loginOrigins) {
  const page = await foregroundPage(requested);
  const allowed = (url) => {
    const origin = originOf(url);
    return origin === portalOrigin || loginOrigins.includes(origin);
  };
  if (!page || !allowed(page.url())) return unknown;
  let authenticated = false;
  for (const frame of page.frames()) {
    if (!allowed(frame.url())) continue;
    try {
      let visible = true;
      for (let nested = frame; nested.parentFrame(); nested = nested.parentFrame()) {
        if (!allowed(nested.parentFrame().url())) { visible = false; break; }
        const el = await nested.frameElement();
        try { visible = await el.isVisible(); } finally { await el.dispose(); }
        if (!visible) break;
      }
      if (!visible) continue;
      const state = await frame.evaluate(classifyFrame, { portalOrigin, loginOrigins });
      if (state === 'INTERACTIVE_LOGIN') return state;
      if (state === 'AUTHENTICATED') authenticated = true;
    } catch { /* Redirected or detached while checking. */ }
  }
  return authenticated && allowed(page.url()) ? 'AUTHENTICATED' : unknown;
}

/** Inspect the foreground surface without navigation, reloading, or changing focus. */
export async function inspectPortalSession(page, {
  portalOrigin = portalDefault, trustedLoginOrigins = loginDefaults, settleMs = 1400,
} = {}) {
  const origin = originOf(portalOrigin);
  const loginOrigins = [...new Set(trustedLoginOrigins.map(originOf).filter(Boolean))];
  if (!origin || page.isClosed()) return { state: unknown };
  const windowMs = Math.min(5000, Math.max(200, Number(settleMs) || 1400));
  const end = Date.now() + windowMs;
  let last = unknown;
  let since = Date.now();
  // Check near the end of the window too: prompt markup can briefly exist
  // while an already-authorized SSO flow automatically returns to the portal.
  do {
    const left = end - Date.now();
    if (left <= 0) break;
    let timeout;
    const state = await Promise.race([
      observe(page, origin, loginOrigins).catch(() => unknown),
      new Promise((resolve) => { timeout = setTimeout(() => resolve(unknown), Math.min(left, 500)); }),
    ]).finally(() => clearTimeout(timeout));
    if (state !== last) { since = Date.now(); last = state; }
    const remaining = end - Date.now();
    if (remaining <= 25) break;
    await delay(Math.min(120, remaining - 20));
  } while (Date.now() < end);
  const stable = Date.now() - since >= Math.min(350, windowMs * 0.45);
  return { state: stable ? last : unknown };
}
