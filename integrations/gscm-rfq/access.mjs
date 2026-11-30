import { readFile } from 'node:fs/promises'

function invalidAccess() {
  throw new Error('GSCM_ACCESS_FILE 格式无效或存在重复归属。')
}

export function nonblank(value) {
  return typeof value === 'string' && value.trim() !== '' && value.trim() === value
}

function stringList(value) {
  if (!Array.isArray(value) || !value.every(nonblank)) invalidAccess()
  return value
}

export function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function addGrants(index, owner, values) {
  for (const value of stringList(values)) {
    if (index.has(value)) invalidAccess()
    index.set(value, owner)
  }
}

export async function readAccess(path) {
  let data
  try {
    data = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    invalidAccess()
  }
  if (!record(data) || !record(data.sales)) invalidAccess()
  const loginOperators = new Set(stringList(data.loginOperators === undefined ? [] : data.loginOperators))
  const sellers = new Set()
  const customers = new Map()
  const inquiryNumbers = new Map()
  for (const [owner, rule] of Object.entries(data.sales)) {
    if (!nonblank(owner) || !record(rule)) invalidAccess()
    if (Object.keys(rule).some((key) => !['customers', 'inquiryNumbers'].includes(key))) invalidAccess()
    addGrants(customers, owner, rule.customers === undefined ? [] : rule.customers)
    addGrants(inquiryNumbers, owner, rule.inquiryNumbers === undefined ? [] : rule.inquiryNumbers)
    sellers.add(owner)
  }
  return { loginOperators, sellers, customers, inquiryNumbers }
}

export function assignedSeller(access, row) {
  return access.inquiryNumbers.get(row.inquiryNumber) ?? access.customers.get(row.customer)
}
