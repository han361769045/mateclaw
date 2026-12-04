import { listFollowedInquiries, validTenant } from './preferences.mjs';
import { access, lstat, mkdir, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { chromium } from 'playwright-core';
import { readInquiryApiListing } from './api-list.mjs';
import { applyBrowserFilters } from './browser-filters.mjs';
import { downloadCustomerAttachments } from './customer-files.mjs';
import { onInquiryDetail, readInquiryDetail } from './detail.mjs';
import { foregroundPage, inspectPortalSession } from './session-page.mjs';
import { PortalIdentity } from './portal-identity.mjs';
import { SessionWatch } from './session-watch.mjs';
import { notifyLoginRequired } from './notify.mjs';

const ENTRY = 'https://gscm.foxconn.com/origin/';
const POLL_MS = 30_000;

export async function clearChromeLocks(profile) {
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    const path = join(profile, name);
    try {
      const file = await lstat(path);
      if (file.isSymbolicLink()) await unlink(path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

// Keep only the time of the last interaction in this document. No input contents
// or event payloads leave the page. Never instrument an identity-provider page.
function observeActivity(origin) {
  if (location.origin !== origin || window.__mateclawGscmActivity !== undefined) return;
  window.__mateclawGscmActivity = performance.now();
  const touched = (event) => { if (event.isTrusted) window.__mateclawGscmActivity = performance.now(); };
  for (const name of ['pointerdown', 'keydown', 'input', 'wheel']) {
    document.addEventListener(name, touched, { capture: true, passive: true });
  }
}

function inspectReloadSurface({ origin, quietMs }) {
  if (location.origin !== origin) return 'BUSY';
  const elapsed = performance.now() - window.__mateclawGscmActivity;
  if (!Number.isFinite(elapsed) || elapsed < quietMs) return 'BUSY';
  if (document.activeElement?.matches('input,textarea,select,[contenteditable="true"]')) return 'BUSY';
  const shown = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  if ([...document.querySelectorAll('dialog[open],[role="dialog"],[role="alertdialog"],.el-dialog,.el-message-box,.el-loading-mask,[aria-busy="true"]')].some(shown)) return 'BUSY';
  const path = (location.hash.replace(/^#\!?/, '') || location.pathname).split('?')[0].replace(/\/$/, '');
  const headers = [...document.querySelectorAll('thead th,[role="columnheader"]')].filter(shown)
    .map(el => (el.innerText || '').replace(/\s/gu, ''));
  if ((path === '/sale/inquiry/list' || path === '/origin' || path === '') &&
      headers.some(h => h === '询价单号' || h === '詢價單號') &&
      headers.some(h => ['报价状态', '報價狀態', '发布时间', '發布時間', '截止时间', '截止時間'].includes(h))) return 'LIST';
  return 'OTHER';
}

// GSCM's authenticated welcome page hides the sales menu until expanded. Its
// vendor quotation menu opens this same-document route in the current tab.
function openWelcomeListing(origin) {
  if (location.origin !== origin || !/^\/origin\/?$/u.test(location.pathname) ||
      location.hash !== '#/wel/index' || document.title.trim() !== '首页-全球供应链管理') return false;
  const visible = el => !el.closest('[hidden],[inert],[aria-hidden="true"]') &&
    el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const overlays = 'dialog[open],[role="dialog"],[role="alertdialog"],.el-message-box,.el-dialog,input[type="password"],input[autocomplete="one-time-code"],iframe,frame';
  if ([...document.querySelectorAll(overlays)].some(visible)) return false;
  const labels = el => (el.innerText || '').replace(/[\s\p{Co}]+/gu, '');
  const back = [...document.querySelectorAll('button,a,[role="button"]')].some(el => visible(el) && labels(el) === '返回工作台');
  const switchCompany = [...document.querySelectorAll('span,div,a,button,[role="button"]')]
    .some(el => el.childElementCount <= 1 && visible(el) && labels(el) === '切换公司');
  if (!back || !switchCompany) return false;
  location.hash = '/sale/inquiry/list';
  return true;
}

export function profileDirectory(env = process.env) {
  const base = env.GSCM_PROFILE_DIR || join(homedir(), '.mateclaw', 'gscm-rfq');
  if (!isAbsolute(base)) throw new Error('GSCM_PROFILE_DIR 需要使用绝对路径');
  // Always use a dedicated child, including when a custom directory is supplied.
  return join(base, 'portal-profile');
}

function result(status, message) {
  return { status, message, currentPageOnly: true, rows: [] };
}

function originOf(url) {
  try { return new URL(url).origin; } catch { return ''; }
}

async function portalGuard(page, options, portalOrigin) {
  const loginOrigins = options.trustedLoginOrigins ?? ['https://sso.foxconn.com'];
  const otherTabs = page.context().pages().filter(tab => tab !== page && !tab.isClosed());
  if (originOf(page.url()) !== portalOrigin ||
      otherTabs.some(tab => loginOrigins.includes(originOf(tab.url())))) {
    return result('LOGIN_REQUIRED', '请在工作站完成门户验证。');
  }
  if (await foregroundPage(page) !== page) {
    return result('NEED_NAVIGATION', '请在工作站完成当前窗口操作，再进入厂商报价列表。');
  }
  const session = await inspectPortalSession(page, { ...options, portalOrigin, trustedLoginOrigins: loginOrigins });
  if (session.state === 'INTERACTIVE_LOGIN') {
    return result('LOGIN_REQUIRED', '门户正在等待人工验证，请完成后再查。');
  }
  const url = new URL(page.url());
  if (url.origin !== portalOrigin || /^#\/(?:login|logout|sso)(?:[/?]|$)/iu.test(url.hash)) {
    return result('LOGIN_REQUIRED', '门户要求重新验证，请在工作站完成。');
  }
  return null;
}

function onInquiryList(url) {
  return /^\/origin\/?$/u.test(url.pathname) && url.hash.split('?')[0] === '#/sale/inquiry/list';
}

function canOpenListingFrom(url) {
  return /^\/origin\/?$/u.test(url.pathname) && /^#\/[A-Za-z]/.test(url.hash) &&
    !/(?:^|\/)(?:login|logout|sso|edit|add|create|report|quote|submit|draft)(?:[/?]|$)/iu.test(url.hash);
}

function openVendorListing(href) {
  if (location.href !== href) return 'NEED_NAVIGATION';
  const shown = el => !el.closest('[hidden],[inert],[aria-hidden="true"]') &&
    el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  if ([...document.querySelectorAll('input[type="password"],input[autocomplete="one-time-code"]')].some(shown)) return 'LOGIN_REQUIRED';
  if ([...document.querySelectorAll('dialog[open],[role="dialog"],[role="alertdialog"],.el-message-box,.el-dialog')].some(shown) ||
      document.activeElement?.matches('textarea:not([readonly]),input:not([readonly]),[contenteditable="true"]') ||
      [...document.querySelectorAll('button,[role="button"]')].some(el => shown(el) &&
        /^(?:保存|暂存|提交|确认报价|提交报价|送审|Save|Submit)$/iu.test((el.innerText ?? '').trim()))) return 'BUSY';
  location.hash = '/sale/inquiry/list';
  return 'OK';
}

async function preferSimplifiedChinese(page, origin) {
  const url = new URL(page.url());
  if (url.origin !== origin || !/^\/origin\/?$/u.test(url.pathname) || (url.hash && !/^#\/login(?:[/?]|$)/u.test(url.hash))) return;
  const selector = page.locator('.ln-lang:visible');
  const chinese = /^(?:中文简体|简体中文)$/u;
  try {
    await selector.waitFor({ state: 'visible', timeout: 4000 });
    if (await selector.filter({ hasText: chinese }).count()) return;
    if (await page.locator('input:focus,textarea:focus').count()) return;
    await selector.hover({ timeout: 1200 });
    await page.locator('.el-dropdown-menu:visible').getByText(chinese).click({ timeout: 2000 });
    await selector.filter({ hasText: chinese }).waitFor({ state: 'visible', timeout: 5000 });
  } catch { /* Chrome starts with zh-CN even when the portal language menu is unavailable. */ }
}

// Keep navigation in the same authenticated portal tab and use its own search.
export async function queryOpenPortalPage(page, options = {}, apiOrigin, listingOptions) {
  const portalOrigin = options.portalOrigin ?? new URL(ENTRY).origin;
  const blocked = await portalGuard(page, options, portalOrigin);
  if (blocked) return blocked;
  const evidence = options.identity?.check(page);
  if (evidence && evidence.status !== 'OK') return result(evidence.status);
  const url = new URL(page.url());
  if (!onInquiryList(url)) {
    const verifiedPortalPage = evidence?.status === 'OK' && canOpenListingFrom(url);
    if (onInquiryDetail(url.href, portalOrigin) || verifiedPortalPage) {
      const status = await page.evaluate(openVendorListing, url.href);
      if (status !== 'OK') return result(status);
    } else {
      const otherTabs = page.context().pages().filter(tab => tab !== page && !tab.isClosed());
      if (url.hash !== '#/wel/index' || !otherTabs.every(tab => originOf(tab.url()) === portalOrigin) ||
          !await page.evaluate(openWelcomeListing, portalOrigin)) {
        return result('NEED_NAVIGATION', '请在门户中打开“销售协同 → 客户询价 → 厂商报价”，再次运行查询。');
      }
    }
    await page.waitForURL(current => current.origin === portalOrigin && onInquiryList(current),
      { waitUntil: 'commit', timeout: 3000 }).catch(() => {});
    if (evidence && options.identity.check(page) !== evidence) return result('IDENTITY_UNVERIFIED');
  }
  const applied = await applyBrowserFilters(page, listingOptions?.filters, listingOptions?.stopAtNumber,
    listingOptions?.keepListingDates);
  if (applied.status !== 'OK') return result(applied.status);
  if (evidence && options.identity.check(page) !== evidence) return result('IDENTITY_UNVERIFIED');
  const listing = await readInquiryApiListing(page, portalOrigin, apiOrigin, { ...listingOptions, expectedFilters: applied.expected });
  if (evidence && listing.status === 'OK' && options.identity.check(page) !== evidence) {
    return result('IDENTITY_UNVERIFIED');
  }
  return listing.status === 'OK' && evidence?.tenantId ? { ...listing, tenantId: evidence.tenantId,
    ...evidence.tenantName && { tenantName: evidence.tenantName } } : listing;
}

function detailFailure(status, message) {
  return { status, message, materials: [], files: [], failures: [], attachmentWarnings: [] };
}

export async function readOpenInquiryDetail(page, inquiryNumber, outputDirectory, options = {}) {
  const portalOrigin = options.portalOrigin ?? new URL(ENTRY).origin;
  const blocked = await portalGuard(page, options, portalOrigin);
  if (blocked) return detailFailure(blocked.status, blocked.message);
  const evidence = options.identity?.check(page);
  if (evidence && evidence.status !== 'OK') return detailFailure(evidence.status);
  const result = await readInquiryDetail(page, inquiryNumber, options);
  if (result.status !== 'OK') return detailFailure(result.status);
  if (evidence && options.identity.check(page) !== evidence) return detailFailure('IDENTITY_UNVERIFIED');
  // readInquiryDetail matches the visible inquiry number to the detail response
  // and validates the identifier before it becomes a directory component.
  const directory = outputDirectory ?? join(homedir(), 'Downloads', 'GSCM询价', inquiryNumber, '客户附件');
  const { inquiry, source, materials, attachmentWarnings, attachments } = result;
  let downloaded;
  try {
    downloaded = await downloadCustomerAttachments(attachments, directory);
  } catch {
    downloaded = { files: [], failures: attachments.map(({ name, line, scope }) =>
      ({ name, line, scope, reason: 'DESTINATION_UNAVAILABLE' })) };
  }
  return { status: 'OK', source, inquiry, materials, attachmentWarnings, ...downloaded };
}

/** The MCP instance and its desktop operator use the same dedicated portal browser. */
export class SharedPortal {
  #context;
  #page;
  #apiOrigin;
  #queue = Promise.resolve();
  #timer;
  #monitoring = false;
  #restore = true;
  #stateFile;
  #watch;
  #sessionOptions;
  #quietMs;
  #pollMs;
  #watchEnabled;
  #recoverChromeLocks;
  #loginTenant;
  #confirmedTenantId;
  #openedTenantSelector = new WeakSet();
  #selectedLoginTenant = new WeakSet();

  constructor({ profile = profileDirectory(), entry = ENTRY, apiOrigin, headless = false,
    maintenance = {}, expectedIdentity, enrollment = false, recoverChromeLocks = false, loginTenant } = {}) {
    this.profile = profile;
    this.entry = entry;
    this.origin = new URL(entry).origin;
    this.headless = headless;
    this.#recoverChromeLocks = recoverChromeLocks;
    this.#apiOrigin = apiOrigin;
    if (loginTenant != null && !validTenant(loginTenant)) throw new Error('GSCM 登录租户无效。');
    this.#loginTenant = loginTenant;
    this.#stateFile = join(profile, 'mateclaw-session-watch.json');
    this.#watchEnabled = maintenance.enabled ?? (process.env.GSCM_AUTO_RENEW?.trim().toLowerCase() !== 'false');
    this.#pollMs = maintenance.pollMs ?? POLL_MS;
    this.#quietMs = maintenance.quietMs ?? 120_000;
    this.#sessionOptions = { portalOrigin: this.origin,
      trustedLoginOrigins: maintenance.trustedLoginOrigins ?? ['https://sso.foxconn.com'],
      settleMs: maintenance.settleMs };
    if (expectedIdentity || enrollment) {
      this.#sessionOptions.identity = new PortalIdentity(expectedIdentity, { portalOrigin: this.origin, apiOrigin, enrollment });
    }
    this.#watch = new SessionWatch({
      stateFile: this.#stateFile, clock: maintenance.clock,
      renewAfterMs: maintenance.renewAfterMs, retryMs: maintenance.retryMs, confirmMs: maintenance.confirmMs,
      notify: maintenance.notify ?? notifyLoginRequired,
      inspect: () => this.#observe(), renew: () => this.#renew(),
    });
  }

  #run(action) {
    // No second browser, navigation or reload while another request is in progress.
    const promise = this.#queue.then(action);
    this.#queue = promise.catch(() => {});
    return promise;
  }

  async #window() {
    if (!this.#context) {
      await mkdir(this.profile, { recursive: true, mode: 0o700 });
      const info = await lstat(this.profile);
      if (!info.isDirectory() || (process.platform !== 'win32' &&
          ((info.mode & 0o077) !== 0 || info.uid !== process.getuid()))) {
        throw new Error('PROFILE_ACCESS');
      }
      if (this.#recoverChromeLocks) {
        // The supervisor exclusively owns the volume and stopped the previous
        // worker for this profile before spawning this process.
        await clearChromeLocks(this.profile);
        this.#recoverChromeLocks = false;
      }
      const desktop = process.env.GSCM_DESKTOP_ENABLED === 'true';
      const { GSCM_SCREEN_WIDTH = '1440', GSCM_SCREEN_HEIGHT = '900' } = process.env;
      const context = await chromium.launchPersistentContext(this.profile, {
        channel: 'chrome', headless: this.headless, acceptDownloads: false,
        locale: 'zh-CN',
        viewport: null, timeout: 12_000,
        args: desktop ? ['--window-position=0,0', `--window-size=${GSCM_SCREEN_WIDTH},${GSCM_SCREEN_HEIGHT}`] : undefined,
        env: desktop
          ? Object.fromEntries(['DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'HOME', 'PATH', 'LANG', 'TZ']
            .filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]))
          : undefined,
      });
      this.#context = context;
      this.#sessionOptions.identity?.observe(context);
      if (this.#watchEnabled) await context.addInitScript(observeActivity, this.origin);
      context.on('close', () => {
        if (this.#context === context) {
          this.#context = undefined;
          this.#page = undefined;
        }
      });
    }
    // SSO may finish in the original tab or leave a new portal tab open.
    const pages = this.#context.pages().filter(p => !p.isClosed());
    const latest = pages.at(-1);
    const active = latest && await foregroundPage(latest);
    if (active && originOf(active.url()) === this.origin) this.#page = active;
    else if (latest && originOf(latest.url()) === this.origin) this.#page = latest;
    if (!this.#page || this.#page.isClosed()) this.#page = latest || await this.#context.newPage();
    const page = this.#page;
    if (page.url() === 'about:blank' || page.url().startsWith('chrome-error:')) {
      const options = this.#sessionOptions.identity
        ? { waitUntil: 'commit', timeout: 35_000 }
        : { waitUntil: 'domcontentloaded', timeout: 12_000 };
      await page.goto(this.entry, options);
    }
    this.#restore = false;
    return page;
  }

  async #observe() {
    const page = this.#context?.pages().find(p => !p.isClosed());
    if (!page) return 'UNKNOWN';
    const identity = this.#sessionOptions.identity;
    const active = identity ? await foregroundPage(page) : page;
    if (!active) return 'UNKNOWN';
    const { state } = await inspectPortalSession(active, this.#sessionOptions);
    if (state !== 'AUTHENTICATED' || !identity) return state;
    const { status } = identity.check(active);
    if (status === 'ACCOUNT_MISMATCH') return 'INTERACTIVE_LOGIN';
    return status === 'OK' ? 'AUTHENTICATED' : 'UNKNOWN';
  }

  authorizationStatus(account, requestedTenantId) {
    return this.#run(async () => {
      const page = this.#context?.pages().find(tab => !tab.isClosed());
      const active = page && await foregroundPage(page);
      const identity = this.#sessionOptions.identity;
      if (!active || !identity || originOf(active.url()) !== this.origin) return { status: 'pending' };
      const evidence = identity.check(active);
      if (evidence.legacyTenantMismatch) {
        await this.#openTenantSelector(active);
        return { status: 'legacy_tenant' };
      }
      if (evidence.status === 'ACCOUNT_MISMATCH') return { status: 'mismatch' };
      if (!['OK', 'AWAITING_BINDING'].includes(evidence.status)) return { status: 'pending' };
      if (this.#loginTenant === null) {
        if (this.#confirmedTenantId !== evidence.tenantId) this.#confirmedTenantId = undefined;
        if (!this.#confirmedTenantId || requestedTenantId !== undefined) {
          if (await this.#dialogs(active).count() || identity.check(active) !== evidence ||
              !canOpenListingFrom(new URL(active.url()))) return { status: 'pending' };
          if (requestedTenantId !== undefined) {
            if (requestedTenantId !== evidence.tenantId) return { status: 'pending' };
            this.#confirmedTenantId = requestedTenantId;
            return { status: 'tenant_selected' };
          }
          if (await this.#openTenantSelector(active)) return { status: 'pending' };
          return { status: 'choose_tenant', tenant: { id: evidence.tenantId,
            ...evidence.tenantName && { name: evidence.tenantName } } };
        }
      } else if (requestedTenantId !== undefined) return { status: 'pending' };
      if (this.#loginTenant && evidence.tenantId !== this.#loginTenant.id) {
        if (!account) await this.#selectLoginTenant(active);
        return { status: 'pending' };
      }
      const location = new URL(active.url());
      if (!onInquiryList(location)) {
        const onlyPortalTabs = () => active.context().pages().every(tab => tab === active || originOf(tab.url()) === this.origin);
        if (!onlyPortalTabs()) return { status: 'pending' };
        const fromWelcome = location.hash === '#/wel/index' && await active.evaluate(openWelcomeListing, this.origin);
        if (!fromWelcome) {
          if (!canOpenListingFrom(location)) return { status: 'pending' };
          const session = await inspectPortalSession(active, this.#sessionOptions);
          if (session.state !== 'AUTHENTICATED' || identity.check(active) !== evidence ||
              await foregroundPage(active) !== active || !onlyPortalTabs() ||
              await active.evaluate(openVendorListing, location.href) !== 'OK') return { status: 'pending' };
        }
      }
      const visible = await inspectPortalSession(active, this.#sessionOptions);
      if (visible.state !== 'AUTHENTICATED' || identity.check(active) !== evidence || !onInquiryList(new URL(active.url()))) {
        return { status: 'pending' };
      }
      if (account) return { status: identity.bind(active, account) ? 'verified' : 'mismatch' };
      return { status: evidence.status === 'OK' ? 'verified' : 'approval',
        ...evidence.account && { account: evidence.account } };
    });
  }

  #dialogs(page) {
    return page.locator('dialog[open]:visible,[role="dialog"]:visible,[role="alertdialog"]:visible,.el-dialog:visible,.el-message-box:visible');
  }

  async #openTenantSelector(page) {
    if (this.#openedTenantSelector.has(page) || new URL(page.url()).hash !== '#/wel/index' ||
        await this.#dialogs(page).count()) return false;
    const label = { name: /^(?:切换|切換)公司$/u };
    const switcher = page.getByRole('button', label).or(page.getByRole('link', label));
    if (await switcher.count() !== 1) return false;
    this.#openedTenantSelector.add(page);
    return switcher.click({ timeout: 750 }).then(() => true, () => false);
  }

  async #selectLoginTenant(page) {
    const dialogs = this.#dialogs(page);
    const dialog = dialogs.filter({ has: page.getByText(/^(?:请)?(?:选择|選擇|切换|切換)公司$/u) });
    if (this.#loginTenant.name && !this.#selectedLoginTenant.has(page) && await dialog.count() === 1) {
      const label = { name: this.#loginTenant.name, exact: true };
      const match = dialog.getByRole('button', label).or(dialog.getByRole('option', label)).or(dialog.getByRole('radio', label));
      if (await match.count() === 1) {
        this.#selectedLoginTenant.add(page);
        await match.click({ timeout: 750 }).catch(() => {});
      }
    } else await this.#openTenantSelector(page);
  }

  async #renew() {
    const first = this.#context?.pages().find(p => !p.isClosed());
    if (!first) return 'DEFERRED';
    const page = await foregroundPage(first);
    if (!page || originOf(page.url()) !== this.origin) return 'DEFERRED';
    // A second user might have started verifying in another tab. A reload of
    // its opener can cancel that flow even when the challenge has lost focus.
    if (this.#context.pages().some(p => !p.isClosed() && p !== page &&
        this.#sessionOptions.trustedLoginOrigins.includes(originOf(p.url())))) return 'DEFERRED';
    const frames = [];
    for (const frame of page.frames()) {
      if (frame !== page.mainFrame()) {
        const element = await frame.frameElement();
        try { if (!await element.isVisible()) continue; } finally { await element.dispose(); }
      }
      if (originOf(frame.url()) !== this.origin) return 'DEFERRED';
      await frame.evaluate(observeActivity, this.origin);
      const kind = await frame.evaluate(inspectReloadSurface, { origin: this.origin, quietMs: this.#quietMs });
      if (kind === 'BUSY') return 'DEFERRED';
      if (kind === 'LIST') frames.push(frame);
    }
    if (frames.length !== 1) return 'DEFERRED';
    // Reopen only the idle, recognized list. The portal owns any silent SSO
    // refresh. Keep the outer shell intact when the list is in an iframe.
    if (frames[0] === page.mainFrame()) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 10_000 });
    } else {
      const frame = frames[0];
      await Promise.all([frame.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10_000 }),
        frame.evaluate(() => location.reload())]);
    }
    return this.#observe();
  }

  // No profile is created merely by starting an MCP configuration or discovering
  // its tools. A previously monitored profile can resume after a service restart.
  checkSession() {
    return this.#run(async () => {
      if (!this.#context) {
        if (!this.#restore) return;
        try {
          await access(this.#stateFile);
          await this.#window();
        } catch { return; }
      }
      return this.#watch.tick();
    });
  }

  startMaintenance() {
    if (this.#monitoring || !this.#watchEnabled) return;
    this.#monitoring = true;
    const schedule = () => {
      if (!this.#monitoring) return;
      this.#timer = setTimeout(async () => {
        try { await this.checkSession(); }
        catch { console.error('GSCM 会话巡检暂时不可用，将在下一轮重试。'); }
        finally { schedule(); }
      }, this.#pollMs);
      this.#timer.unref();
    };
    schedule();
  }

  #failure(error) {
    if (/ProcessSingleton|SingletonLock|profile.*in use|user data directory is already in use/i.test(String(error))) {
      return result('BUSY', '专用浏览器目录正在使用，请在当前已启动的适配器中操作。');
    }
    if (error?.message === 'PROFILE_ACCESS') {
      return result('UNAVAILABLE', '专用浏览器目录需要归当前系统用户所有，并仅供该用户访问。');
    }
    return result('UNAVAILABLE', '请检查工作站的 Chrome、图形桌面、网络和专用目录，再重试。');
  }

  openLogin() {
    return this.#run(async () => {
      try {
        const page = await this.#window();
        // Keep an ongoing SMS/QR/SSO prompt alive, including a separate SSO popup.
        const front = this.#context.pages().filter(p => !p.isClosed()).at(-1) || page;
        await front.bringToFront();
        await preferSimplifiedChinese(front, this.origin);
        return result('LOGIN_WINDOW_OPEN', '请在适配器工作站窗口按门户提示完成登录和验证。');
      } catch (error) {
        return this.#failure(error);
      }
    });
  }

  listInquiries(listingOptions) {
    return this.#run(async () => {
      try {
        const page = await this.#window();
        const list = options => queryOpenPortalPage(page, this.#sessionOptions, this.#apiOrigin, options);
        if (listingOptions?.inquirers) return await listFollowedInquiries(listingOptions, list, Date.now() + 53_000);
        return await list(listingOptions);
      } catch (error) {
        return this.#failure(error);
      }
    });
  }

  openInquiry(inquiryNumber, authorized, filters, keepListingDates = true) {
    return this.#run(async () => {
      try {
        const page = await this.#window();
        const listing = await queryOpenPortalPage(page, this.#sessionOptions, this.#apiOrigin,
          { fullScan: true, stopAtNumber: inquiryNumber, filters, keepListingDates });
        if (listing.status !== 'OK') return listing;
        const current = listing.rows.find(item => item.inquiryNumber === inquiryNumber);
        if (!current || !await authorized(current)) {
          return detailFailure('NOT_ON_PAGE');
        }
        const identity = this.#sessionOptions.identity;
        const evidence = identity?.check(page);
        if (evidence && evidence.status !== 'OK') return detailFailure(evidence.status);
        if (evidence && evidence.tenantId !== listing.tenantId) return detailFailure('PAGE_CHANGED');
        // The JSON response and the rendered rows may settle on different ticks.
        const link = page.locator('.el-table__body-wrapper tbody tr span.alink:visible')
          .and(page.getByText(inquiryNumber, { exact: true })).first();
        await link.waitFor({state:'visible', timeout:4500});
        try {
          await page.locator('.el-loading-mask:visible').first().waitFor({state:'hidden', timeout:4500});
        } catch {
          return detailFailure('BUSY');
        }
        if (evidence && identity.check(page) !== evidence) return detailFailure('IDENTITY_UNVERIFIED');
        const detail = await readInquiryDetail(page, inquiryNumber, {portalOrigin:this.origin, apiOrigin:this.#apiOrigin});
        if (evidence && identity.check(page) !== evidence) return detailFailure('IDENTITY_UNVERIFIED');
        if (detail.status === 'OK') await page.bringToFront();
        return detail.status === 'OK' && evidence?.tenantId ? { ...detail, tenantId: evidence.tenantId } : detail;
      } catch (error) {
        return this.#failure(error);
      }
    });
  }

  inquiryDetail(inquiryNumber, outputDirectory) {
    return this.#run(async () => {
      try {
        const page = await this.#window();
        return await readOpenInquiryDetail(page, inquiryNumber, outputDirectory,
          { ...this.#sessionOptions, apiOrigin: this.#apiOrigin });
      } catch (error) {
        const failure = this.#failure(error);
        return detailFailure(failure.status, failure.message);
      }
    });
  }

  close() {
    this.#monitoring = false;
    clearTimeout(this.#timer);
    return this.#run(async () => { await this.#context?.close(); });
  }
}
