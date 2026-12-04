import { Router } from 'express'
import mongoose from 'mongoose'

const router = Router()

export function getHealthStatus(connectionState) {
  const databaseConnected = connectionState === mongoose.ConnectionStates.connected
  return {
    httpStatus: databaseConnected ? 200 : 503,
    body: {
      service: 'SMART OUTFIT API',
      status: databaseConnected ? 'ok' : 'not_ready',
      database: databaseConnected ? 'connected' : 'not_connected',
      timestamp: new Date().toISOString()
    }
  }
}

// Readiness probe: a live process without its required database is not ready
// to receive commerce traffic. Keep this endpoint free of credentials/host data.
router.get('/', (req, res) => {
  const health = getHealthStatus(mongoose.connection.readyState)
  res.status(health.httpStatus).json(health.body)
})

export default router
