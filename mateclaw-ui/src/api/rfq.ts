import { http } from './index'

export interface RfqPreference {
  enabled: boolean
  customer: string
  keyword: string
  buyerUserId: string | null
}

export interface RfqRouteRule {
  kind: 'CUSTOMER' | 'INQUIRY'
  value: string
  salesUserId: string
  buyerUserId: string | null
}
export interface RfqRoutes {
  version: number
  rules: RfqRouteRule[]
}

export type RfqStatus = 'SALES_NEW' | 'BUYER_SOURCING' | 'SALES_REVIEW' | 'DRAFT_CONFIRMED' | 'SUBMIT_AUTHORIZED' | 'SUBMITTED'
export interface RfqLine {
  line: string
  code?: string
  name: string
  spec?: string
  quantity: string
  unit: string
  brand?: string
}
export interface RfqQuote {
  line: string
  supplier: string
  unitPrice: string
}
export interface SupplierCandidate extends RfqQuote {
  currency: string
  quotedAt: string
  recent: boolean
}
export interface RfqCase {
  id: string
  inquiryNumber: string
  customer: string
  title: string
  round: string
  publishedAt: string
  deadline: string
  currency: string
  taxIncluded?: string
  taxRate?: string
  lines: RfqLine[]
  salesUserId: string
  buyerUserId: string | null
  status: RfqStatus
  version: number
  procurementQuotes: RfqQuote[]
  quotes: RfqQuote[]
  updatedAt: string
  portalReceipt: string | null
}
export type RfqAction = 'handoff' | 'return-quote' | 'save-draft' | 'confirm-draft' | 'authorize-submit' | 'record-submitted'
export interface RfqActionInput {
  version: number
  buyerUserId?: string
  quotes?: RfqQuote[]
  confirmation?: string
  portalReceipt?: string
}
export interface RfqNotice {
  id: string
  caseId: string
  message: string
  createdAt: string
  read: boolean
}

const options = (workspaceId: string) => ({ params: { workspaceId } })
const casePath = (id: string) => '/rfq/cases/' + encodeURIComponent(id)
export const rfqApi = {
  async routes(workspaceId: string): Promise<RfqRoutes> {
    return (await http.get('/rfq/routes', options(workspaceId))).data
  },
  async saveRoutes(workspaceId: string, body: RfqRoutes): Promise<RfqRoutes> {
    return (await http.put('/rfq/routes', body, options(workspaceId))).data
  },
  async preference(workspaceId: string): Promise<RfqPreference> {
    return (await http.get('/rfq/preference', options(workspaceId))).data
  },
  async savePreference(workspaceId: string, body: RfqPreference) {
    await http.put('/rfq/preference', body, options(workspaceId))
  },
  async cases(workspaceId: string): Promise<RfqCase[]> {
    return (await http.get('/rfq/cases', options(workspaceId))).data
  },
  async getCase(workspaceId: string, id: string): Promise<RfqCase> {
    return (await http.get(casePath(id), options(workspaceId))).data
  },
  async candidates(workspaceId: string, id: string): Promise<SupplierCandidate[]> {
    return (await http.get(casePath(id) + '/candidates', options(workspaceId))).data
  },
  async act(workspaceId: string, id: string, action: RfqAction, body: RfqActionInput): Promise<RfqCase> {
    return (await http.post(casePath(id) + '/' + action, body, options(workspaceId))).data
  },
  async notices(workspaceId: string, after?: string): Promise<RfqNotice[]> {
    return (await http.get('/rfq/notifications', { params: { workspaceId, after } })).data
  },
  async markRead(workspaceId: string, id: string) {
    await http.post('/rfq/notifications/' + encodeURIComponent(id) + '/read', null, options(workspaceId))
  },
}
