import { z } from 'zod'

export class RelayError extends Error {
  constructor(code) { super(code); this.code = code }
}

export const tokenSchema = z.string().trim().min(1).max(512).regex(/^[\x21-\x7e]+$/)
const errorCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)

export function createApi(origin, resolveToken, fetcher = fetch) {
  async function request(path, { signal, method = 'GET', json, key, upload, token, authenticated = true } = {}) {
    const headers = {}
    if (authenticated) {
      const result = tokenSchema.safeParse(token ?? await resolveToken())
      if (!result.success) throw new RelayError('credential_missing')
      headers.Authorization = 'Bearer ' + result.data
    }
    if (key) headers['Idempotency-Key'] = key
    if (json !== undefined) headers['Content-Type'] = 'application/json'
    if (upload) Object.assign(headers, {
      'Content-Type': 'application/octet-stream',
      'X-Filename': encodeURIComponent(upload.filename),
      'Content-Length': String(upload.sizeBytes),
    })
    let response
    try {
      response = await fetcher(origin + path, { method, headers, redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(upload || path.endsWith('/download') ? 120_000 : 15_000)]),
        ...(upload?.sizeBytes ? { body: upload.stream, duplex: 'half' } : json === undefined ? {} : { body: JSON.stringify(json) }) })
    } catch {
      signal.throwIfAborted()
      throw new RelayError('server_unavailable')
    }
    if (!response.ok) {
      const failure = await response.json().catch(() => null)
      const code = errorCode.safeParse(failure?.error?.code)
      const resolvedCode = response.status === 404 && !code.success ? 'not_found' :
        (response.status === 401 ? 'authorization_required' : code.success ? code.data : 'server_error')
      const error = new RelayError(resolvedCode)
      if (response.status === 409 && (error.code === 'version_conflict' || error.code === 'audience_changed')) {
        error.details = failure?.error?.details
      }
      throw error
    }
    return response
  }
  async function json(path, schema, options) {
    const response = await request(path, options)
    const data = schema.safeParse(await response.json().catch(() => null))
    options.signal.throwIfAborted()
    if (!data.success) throw new RelayError('server_protocol')
    return data.data
  }
  return { request, json }
}
