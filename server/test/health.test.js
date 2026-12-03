import test from 'node:test'
import assert from 'node:assert/strict'
import mongoose from 'mongoose'
import { getHealthStatus } from '../src/routes/health.js'

test('health readiness returns 200 only when MongoDB is connected', () => {
  const ready = getHealthStatus(mongoose.ConnectionStates.connected)
  assert.equal(ready.httpStatus, 200)
  assert.equal(ready.body.status, 'ok')
  assert.equal(ready.body.database, 'connected')
  assert.ok(Number.isFinite(Date.parse(ready.body.timestamp)))

  for (const state of [
    mongoose.ConnectionStates.disconnected,
    mongoose.ConnectionStates.connecting,
    mongoose.ConnectionStates.disconnecting
  ]) {
    const notReady = getHealthStatus(state)
    assert.equal(notReady.httpStatus, 503)
    assert.equal(notReady.body.status, 'not_ready')
    assert.equal(notReady.body.database, 'not_connected')
  }
})
