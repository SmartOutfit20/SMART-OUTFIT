const LABELS = {
  unpaid: 'Unpaid · Cash on Delivery',
  pending: 'Advance payment awaiting verification',
  partially_paid: 'Advance verified · COD balance due',
  paid: 'Paid',
  failed: 'Advance payment rejected',
  partially_refunded: 'Partially refunded',
  refunded: 'Refunded'
}

const VERIFIED_ADVANCE_STATUSES = new Set(['partially_paid', 'paid', 'partially_refunded', 'refunded'])
const SETTLED_PAYMENT_STATUSES = new Set(['paid', 'partially_refunded', 'refunded'])

function currencyAmount(value) {
  const amount = Number(value)
  return Number.isFinite(amount) ? Math.max(0, Math.round((amount + Number.EPSILON) * 100) / 100) : 0
}

export function getPaymentStatusLabel(orderOrStatus) {
  const order = orderOrStatus && typeof orderOrStatus === 'object'
    ? orderOrStatus
    : { paymentStatus: orderOrStatus }
  const status = String(order.paymentStatus || 'unpaid')
  const hasAdvance = Number(order.advancePaymentAmount) > 0
  const isCod = !order.paymentMethod || order.paymentMethod === 'cod'
  const isDelivered = ['delivered', 'partially_returned', 'returned'].includes(order.status)
  // Older orders stored an approved delivery-fee advance as fully paid. Explain
  // the outstanding COD balance until delivery without rewriting historical data.
  if (hasAdvance && isCod && !isDelivered && VERIFIED_ADVANCE_STATUSES.has(status)) {
    return 'Advance verified · COD balance due'
  }
  return LABELS[status] || status
}

/**
 * Derive the customer-facing and fulfilment COD amounts from persisted order
 * values. A submitted but unverified advance must never reduce the amount
 * shown as verified money received.
 */
export function getPaymentBreakdown(order = {}) {
  const total = currencyAmount(order.total)
  const advanceSubmitted = Math.min(total, currencyAmount(order.advancePaymentAmount))
  const paymentStatus = String(order.paymentStatus || 'unpaid')
  const isCod = !order.paymentMethod || order.paymentMethod === 'cod'
  const isDelivered = ['delivered', 'partially_returned', 'returned'].includes(String(order.status || ''))
  const isCancelled = order.status === 'cancelled'
  const advanceVerified = isCod && advanceSubmitted > 0 && VERIFIED_ADVANCE_STATUSES.has(paymentStatus)
  const advancePending = isCod && advanceSubmitted > 0 && paymentStatus === 'pending'
  const advanceRejected = isCod && advanceSubmitted > 0 && paymentStatus === 'failed'
  const advanceVerifiedAmount = advanceVerified ? advanceSubmitted : 0
  const expectedCodAfterAdvance = currencyAmount(total - advanceSubmitted)
  const codSettled = isCod && isDelivered && SETTLED_PAYMENT_STATUSES.has(paymentStatus)

  let codDue = null
  if (isCod && isDelivered && codSettled) codDue = 0
  else if (isCod && !isDelivered && !isCancelled && !advancePending && !advanceRejected && (!advanceSubmitted || advanceVerified)) {
    codDue = currencyAmount(total - advanceVerifiedAmount)
  }

  let codDueLabel = 'No COD balance'
  if (isCod) {
    if (isCancelled) codDueLabel = 'No COD collection · order cancelled'
    else if (codSettled) codDueLabel = 'COD settled at delivery'
    else if (isDelivered) codDueLabel = 'COD settlement not confirmed'
    else if (advancePending) codDueLabel = 'Expected COD after advance verification'
    else if (advanceRejected) codDueLabel = 'Advance rejected · dispatch on hold'
    else if (advanceVerified) codDueLabel = 'COD balance due on delivery'
    else codDueLabel = 'Cash to collect on delivery'
  }

  return {
    total,
    advanceSubmitted,
    advanceVerifiedAmount,
    advanceVerified,
    advancePending,
    advanceRejected,
    expectedCodAfterAdvance,
    codDue,
    codDueLabel,
    codSettled,
    dispatchHold: isCod && !isDelivered && !isCancelled && (advancePending || advanceRejected),
    isCod,
    isDelivered,
    isCancelled
  }
}
