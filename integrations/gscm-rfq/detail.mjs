import { setTimeout as delay } from 'node:timers/promises';

const portal = 'https://gscm.foxconn.com';
const api = 'https://scapi.foxconn.com';
const listRoute = '/sale/inquiry/list';
const detailRoute = '/sale/inquiry/detail';
const detailEndpoint = '/mmcloud-rfq/bid/info/inquiry/detail';
const failed = status => ({ status, materials: [], attachments: [] });

function portalRoute(raw, origin) {
  const url = URL.parse(raw);
  if (url?.origin !== origin || !/^\/origin\/?$/u.test(url.pathname)) return {};
  const [path, query = ''] = url.hash.slice(1).split('?');
  return { path, id: new URLSearchParams(query).get('id') };
}

// This is the inquiry-number link, distinct from the row's bidding action buttons.
function locateInquiry({ sourceNumber, origin, click }) {
  if (location.origin !== origin || location.hash.slice(1).split('?')[0] !== '/sale/inquiry/list') return { status: 'NEED_NAVIGATION' };
  const shown = el => el.getClientRects().length && !el.closest('[hidden],[aria-hidden="true"]') && getComputedStyle(el).visibility !== 'hidden';
  const text = el => (el?.innerText || '').trim();
  if ([...document.querySelectorAll('dialog[open],[role="dialog"],.el-message-box,.el-dialog,.el-loading-mask')].some(shown)) return { status: 'BUSY' };
  const candidates = [];
  for (const table of document.querySelectorAll('.el-table')) {
    const cells = [...table.querySelectorAll('.el-table__header-wrapper thead tr:last-child th')];
    const index = label => cells.findIndex(cell => shown(cell) && label.includes(text(cell)));
    const bill = index(['询价单号','詢價單號']), customer = index(['客戶','客户']);
    if (bill < 0 || customer < 0) continue;
    for (const tr of table.querySelectorAll('.el-table__body-wrapper tbody > tr')) {
      if (!shown(tr)) continue;
      for (const link of tr.cells[bill]?.querySelectorAll('span.alink') || []) {
        if (shown(link) && text(link) === sourceNumber && text(tr.cells[customer])) {
          candidates.push({ link, customer: text(tr.cells[customer]) });
        }
      }
    }
  }
  if (candidates.length !== 1) return { status: candidates.length ? 'PAGE_CHANGED' : 'NOT_ON_PAGE' };
  if (click) candidates[0].link.click();
  return { status: 'OK', customer: candidates[0].customer };
}

function string(value) {
  if (typeof value === 'string') return value.trim();
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}

function addFiles(list, scope, line, attachments) {
  if (list == null || list === '') return;
  if (typeof list === 'string') list = JSON.parse(list);
  if (!Array.isArray(list)) throw Error('Invalid customer attachment list');
  for (const file of list) {
    const name = string(file?.fileName) || string(file?.name);
    const url = string(file?.fileUrl);
    attachments.push({ name, url, scope, line });
  }
}

function hasFileReference(value) {
  if (value == null) return false;
  if (Array.isArray(value)) return value.length > 0;
  return !['', '[]', 'null'].includes(string(value));
}

function requiredFields(material) {
  const raw = material.other ?? material.otherContent;
  if (!raw) return { requiredFields: [] };
  try {
    const groups = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(groups)) throw Error('Unknown customer terms');
    const fields = [];
    for (const group of groups) {
      if (!Array.isArray(group?.item_list)) throw Error('Unknown customer fields');
      for (const field of group.item_list) {
        if (![true, 1, '1'].includes(field?.required)) continue;
        const label = string(field.description);
        if (!label) throw Error('Unlabelled customer field');
        fields.push({ key: string(field.key), label, type: string(field.data_type) });
      }
    }
    return { requiredFields: fields };
  } catch { return { requiredFields: [], requirementsUnparsed: true }; }
}

function existingDetail({ sourceNumber, internalNumber }) {
  const shown = el => el.getClientRects().length && !el.closest('[hidden],[aria-hidden="true"]') && getComputedStyle(el).visibility !== 'hidden';
  const text = el => (el?.innerText || '').trim();
  if ([...document.querySelectorAll('dialog[open],[role="dialog"],.el-dialog,.el-message-box,input[type="password"],input[autocomplete="one-time-code"]')].some(shown)) return null;
  const title = [...document.querySelectorAll('h2.page-title')].filter(shown);
  if (title.length !== 1 || !['客户询价详情', '客戶詢價詳情'].includes(text(title[0]))) return null;
  const fields = new Map();
  for (const label of document.querySelectorAll('.detail-box .el-form-item__label')) {
    if (!shown(label)) continue;
    const value = label.closest('.el-form-item')?.querySelector('.el-form-item__content');
    if (value && shown(value)) fields.set(text(label).replace(/[：:]$/u, '').trim(), text(value));
  }
  if ((fields.get('询价单号') || fields.get('詢價單號')) !== sourceNumber ||
      (fields.get('询价编号') || fields.get('詢價編號')) !== internalNumber) return null;
  return fields.get('客戶') || fields.get('客户') || null;
}

export function parseInquiryDetail(json, sourceNumber, internalNumber, customer) {
  if (json?.code === 401 || json?.code === 403) return failed('LOGIN_REQUIRED');
  if (json?.success !== true || json.code !== 200) return failed('UNAVAILABLE');
  const head = json.data;
  if (!internalNumber || head?.sourceBillNo !== sourceNumber || head.billNo !== internalNumber ||
      !string(head.companyName) ||
      (customer && string(head.companyName) !== customer) || !Array.isArray(head.productList)) return failed('PAGE_CHANGED');
  const inquiry = { inquiryNumber: sourceNumber, customer: string(head.companyName), title: string(head.billTitle),
    taxIncluded: ({ '1':'含税', '0':'未税' })[string(head.priceContainTaxFlag)] || '', taxRate: string(head.taxRate),
    publishedAt: string(head.publishTime), deadline: string(head.endDate), round: string(head.round),
    currency: string(head.quoteCurrencyCode) || string(head.quoteCurrency), deliveryPoint: string(head.deliveryPoint),
    deliveryType: string(head.deliveryType), paymentTerms: string(head.paymentTerms), notes: string(head.inquiryDescription) };
  const materials = [], attachments = [], lineNumbers = new Set(), attachmentWarnings = [];
  try {
    addFiles(head.inquiryFileList, 'inquiry', null, attachments);
    addFiles(head.quoteCommitmentLetterList, 'customerCommitmentTemplate', null, attachments);
    if (hasFileReference(head.quoteCommitmentLetter) && !head.quoteCommitmentLetterList?.length) attachmentWarnings.push({scope:'customerCommitmentTemplate',line:null});
    for (const material of head.productList) {
      if (!material || (material.billNo && material.billNo !== internalNumber)) return failed('PAGE_CHANGED');
      const line = string(material.item);
      if (!line || lineNumbers.has(line) || (!string(material.productCode) && !string(material.productName))) return failed('PAGE_CHANGED');
      lineNumbers.add(line);
      materials.push({ line, code: string(material.productCode), name: string(material.productName),
        spec: string(material.productScale), description: string(material.productDesc), quantity: string(material.inquiryQty),
        unit: string(material.unitName), brand: string(material.brandName), notes: string(material.description),
        currency: string(material.quoteCurrency), paymentTerms: string(material.payTerm), ...requiredFields(material) });
      addFiles(material.fileList, 'material', line, attachments);
      if (hasFileReference(material.files) && !material.fileList?.length) attachmentWarnings.push({scope:'material',line});
    }
  } catch { return failed('PAGE_CHANGED'); }
  return { status:'OK', source:'portal-detail-api', inquiry, materials, attachments, attachmentWarnings };
}

// A fresh request must originate in the active portal tab. Its internal number and the
// customer-visible identifier in the JSON both have to match the opened inquiry.
export async function readInquiryDetail(page, sourceNumber, { portalOrigin = portal, apiOrigin = api, timeout = 30000 } = {}) {
  if (typeof sourceNumber !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/u.test(sourceNumber)) return failed('INVALID_INQUIRY');
  const route = portalRoute(page.url(), portalOrigin);
  if (![listRoute, detailRoute].includes(route.path)) return failed('NEED_NAVIGATION');
  let customer = '';
  if (route.path === listRoute) {
    const item = await page.evaluate(locateInquiry,{origin: portalOrigin,sourceNumber,click:false});
    if (item.status !== 'OK') return failed(item.status);
    customer = item.customer;
  } else {
    if (!route.id) return failed('NEED_NAVIGATION');
    customer = await page.evaluate(existingDetail, { sourceNumber, internalNumber: route.id });
    if (!customer) return failed('NEED_NAVIGATION');
  }
  const requests = new Set();
  let finish;
  const ready = new Promise(resolve => { finish = resolve; });
  function onRequest(request) {
    try {
      if (request.frame() !== page.mainFrame() || request.method() !== 'GET' || !['xhr','fetch'].includes(request.resourceType())) return;
      const url = URL.parse(request.url());
      if (url?.origin === apiOrigin && url.pathname === detailEndpoint && !url.username && !url.password &&
          url.searchParams.getAll('inquiryBillNo').length === 1) requests.add(request);
    } catch { /* Ignore unrelated frames. */ }
  }
  async function onResponse(response) {
    const request = response.request();
    if (!requests.has(request)) return;
    try {
      const current = portalRoute(page.url(),portalOrigin);
      const id = new URL(request.url()).searchParams.get('inquiryBillNo');
      if (current.path !== detailRoute || !id || current.id !== id) return;
      if ([401,403].includes(response.status())) return finish(failed('LOGIN_REQUIRED'));
      if (response.status() !== 200) return finish(failed('UNAVAILABLE'));
      const result = parseInquiryDetail(await response.json(),sourceNumber,id,customer);
      const after = portalRoute(page.url(),portalOrigin);
      finish(after.path === current.path && after.id === id ? result : failed('PAGE_CHANGED'));
    } catch { finish(failed('PAGE_CHANGED')); }
  }
  page.on('request',onRequest);
  page.on('response',onResponse);
  const abort = new AbortController();
  try {
    if (route.path === listRoute) {
      const clicked = await page.evaluate(locateInquiry,{origin:portalOrigin,sourceNumber,click:true});
      if (clicked.status !== 'OK' || clicked.customer !== customer) return failed('PAGE_CHANGED');
    } else await page.reload({waitUntil:'domcontentloaded',timeout});
    return await Promise.race([ready, delay(timeout, undefined, { signal: abort.signal }).then(() => failed('NO_DETAIL_RESPONSE'))]);
  } catch { return failed('UNAVAILABLE'); }
  finally {
    abort.abort();
    page.off('request',onRequest);
    page.off('response',onResponse);
  }
}

// Restore the polling surface only while the same read-only inquiry is still open.
export async function returnToInquiryList(page, sourceNumber, portalOrigin) {
  const {path, id} = portalRoute(page.url(), portalOrigin);
  if (path !== detailRoute || !id) return;
  const verified = await page.waitForFunction(existingDetail, {sourceNumber, internalNumber: id},
    {timeout:4000}).catch(() => null);
  if (!verified) return;
  await verified.dispose();
  await page.evaluate(({from, to, origin, id}) => {
    const [path, query] = location.hash.slice(1).split('?');
    if (location.origin === origin && path === from && new URLSearchParams(query).get('id') === id &&
        !document.activeElement?.matches('input,textarea,select,[contenteditable="true"]')) location.hash = to;
  }, {from: detailRoute, to: listRoute, origin: portalOrigin, id});
}
