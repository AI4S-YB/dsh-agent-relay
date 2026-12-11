import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { readConfig } from './config.js'

const config = readConfig()
const { app, close } = createApp(config)
const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, address => {
  console.log('Agent Relay listening on', address.address, 'port', address.port)
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => server.close(() => close()))
}
