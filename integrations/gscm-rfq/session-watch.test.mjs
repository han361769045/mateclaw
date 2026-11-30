import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SessionWatch } from './session-watch.mjs'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gscm-watch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const f = { now: 1000, observed: 'UNKNOWN', renewed: 'AUTHENTICATED', delivery: 'SENT',
    sends: 0, renews: 0, messages: [], file: join(dir, 'state.json') }
  f.create = (overrides = {}) => new SessionWatch({
    stateFile: f.file, clock: () => f.now, confirmMs: 30, retryMs: 50, renewAfterMs: 500,
    inspect: async () => f.observed,
    renew: async () => { f.renews++; return f.renewed },
    notify: async () => { f.sends++; return { status: f.delivery } },
    log: message => f.messages.push(message), ...overrides,
  })
  return f
}

test('requires consecutive explicit observations, coalesces overlapping ticks and remembers delivery', async t => {
  const f = await fixture(t)
  let watch = f.create()
  f.observed = 'INTERACTIVE_LOGIN'
  assert.equal((await watch.tick()).status, 'UNKNOWN')
  f.now += 30
  f.observed = 'UNKNOWN'
  await watch.tick()
  f.observed = 'INTERACTIVE_LOGIN'
  await watch.tick()
  f.now += 29
  await watch.tick()
  assert.equal(f.sends, 0)
  f.now++
  const results = await Promise.all([watch.tick(), watch.tick(), watch.tick()])
  assert.ok(results.every(r => r.status === 'INTERACTIVE_LOGIN' && r.notification === 'SENT'))
  assert.equal(f.sends, 1)
  if (process.platform !== 'win32') assert.equal((await stat(f.file)).mode & 0o777, 0o600)
  watch = f.create()
  f.now += 1000
  f.observed = 'UNKNOWN'
  assert.equal((await watch.tick()).status, 'INTERACTIVE_LOGIN')
  f.observed = 'INTERACTIVE_LOGIN'
  await watch.tick()
  assert.equal(f.sends, 1)
  f.observed = 'AUTHENTICATED'
  assert.equal((await watch.tick()).notification, null)
  f.observed = 'INTERACTIVE_LOGIN'
  await watch.tick()
  f.now += 30
  await watch.tick()
  assert.equal(f.sends, 2)
  assert.equal(f.renews, 0)
})

test('retains renewal schedule across restart and retries a deferred or inconclusive renewal later', async t => {
  const f = await fixture(t)
  f.observed = 'AUTHENTICATED'
  let watch = f.create()
  assert.equal((await watch.tick()).nextRenewAt, 1500)
  f.now = 1499
  watch = f.create()
  await watch.tick()
  assert.equal(f.renews, 0)
  f.now = 1500
  for (const outcome of ['DEFERRED', 'UNKNOWN']) {
    f.renewed = outcome
    assert.equal((await watch.tick()).nextRenewAt, f.now + 50)
    await watch.tick()
    f.now += 50
  }
  assert.equal(f.renews, 2)
  f.renewed = 'AUTHENTICATED'
  assert.equal((await watch.tick()).nextRenewAt, f.now + 500)
  f.now += 500
  f.renewed = 'INTERACTIVE_LOGIN'
  assert.equal((await watch.tick()).notification, 'PENDING')
  f.observed = 'INTERACTIVE_LOGIN'
  f.now += 30
  assert.equal((await watch.tick()).notification, 'SENT')
  assert.equal(f.renews, 4)
})

test('failed or unconfigured delivery uses a persistent cooldown, pending login does not renew', async t => {
  const f = await fixture(t)
  f.observed = 'INTERACTIVE_LOGIN'
  const watch = f.create()
  await watch.tick()
  f.now += 30
  for (const delivery of ['NOT_CONFIGURED', 'INVALID_CONFIG', 'FAILED']) {
    f.delivery = delivery
    assert.equal((await watch.tick()).notification, delivery)
    f.now += 49
    await f.create().tick()
    f.now++
  }
  assert.equal(f.sends, 3)
  f.delivery = 'SENT'
  assert.equal((await watch.tick()).notification, 'SENT')
  assert.equal(f.sends, 4)
  assert.equal(f.renews, 0)
  assert.ok(f.messages.length > 0)
})

test('invalid or unwritable state suppresses delivery and limits diagnostics', async t => {
  const f = await fixture(t)
  f.observed = 'INTERACTIVE_LOGIN'
  await writeFile(f.file, '{unfinished')
  const watch = f.create()
  assert.equal((await watch.tick()).notification, 'STATE_UNAVAILABLE')
  assert.equal((await watch.tick()).notification, 'STATE_UNAVAILABLE')
  assert.equal(f.messages.length, 1)
  assert.equal(await readFile(f.file, 'utf8'), '{unfinished')
  // A regular file as the prospective parent fails on every OS, including as root.
  assert.equal((await f.create({ stateFile: join(f.file, 'state') }).tick()).notification, 'STATE_UNAVAILABLE')
  assert.equal(f.sends, 0)
})

test('a crash after the send reservation does not repeat a possibly delivered alert', async t => {
  const f = await fixture(t)
  f.observed = 'INTERACTIVE_LOGIN'
  let reservation
  const watch = f.create({ notify: async () => {
    reservation = await readFile(f.file)
    return { status: 'SENT' }
  } })
  await watch.tick()
  f.now += 30
  await watch.tick()
  // Recreate exactly the durable bytes present while the relay was handling the send.
  await writeFile(f.file, reservation)
  f.now += 1000
  const result = await f.create().tick()
  assert.equal(result.notification, 'DELIVERY_UNKNOWN')
  assert.equal(f.sends, 0)
})

test('an ambiguous transport receipt does not send another reminder after restart', async t => {
  const f = await fixture(t)
  f.observed = 'INTERACTIVE_LOGIN'
  f.delivery = 'DELIVERY_UNKNOWN'
  const watch = f.create()
  await watch.tick()
  f.now += 30
  assert.equal((await watch.tick()).notification, 'DELIVERY_UNKNOWN')
  f.now += 500
  await f.create().tick()
  assert.equal(f.sends, 1)
})

test('losing write access after the second clear observation never dispatches the alert', async t => {
  const f = await fixture(t)
  const parent = f.file + '-dir'
  await mkdir(parent)
  const stateFile = join(parent, 'state.json')
  f.observed = 'INTERACTIVE_LOGIN'
  await f.create({ stateFile }).tick()
  f.now += 30
  const watch = f.create({ stateFile, inspect: async () => {
    await rename(parent, parent + '-original')
    await writeFile(parent, 'cannot be used as a directory')
    return 'INTERACTIVE_LOGIN'
  } })
  assert.equal((await watch.tick()).notification, 'STATE_UNAVAILABLE')
  assert.equal(f.sends, 0)
})
