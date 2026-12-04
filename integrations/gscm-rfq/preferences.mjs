import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { browserFilterLabels, prepareBrowserFilters } from './browser-filters.mjs'
import { validPortalAccountId, validTenantName } from './portal-identity.mjs'
import { saveState } from './state-file.mjs'

export const listColumns = ['inquiryNumber', 'customer', 'inquirer', 'status', 'round', 'roundStatus', 'publishedAt', 'deadline']
export const isOwner = value => typeof value === 'string' && /^[0-9]{1,20}$/.test(value)
export const maxFollowed = 5
export const tenantInput = { type: 'object', additionalProperties: false, required: ['id'], properties: {
  id: { type: 'string', pattern: '^[0-9]{1,64}$', maxLength: 64 },
  name: { type: 'string', minLength: 1, maxLength: 120 },
} }

export function validTenant(value) {
  return value && typeof value === 'object' && validPortalAccountId(value.id) &&
    Object.keys(value).every(key => ['id', 'name'].includes(key)) &&
    (value.name === undefined || validTenantName(value.name))
}

function uniqueStrings(value, maximum, predicate) {
  return Array.isArray(value) && value.length <= maximum && new Set(value).size === value.length && value.every(predicate)
}

export function validatePreferences(value) {
  const { followed = [], filters = {}, columns = listColumns, listLimit = 10, detailLimit = 20, quantityDecimals = 3,
    defaultTenant } = value
  const ranged = (entry, min, max) => Number.isInteger(entry) && entry >= min && entry <= max
  if (!uniqueStrings(followed, maxFollowed, item => typeof item === 'string' && item.trim() === item && item.length > 0 && item.length <= 120) ||
      !filters || typeof filters !== 'object' || Array.isArray(filters) ||
      Object.entries(filters).some(([key, item]) => !Object.hasOwn(browserFilterLabels, key) ||
        ['inquirer', 'inquiryNumber'].includes(key) || typeof item !== 'string' || !item.trim() || item.length > 120) ||
      !prepareBrowserFilters(filters) ||
      (filters.deadlineFrom === undefined) !== (filters.deadlineTo === undefined) ||
      !uniqueStrings(columns, listColumns.length, item => listColumns.includes(item)) || !columns.includes('inquiryNumber') ||
      !ranged(listLimit, 1, 50) || !ranged(detailLimit, 1, 100) || !ranged(quantityDecimals, 0, 6) ||
      (defaultTenant !== undefined && defaultTenant !== null && !validTenant(defaultTenant))) {
    throw new Error('个人筛选或显示设置无效。')
  }
  return { followed, filters, columns, listLimit, detailLimit, quantityDecimals, ...defaultTenant && { defaultTenant } }
}

function pathFor(directory, owner) {
  if (!isOwner(owner)) throw new Error('用户标识无效。')
  return join(directory, owner + '.json')
}

export async function readPreferences(directory, owner) {
  if (!directory) return null
  try { return validatePreferences(JSON.parse(await readFile(pathFor(directory, owner), 'utf8'))) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

export async function writePreferences(directory, owner, changes) {
  const prefs = validatePreferences({ ...await readPreferences(directory, owner), ...changes })
  await saveState(pathFor(directory, owner), prefs)
  return prefs
}

export function clearPreferences(directory, owner) {
  return rm(pathFor(directory, owner), { force: true })
}

export function listingPreferences(prefs, requested = {}) {
  if (!prefs || requested.inquiryNumber) return { filters: requested }
  const filters = { ...prefs.filters, ...requested }
  if (requested.inquirer || !prefs.followed.length) return { filters }
  if (prefs.followed.length === 1) return { filters: { ...filters, inquirer: prefs.followed[0] } }
  return { filters, inquirers: prefs.followed }
}

export async function listFollowedInquiries({ inquirers, filters }, run, deadline) {
  const rows = new Map()
  const perInquirer = []
  let authenticated = true
  let tenantId
  let tenantName
  for (const inquirer of inquirers) {
    if (!authenticated || Date.now() + 7_000 >= deadline) {
      perInquirer.push({ inquirer, status: 'NOT_CHECKED' })
      continue
    }
    const listing = await run({ filters: { ...filters, inquirer }, deadline })
    perInquirer.push({ inquirer, status: listing.status, coverage: listing.coverage })
    if (['LOGIN_REQUIRED', 'IDENTITY_UNVERIFIED', 'ACCOUNT_MISMATCH'].includes(listing.status)) authenticated = false
    if (listing.status !== 'OK') continue
    if (tenantId !== undefined && listing.tenantId !== tenantId) return { status: 'PAGE_CHANGED' }
    tenantId = listing.tenantId
    tenantName = listing.tenantName
    for (const row of listing.rows) rows.set(JSON.stringify([row.inquiryNumber, row.round ?? '']), row)
  }
  const onlyFailure = perInquirer.find(item => item.status !== 'NOT_CHECKED')?.status
  if (!authenticated) return { status: perInquirer.find(item =>
    ['LOGIN_REQUIRED', 'IDENTITY_UNVERIFIED', 'ACCOUNT_MISMATCH'].includes(item.status)).status }
  if (onlyFailure && perInquirer.every(item => item.status !== 'OK')) {
    return { status: onlyFailure, perInquirer }
  }
  return {
    status: 'OK',
    coverage: perInquirer.every(item => item.status === 'OK' && item.coverage === 'all') ? 'all' : 'partial',
    rows: [...rows.values()].sort((left, right) => (right.publishedAt ?? '').localeCompare(left.publishedAt ?? '')),
    ...tenantId && { tenantId },
    ...tenantName && { tenantName },
    perInquirer,
  }
}
