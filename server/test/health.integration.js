import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import mongoose from 'mongoose'

const mongoUri = process.env.MONGODB_TEST_URI
const configuredDatabase = process.env.MONGODB_TEST_DATABASE
const configured = Boolean(mongoUri && configuredDatabase)

test('HTTP health endpoint follows live MongoDB readiness', {
  skip: configured ? false : 'Set MONGODB_TEST_URI and MONGODB_TEST_DATABASE to run the isolated health integration test.'
}, async t => {
  assert.match(configuredDatabase, /^smart_outfit_test(?:_[a-z0-9-]+)?$/i,
    'MONGODB_TEST_DATABASE must be a dedicated smart_outfit_test database.')
  const databaseName = configuredDatabase + '_health'
  assert.ok(databaseName.length <= 63, 'The isolated health test database name must be at most 63 characters.')

  process.env.NODE_ENV = 'test'
  process.env.SMART_OUTFIT_DISABLE_AUTO_START = '1'
  process.env.JWT_SECRET ||= 'smart-outfit-health-integration-only-secret-not-for-production'

  await mongoose.connect(mongoUri, { dbName: databaseName, serverSelectionTimeoutMS: 15000 })
  const hello = await mongoose.connection.db.admin().command({ hello: 1 })
  assert.ok(hello.setName || hello.msg === 'isdbgrid', 'A MongoDB replica set or sharded cluster is required.')

  const { default: app } = await import('../src/index.js')
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = 'http://127.0.0.1:' + server.address().port

  t.after(async () => {
    server.closeAllConnections?.()
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await mongoose.disconnect().catch(() => {})
  })

  const ready = await fetch(baseUrl + '/api/health')
  assert.equal(ready.status, 200)
  const readyBody = await ready.json()
  assert.equal(readyBody.service, 'SMART OUTFIT API')
  assert.equal(readyBody.status, 'ok')
  assert.equal(readyBody.database, 'connected')
  assert.ok(Number.isFinite(Date.parse(readyBody.timestamp)))
  assert.deepEqual(Object.keys(readyBody).sort(), ['database', 'service', 'status', 'timestamp'])

  await mongoose.disconnect()
  const unavailable = await fetch(baseUrl + '/api/health')
  assert.equal(unavailable.status, 503)
  const unavailableBody = await unavailable.json()
  assert.equal(unavailableBody.status, 'not_ready')
  assert.equal(unavailableBody.database, 'not_connected')
  assert.deepEqual(Object.keys(unavailableBody).sort(), ['database', 'service', 'status', 'timestamp'])
})
