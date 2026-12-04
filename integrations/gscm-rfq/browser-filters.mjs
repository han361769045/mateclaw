import { setTimeout as delay } from 'node:timers/promises';

export const browserFilterLabels = {
  inquiryNumber: '询价单号', inquirer: '询价人姓名',
  publishedFrom: '发布时间开始，YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss',
  publishedTo: '发布时间结束，YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss',
  deadlineFrom: '截止时间范围开始，YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss',
  deadlineTo: '截止时间范围结束，YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss',
  inquiryScope: '询价范围，定向询价或公开询价',
  inquiryStatus: '询价页签，全部或待报价',
  quoteStatus: '报价状态，例如已报价、草稿或已过期',
  roundBidStatus: '当前轮次报价状态，全部、已报价或未报价',
  productName: '品名', productCode: '料号',
};

const textFields = { inquiryNumber: 'sourceBillNo', inquirer: 'inquiryPublishUser', productName: 'productName', productCode: 'productCode' };
const dateFields = [
  { key: 'inquiryPublishTime', from: 'publishedFrom', to: 'publishedTo', api: ['publishStartTime', 'publishEndTime'] },
  { key: 'inquiryEndDate', from: 'deadlineFrom', to: 'deadlineTo', api: ['deadlineStartTime', 'deadlineEndTime'] },
];
const choices = {
  inquiryScope: { key: 'isPublic', values: { 定向: '0', 定向询价: '0', 公开: '1', 公开询价: '1' } },
  inquiryStatus: { key: 'inquiryStatus', values: { 全部: '', 待报价: '4', 报价中: '4' } },
  quoteStatus: { key: 'status', values: { 全部: '', 待报价: '-1', 作废: '0', 草稿: '1', 已报价: '2', 发布退回: '3',
    已过期: '4', 已中标: '5', 部分中标: '6', 未中标: '7' } },
  roundBidStatus: { key: 'roundBidStatus', values: { 全部: '', 已报价: '1', 未报价: '0' } },
};

function dateTime(value, endOfDay) {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[ T]((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d))?$/.exec(value);
  if (!match) return undefined;
  const midnight = new Date(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(midnight.valueOf()) || midnight.toISOString().slice(0, 10) !== match[1]) return undefined;
  return `${match[1]} ${match[2] ?? (endOfDay ? '23:59:59' : '00:00:00')}`;
}

export function prepareBrowserFilters(filters) {
  if (filters === undefined) return {};
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) return null;
  const desired = {};
  for (const [name, raw] of Object.entries(filters)) {
    if (!Object.hasOwn(browserFilterLabels, name) || typeof raw !== 'string' || raw.length > 120 || /[\x00-\x1f\x7f]/.test(raw)) return null;
    const value = raw.trim();
    if (!value) return null;
    if (Object.hasOwn(textFields, name)) desired[textFields[name]] = value;
    else if (Object.hasOwn(choices, name)) {
      const { key, values } = choices[name];
      if (Object.hasOwn(values, value)) desired[key] = values[value];
      else if (Object.values(values).includes(value)) desired[key] = value;
      else return null;
    } else {
      desired[name] = dateTime(value, name.endsWith('To'));
      if (!desired[name]) return null;
    }
  }
  return desired;
}

// Only the identified Vendor Quotation component's visible search controls
// are changed. The portal's own search and pagination issue the requests.
function updateSearch({ href, desired, lookup, keepListingDates, texts, dates }) {
  if (location.href !== href) return { status: 'NEED_NAVIGATION' };
  const shown = el => Boolean(el?.isConnected && !el.closest('[hidden],[inert],[aria-hidden="true"]') &&
    el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
  if ([...document.querySelectorAll('input[type="password"],input[autocomplete="one-time-code"]')].some(shown)) {
    return { status: 'LOGIN_REQUIRED' };
  }
  if ([...document.querySelectorAll('dialog[open],[role="dialog"],.el-dialog,.el-message-box')].some(shown) ||
      document.activeElement?.matches('textarea,input:not([readonly]),[contenteditable="true"]')) return { status: 'BUSY' };
  const roots = [...document.querySelectorAll('.fyx-main')].filter(shown);
  const queue = roots.map(el => el.__vue__?.$root ?? el.__vue__).filter(Boolean);
  const seen = new Set();
  const matches = [];
  for (let index = 0; index < queue.length && index < 600; index++) {
    const vm = queue[index];
    if (seen.has(vm)) continue;
    seen.add(vm);
    if (vm.$options?.name === 'saleInquiryList' && roots.some(root => root === vm.$el || root.contains(vm.$el)) &&
        vm.tableOption?.dicUrl === '/api/mmcloud-rfq/bid/info/page' && typeof vm.$set === 'function') matches.push(vm);
    if (Array.isArray(vm.$children)) queue.push(...vm.$children);
  }
  if (matches.length !== 1) return { status: 'FILTERS_UNAVAILABLE' };
  const vm = matches[0];
  if (vm.loading || !Array.isArray(vm.search?.inquiryPublishTime) || vm.search.inquiryPublishTime.length !== 2) return { status: 'LOADING' };
  const saved = '__mateclawVendorSearch';
  const changing = Object.keys(desired).length > 0;
  if (!changing && !vm[saved]) return { status: 'OK' };
  const columns = vm.tableOption.column;
  if (!Array.isArray(columns)) return { status: 'FILTERS_UNAVAILABLE' };
  const columnFor = key => columns.find(item => (item.searchProp ?? item.prop) === key);
  const keys = [...texts, ...dates.map(field => field.key), 'isPublic', 'roundBidStatus', 'status', 'inquiryStatus'];
  const snapshot = Object.fromEntries(keys.map(key => [key, Array.isArray(vm.search[key]) ? [...vm.search[key]] : vm.search[key]]));
  const original = vm[saved] ?? { values: snapshot, statusSearch: columnFor('status')?.search };
  const values = { ...original.values };
  if (changing) {
    if (lookup && keepListingDates) values.inquiryPublishTime = snapshot.inquiryPublishTime;
    for (const key of [...texts, 'status']) values[key] = '';
    values.inquiryEndDate = [];
    for (const [key, value] of Object.entries(desired)) {
      if (texts.includes(key) && columnFor(key)?.search !== true) return { status: 'FILTERS_UNAVAILABLE' };
      if (texts.includes(key)) values[key] = value;
    }
    for (const field of dates) {
      const from = desired[field.from], to = desired[field.to];
      if (!from && !to) continue;
      const column = columnFor(field.key);
      if (column?.search !== true || column.searchDate?.start !== field.api[0] || column.searchDate?.end !== field.api[1]) {
        return { status: 'FILTERS_UNAVAILABLE' };
      }
      const [originalFrom, originalTo] = values[field.key] ?? [];
      values[field.key] = [from ?? originalFrom, to ?? originalTo];
      if (values[field.key].some(value => !value) || values[field.key][0] > values[field.key][1]) return { status: 'INVALID_FILTERS' };
    }
    const [from, to] = values.inquiryPublishTime ?? [];
    if (typeof from !== 'string' || typeof to !== 'string') return { status: 'INVALID_FILTERS' };
    const limit = new Date(from.replace(' ', 'T') + 'Z');
    limit.setUTCMonth(limit.getUTCMonth() + 3);
    limit.setUTCDate(limit.getUTCDate() + 1);
    if (Date.parse(to.replace(' ', 'T') + 'Z') > limit.valueOf()) return { status: 'INVALID_FILTERS' };
    const needsAll = lookup || Object.hasOwn(desired, 'status') || (desired.roundBidStatus !== undefined && desired.roundBidStatus !== '0');
    const tab = desired.inquiryStatus ?? (needsAll ? '' : String(values.inquiryStatus ?? ''));
    if (needsAll && tab === '4') return { status: 'INVALID_FILTERS' };
    if (lookup || needsAll || Object.hasOwn(desired, 'inquiryStatus')) {
      const option = vm.tabList?.find(option => String(option.value) === tab);
      if (!option) return { status: 'FILTER_NOT_AVAILABLE' };
      values.inquiryStatus = option.value;
    }
    if (tab !== String(original.values.inquiryStatus ?? '')) values.roundBidStatus = tab === '4' ? 0 : '';
    for (const key of ['isPublic', 'roundBidStatus', 'status']) {
      if (!Object.hasOwn(desired, key)) continue;
      const field = columnFor(key);
      const allowed = key === 'status' ? tab === '' : field?.search === true;
      const option = field?.dicData?.find(option => String(option.value) === desired[key]);
      if (!allowed || (!option && desired[key] !== '')) return { status: 'FILTER_NOT_AVAILABLE' };
      values[key] = option?.value ?? '';
    }
  }
  if (changing && !vm[saved]) Object.defineProperty(vm, saved, { configurable: true, value: original });
  for (const [key, value] of Object.entries(values)) vm.$set(vm.search, key, value);
  const quoteStatus = columnFor('status');
  if (quoteStatus && original.statusSearch !== undefined) quoteStatus.search = changing ? values.inquiryStatus === '' : original.statusSearch;
  if (!changing) delete vm[saved];
  const expected = Object.fromEntries([...texts, 'isPublic', 'inquiryStatus', 'roundBidStatus', 'status']
    .map(key => [key, String(values[key] ?? '')]));
  for (const { key, api } of dates) {
    expected[api[0]] = values[key]?.[0] ?? '';
    expected[api[1]] = values[key]?.[1] ?? '';
  }
  return Promise.resolve(vm.$nextTick?.()).then(() => ({ status: 'OK', expected }));
}

export async function applyBrowserFilters(page, filters, lookup, keepListingDates = true) {
  const desired = prepareBrowserFilters(lookup ? { ...filters, inquiryNumber: lookup } : filters);
  if (!desired) return { status: 'INVALID_FILTERS' };
  const href = page.url();
  const arguments_ = { href, desired, lookup: Boolean(lookup), keepListingDates, texts: Object.values(textFields), dates: dateFields };
  const until = Date.now() + 5000;
  do {
    const result = await page.evaluate(updateSearch, arguments_);
    if (result.status === 'FILTERS_UNAVAILABLE' && !Object.keys(desired).length) return { status: 'OK' };
    if (result.status === 'FILTERS_UNAVAILABLE' && lookup && !Object.keys(filters ?? {}).length) return { status: 'OK' };
    if (result.status !== 'LOADING' && result.status !== 'FILTERS_UNAVAILABLE') return result;
    await delay(150);
  } while (Date.now() < until);
  return { status: 'FILTERS_UNAVAILABLE' };
}
