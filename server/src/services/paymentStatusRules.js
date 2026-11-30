const VERIFIED_ADVANCE_STATUSES = new Set(['partially_paid', 'paid', 'partially_refunded', 'refunded'])

export function getAdvancePaymentApprovalStatus(decision) {
  if (decision === 'approve') return 'partially_paid'
  if (decision === 'reject') return 'failed'
  throw Object.assign(new Error('Choose approve or reject.'), { status: 400 })
}

export function hasVerifiedAdvancePayment(order) {
  const amount = Number(order?.advancePaymentAmount)
  return Number.isFinite(amount) && amount > 0 && VERIFIED_ADVANCE_STATUSES.has(String(order?.paymentStatus || ''))
}

export function getPaymentStatusAfterDelivery(order) {
  const current = String(order?.paymentStatus || 'unpaid')
  if (order?.paymentMethod !== 'cod') return current
  return ['unpaid', 'partially_paid'].includes(current) ? 'paid' : current
}

/**
 * A staff verification decision may only win while the advance is still
 * pending on the original pending order. The filter is used by an atomic
 * findOneAndUpdate inside the same transaction as inventory/coupon rollback.
 */
export function buildAdvancePaymentVerificationFilter(order) {
  return {
    _id: order?._id,
    status: 'pending',
    paymentStatus: 'pending',
    advancePaymentAmount: { $gt: 0 },
    advancePaymentTransactionId: String(order?.advancePaymentTransactionId || ''),
    advancePaymentVerifiedAt: null
  }
}

export function buildAdvancePaymentVerificationUpdate({ decision, reviewerId, note = '', now = new Date() }) {
  const paymentStatus = getAdvancePaymentApprovalStatus(decision)
  const status = decision === 'approve' ? 'confirmed' : 'cancelled'
  const statusNote = decision === 'approve'
    ? 'Delivery charge advance payment manually verified and approved.'
    : 'Advance delivery payment was not verified.'
  const set = {
    paymentStatus,
    status,
    advancePaymentVerifiedAt: now,
    advancePaymentVerifiedBy: reviewerId,
    advancePaymentNote: String(note || '').trim().slice(0, 300)
  }
  if (decision === 'reject') {
    set.cancellationReason = statusNote
    set.couponUsageCounted = false
  }
  return {
    $set: set,
    $push: { statusHistory: { status, note: statusNote, createdAt: now } }
  }
}

/**
 * Delivery status and COD settlement are one atomic document update. Including
 * both observed states in the filter prevents two staff requests from settling
 * the same transition or appending duplicate delivery history.
 */
export function buildDeliveryStatusCompareAndSetFilter(order) {
  return {
    _id: order?._id,
    status: String(order?.status || 'pending'),
    paymentStatus: String(order?.paymentStatus || 'unpaid')
  }
}

export function buildDeliveryStatusUpdate(order, { status, courier, trackingNumber, now = new Date() } = {}) {
  const set = {}
  if (courier !== undefined) set.courier = String(courier).slice(0, 80)
  if (trackingNumber !== undefined) set.trackingNumber = String(trackingNumber).slice(0, 120)

  if (status && status !== order?.status) {
    set.status = status
    if (status === 'delivered' && order?.paymentMethod === 'cod') {
      set.paymentStatus = getPaymentStatusAfterDelivery(order)
    }
    return {
      $set: set,
      $push: {
        statusHistory: {
          status,
          note: 'Delivery details updated by the store team.',
          createdAt: now
        }
      }
    }
  }

  return { $set: set }
}
