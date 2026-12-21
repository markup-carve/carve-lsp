import { isMainThread } from 'node:worker_threads'
import { mock } from 'node:test'
import { DEFAULT_DIAGNOSTIC_DELAY_MS } from './diagnostic-scheduler.js'

// Preloaded only by the burst test's server. Leave I/O and immediates live.
if (isMainThread) {
  mock.timers.enable({ apis: ['setTimeout'] })
  process.once('message', () => {
    mock.timers.tick(DEFAULT_DIAGNOSTIC_DELAY_MS)
    mock.timers.reset()
  })
}
