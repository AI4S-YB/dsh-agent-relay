import { randomUUID } from 'node:crypto'
import { MIMEType } from 'node:util'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import {
  addMembersSchema, appendNodeSchema, attachmentContentDisposition, createThreadSchema, listNodesQuerySchema,
  listThreadFilesQuerySchema, listThreadsQuerySchema, markReadSchema, parseFilenameHeader, pluginReleaseQuerySchema,
  sessionSyncQuerySchema, syncSummaryQuerySchema, updateThreadSchema,
  uploadFileHeadersSchema,
} from '@local/agent-relay-shared'
import type { NodeFile } from '@local/agent-relay-shared'
import { authenticateRequest, createAuthProvider, mountIdentityRoutes } from './auth.js'
import type { RelayEnv } from './auth.js'
import { assertAuthConfig } from './config.js'
import type { Config } from './config.js'
import { openDatabase } from './database.js'
import type { RelayDatabase } from './database.js'
import { ApiError, idempotencyKey, invalid, jsonInput, notFound, parse, unauthorized } from './http.js'
import { idempotent } from './idempotency.js'
import { createPluginReleaseCheck } from './plugin-release.js'
import { fileTooLarge, LocalDiskStorageDriver } from './storage.js'
import type { StorageDriver } from './storage.js'
import { RelayStore } from './store.js'

export function createApp(config: Config, options: {
  storage?: StorageDriver
  reportError?: (error: Error) => void
} = {}): { app: Hono<RelayEnv>; db: RelayDatabase; close: () => void; cleanupExpiredStages: (now?: Date) => Promise<{ reclaimed: number; failed: number }> } {
  assertAuthConfig(config)
  const db = openDatabase(config.sqlitePath)
  const storage = options.storage ?? new LocalDiskStorageDriver(config.storageRoot)
  const store = new RelayStore(db, config)
  const app = new Hono<RelayEnv>()
  const reportError = options.reportError ?? (error => console.error(error))
  const pluginRelease = createPluginReleaseCheck(config.pluginReleaseToken, fetch, reportError)
  try {
    const auth = createAuthProvider(db, config)
    auth.mount(app)
    app.use('/api/v1/*', async (c, next) => {
      c.header('Cache-Control', 'private, no-store')
      const user = authenticateRequest(db, auth, c)
      if (!user) throw unauthorized()
      c.set('user', user)
      await next()
    })
    mountIdentityRoutes(app, db)
  } catch (error) {
    db.close()
    throw error
  }

  app.onError((error, c) => {
    if (error instanceof ApiError) {
      return c.json({ error: { code: error.code, message: error.message, details: error.details } }, error.status)
    }
    reportError(error)
    return c.json({ error: { code: 'internal_error', message: 'Internal server error' } }, 500)
  })
  app.notFound(() => { throw notFound() })
  app.get('/healthz', c => c.json({ ok: true as const }))

  app.get('/api/v1/threads', c => {
    const { status } = parse(listThreadsQuerySchema, c.req.query())
    return c.json({ threads: db.transaction(() => store.threads(c.get('user').id, status))() })
  })
  app.post('/api/v1/threads', async c => {
    const key = idempotencyKey(c, true)
    const { body, raw } = await jsonInput(c, createThreadSchema)
    const actor = c.get('user').id
    const result = idempotent(db, key, 'create-thread', actor, raw, 201, () => ({ thread: store.createThread(actor, body) }))
    return c.json(result.body, result.status)
  })
  app.get('/api/v1/threads/:id', c => {
    const id = c.req.param('id')
    const result = db.transaction(() => {
      const thread = store.thread(id, c.get('user').id)
      const files = store.files(id)
      return { thread, nodes: store.nodes(id, 0, undefined, files), files }
    })()
    return c.json(result)
  })
  app.patch('/api/v1/threads/:id', async c => {
    const id = c.req.param('id')
    const actor = c.get('user').id
    store.requireMember(id, actor)
    const { body } = await jsonInput(c, updateThreadSchema)
    return c.json({ thread: store.updateThread(id, actor, body) })
  })
  app.post('/api/v1/threads/:id/members', async c => {
    const id = c.req.param('id')
    const actor = c.get('user').id
    store.requireMember(id, actor)
    const { body, raw } = await jsonInput(c, addMembersSchema)
    const result = idempotent(db, idempotencyKey(c), `members:${id}`, actor, raw, 200, () => {
      return { members: store.addMembers(id, actor, body.memberIds) }
    })
    return c.json(result.body, result.status)
  })
  app.post('/api/v1/threads/:id/read', async c => {
    const id = c.req.param('id')
    const actor = c.get('user').id
    store.requireMember(id, actor)
    const { body, raw } = await jsonInput(c, markReadSchema)
    const result = idempotent(db, idempotencyKey(c), `read:${id}`, actor, raw, 200, () => ({
      lastReadSeq: store.markRead(id, actor, body.lastReadSeq),
    }))
    return c.json(result.body, result.status)
  })
  app.get('/api/v1/threads/:id/nodes', c => {
    const id = c.req.param('id')
    store.requireMember(id, c.get('user').id)
    const { sinceSeq = 0, kind } = parse(listNodesQuerySchema, c.req.query())
    return c.json({ nodes: db.transaction(() => store.nodes(id, sinceSeq, kind))() })
  })
  app.post('/api/v1/threads/:id/nodes', async c => {
    const id = c.req.param('id')
    const actor = c.get('user').id
    store.requireMember(id, actor)
    const key = idempotencyKey(c, true)
    const { body, raw } = await jsonInput(c, appendNodeSchema).catch(error => {
      if (error instanceof ApiError && Array.isArray(error.details) &&
        error.details.some(issue => issue.path[0] === 'attachments' || issue.path[0] === 'fileIds')) {
        throw new ApiError(400, 'invalid', error.message, error.details)
      }
      throw error
    })
    const result = idempotent(db, key, `append:${id}`, actor, raw, 201, () => {
      return { node: store.appendNode(id, actor, body) }
    })
    return c.json(result.body, result.status)
  })

  app.get('/api/v1/threads/:id/files', c => {
    const query = parse(listThreadFilesQuerySchema, c.req.query())
    return c.json(store.vaultFiles(c.req.param('id'), c.get('user').id, query))
  })
  app.post('/api/v1/threads/:id/files', async c => {
    const threadId = c.req.param('id')
    const actor = c.get('user').id
    store.requireWritable(threadId, actor)
    const key = idempotencyKey(c, true)
    if (c.req.header('Content-Type')?.trim().toLowerCase() !== 'application/octet-stream') {
      throw new ApiError(415, 'unsupported_media_type', 'Expected application/octet-stream')
    }
    const headers = parse(uploadFileHeadersSchema, { filename: c.req.header('X-Filename'), mimeType: c.req.header('X-Mime-Type') })
    let filename: string
    try {
      filename = parseFilenameHeader(headers.filename)
    } catch {
      throw invalid('X-Filename must be URI-encoded')
    }
    let mimeType: string | null = null
    if (headers.mimeType !== undefined) {
      try {
        mimeType = new MIMEType(headers.mimeType).toString()
      } catch {
        throw invalid('Invalid X-Mime-Type')
      }
    }
    const length = c.req.header('Content-Length')
    if (length !== undefined && !/^\d+$/.test(length)) throw invalid('Invalid Content-Length')
    if (length !== undefined && Number(length) > config.maxFileBytes) throw fileTooLarge()

    store.checkUpload(threadId, actor, Number(length ?? 0), key)
    const storageKey = `fil_${randomUUID()}`
    const stream = c.req.raw.body ?? new ReadableStream<Uint8Array>({ start: controller => controller.close() })
    const stored = await storage.put(storageKey, stream, config.maxFileBytes, c.req.raw.signal)
    let retained = false
    try {
      c.req.raw.signal.throwIfAborted()
      if (length !== undefined && Number(length) !== stored.sizeBytes) throw invalid('Content-Length does not match upload')
      const file: NodeFile = {
        id: storageKey, threadId, nodeId: null, filename, mimeType, ...stored, uploadedBy: actor, createdAt: new Date().toISOString(),
      }
      const result = idempotent(db, key, `upload:${threadId}`, actor, { headers, ...stored }, 201, () => {
        return { file: store.insertFile(file, storageKey) }
      })
      if (result.replayed) store.checkUploadReplay(result.body.file.id)
      retained = !result.replayed
      return c.json(result.body, result.status)
    } finally {
      if (!retained) await storage.delete(storageKey)
    }
  })
  app.on(['HEAD', 'GET'], '/api/v1/files/:fileId/download', async c => {
    const file = store.downloadFile(c.req.param('fileId'), c.get('user').id)
    c.header('Content-Disposition', attachmentContentDisposition(file.filename))
    c.header('Content-Type', file.mimeType ?? 'application/octet-stream')
    c.header('Content-Length', String(file.sizeBytes))
    c.header('X-Content-Type-Options', 'nosniff')
    if (c.req.method === 'HEAD') return c.body(null, 200)
    const stream = await storage.get(file.storageKey, c.req.raw.signal).catch(error => {
      c.header('Content-Disposition', undefined)
      c.header('Content-Type', undefined)
      c.header('Content-Length', undefined)
      throw error
    })
    return c.body(stream, 200)
  })
  app.get('/api/v1/sync/summary', c => {
    const { threadIds } = parse(syncSummaryQuerySchema, c.req.query())
    const filter = threadIds === undefined ? undefined : new Set(threadIds.split(',').map(id => id.trim()).filter(Boolean))
    return c.json(store.syncSummary(c.get('user').id, filter))
  })
  app.get('/api/v1/sync/session-summary', c => {
    const { threadId, sinceSeq } = parse(sessionSyncQuerySchema, c.req.query())
    return c.json(db.transaction(() => store.sessionSyncSummary(c.get('user').id, threadId, sinceSeq))())
  })
  app.get('/api/v1/plugin-release', async c => {
    const { capabilities } = parse(pluginReleaseQuerySchema, c.req.query())
    const release = await pluginRelease()
    if (capabilities === 'git' || !release) return c.json({ release })
    const { version, dshVersion, sha256 } = release
    return c.json({ release: { version, dshVersion, sha256 } })
  })
  if (config.webDistDir) {
    app.all('/api/*', () => { throw notFound() })
    app.all('/auth/*', () => { throw notFound() })
    const spa = serveStatic({ root: config.webDistDir, path: 'index.html' })
    app.on(['HEAD', 'GET'], '*', serveStatic({ root: config.webDistDir }), (c, next) => {
      if (c.req.header('Accept')?.includes('text/html')) return spa(c, next)
      return next()
    })
  }
  let running: Promise<{ reclaimed: number; failed: number }> | undefined
  function cleanupExpiredStages(now = new Date()) {
    return running ??= store.cleanupExpiredStages(storage, now).finally(() => { running = undefined })
  }
  const timer = config.gcIntervalMs > 0 ? setInterval(() => {
    if (!running) void cleanupExpiredStages().catch(reportError)
  }, config.gcIntervalMs).unref() : undefined
  return { app, db, cleanupExpiredStages, close() {
    clearInterval(timer)
    if (running) void running.then(() => db.close(), () => db.close())
    else db.close()
  } }
}
