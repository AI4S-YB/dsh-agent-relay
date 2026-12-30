import { eligible, inbox, prepareWithdrawal } from './inbox.js'
import { inboxQuerySchema } from '@local/agent-relay-shared'
import { checkAppend, createDraft, draftSchema, readDraft } from './drafts.js'
import { randomUUID } from 'node:crypto'
import { MIMEType } from 'node:util'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import type { Context, MiddlewareHandler } from 'hono'
import {
  addMembersSchema, appendNodeSchema, appendNodeV2Schema, attachmentContentDisposition, attachThreadTaskSchema, createTaskSchema, createThreadSchema, createThreadV2Schema,
  listAuditQuerySchema, listNodesQuerySchema, listThreadFilesQuerySchema, listThreadsQuerySchema, listThreadsV2QuerySchema, markReadSchema,
  moveThreadTaskSchema, parseFilenameHeader, pluginReleaseQuerySchema, sessionSyncQuerySchema, syncSummaryQuerySchema, transferOwnerSchema,
  updateTaskSchema, updateThreadSchema, updateThreadV2Schema, uploadFileHeadersSchema, upsertTaskMemberSchema,
} from '@local/agent-relay-shared'
import type { NodeFile, Thread, User, V2Thread } from '@local/agent-relay-shared'
import { authenticateRequest, createAuthProvider, mountIdentityRoutes } from './auth.js'
import type { RelayEnv } from './auth.js'
import { queryAuditEvents, redactThreadAuditMetadata } from './audit.js'
import { requireThreadAuthz } from './authz.js'
import { assertAuthConfig } from './config.js'
import type { Config } from './config.js'
import { openDatabase } from './database.js'
import type { RelayDatabase } from './database.js'
import { ApiError, forbidden, idempotencyKey, invalid, jsonInput, notFound, parse, unauthorized } from './http.js'
import { idempotentProtocol } from './idempotency.js'
import { createPluginReleaseCheck } from './plugin-release.js'
import { fileTooLarge, LocalDiskStorageDriver } from './storage.js'
import type { StorageDriver } from './storage.js'
import { checkOriginCsrf, selfCheckScryptSync } from './security.js'
import { RelayStore } from './store.js'
import * as tasks from './tasks.js'

type RelayContext = Context<RelayEnv>

function v1Thread(thread: V2Thread): Thread {
  return {
    id: thread.id, title: thread.title, createdBy: thread.createdBy, status: thread.status,
    latestSeq: thread.latestSeq, lastReadSeq: thread.lastReadSeq, unreadCount: thread.unreadCount,
    hasUnreadMention: thread.hasUnreadMention, latestNodeSummary: thread.latestNodeSummary,
    members: thread.members, liveState: thread.liveState, createdAt: thread.createdAt, updatedAt: thread.updatedAt,
  }
}

function publicUser(user: User): User {
  return { id: user.id, username: user.username, displayName: user.displayName, email: user.email, createdAt: user.createdAt }
}

export function createApp(config: Config, options: {
  storage?: StorageDriver
  reportError?: (error: Error) => void
} = {}): { app: Hono<RelayEnv>; db: RelayDatabase; close: () => void; cleanupExpiredStages: (now?: Date) => Promise<{ reclaimed: number; failed: number }> } {
  assertAuthConfig(config)
  selfCheckScryptSync()
  const db = openDatabase(config.sqlitePath)
  const storage = options.storage ?? new LocalDiskStorageDriver(config.storageRoot)
  const store = new RelayStore(db, config)
  const app = new Hono<RelayEnv>()
  const reportError = options.reportError ?? (error => console.error(error))
  const pluginRelease = createPluginReleaseCheck(config.pluginReleaseToken, fetch, reportError)
  try {
    const auth = createAuthProvider(db, config)
    // This middleware must precede auth.mount so it also protects login and logout.
    app.use('*', async (c, next) => {
      checkOriginCsrf({
        method: c.req.method, path: new URL(c.req.url).pathname, authorization: c.req.header('Authorization'),
        origin: c.req.header('Origin'), referer: c.req.header('Referer'), requestUrl: c.req.url,
        host: c.req.header('Host'), forwardedProto: c.req.header('X-Forwarded-Proto'), publicOrigin: config.publicOrigin,
        trustProxyHops: config.trustProxyHops, isProduction: config.nodeEnv === 'production',
      })
      await next()
    })
    auth.mount(app)
    const apiAuth: MiddlewareHandler<RelayEnv> = async (c, next) => {
      c.header('Cache-Control', 'private, no-store')
      const resolved = authenticateRequest(db, auth, c)
      if (!resolved) throw unauthorized()
      if (resolved.kind === 'bearer' && resolved.tokenScope === 'cli_draft') {
        const route = c.req.method + ' ' + c.req.path
        if (!/^(GET \/api\/v2\/(me|inbox|threads\/[^/]+\/(handoff-context|files\/[^/]+))|POST \/api\/v2\/(drafts|threads\/[^/]+\/files))$/.test(route))
          throw new ApiError(403, 'token_scope_denied', 'Token scope denied')
      }
      if (resolved.tokenScope) c.header('X-Relay-Token-Scope', resolved.tokenScope)
      c.set('auth', resolved)
      c.set('user', publicUser(resolved.user))
      await next()
    }
    app.use('/api/v1/*', apiAuth)
    app.use('/api/v2/*', apiAuth)
    mountIdentityRoutes(app, db, config, auth)

    const upload = async (c: RelayContext, protocol: 'v1' | 'v2') => {
      const threadId = c.req.param('id')!
      const actor = c.get('user').id
      const key = idempotencyKey(c, true)!
      if (c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/octet-stream') {
        throw new ApiError(415, 'unsupported_media_type', 'Expected application/octet-stream')
      }
      const headers = parse(uploadFileHeadersSchema, { filename: c.req.header('X-Filename'), mimeType: c.req.header('X-Mime-Type') })
      let filename: string
      try { filename = parseFilenameHeader(headers.filename) } catch { throw invalid('X-Filename must be URI-encoded') }
      let mimeType: string | null = null
      if (headers.mimeType !== undefined) {
        try { mimeType = new MIMEType(headers.mimeType).toString() } catch { throw invalid('Invalid X-Mime-Type') }
      }
      const lengthHeader = c.req.header('Content-Length')
      if (lengthHeader !== undefined && !/^\d+$/.test(lengthHeader)) throw invalid('Invalid Content-Length')
      const length = Number(lengthHeader ?? 0)
      if (length > config.maxFileBytes) throw fileTooLarge()
      store.checkUpload(threadId, actor, length, protocol, key)
      const storageKey = `fil_${randomUUID()}`
      const stream = c.req.raw.body ?? new ReadableStream<Uint8Array>({ start: controller => controller.close() })
      const stored = await storage.put(storageKey, stream, config.maxFileBytes, c.req.raw.signal)
      let retained = false
      try {
        c.req.raw.signal.throwIfAborted()
        if (lengthHeader !== undefined && length !== stored.sizeBytes) throw invalid('Content-Length does not match upload')
        const file: NodeFile = { id: storageKey, threadId, nodeId: null, filename, mimeType, ...stored, uploadedBy: actor, createdAt: new Date().toISOString() }
        store.checkUpload(threadId, actor, stored.sizeBytes, protocol, key)
        const draftOnly = c.get('auth').tokenScope === 'cli_draft'
        const result = idempotentProtocol(db, protocol, key, `upload:${threadId}`, actor, { headers, ...stored, ...(draftOnly && { draftOnly }) }, 201, () => ({ file: store.insertFile(file, storageKey, protocol, draftOnly) }))
        if (result.replayed) store.checkUploadReplay(result.body.file.id)
        retained = !result.replayed
        return c.json(result.body, result.status)
      } finally {
        if (!retained) await storage.delete(storageKey)
      }
    }

    app.get('/api/v1/threads', c => {
      const { status } = parse(listThreadsQuerySchema, c.req.query())
      return c.json({ threads: store.threads(c.get('user').id, status) })
    })
    app.post('/api/v1/threads', async c => {
      const key = idempotencyKey(c, true)
      const { body, raw } = await jsonInput(c, createThreadSchema)
      const actor = c.get('user').id
      const result = idempotentProtocol(db, 'v1', key, 'create-thread', actor, raw, 201, () => ({ thread: store.createThread(actor, body) }))
      return c.json(result.body, result.status)
    })
    app.get('/api/v1/threads/:id', c => {
      const id = c.req.param('id')
      const actor = c.get('user').id
      const thread = store.threadV2(id, actor)
      const files = store.files(id)
      return c.json({ thread: v1Thread(thread), nodes: store.nodes(id, 0, undefined, files), files })
    })
    app.patch('/api/v1/threads/:id', async c => {
      const id = c.req.param('id')!; const actor = c.get('user').id
      store.threadV2(id, actor)
      const { body } = await jsonInput(c, updateThreadSchema)
      store.updateThread(id, actor, body)
      return c.json({ thread: v1Thread(store.threadV2(id, actor)) })
    })
    app.post('/api/v1/threads/:id/members', async c => {
      const id = c.req.param('id')!; const actor = c.get('user').id
      store.threadV2(id, actor)
      const { body, raw } = await jsonInput(c, addMembersSchema)
      const result = idempotentProtocol(db, 'v1', idempotencyKey(c), `members:${id}`, actor, raw, 200, () => ({ members: store.addMembers(id, actor, body.memberIds) }))
      return c.json(result.body, result.status)
    })
    app.post('/api/v1/threads/:id/read', async c => {
      const id = c.req.param('id')!; const actor = c.get('user').id
      store.threadV2(id, actor)
      const { body, raw } = await jsonInput(c, markReadSchema)
      const result = idempotentProtocol(db, 'v1', idempotencyKey(c), `read:${id}`, actor, raw, 200, () => ({ lastReadSeq: store.markRead(id, actor, body.lastReadSeq) }))
      return c.json(result.body, result.status)
    })
    app.get('/api/v1/threads/:id/nodes', c => {
      const id = c.req.param('id'); const actor = c.get('user').id
      store.threadV2(id, actor)
      const { sinceSeq = 0, kind } = parse(listNodesQuerySchema, c.req.query())
      return c.json({ nodes: store.nodes(id, sinceSeq, kind) })
    })
    app.post('/api/v1/threads/:id/nodes', async c => {
      const id = c.req.param('id')!; const actor = c.get('user').id
      store.threadV2(id, actor)
      const key = idempotencyKey(c, true)!
      const { body, raw } = await jsonInput(c, appendNodeSchema).catch(error => {
        if (error instanceof ApiError && Array.isArray(error.details) && error.details.some(issue => issue.path[0] === 'attachments' || issue.path[0] === 'fileIds')) {
          throw new ApiError(400, 'invalid', error.message, error.details)
        }
        throw error
      })
      const result = idempotentProtocol(db, 'v1', key, `append:${id}`, actor, raw, 201, () => ({ node: store.appendNode(id, actor, body) }))
      return c.json(result.body, result.status)
    })
    app.get('/api/v1/threads/:id/files', c => c.json(store.vaultFiles(c.req.param('id'), c.get('user').id, parse(listThreadFilesQuerySchema, c.req.query()))))
    app.post('/api/v1/threads/:id/files', c => upload(c, 'v1'))
    app.on(['HEAD', 'GET'], '/api/v1/files/:fileId/download', async c => {
      const file = store.downloadFile(c.req.param('fileId'), c.get('user').id)
      c.header('Content-Disposition', attachmentContentDisposition(file.filename)); c.header('Content-Type', file.mimeType ?? 'application/octet-stream')
      c.header('Content-Length', String(file.sizeBytes)); c.header('X-Content-Type-Options', 'nosniff')
      if (c.req.method === 'HEAD') return c.body(null, 200)
      return c.body(await storage.get(file.storageKey, c.req.raw.signal), 200)
    })
    app.get('/api/v1/sync/summary', c => {
      const { threadIds } = parse(syncSummaryQuerySchema, c.req.query())
      const filter = threadIds === undefined ? undefined : new Set(threadIds.split(',').map(id => id.trim()).filter(Boolean))
      return c.json(store.syncSummary(c.get('user').id, filter))
    })
    app.get('/api/v1/sync/session-summary', c => {
      const { threadId, sinceSeq } = parse(sessionSyncQuerySchema, c.req.query())
      return c.json(store.sessionSyncSummary(c.get('user').id, threadId, sinceSeq))
    })

    app.get('/api/v2/tasks', c => c.json(tasks.listTasks(db, c.get('user').id)))
    app.post('/api/v2/tasks', async c => {
      const { body, raw } = await jsonInput(c, createTaskSchema)
      const actor = c.get('user').id
      const result = idempotentProtocol(db, 'v2', idempotencyKey(c, true), 'create-task', actor, raw, 201, () => ({ task: tasks.createTask(db, actor, body) }))
      return c.json(result.body, result.status)
    })
    app.get('/api/v2/tasks/:taskId', c => {
      const actor = c.get('user').id
      return c.json(tasks.taskDetail(db, actor, c.req.param('taskId'), (taskId, limit) => store.threadsForTask(actor, taskId, limit)))
    })
    app.get('/api/v2/tasks/:taskId/audit', c => {
      const query = parse(listAuditQuerySchema, c.req.query())
      return c.json(tasks.taskAudit(db, c.get('user').id, c.req.param('taskId'), query))
    })
    app.patch('/api/v2/tasks/:taskId', async c => {
      const { body } = await jsonInput(c, updateTaskSchema)
      const actor = c.get('user').id
      const result = db.transaction(() => ({ task: tasks.updateTask(db, actor, c.req.param('taskId'), body) })).immediate()
      return c.json(result)
    })
    app.post('/api/v2/tasks/:taskId/members', async c => {
      const { body, raw } = await jsonInput(c, upsertTaskMemberSchema)
      const actor = c.get('user').id; const taskId = c.req.param('taskId')
      const result = idempotentProtocol(db, 'v2', idempotencyKey(c), `task-members:${taskId}`, actor, raw, 200, () => ({ members: tasks.upsertMember(db, actor, taskId, body) }))
      return c.json(result.body, result.status)
    })
    app.delete('/api/v2/tasks/:taskId/members/:userId', c => {
      const actor = c.get('user').id; const taskId = c.req.param('taskId'); const userId = c.req.param('userId')
      const result = idempotentProtocol(db, 'v2', idempotencyKey(c), `task-members:${taskId}`, actor, { userId }, 200, () => ({ members: tasks.removeMember(db, actor, taskId, userId) }))
      return c.json(result.body, result.status)
    })

    app.get('/api/v2/threads', c => {
      const query = parse(listThreadsV2QuerySchema, c.req.query())
      const threads = store.threadsV2(c.get('user').id, query.status, query.taskId, query.includeSubtree)
      return c.json({ threads })
    })
    app.post('/api/v2/threads', async c => {
      const { body, raw } = await jsonInput(c, createThreadV2Schema)
      const actor = c.get('user').id
      const result = idempotentProtocol(db, 'v2', idempotencyKey(c, true), 'create-thread', actor, raw, 201, () => ({ thread: store.createThreadV2(actor, body) }))
      return c.json(result.body, result.status)
    })
    app.get('/api/v2/threads/:id', c => {
      const actor = c.get('user').id; const id = c.req.param('id'); const thread = store.threadV2(id, actor)
      return c.json({ thread, nodes: store.nodes(id, 0), files: store.files(id) })
    })
    app.patch('/api/v2/threads/:id', async c => {
      const { body } = await jsonInput(c, updateThreadV2Schema); const actor = c.get('user').id; const id = c.req.param('id')
      return c.json({ thread: store.updateThreadV2(id, actor, body) })
    })
    app.post('/api/v2/threads/:id/members', async c => {
      const { body, raw } = await jsonInput(c, addMembersSchema); const actor = c.get('user').id; const id = c.req.param('id')
      const result = idempotentProtocol(db, 'v2', idempotencyKey(c), `members:${id}`, actor, raw, 200, () => ({ members: store.addMembers(id, actor, body.memberIds) }))
      return c.json(result.body, result.status)
    })
    app.delete('/api/v2/threads/:id/members/:userId', c => {
      const actor = c.get('user').id; const id = c.req.param('id'); const userId = c.req.param('userId')
      const result = idempotentProtocol(db, 'v2', idempotencyKey(c), `members:${id}`, actor, { userId }, 200, () => ({ members: store.removeThreadMember(id, actor, userId) }))
      return c.json(result.body, result.status)
    })
    app.post('/api/v2/threads/:id/owner', async c => {
      const { body, raw } = await jsonInput(c, transferOwnerSchema); const actor = c.get('user').id; const id = c.req.param('id')
      const result = idempotentProtocol(db, 'v2', idempotencyKey(c), `owner:${id}`, actor, raw, 200, () => ({ members: store.transferThreadOwner(id, actor, body.newOwnerUserId) }))
      return c.json(result.body, result.status)
    })
    app.post('/api/v2/threads/:id/tasks', async c => {
      const { body, raw } = await jsonInput(c, attachThreadTaskSchema); const actor = c.get('user').id; const id = c.req.param('id')
      const result = idempotentProtocol(db, 'v2', idempotencyKey(c), `mounts:${id}`, actor, raw, 200, () => ({ thread: store.attachTask(id, actor, body.taskId) }))
      return c.json(result.body, result.status)
    })
    app.delete('/api/v2/threads/:id/tasks/:taskId', c => {
      const actor = c.get('user').id; const id = c.req.param('id'); const taskId = c.req.param('taskId')
      const result = idempotentProtocol(db, 'v2', idempotencyKey(c), `mounts:${id}`, actor, { taskId }, 200, () => ({ thread: store.detachTask(id, actor, taskId) }))
      return c.json(result.body, result.status)
    })
    app.post('/api/v2/threads/:id/tasks/move', async c => {
      const { body, raw } = await jsonInput(c, moveThreadTaskSchema); const actor = c.get('user').id; const id = c.req.param('id')
      const result = idempotentProtocol(db, 'v2', idempotencyKey(c), `mounts:${id}`, actor, raw, 200, () => ({ thread: store.moveTask(id, actor, body.fromTaskId, body.toTaskId) }))
      return c.json(result.body, result.status)
    })
    app.get('/api/v2/threads/:id/audit', c => {
      const actor = c.get('user').id
      const id = c.req.param('id')
      requireThreadAuthz(db, actor, id)
      const query = parse(listAuditQuerySchema, c.req.query())
      return c.json(queryAuditEvents(db, {
        objectType: 'thread', objectId: id, action: query.action, limit: query.limit, cursor: query.cursor,
        redactMetadata: metadata => redactThreadAuditMetadata(db, actor, metadata),
      }))
    })
    app.get('/api/v2/threads/:id/nodes', c => {
      const actor = c.get('user').id; const id = c.req.param('id'); store.threadV2(id, actor)
      const { sinceSeq = 0, kind } = parse(listNodesQuerySchema, c.req.query())
      return c.json({ nodes: store.nodes(id, sinceSeq, kind) })
    })
    app.get('/api/v2/inbox', c => {
      const { tab, limit } = parse(inboxQuerySchema, c.req.query())
      if (tab === 'sent' && c.get('auth').tokenScope === 'cli_draft')
        throw new ApiError(403, 'token_scope_denied', 'Token scope denied')
      return c.json(inbox(db, c.get('user').id, tab, limit))
    })
    app.post('/api/v2/threads/:id/nodes/:seq/asks/:askIndex/withdraw', c => {
      const { id, seq, askIndex } = c.req.param()
      const actor = c.get('user').id
      const withdraw = prepareWithdrawal(db, actor, id, Number(seq), Number(askIndex))
      const result = idempotentProtocol(db, 'v2', idempotencyKey(c, true), 'withdraw:' + id + ':' + seq + ':' + askIndex, actor, '{}', 200, withdraw)
      return c.json(result.body, result.status)
    })
    app.get('/api/v2/threads/:id/handoff-context', c => {
      const { id, title, status, discussionMode, liveState } = store.threadV2(c.req.param('id'), c.get('user').id)
      const { sinceSeq = 0 } = parse(listNodesQuerySchema, c.req.query())
      return c.json({ thread: { id, title, status, discussionMode, liveState, latestHandoffSeq: liveState.latestHandoffSeq },
        handoffs: store.nodes(id, sinceSeq, 'handoff'), openRequestsForMe: inbox(db, c.get('user').id, 'waiting', Infinity, id).items })
    })
    app.get('/api/v2/threads/:id/files/:fileId', async c => {
      const { id, fileId } = c.req.param()
      if (!db.prepare(`SELECT 1 FROM node_files f JOIN thread_nodes n ON n.id=f.node_id
        WHERE f.id=? AND f.thread_id=? AND n.kind='handoff'`).get(fileId, id)) throw notFound()
      const file = store.downloadFile(fileId, c.get('user').id)
      c.header('Content-Disposition', attachmentContentDisposition(file.filename))
      c.header('Content-Type', 'application/octet-stream')
      return c.body(await storage.get(file.storageKey, c.req.raw.signal))
    })
    app.post('/api/v2/drafts', async c => {
      const { body, raw } = await jsonInput(c, draftSchema)
      const actor = c.get('user').id
      checkAppend(db, actor, body.threadId, 'handoff')
      const result = idempotentProtocol(db, 'v2', idempotencyKey(c, true), 'draft', actor, raw, 201,
        () => createDraft(db, actor, body, config.publicOrigin ?? new URL(c.req.url).origin))
      return c.json(result.body, result.status)
    })
    app.get('/api/v2/drafts/:id', async c => {
      if (c.get('auth').kind !== 'cookie') throw forbidden('Web session required')
      const actor = c.get('user').id
      const { threadId, payload, files: staged, revision, expiresAt } = readDraft(db, actor, c.req.param('id'))
      const thread = store.threadV2(threadId, actor)
      if (c.req.query('download') === '1') {
        const file = staged.find(f => f.fileId === (c.req.query('fileId') ?? staged[0]?.fileId))
        if (!file) throw notFound()
        c.header('Content-Disposition', attachmentContentDisposition(file.filename))
        c.header('Content-Type', 'application/octet-stream')
        c.header('X-Content-Type-Options', 'nosniff')
        return c.body(await storage.get(file.storageKey, c.req.raw.signal))
      }
      const files = staged.map(({storageKey, expiresAt, ...file}) => {
        const replaces = file.replacesFileId
        const isCurrentTip = replaces ? !!db.prepare(`SELECT 1 FROM node_files f WHERE f.id=? AND f.thread_id=? AND f.node_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM node_files newer WHERE newer.replaces_file_id=f.id)`).get(replaces, threadId) : null
        return { ...file, isCurrentTip }
      })
      const noteCount = db.prepare("SELECT count(*) FROM thread_nodes WHERE thread_id=? AND seq>? AND kind='note'")
        .pluck().get(threadId, payload.baseLatestHandoffSeq)
      const recipientIds = [...new Set([...thread.members.map(m => m.userId), ...(thread.viewers ?? []).map(v => v.id)])].sort()
      return c.json({ eligibleIds: recipientIds.filter(uid => eligible(db, uid, threadId)),
        openRequestsForMe: inbox(db, actor, 'waiting', Infinity, threadId).items, payload: {...payload, attachment: payload.attachments[0]}, revision, expiresAt, noteCount, recipientIds, isCurrentTip: files[0]?.isCurrentTip ?? null,
        membershipRevision: thread.membershipRevision, mountRevision: thread.mountRevision, latestHandoffSeq: thread.liveState.latestHandoffSeq,
        files, file: files[0] })
    })
    app.post('/api/v2/threads/:id/nodes', async c => {
      const { body, raw } = await jsonInput(c, appendNodeV2Schema).catch(error => {
        if (error instanceof ApiError && Array.isArray(error.details) && error.details.some(issue => issue.path[0] === 'attachments' || issue.path[0] === 'fileIds')) {
          throw new ApiError(400, 'invalid', error.message, error.details)
        }
        throw error
      }); const actor = c.get('user').id; const id = c.req.param('id')
      const consume = body.kind === 'handoff' && body.consumeDraftId
      const cookie = c.get('auth').kind === 'cookie'
      if (consume && !cookie) throw forbidden('Web confirmation required')
      checkAppend(db, actor, id, body.kind)
      const result = idempotentProtocol(db, 'v2', idempotencyKey(c, true), `append:${id}`, actor, raw, 201,
        () => store.appendNodeV2(id, actor, body, cookie),
        consume ? ({ node, autoJoined }) => ({ seq: node.seq, autoJoined }) : undefined,
        consume ? receipt => {
          const { seq, autoJoined } = receipt as { seq: number; autoJoined: boolean }
          return { node: store.nodes(id, seq - 1, 'handoff')[0], autoJoined }
        } : undefined)
      return c.json(result.body, result.status)
    })
    app.get('/api/v2/threads/:id/files', c => c.json(store.vaultFiles(c.req.param('id'), c.get('user').id, parse(listThreadFilesQuerySchema, c.req.query()))))
    app.post('/api/v2/threads/:id/files', c => upload(c, 'v2'))
    app.on(['HEAD', 'GET'], '/api/v2/files/:fileId/download', async c => {
      const file = store.downloadFile(c.req.param('fileId'), c.get('user').id)
      c.header('Content-Disposition', attachmentContentDisposition(file.filename)); c.header('Content-Type', file.mimeType ?? 'application/octet-stream')
      c.header('Content-Length', String(file.sizeBytes)); c.header('X-Content-Type-Options', 'nosniff')
      if (c.req.method === 'HEAD') return c.body(null, 200)
      return c.body(await storage.get(file.storageKey, c.req.raw.signal), 200)
    })
    app.post('/api/v2/threads/:id/read', async c => {
      const { body, raw } = await jsonInput(c, markReadSchema); const actor = c.get('user').id; const id = c.req.param('id')
      const result = idempotentProtocol(db, 'v2', idempotencyKey(c), `read:${id}`, actor, raw, 200, () => ({ lastReadSeq: store.markRead(id, actor, body.lastReadSeq) }))
      return c.json(result.body, result.status)
    })
    app.get('/api/v2/sync/summary', c => {
      const { threadIds } = parse(syncSummaryQuerySchema, c.req.query())
      const filter = threadIds === undefined ? undefined : new Set(threadIds.split(',').map(id => id.trim()).filter(Boolean))
      return c.json(store.syncSummaryV2(c.get('user').id, filter))
    })
    app.get('/api/v2/sync/session-summary', c => {
      const { threadId, sinceSeq } = parse(sessionSyncQuerySchema, c.req.query())
      return c.json(store.sessionSyncSummaryV2(c.get('user').id, threadId, sinceSeq))
    })

    app.get('/healthz', c => c.json({ ok: true as const }))
    app.get('/api/v1/plugin-release', async c => {
      const { capabilities } = parse(pluginReleaseQuerySchema, c.req.query())
      const release = await pluginRelease()
      if (!release) return c.json({ release: null })
      const requested = new Set(capabilities?.split(','))
      const { version, dshVersion, sha256, commit, dshRange } = release
      return c.json({ release: {
        version, dshVersion, sha256,
        ...(requested.has('git') && commit ? { commit } : {}),
        ...(requested.has('range') && dshRange ? { dshRange } : {}),
      } })
    })
    if (config.webDistDir) {
      app.all('/api/*', () => { throw notFound() }); app.all('/auth/*', () => { throw notFound() })
      const spa = serveStatic({ root: config.webDistDir, path: 'index.html' })
      app.on(['HEAD', 'GET'], '*', serveStatic({ root: config.webDistDir }), (c, next) => c.req.header('Accept')?.includes('text/html') ? spa(c, next) : next())
    }

    app.onError((error, c) => {
      if (error instanceof ApiError) {
        if (error.status === 429) c.header('Retry-After', String((error.details as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds ?? 1))
        return c.json({ error: { code: error.code, message: error.message, details: error.details } }, error.status)
      }
      reportError(error)
      return c.json({ error: { code: 'internal_error', message: 'Internal server error' } }, 500)
    })
    app.notFound(() => { throw notFound() })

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
  } catch (error) {
    db.close()
    throw error
  }
}
