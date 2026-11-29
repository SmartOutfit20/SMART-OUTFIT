import test from 'node:test'
import assert from 'node:assert/strict'
import { getPaymentStatusLabel, getPaymentBreakdown } from '../src/utils/paymentStatus.js'

test('labels a verified advance payment while the COD balance is still due', () => {
  assert.equal(getPaymentStatusLabel({
    paymentStatus: 'partially_paid', paymentMethod: 'cod', advancePaymentAmount: 120, status: 'shipped'
  }), 'Advance verified · COD balance due')
})

test('explains legacy orders marked paid before COD delivery', () => {
  assert.equal(getPaymentStatusLabel({
    paymentStatus: 'paid', paymentMethod: 'cod', advancePaymentAmount: 120, status: 'processing'
  }), 'Advance verified · COD balance due')
})

test('shows a delivered COD order as fully paid', () => {
  assert.equal(getPaymentStatusLabel({
    paymentStatus: 'paid', paymentMethod: 'cod', advancePaymentAmount: 120, status: 'delivered'
  }), 'Paid')
})

test('uses explicit labels for unpaid, pending, rejected and refunded states', () => {
  assert.equal(getPaymentStatusLabel('unpaid'), 'Unpaid · Cash on Delivery')
  assert.equal(getPaymentStatusLabel('pending'), 'Advance payment awaiting verification')
  assert.equal(getPaymentStatusLabel('failed'), 'Advance payment rejected')
  assert.equal(getPaymentStatusLabel('partially_refunded'), 'Partially refunded')
  assert.equal(getPaymentStatusLabel('refunded'), 'Refunded')
})

test('ordinary COD orders show the full order total as due before delivery', () => {
  const breakdown = getPaymentBreakdown({ total: 2120, paymentMethod: 'cod', paymentStatus: 'unpaid', status: 'confirmed' })
  assert.equal(breakdown.codDue, 2120)
  assert.equal(breakdown.codDueLabel, 'Cash to collect on delivery')
  assert.equal(breakdown.codSettled, false)
})

test('unverified advance submissions do not reduce a confirmed payment balance', () => {
  const breakdown = getPaymentBreakdown({ total: 2120, advancePaymentAmount: 120, paymentMethod: 'cod', paymentStatus: 'pending', status: 'pending' })
  assert.equal(breakdown.advanceVerifiedAmount, 0)
  assert.equal(breakdown.codDue, null)
  assert.equal(breakdown.expectedCodAfterAdvance, 2000)
  assert.equal(breakdown.dispatchHold, true)
})

test('verified advance payment reduces the COD balance exactly once', () => {
  const breakdown = getPaymentBreakdown({ total: 2120, advancePaymentAmount: 120, paymentMethod: 'cod', paymentStatus: 'partially_paid', status: 'shipped' })
  assert.equal(breakdown.advanceVerifiedAmount, 120)
  assert.equal(breakdown.codDue, 2000)
  assert.equal(breakdown.codDueLabel, 'COD balance due on delivery')
  assert.equal(breakdown.dispatchHold, false)
})

test('legacy paid advance orders retain the correct pre-delivery COD balance', () => {
  const breakdown = getPaymentBreakdown({ total: 2120, advancePaymentAmount: 120, paymentMethod: 'cod', paymentStatus: 'paid', status: 'processing' })
  assert.equal(breakdown.advanceVerifiedAmount, 120)
  assert.equal(breakdown.codDue, 2000)
})

test('delivered COD orders show zero due only when payment settlement is recorded', () => {
  const settled = getPaymentBreakdown({ total: 2120, advancePaymentAmount: 120, paymentMethod: 'cod', paymentStatus: 'paid', status: 'delivered' })
  assert.equal(settled.codDue, 0)
  assert.equal(settled.codSettled, true)
  const unconfirmed = getPaymentBreakdown({ total: 2120, paymentMethod: 'cod', paymentStatus: 'unpaid', status: 'delivered' })
  assert.equal(unconfirmed.codDue, null)
  assert.equal(unconfirmed.codDueLabel, 'COD settlement not confirmed')
})

test('cancelled and non-COD orders never show a COD collection amount', () => {
  assert.equal(getPaymentBreakdown({ total: 1000, paymentMethod: 'cod', paymentStatus: 'failed', status: 'cancelled' }).codDue, null)
  assert.equal(getPaymentBreakdown({ total: 1000, paymentMethod: 'bkash', paymentStatus: 'paid', status: 'processing' }).codDue, null)
})

test('advance amount is capped at the order total and currency values are rounded safely', () => {
  const breakdown = getPaymentBreakdown({ total: 1000.005, advancePaymentAmount: 1400, paymentMethod: 'cod', paymentStatus: 'partially_paid', status: 'shipped' })
  assert.equal(breakdown.total, 1000.01)
  assert.equal(breakdown.advanceSubmitted, 1000.01)
  assert.equal(breakdown.codDue, 0)
})
