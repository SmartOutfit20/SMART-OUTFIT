import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import mongoose from 'mongoose'
import { Order, Product, Coupon } from '../src/models/index.js'
import {
  buildAdvancePaymentVerificationFilter,
  buildAdvancePaymentVerificationUpdate,
  buildDeliveryStatusCompareAndSetFilter,
  buildDeliveryStatusUpdate
} from '../src/services/paymentStatusRules.js'

const uri = process.env.MONGODB_TEST_URI
const databaseName = process.env.MONGODB_TEST_DATABASE
const configured = Boolean(uri || databaseName)

test('MongoDB replica-set payment concurrency and transaction integration', {
  skip: configured ? false : 'Set MONGODB_TEST_URI and MONGODB_TEST_DATABASE to run isolated MongoDB integration tests.'
}, async t => {
  assert.ok(uri && databaseName, 'Both MongoDB integration-test environment variables are required.')
  assert.match(
    databaseName,
    /^smart_outfit_test(?:_[a-z0-9-]+)?$/i,
    'MONGODB_TEST_DATABASE must be a dedicated database named smart_outfit_test or smart_outfit_test_<suffix>.'
  )

  try {
    await mongoose.connect(uri, { dbName: databaseName, serverSelectionTimeoutMS: 15000 })
  } catch (error) {
    await mongoose.disconnect().catch(() => {})
    throw error
  }

  try {
    const hello = await mongoose.connection.db.admin().command({ hello: 1 })
    assert.ok(hello.setName || hello.msg === 'isdbgrid', 'A MongoDB replica set or sharded cluster is required.')
  } catch (error) {
    await mongoose.disconnect()
    throw error
  }

  const ids = { orders: [], products: [], coupons: [] }
  const suffix = () => randomUUID().replace(/-/g, '')
  const addOrder = async overrides => {
    const order = await Order.create({
      orderNumber: 'IT-' + suffix(),
      customer: new mongoose.Types.ObjectId(),
      items: [],
      subtotal: 1200,
      deliveryCharge: 100,
      discount: 0,
      total: 1300,
      status: 'pending',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      advancePaymentAmount: 100,
      advancePaymentMethod: 'bkash',
      advancePaymentSender: '01712345678',
      advancePaymentTransactionId: 'TX-' + suffix(),
      advancePaymentVerifiedAt: null,
      statusHistory: [{ status: 'pending', note: 'Integration test order.' }],
      ...overrides
    })
    ids.orders.push(order._id)
    return order
  }
  const addProduct = async () => {
    const product = await Product.create({
      name: 'Integration test product ' + suffix(),
      slug: 'integration-test-' + suffix(),
      price: 600,
      stock: 5,
      variantStocks: [{ size: 'M', color: 'Black', stock: 5 }],
      isPublished: true
    })
    ids.products.push(product._id)
    return product
  }
  const addCoupon = async () => {
    const coupon = await Coupon.create({
      code: 'IT' + suffix().slice(0, 12).toUpperCase(),
      type: 'fixed',
      value: 50,
      usageCount: 1,
      usageLimit: 10,
      isActive: true
    })
    ids.coupons.push(coupon._id)
    return coupon
  }

  async function restockOrderItems(order, session) {
    for (const line of order.items || []) {
      if (!line.product) continue
      const quantity = Math.max(0, Number(line.quantity) || 0)
      if (!quantity) continue
      const product = await Product.findById(line.product).select('variantStocks').session(session).lean()
      if (!product) continue
      const variant = (product.variantStocks || []).find(item => item.size === line.size && item.color === line.color)
      if (variant) {
        await Product.updateOne(
          { _id: line.product, variantStocks: { $elemMatch: { size: line.size, color: line.color } } },
          { $inc: { stock: quantity, 'variantStocks.$.stock': quantity } },
          { session }
        )
      } else {
        await Product.updateOne({ _id: line.product }, { $inc: { stock: quantity } }, { session })
      }
    }
  }

  async function rejectAdvancePayment(orderId, reviewerId) {
    const session = await mongoose.startSession()
    let won = false
    try {
      await session.withTransaction(async () => {
        won = false
        const order = await Order.findById(orderId).session(session)
        if (!order) return
        const updated = await Order.findOneAndUpdate(
          buildAdvancePaymentVerificationFilter(order),
          buildAdvancePaymentVerificationUpdate({ decision: 'reject', reviewerId, note: 'Integration test rejection.' }),
          { new: true, runValidators: true, session }
        )
        if (!updated) return
        won = true
        await restockOrderItems(order, session)
        if (order.couponUsageCounted && order.coupon) {
          await Coupon.updateOne(
            { _id: order.coupon, usageCount: { $gt: 0 } },
            { $inc: { usageCount: -1 } },
            { session }
          )
        }
      })
      return won
    } finally {
      await session.endSession()
    }
  }

  t.after(async () => {
    try {
      if (ids.orders.length) await Order.deleteMany({ _id: { $in: ids.orders } })
      if (ids.products.length) await Product.deleteMany({ _id: { $in: ids.products } })
      if (ids.coupons.length) await Coupon.deleteMany({ _id: { $in: ids.coupons } })
    } finally {
      await mongoose.disconnect()
    }
  })

  await t.test('only one concurrent advance-payment approval wins', async () => {
    const order = await addOrder({})
    const snapshot = await Order.findById(order._id)
    const filter = buildAdvancePaymentVerificationFilter(snapshot)
    const update = buildAdvancePaymentVerificationUpdate({
      decision: 'approve',
      reviewerId: new mongoose.Types.ObjectId(),
      note: 'Matched in integration test.'
    })
    const results = await Promise.all([
      Order.findOneAndUpdate(filter, update, { new: true, runValidators: true }),
      Order.findOneAndUpdate(filter, update, { new: true, runValidators: true })
    ])

    assert.equal(results.filter(Boolean).length, 1)
    const saved = await Order.findById(order._id).lean()
    assert.equal(saved.status, 'confirmed')
    assert.equal(saved.paymentStatus, 'partially_paid')
    assert.equal(saved.statusHistory.filter(item => item.status === 'confirmed').length, 1)
  })

  await t.test('concurrent rejection restores variant stock and coupon usage exactly once', async () => {
    const product = await addProduct()
    const coupon = await addCoupon()
    const order = await addOrder({
      coupon: coupon._id,
      couponUsageCounted: true,
      items: [{
        product: product._id,
        name: product.name,
        quantity: 2,
        unitPrice: 600,
        size: 'M',
        color: 'Black'
      }]
    })

    const outcomes = await Promise.all([
      rejectAdvancePayment(order._id, new mongoose.Types.ObjectId()),
      rejectAdvancePayment(order._id, new mongoose.Types.ObjectId())
    ])
    assert.equal(outcomes.filter(Boolean).length, 1)

    const [savedOrder, savedProduct, savedCoupon] = await Promise.all([
      Order.findById(order._id).lean(),
      Product.findById(product._id).lean(),
      Coupon.findById(coupon._id).lean()
    ])
    assert.equal(savedOrder.status, 'cancelled')
    assert.equal(savedOrder.paymentStatus, 'failed')
    assert.equal(savedOrder.statusHistory.filter(item => item.status === 'cancelled').length, 1)
    assert.equal(savedProduct.stock, 7)
    assert.equal(savedProduct.variantStocks[0].stock, 7)
    assert.equal(savedCoupon.usageCount, 0)
    assert.equal(savedOrder.couponUsageCounted, false)
  })

  await t.test('an aborted rejection transaction leaves order, inventory and coupon unchanged', async () => {
    const product = await addProduct()
    const coupon = await addCoupon()
    const order = await addOrder({
      coupon: coupon._id,
      couponUsageCounted: true,
      items: [{
        product: product._id,
        name: product.name,
        quantity: 2,
        unitPrice: 600,
        size: 'M',
        color: 'Black'
      }]
    })
    const session = await mongoose.startSession()

    try {
      await assert.rejects(session.withTransaction(async () => {
        const current = await Order.findById(order._id).session(session)
        const updated = await Order.findOneAndUpdate(
          buildAdvancePaymentVerificationFilter(current),
          buildAdvancePaymentVerificationUpdate({ decision: 'reject', reviewerId: new mongoose.Types.ObjectId() }),
          { new: true, runValidators: true, session }
        )
        assert.ok(updated)
        await restockOrderItems(current, session)
        await Coupon.updateOne({ _id: coupon._id, usageCount: { $gt: 0 } }, { $inc: { usageCount: -1 } }, { session })
        throw new Error('intentional rollback sentinel')
      }), /intentional rollback sentinel/)
    } finally {
      await session.endSession()
    }

    const [savedOrder, savedProduct, savedCoupon] = await Promise.all([
      Order.findById(order._id).lean(),
      Product.findById(product._id).lean(),
      Coupon.findById(coupon._id).lean()
    ])
    assert.equal(savedOrder.status, 'pending')
    assert.equal(savedOrder.paymentStatus, 'pending')
    assert.equal(savedOrder.couponUsageCounted, true)
    assert.equal(savedProduct.stock, 5)
    assert.equal(savedProduct.variantStocks[0].stock, 5)
    assert.equal(savedCoupon.usageCount, 1)
  })

  await t.test('only one concurrent delivery transition settles COD and appends history', async () => {
    const order = await addOrder({
      status: 'shipped',
      paymentStatus: 'partially_paid',
      paymentMethod: 'cod',
      advancePaymentAmount: 100
    })
    const snapshot = await Order.findById(order._id)
    const filter = buildDeliveryStatusCompareAndSetFilter(snapshot)
    const update = buildDeliveryStatusUpdate(snapshot, { status: 'delivered', now: new Date() })
    const results = await Promise.all([
      Order.findOneAndUpdate(filter, update, { new: true, runValidators: true }),
      Order.findOneAndUpdate(filter, update, { new: true, runValidators: true })
    ])

    assert.equal(results.filter(Boolean).length, 1)
    const saved = await Order.findById(order._id).lean()
    assert.equal(saved.status, 'delivered')
    assert.equal(saved.paymentStatus, 'paid')
    assert.equal(saved.statusHistory.filter(item => item.status === 'delivered').length, 1)
  })
})
