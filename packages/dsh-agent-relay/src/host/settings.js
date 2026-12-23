import { createHash } from 'node:crypto'
import { z } from 'zod'
import { createApi, RelayError } from './api.js'
import { Config, originOf } from './contracts.js'
import { v2MeResponseSchema } from './protocol.js'

const normalize = raw => {
  const config = Config.parse(raw ?? {})
  return { ...config, serverUrl: originOf(config.serverUrl) }
}
const fingerprint = config => createHash('sha256').update(JSON.stringify(config)).digest('hex')
const healthSchema = z.strictObject({ ok: z.literal(true) })

export function createSettings({ raw, getCredentials, reference, getEditor, entry, fetcher }) {
  const config = normalize(raw)
  const resolveToken = async () => (await getCredentials()?.resolve(reference))?.value
  const api = createApi(config.serverUrl, resolveToken, fetcher)
  const credential = async () => {
    const value = await getCredentials()?.describe(reference)
    return { bound: value?.configured === true, writable: value?.writable === true }
  }
  const me = async (signal, token) => {
    try { return (await api.json('/api/v2/me', v2MeResponseSchema, { signal, token })).user }
    catch (error) {
      if (error.code === 'not_found') throw new RelayError('server_upgrade_required')
      throw error
    }
  }
  async function probe(serverUrl, signal) {
    const target = originOf(serverUrl ?? config.serverUrl)
    if (!target) throw new RelayError('invalid_input')
    const saved = target === config.serverUrl
    const probeApi = saved ? api : createApi(target, undefined, fetcher)
    let health = 'unavailable'
    try { await probeApi.json('/healthz', healthSchema, { signal, authenticated: false }); health = 'ok' }
    catch { signal.throwIfAborted() }
    if (!saved) return { health, identity: 'skipped_unsaved_origin' }
    if (!(await credential()).bound) return { health, identity: 'not_configured' }
    try { return { health, identity: 'ok', user: await me(signal) } }
    catch (error) {
      signal.throwIfAborted()
      if (error.code === 'server_upgrade_required') return { health, identity: 'server_upgrade_required' }
      return { health, identity: error.code === 'authorization_required' ? 'unauthorized' : 'unavailable' }
    }
  }
  return {
    config, api, me, credential, resolveToken,
    async getConfig(_request, signal) {
      return { config, fingerprint: fingerprint(config), editable: !!(entry && getEditor()), credential: await credential(),
        ...await probe(undefined, signal) }
    },
    async saveConfig({ config: requested, expectedFingerprint }, signal) {
      const next = normalize(requested)
      const nextFingerprint = fingerprint(next)
      const editor = getEditor()
      if (!editor || !entry) throw new RelayError('configuration_unavailable')
      let reloadRequired = false
      await editor.edit(entry, current => {
        signal.throwIfAborted()
        const currentFingerprint = fingerprint(normalize(current))
        if (currentFingerprint !== expectedFingerprint) throw new RelayError('configuration_conflict')
        reloadRequired = currentFingerprint !== nextFingerprint
        return reloadRequired ? next : current
      })
      return { config: next, fingerprint: nextFingerprint, reloadRequired }
    },
    testConnection: (request, signal) => probe(request.serverUrl, signal),
    async saveCredential({ token }, signal) {
      const provider = getCredentials()
      if (!(await credential()).writable) throw new RelayError('credential_write_failed')
      const user = await me(signal, token)
      signal.throwIfAborted()
      await provider.set(reference, token)
      return { bound: true, user }
    },
  }
}
