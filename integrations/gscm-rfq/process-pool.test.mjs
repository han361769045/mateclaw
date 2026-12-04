import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { bindingsFor } from './process-pool.mjs'

test('single-container bindings preserve profiles for unchanged accounts and isolate rebindings', () => {
  const alice = { owner: '101', tenantId: '30', id: '4001' }
  const bob = { owner: '102', tenantId: '30', id: '4002' }
  const profiles = bindingsFor([alice, bob])
  assert.equal(bindingsFor([bob, alice]).get('101').profile, profiles.get('101').profile)
  assert.notEqual(profiles.get('101').profile, profiles.get('102').profile)
  assert.notEqual(bindingsFor([{ ...alice, id: '4010' }]).get('101').profile, profiles.get('101').profile)
  assert.throws(() => bindingsFor([alice, { ...bob, owner: alice.owner }]), /重复/)
  assert.throws(() => bindingsFor([alice, { ...bob, id: alice.id }]), /重复/)
  assert.throws(() => bindingsFor([{ ...alice, id: 4001 }]), /账号标识/)
  const salt = '32ea1dbe9d8f1ad39986d392189e7df2'
  const hash = createHash('sha256').update(`gscm-id-check:${salt}:`)
    .update(JSON.stringify(['pair', alice.tenantId, alice.id])).digest('hex').slice(0, 24)
  assert.throws(() => bindingsFor([alice, { owner: bob.owner, proof: `${salt}:${hash}` }]), /重复/)
  const account = { owner: alice.owner, account: 'seller-one' }
  assert.equal(bindingsFor([account]).get(alice.owner).binding.GSCM_PERSONAL_ACCOUNT, account.account)
  assert.throws(() => bindingsFor([account, { ...account, owner: bob.owner }]), /重复/)
  assert.throws(() => bindingsFor([{ ...account, tenantId: alice.tenantId }]), /无效/)
})
