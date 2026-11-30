import { readFile } from 'node:fs/promises'
import { saveState } from './state-file.mjs'

const deliveryStates = new Set(['PENDING', 'DELIVERY_UNKNOWN', 'SENT', 'NOT_CONFIGURED', 'INVALID_CONFIG', 'FAILED'])
const retryable = new Set(['NOT_CONFIGURED', 'INVALID_CONFIG', 'FAILED'])
const timestamp = value => Number.isSafeInteger(value) && value >= 0
const freshState = () => ({ version: 1, nextRenewAt: null, incident: null })

async function loadState(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return freshState()
    throw error
  }
  const state = JSON.parse(text)
  const incident = state?.incident
  if (state?.version !== 1 || !(state.nextRenewAt === null || timestamp(state.nextRenewAt)) ||
      !(incident === null || (incident && timestamp(incident.firstSeenAt) &&
        typeof incident.confirmed === 'boolean' && timestamp(incident.retryAt) &&
        deliveryStates.has(incident.notification) && (incident.confirmed || incident.notification === 'PENDING')))) {
    throw new Error('invalid monitor state')
  }
  return state
}

async function observe(action) {
  try {
    const value = await action()
    if (value === 'AUTHENTICATED' || value === 'INTERACTIVE_LOGIN' || value === 'DEFERRED') return value
  } catch { /* Network and browser failures are inconclusive. */ }
  return 'UNKNOWN'
}

// A tick is invoked by the process that already owns the shared Chrome profile.
export class SessionWatch {
  #running
  #warnAt = new Map()

  constructor({ stateFile, inspect, renew, notify, clock = Date.now, renewAfterMs = 50 * 60_000,
    retryMs = 5 * 60_000, confirmMs = 30_000, log = message => console.error(message) }) {
    Object.assign(this, { stateFile, inspect, renew, notify, clock, renewAfterMs, retryMs, confirmMs, log })
  }

  tick() {
    if (!this.#running) this.#running = this.#tick().finally(() => { this.#running = undefined })
    return this.#running
  }

  #warn(key, message) {
    const now = this.clock()
    if (now < (this.#warnAt.get(key) ?? 0)) return
    this.#warnAt.set(key, now + this.retryMs)
    this.log(message)
  }

  async #notify(state) {
    const incident = state.incident
    if (incident.notification === 'DELIVERY_UNKNOWN') {
      this.#warn('ambiguous', 'GSCM 上次提醒的送达状态不明，请检查所选通知渠道与工作站。')
      return
    }
    if (incident.notification === 'SENT' || this.clock() < incident.retryAt) return

    // The relay has no idempotency key. Reserve before sending so a process
    // killed after delivery never replays the same ambiguous send on startup.
    incident.notification = 'DELIVERY_UNKNOWN'
    await saveState(this.stateFile, state)
    let delivery
    try { delivery = (await this.notify())?.status } catch { delivery = 'DELIVERY_UNKNOWN' }
    incident.notification = delivery === 'SENT' || retryable.has(delivery) ? delivery : 'DELIVERY_UNKNOWN'
    incident.retryAt = incident.notification === 'SENT' ? 0 : this.clock() + this.retryMs
    if (retryable.has(incident.notification)) {
      this.#warn('notify', 'GSCM 扫码提醒未送达，请检查通知渠道配置与连通性。')
    } else if (incident.notification === 'DELIVERY_UNKNOWN') {
      this.#warn('ambiguous', 'GSCM 提醒投递后未获确认，请核对所选渠道。')
    }
  }

  async #tick() {
    let observed = 'UNKNOWN'
    try {
      const state = await loadState(this.stateFile)
      const before = JSON.stringify(state)
      observed = await observe(this.inspect)
      const now = this.clock()
      if (observed === 'AUTHENTICATED') {
        if (state.incident || state.nextRenewAt === null) {
          state.incident = null
          state.nextRenewAt = now + this.renewAfterMs
        } else if (now >= state.nextRenewAt) {
          observed = await observe(this.renew)
          state.nextRenewAt = this.clock() + (observed === 'AUTHENTICATED' ? this.renewAfterMs : this.retryMs)
        }
      }

      if (observed === 'INTERACTIVE_LOGIN') {
        const incident = state.incident
        if (!incident) {
          state.incident = { firstSeenAt: this.clock(), confirmed: false, notification: 'PENDING', retryAt: 0 }
        } else if (this.clock() - incident.firstSeenAt >= this.confirmMs) {
          incident.confirmed = true
          state.nextRenewAt = null
          await this.#notify(state)
        }
      } else if (state.incident && !state.incident.confirmed) {
        // Require consecutive clear observations even if the intervening tick
        // is a transient network failure. Confirmed incidents survive outages.
        state.incident = null
      }
      if (JSON.stringify(state) !== before) await saveState(this.stateFile, state)
      let status = 'UNKNOWN'
      if (state.incident?.confirmed) status = 'INTERACTIVE_LOGIN'
      else if (state.nextRenewAt !== null) status = 'AUTHENTICATED'
      return { status, observed, notification: state.incident?.notification ?? null, nextRenewAt: state.nextRenewAt }
    } catch {
      this.#warn('storage', 'GSCM 巡检状态文件无法可靠读写。请检查文件和目录权限并恢复有效状态。')
      return { status: 'UNKNOWN', observed, notification: 'STATE_UNAVAILABLE', nextRenewAt: null }
    }
  }
}
