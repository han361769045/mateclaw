import { access, lstat, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { chromium } from 'playwright-core';
import { readInquiryApiListing } from './api-list.mjs';
import { downloadCustomerAttachments } from './customer-files.mjs';
import { readInquiryDetail, returnToInquiryList } from './detail.mjs';
import { foregroundPage, inspectPortalSession } from './session-page.mjs';
import { SessionWatch } from './session-watch.mjs';
import { notifyLoginRequired } from './notify.mjs';

const ENTRY = 'https://gscm.foxconn.com/origin/';
const POLL_MS = 30_000;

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
  if (url.origin !== portalOrigin) return result('LOGIN_REQUIRED', '门户要求重新验证，请在工作站完成。');
  return null;
}

// Operate the existing authenticated tab so the portal keeps its sessionStorage
// and the salesperson's filters. The API reader triggers the page's own search.
export async function queryOpenPortalPage(page, options = {}, apiOrigin, listingOptions) {
  const portalOrigin = options.portalOrigin ?? new URL(ENTRY).origin;
  const blocked = await portalGuard(page, options, portalOrigin);
  if (blocked) return blocked;
  const url = new URL(page.url());
  const otherTabs = page.context().pages().filter(tab => tab !== page && !tab.isClosed());
  const atList = /^\/origin\/?$/u.test(url.pathname) && url.hash.split('?')[0] === '#/sale/inquiry/list';
  if (!atList && !(url.hash === '#/wel/index' && otherTabs.every(tab => originOf(tab.url()) === portalOrigin) &&
      await page.evaluate(openWelcomeListing, portalOrigin))) {
    return result('NEED_NAVIGATION', '请在门户中打开“销售协同 → 客户询价 → 厂商报价”，再次运行查询。');
  }
  return readInquiryApiListing(page, portalOrigin, apiOrigin, listingOptions);
}

function detailFailure(status, message) {
  return { status, message, materials: [], files: [], failures: [], attachmentWarnings: [] };
}

export async function readOpenInquiryDetail(page, inquiryNumber, outputDirectory, options = {}) {
  const portalOrigin = options.portalOrigin ?? new URL(ENTRY).origin;
  const blocked = await portalGuard(page, options, portalOrigin);
  if (blocked) return detailFailure(blocked.status, blocked.message);
  const result = await readInquiryDetail(page, inquiryNumber, options);
  if (result.status !== 'OK') return detailFailure(result.status);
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

/** The MCP instance and the local operator use the same browser for the company account. */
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

  constructor({ profile = profileDirectory(), entry = ENTRY, apiOrigin, headless = false, maintenance = {} } = {}) {
    this.profile = profile;
    this.entry = entry;
    this.origin = new URL(entry).origin;
    this.headless = headless;
    this.#apiOrigin = apiOrigin;
    this.#stateFile = join(profile, 'mateclaw-session-watch.json');
    this.#watchEnabled = maintenance.enabled ?? (process.env.GSCM_AUTO_RENEW?.trim().toLowerCase() !== 'false');
    this.#pollMs = maintenance.pollMs ?? POLL_MS;
    this.#quietMs = maintenance.quietMs ?? 120_000;
    this.#sessionOptions = { portalOrigin: this.origin,
      trustedLoginOrigins: maintenance.trustedLoginOrigins ?? ['https://sso.foxconn.com'],
      settleMs: maintenance.settleMs };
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
      const context = await chromium.launchPersistentContext(this.profile, {
        channel: 'chrome', headless: this.headless, acceptDownloads: false,
        viewport: null, timeout: 12_000,
      });
      this.#context = context;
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
    if (latest && originOf(latest.url()) === this.origin) this.#page = latest;
    if (!this.#page || this.#page.isClosed()) this.#page = latest || await this.#context.newPage();
    const page = this.#page;
    if (page.url() === 'about:blank' || page.url().startsWith('chrome-error:')) {
      await page.goto(this.entry, { waitUntil: 'domcontentloaded', timeout: 12_000 });
    }
    this.#restore = false;
    return page;
  }

  async #observe() {
    const page = this.#context?.pages().find(p => !p.isClosed());
    if (!page) return 'UNKNOWN';
    return (await inspectPortalSession(page, this.#sessionOptions)).state;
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
        return result('LOGIN_WINDOW_OPEN', '请在适配器工作站窗口按门户提示验证，再进入客户询价列表。');
      } catch (error) {
        return this.#failure(error);
      }
    });
  }

  listInquiries(listingOptions) {
    return this.#run(async () => {
      try {
        const page = await this.#window();
        const listing = await queryOpenPortalPage(page, this.#sessionOptions, this.#apiOrigin, listingOptions);
        if (listing.status === 'EXPIRED_FILTER' && (await this.#renew()) !== 'DEFERRED') {
          // Reload only a verified idle list so the portal may recompute its
          // default date window. A fixed historic filter stays operator-owned.
          return await queryOpenPortalPage(page, this.#sessionOptions, this.#apiOrigin, listingOptions);
        }
        return listing;
      } catch (error) {
        return this.#failure(error);
      }
    });
  }

  workflowDetail(row) {
    return this.#listedDetail(row.inquiryNumber, current => current.customer === row.customer && current.round === row.round, true);
  }

  openInquiry(inquiryNumber, authorized) {
    return this.#listedDetail(inquiryNumber, authorized, false);
  }

  #listedDetail(inquiryNumber, authorized, restoreList) {
    return this.#run(async () => {
      try {
        const page = await this.#window();
        const listing = await queryOpenPortalPage(page, this.#sessionOptions, this.#apiOrigin,
          { fullScan: true, stopAtNumber: inquiryNumber });
        if (listing.status !== 'OK') return listing;
        const current = listing.rows.find(item => item.inquiryNumber === inquiryNumber);
        if (!current || !await authorized(current)) {
          return detailFailure('NOT_ON_PAGE');
        }
        // The JSON response and the rendered rows may settle on different ticks.
        const link = page.locator('.el-table__body-wrapper tbody tr span.alink:visible')
          .and(page.getByText(inquiryNumber, { exact: true })).first();
        await link.waitFor({state:'visible', timeout:4500});
        try {
          const detail = await readInquiryDetail(page, inquiryNumber, {portalOrigin:this.origin, apiOrigin:this.#apiOrigin});
          if (!restoreList && detail.status === 'OK') await page.bringToFront();
          return detail;
        } finally {
          if (restoreList) await returnToInquiryList(page, inquiryNumber, this.origin);
        }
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
