import test from 'node:test'
import assert from 'node:assert/strict'
import {
  getAdvancePaymentApprovalStatus,
  hasVerifiedAdvancePayment,
  getPaymentStatusAfterDelivery,
  buildAdvancePaymentVerificationFilter,
  buildAdvancePaymentVerificationUpdate,
  buildDeliveryStatusCompareAndSetFilter,
  buildDeliveryStatusUpdate
} from '../src/services/paymentStatusRules.js'

test('verified advance delivery charge is recorded as partially paid, not fully paid', () => {
  assert.equal(getAdvancePaymentApprovalStatus('approve'), 'partially_paid')
  assert.equal(getAdvancePaymentApprovalStatus('reject'), 'failed')
})

test('advance payment decision rejects unsupported actions', () => {
  assert.throws(() => getAdvancePaymentApprovalStatus('settle'), error => error.status === 400)
})

test('partially paid and legacy paid orders with an advance amount count as verified', () => {
  assert.equal(hasVerifiedAdvancePayment({ advancePaymentAmount: 120, paymentStatus: 'partially_paid' }), true)
  assert.equal(hasVerifiedAdvancePayment({ advancePaymentAmount: 120, paymentStatus: 'paid' }), true)
})

test('unpaid, pending or zero-advance orders are not treated as verified advance payments', () => {
  assert.equal(hasVerifiedAdvancePayment({ advancePaymentAmount: 120, paymentStatus: 'pending' }), false)
  assert.equal(hasVerifiedAdvancePayment({ advancePaymentAmount: 0, paymentStatus: 'paid' }), false)
  assert.equal(hasVerifiedAdvancePayment({ advancePaymentAmount: 120, paymentStatus: 'failed' }), false)
})

test('COD delivery settles both the remaining balance after an advance and ordinary COD', () => {
  assert.equal(getPaymentStatusAfterDelivery({ paymentMethod: 'cod', paymentStatus: 'partially_paid' }), 'paid')
  assert.equal(getPaymentStatusAfterDelivery({ paymentMethod: 'cod', paymentStatus: 'unpaid' }), 'paid')
})

test('delivery does not rewrite non-COD payment states or already settled refunds', () => {
  assert.equal(getPaymentStatusAfterDelivery({ paymentMethod: 'bkash', paymentStatus: 'partially_paid' }), 'partially_paid')
  assert.equal(getPaymentStatusAfterDelivery({ paymentMethod: 'cod', paymentStatus: 'paid' }), 'paid')
  assert.equal(getPaymentStatusAfterDelivery({ paymentMethod: 'cod', paymentStatus: 'partially_refunded' }), 'partially_refunded')
})

test('verified advance payments are not made cancellable by their partial status', () => {
  assert.equal(hasVerifiedAdvancePayment({ advancePaymentAmount: 150, paymentStatus: 'partially_paid' }), true)
})

test('advance verification compare-and-set only matches the original pending order and transaction', () => {
  const order = {
    _id: 'order-123',
    status: 'pending',
    paymentStatus: 'pending',
    advancePaymentAmount: 120,
    advancePaymentTransactionId: 'TXN-123456'
  }
  assert.deepEqual(buildAdvancePaymentVerificationFilter(order), {
    _id: 'order-123',
    status: 'pending',
    paymentStatus: 'pending',
    advancePaymentAmount: { $gt: 0 },
    advancePaymentTransactionId: 'TXN-123456',
    advancePaymentVerifiedAt: null
  })
})

test('approval and rejection build one atomic payment, status and history update', () => {
  const now = new Date('2026-11-30T03:00:00.000Z')
  const approved = buildAdvancePaymentVerificationUpdate({
    decision: 'approve', reviewerId: 'staff-1', note: 'Matched transaction', now
  })
  assert.equal(approved.$set.paymentStatus, 'partially_paid')
  assert.equal(approved.$set.status, 'confirmed')
  assert.equal(approved.$set.advancePaymentVerifiedBy, 'staff-1')
  assert.equal(approved.$push.statusHistory.status, 'confirmed')
  assert.equal(approved.$push.statusHistory.createdAt, now)
  assert.equal(approved.$set.couponUsageCounted, undefined)

  const rejected = buildAdvancePaymentVerificationUpdate({
    decision: 'reject', reviewerId: 'staff-2', note: 'No matching transfer', now
  })
  assert.equal(rejected.$set.paymentStatus, 'failed')
  assert.equal(rejected.$set.status, 'cancelled')
  assert.equal(rejected.$set.couponUsageCounted, false)
  assert.equal(rejected.$set.cancellationReason, 'Advance delivery payment was not verified.')
  assert.equal(rejected.$push.statusHistory.status, 'cancelled')
})

test('delivery compare-and-set is tied to the observed order and payment states', () => {
  assert.deepEqual(buildDeliveryStatusCompareAndSetFilter({
    _id: 'order-456', status: 'shipped', paymentStatus: 'partially_paid'
  }), {
    _id: 'order-456', status: 'shipped', paymentStatus: 'partially_paid'
  })
})

test('COD delivery transition atomically marks settlement and appends one history event', () => {
  const now = new Date('2026-11-30T03:05:00.000Z')
  const update = buildDeliveryStatusUpdate({
    _id: 'order-456', status: 'shipped', paymentStatus: 'partially_paid', paymentMethod: 'cod'
  }, { status: 'delivered', courier: 'Pathao', trackingNumber: 'BD-123', now })
  assert.deepEqual(update.$set, {
    courier: 'Pathao',
    trackingNumber: 'BD-123',
    status: 'delivered',
    paymentStatus: 'paid'
  })
  assert.equal(update.$push.statusHistory.status, 'delivered')
  assert.equal(update.$push.statusHistory.createdAt, now)
})

test('delivery metadata-only edits do not settle payment or append a status event', () => {
  const update = buildDeliveryStatusUpdate({
    _id: 'order-789', status: 'shipped', paymentStatus: 'partially_paid', paymentMethod: 'cod'
  }, { courier: 'Steadfast' })
  assert.deepEqual(update, { $set: { courier: 'Steadfast' } })
})

test('delivery update preserves a refunded payment state rather than overwriting it as paid', () => {
  const update = buildDeliveryStatusUpdate({
    _id: 'order-900', status: 'shipped', paymentStatus: 'partially_refunded', paymentMethod: 'cod'
  }, { status: 'delivered' })
  assert.equal(update.$set.paymentStatus, 'partially_refunded')
})
