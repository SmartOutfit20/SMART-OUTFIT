import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import mongoose from 'mongoose'
import jwt from 'jsonwebtoken'
import { User, Product, Order, Setting, ActivityLog } from '../src/models/index.js'

const mongoUri = process.env.MONGODB_TEST_URI
const configuredDatabase = process.env.MONGODB_TEST_DATABASE
const configured = Boolean(mongoUri && configuredDatabase)

test('authenticated Express API integration: RBAC, checkout idempotency and stock reservation', {
  skip: configured ? false : 'Set MONGODB_TEST_URI and MONGODB_TEST_DATABASE to run isolated API integration tests.'
}, async t => {
  assert.match(
    configuredDatabase,
    /^smart_outfit_test(?:_[a-z0-9-]+)?$/i,
    'MONGODB_TEST_DATABASE must be a dedicated smart_outfit_test database.'
  )
  const databaseName = configuredDatabase + '_api'
  assert.ok(databaseName.length <= 63, 'The isolated API test database name must be at most 63 characters.')

  process.env.NODE_ENV = 'test'
  process.env.SMART_OUTFIT_DISABLE_AUTO_START = '1'
  process.env.JWT_SECRET ||= 'smart-outfit-api-integration-only-secret-not-for-production'
  const { default: app } = await import('../src/index.js')

  try {
    await mongoose.connect(mongoUri, { dbName: databaseName, serverSelectionTimeoutMS: 15000 })
    const hello = await mongoose.connection.db.admin().command({ hello: 1 })
    assert.ok(hello.setName || hello.msg === 'isdbgrid', 'A MongoDB replica set or sharded cluster is required.')
  } catch (error) {
    await mongoose.disconnect().catch(() => {})
    throw error
  }

  const ids = { users: [], products: [], orders: [] }
  const settingKeys = ['deliveryCharge', 'insideDhakaDeliveryCharge', 'outsideDhakaDeliveryCharge', 'freeShippingThreshold', 'orderSequence']
  let server
  t.after(async () => {
    if (server?.listening) {
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    }
    try {
      const orderIds = ids.orders.map(String)
      await Promise.all([
        Order.deleteMany({ _id: { $in: ids.orders } }),
        Product.deleteMany({ _id: { $in: ids.products } }),
        User.deleteMany({ _id: { $in: ids.users } }),
        Setting.deleteMany({ key: { $in: settingKeys } }),
        orderIds.length ? ActivityLog.deleteMany({ resource: 'order', resourceId: { $in: orderIds } }) : Promise.resolve()
      ])
    } finally {
      await mongoose.disconnect()
    }
  })

  const suffix = () => randomUUID().replace(/-/g, '')
  async function addUser(role) {
    const user = await User.create({
      name: 'API integration ' + role,
      email: role + '-' + suffix() + '@example.test',
      passwordHash: 'not-used-by-bearer-token-tests',
      role,
      isActive: true
    })
    ids.users.push(user._id)
    return user
  }
  function tokenFor(user, claimedRole = user.role) {
    return jwt.sign({ sub: String(user._id), role: claimedRole }, process.env.JWT_SECRET, { expiresIn: '5m' })
  }
  async function addProduct({ stock, name = 'API integration product' }) {
    const product = await Product.create({
      name: name + ' ' + suffix(),
      slug: 'api-integration-' + suffix(),
      price: 850,
      stock,
      variantStocks: [{ size: 'M', color: 'Black', stock }],
      isPublished: true
    })
    ids.products.push(product._id)
    return product
  }
  async function addAdvanceOrder(customer) {
    const order = await Order.create({
      orderNumber: 'API-' + suffix(),
      customer: customer._id,
      items: [],
      subtotal: 1000,
      deliveryCharge: 100,
      discount: 0,
      total: 1100,
      status: 'pending',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      advancePaymentAmount: 100,
      advancePaymentMethod: 'bkash',
      advancePaymentSender: '01712345678',
      advancePaymentTransactionId: 'TX-' + suffix(),
      statusHistory: [{ status: 'pending', note: 'API integration fixture.' }]
    })
    ids.orders.push(order._id)
    return order
  }

  await Setting.create([
    { key: 'deliveryCharge', value: 0 },
    { key: 'insideDhakaDeliveryCharge', value: 0 },
    { key: 'outsideDhakaDeliveryCharge', value: 0 },
    { key: 'freeShippingThreshold', value: 0 }
  ])

  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  const baseUrl = 'http://127.0.0.1:' + address.port

  async function request(path, { method = 'GET', token, body, headers = {} } = {}) {
    const response = await fetch(baseUrl + path, {
      method,
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    })
    const raw = await response.text()
    let data = null
    try { data = raw ? JSON.parse(raw) : null } catch { data = raw }
    return { status: response.status, data }
  }

  const customer = await addUser('customer')
  const viewer = await addUser('viewer')
  const support = await addUser('support')
  const admin = await addUser('admin')
  const customerToken = tokenFor(customer)
  const viewerToken = tokenFor(viewer)
  const supportToken = tokenFor(support)
  const adminToken = tokenFor(admin)

  await t.test('authentication uses the current database role, not a stale JWT role', async () => {
    const unauthenticated = await request('/api/orders/mine')
    assert.equal(unauthenticated.status, 401)

    const customerAccess = await request('/api/orders/admin/all', { token: customerToken })
    assert.equal(customerAccess.status, 403)

    // A token that still claims super_admin must not elevate a customer account.
    const stalePrivilegedToken = tokenFor(customer, 'super_admin')
    const staleRoleAccess = await request('/api/orders/admin/all', { token: stalePrivilegedToken })
    assert.equal(staleRoleAccess.status, 403)

    const viewerRead = await request('/api/orders/admin/all', { token: viewerToken })
    assert.equal(viewerRead.status, 200)
    assert.ok(Array.isArray(viewerRead.data))
  })

  await t.test('checkout requires an idempotency key and concurrent retries create one order', async () => {
    const product = await addProduct({ stock: 3 })
    const body = {
      items: [{ productId: String(product._id), quantity: 1, size: 'M', color: 'Black' }],
      deliveryAddress: {
        name: 'API Test Customer',
        phone: '01712345678',
        division: 'Dhaka',
        district: 'Dhaka',
        upazila: 'Dhanmondi',
        address: 'House 12, Road 5, Dhanmondi'
      }
    }

    const missingKey = await request('/api/orders', { method: 'POST', token: customerToken, body })
    assert.equal(missingKey.status, 400)
    assert.match(missingKey.data.message, /Idempotency-Key/)

    const key = 'api-checkout-' + suffix()
    const options = { method: 'POST', token: customerToken, body, headers: { 'Idempotency-Key': key } }
    const responses = await Promise.all([request('/api/orders', options), request('/api/orders', options)])
    for (const response of responses) {
      if (response.data?.order?._id) ids.orders.push(new mongoose.Types.ObjectId(response.data.order._id))
    }
    assert.deepEqual(responses.map(item => item.status).sort((a, b) => a - b), [200, 201])
    const orderIds = [...new Set(responses.map(item => String(item.data?.order?._id || '')))]
    assert.equal(orderIds.length, 1)
    assert.ok(orderIds[0])

    const [orderCount, savedProduct] = await Promise.all([
      Order.countDocuments({ customer: customer._id, 'items.product': product._id }),
      Product.findById(product._id).lean()
    ])
    assert.equal(orderCount, 1)
    assert.equal(savedProduct.stock, 2)
    assert.equal(savedProduct.variantStocks[0].stock, 2)

    const changedPayload = {
      ...body,
      items: [{ productId: String(product._id), quantity: 2, size: 'M', color: 'Black' }]
    }
    const changedRetry = await request('/api/orders', {
      method: 'POST',
      token: customerToken,
      body: changedPayload,
      headers: { 'Idempotency-Key': key }
    })
    assert.equal(changedRetry.status, 409)
    const unchangedProduct = await Product.findById(product._id).lean()
    assert.equal(unchangedProduct.stock, 2, 'a changed-payload retry must not reserve stock')

    const changedAddress = {
      ...body,
      deliveryAddress: { ...body.deliveryAddress, district: 'Chattogram', upazila: 'Panchlaish' }
    }
    const changedAddressRetry = await request('/api/orders', {
      method: 'POST',
      token: customerToken,
      body: changedAddress,
      headers: { 'Idempotency-Key': key }
    })
    assert.equal(changedAddressRetry.status, 409, 'a replay with a changed Bangladesh delivery address must conflict')

    const secondCustomer = await addUser('customer')
    const sameKeyForAnotherCustomer = await request('/api/orders', {
      method: 'POST',
      token: tokenFor(secondCustomer),
      body,
      headers: { 'Idempotency-Key': key }
    })
    if (sameKeyForAnotherCustomer.data?.order?._id) ids.orders.push(new mongoose.Types.ObjectId(sameKeyForAnotherCustomer.data.order._id))
    assert.equal(sameKeyForAnotherCustomer.status, 201, 'idempotency keys must be scoped to the authenticated customer')
    assert.notEqual(String(sameKeyForAnotherCustomer.data.order._id), orderIds[0])
    const finalProduct = await Product.findById(product._id).lean()
    assert.equal(finalProduct.stock, 1, 'a different customer order must reserve exactly one additional unit')
  })

  await t.test('two customers racing for the last variant unit cannot oversell', async () => {
    const product = await addProduct({ stock: 1, name: 'Last-unit API integration product' })
    const customerA = await addUser('customer')
    const customerB = await addUser('customer')
    const body = {
      items: [{ productId: String(product._id), quantity: 1, size: 'M', color: 'Black' }],
      deliveryAddress: {
        name: 'Stock Race Customer',
        phone: '01812345678',
        division: 'Dhaka',
        district: 'Dhaka',
        upazila: 'Gulshan',
        address: 'House 8, Road 2, Gulshan'
      }
    }
    const responses = await Promise.all([
      request('/api/orders', { method: 'POST', token: tokenFor(customerA), body, headers: { 'Idempotency-Key': 'stock-race-' + suffix() } }),
      request('/api/orders', { method: 'POST', token: tokenFor(customerB), body, headers: { 'Idempotency-Key': 'stock-race-' + suffix() } })
    ])
    for (const response of responses) {
      if (response.data?.order?._id) ids.orders.push(new mongoose.Types.ObjectId(response.data.order._id))
    }
    assert.deepEqual(responses.map(item => item.status).sort((a, b) => a - b), [201, 409])
    const [savedProduct, orderCount] = await Promise.all([
      Product.findById(product._id).lean(),
      Order.countDocuments({ 'items.product': product._id })
    ])
    assert.equal(savedProduct.stock, 0)
    assert.equal(savedProduct.variantStocks[0].stock, 0)
    assert.equal(orderCount, 1)
  })

  await t.test('customers can only list and request returns for their own orders', async () => {
    const ownOrder = await addAdvanceOrder(customer)
    const otherCustomer = await addUser('customer')
    const otherOrder = await addAdvanceOrder(otherCustomer)

    const mine = await request('/api/orders/mine', { token: customerToken })
    assert.equal(mine.status, 200)
    assert.ok(Array.isArray(mine.data))
    const listedIds = mine.data.map(order => String(order._id))
    assert.ok(listedIds.includes(String(ownOrder._id)), 'the customer should see their own order')
    assert.ok(!listedIds.includes(String(otherOrder._id)), 'the customer must not see another customer order')

    const foreignReturn = await request('/api/orders/' + otherOrder._id + '/return-request', {
      method: 'POST',
      token: customerToken,
      body: { reason: 'Customer attempted another account order' }
    })
    assert.equal(foreignReturn.status, 404, 'return requests must be scoped to the authenticated customer')
  })

  await t.test('payment verification is permission-checked and duplicate decisions conflict', async () => {
    const order = await addAdvanceOrder(customer)
    const path = '/api/orders/' + order._id + '/advance-payment-verify'

    const forbidden = await request(path, {
      method: 'PATCH',
      token: supportToken,
      body: { decision: 'approve', note: 'Support must not verify wallet payments.' }
    })
    assert.equal(forbidden.status, 403)

    const approved = await request(path, {
      method: 'PATCH',
      token: adminToken,
      body: { decision: 'approve', note: 'Manually checked in API integration test.' }
    })
    assert.equal(approved.status, 200)
    assert.equal(approved.data.status, 'confirmed')
    assert.equal(approved.data.paymentStatus, 'partially_paid')

    const duplicate = await request(path, {
      method: 'PATCH',
      token: adminToken,
      body: { decision: 'approve', note: 'Duplicate decision must be rejected.' }
    })
    assert.equal(duplicate.status, 409)

    const viewerUpdate = await request('/api/orders/' + order._id + '/status', {
      method: 'PATCH',
      token: viewerToken,
      body: { status: 'processing' }
    })
    assert.equal(viewerUpdate.status, 403)

    const saved = await Order.findById(order._id).lean()
    assert.equal(saved.status, 'confirmed')
    assert.equal(saved.paymentStatus, 'partially_paid')
    assert.equal(saved.statusHistory.filter(item => item.status === 'confirmed').length, 1)
  })
})
