import test from 'node:test'
import assert from 'node:assert/strict'
import { createCheckoutFingerprint } from '../src/services/checkoutIdempotency.js'

const address = {
  name: 'Ayesha', phone: '01712345678', division: 'Dhaka',
  district: 'Dhaka', upazila: 'Dhanmondi', address: 'Road 4, House 12'
}
const items = [
  { productId: '507f1f77bcf86cd799439012', quantity: 2, size: 'M', color: 'Black' }
]

test('checkout fingerprint changes when any Bangladesh delivery field changes', () => {
  const baseline = createCheckoutFingerprint({ items, deliveryAddress: address })
  for (const field of ['name', 'phone', 'division', 'district', 'upazila', 'address']) {
    const changed = createCheckoutFingerprint({
      items, deliveryAddress: { ...address, [field]: address[field] + ' changed' }
    })
    assert.notEqual(changed, baseline, 'deliveryAddress.' + field + ' must invalidate replay')
  }
})

test('checkout fingerprint normalizes surrounding whitespace in delivery fields', () => {
  const baseline = createCheckoutFingerprint({ items, deliveryAddress: address })
  const padded = Object.fromEntries(
    Object.entries(address).map(([key, value]) => [key, '  ' + value + '  '])
  )
  assert.equal(createCheckoutFingerprint({ items, deliveryAddress: padded }), baseline)
})
