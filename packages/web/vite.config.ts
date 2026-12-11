import { defineConfig } from 'vite'

const target = process.env.RELAY_DEV_API_URL || 'http://127.0.0.1:8090'

export default defineConfig({
  server: { proxy: { '/api': target, '/auth': target, '/healthz': target } },
})
