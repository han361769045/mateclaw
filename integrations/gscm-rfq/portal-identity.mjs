import { createHash } from 'node:crypto';

export const loginInfoPath = '/blade-user/v2/client/login-info';
const portalAccountId = /^[0-9]{1,64}$/u;

export function validPortalAccountId(value) {
  return typeof value === 'string' && portalAccountId.test(value);
}

export function validPortalLoginAccount(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    value.trim() === value && !/\p{Cc}/u.test(value);
}

export function validTenantName(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 120 &&
    value === value.trim() && !/\p{Cc}/u.test(value);
}

function portalOriginOf(url) {
  return URL.parse(url)?.origin;
}

function pageFor(request) {
  try {
    const frame = request.frame();
    return frame === frame.page().mainFrame() ? frame.page() : null;
  } catch {
    // Service worker requests and detached frames cannot prove the current page's identity.
    return null;
  }
}

export function verifyExpectedIdentity(expected) {
  const { account, tenantId, id, proof } = expected ?? {};
  if (account !== undefined) {
    if (!validPortalLoginAccount(account) || tenantId || id || proof) throw new Error('GSCM 登录账号绑定无效。');
    return user => user.account === account;
  }
  if (validPortalAccountId(tenantId) && validPortalAccountId(id) && !proof) {
    return user => user.tenantId === tenantId && user.id === id;
  }
  if (!tenantId && !id && /^[a-f0-9]{32}:[a-f0-9]{24}$/u.test(proof ?? '')) {
    const [salt, fingerprint] = proof.split(':');
    return user => createHash('sha256').update(`gscm-id-check:${salt}:`)
      .update(JSON.stringify(['pair', user.tenantId, user.id])).digest('hex').slice(0, 24) === fingerprint;
  }
  throw new Error('个人 Adapter 需要明确配置 GSCM 登录账号或有效的历史绑定。');
}

export class PortalIdentity {
  #evidence = new WeakMap();
  #identityRequests = new WeakMap();
  #matches;
  #legacy;
  #legacyTenantId;
  #portalOrigin;
  #apiOrigin;

  constructor(expected, { portalOrigin, apiOrigin = 'https://scapi.foxconn.com', enrollment = false }) {
    this.#matches = enrollment ? null : verifyExpectedIdentity(expected);
    this.#legacy = !enrollment && expected.account === undefined;
    this.#legacyTenantId = this.#legacy && expected.tenantId;
    this.#portalOrigin = portalOrigin;
    this.#apiOrigin = apiOrigin;
  }

  observe(context) {
    const watchNavigation = page => {
      page.on('framenavigated', frame => {
        if (frame !== page.mainFrame()) return;
        const url = URL.parse(frame.url());
        const route = url?.hash.split('?')[0];
        if (url?.origin !== this.#portalOrigin || /login|logout|sso/i.test(route ?? '')) {
          this.#evidence.delete(page);
        }
      });
    };
    context.pages().forEach(watchNavigation);
    context.on('page', watchNavigation);
    context.on('request', request => {
      const page = pageFor(request);
      if (!page) return;
      if (request.isNavigationRequest()) this.#evidence.delete(page);
      const url = URL.parse(request.url());
      if (portalOriginOf(page.url()) !== this.#portalOrigin || url?.origin !== this.#apiOrigin ||
          url.pathname !== loginInfoPath || url.username || url.password || url.search || url.hash ||
          request.method() !== 'POST' || request.redirectedFrom()) return;
      for (const other of context.pages()) {
        if (other !== page) this.#evidence.delete(other);
      }
      const evidence = { status: 'IDENTITY_UNVERIFIED' };
      this.#identityRequests.set(request, { page, evidence });
      this.#evidence.set(page, evidence);
    });
    context.on('response', response => {
      const pending = this.#identityRequests.get(response.request());
      if (!pending || response.status() !== 200) return;
      void this.#confirm(response, pending);
    });
  }

  async #confirm(response, { page, evidence }) {
    try {
      const payload = await response.json();
      const user = payload?.data?.user;
      if (this.#evidence.get(page) !== evidence || portalOriginOf(page.url()) !== this.#portalOrigin ||
          (payload?.success !== true && payload?.code !== 200) || payload?.success === false) return;
      if (!validPortalAccountId(user?.tenantId) || (this.#legacy
        ? !validPortalAccountId(user?.id) : !validPortalLoginAccount(user?.account))) return;
      if (this.#matches) {
        evidence.status = this.#matches(user) ? 'OK' : 'ACCOUNT_MISMATCH';
        if (this.#legacyTenantId && evidence.status === 'ACCOUNT_MISMATCH' && user.tenantId !== this.#legacyTenantId) {
          evidence.legacyTenantMismatch = true;
        }
        if (this.#legacy && evidence.status === 'OK' && validPortalLoginAccount(user.account)) {
          evidence.account = { account: user.account };
        }
      } else {
        evidence.status = 'AWAITING_BINDING';
        evidence.account = { account: user.account };
      }
      evidence.tenantId = user.tenantId;
      if (validTenantName(user.corpName)) evidence.tenantName = user.corpName;
    } catch {
      // An absent or unreadable response leaves this page unverified.
    }
  }

  check(page) {
    return this.#evidence.get(page) ?? { status: 'IDENTITY_UNVERIFIED' };
  }

  bind(page, expected) {
    const evidence = this.#evidence.get(page);
    const matches = verifyExpectedIdentity(expected);
    if (!evidence?.account || !matches(evidence.account)) return false;
    this.#matches = matches;
    this.#legacy = false;
    this.#legacyTenantId = undefined;
    evidence.status = 'OK';
    delete evidence.account;
    return true;
  }
}
