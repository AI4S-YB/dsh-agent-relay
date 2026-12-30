import { z } from 'zod'
import { linkSchema } from './links.js'
import { v2InboxResponseSchema, withdrawalSchema, handoffPacketV1Schema, nodeSummarySchema, threadStatusSchema, threadNodeSchema,
  nodeFileSchema, userSchema, pathRefSchema, threadFilesResponseSchema, versionConflictTipSchema,
  discussionModeSchema, v2MeUserSchema, v2TaskSummarySchema, v2ThreadSchema, audienceConflictDetailsSchema } from './protocol.js'
import { tokenSchema } from './api.js'

export function originOf(value) {
  try {
    const url = new URL(value)
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      url.pathname === '/' && !url.search && !url.hash && !/[?#]/.test(value)) return url.origin
  } catch { /* Invalid origin. */ }
}

const origin = z.string().trim().max(2048).refine(value => originOf(value) !== undefined)
const filename = z.string().trim().min(1).max(4096).refine(value => !value.includes('\0'))
// FileTree paths are exact. Trimming can select a different file with the same stem.
const attachmentPath = z.string().max(4096).refine(value => !!value.trim() && !value.includes('\0'))
const config = {
  serverUrl: origin.default('http://127.0.0.1:8090'),
  filesRoot: filename.default('~/agent-relay-files'),
  pollIntervalSeconds: z.number().int().min(5).max(120).default(15),
}
export const Config = z.strictObject(config).prefault({})
const normalizedConfig = z.strictObject({ serverUrl: origin, filesRoot: filename, pollIntervalSeconds: config.pollIntervalSeconds.removeDefault() })
const id = z.string().min(1).max(256)
export const threadId = id.regex(/^[a-zA-Z0-9_-]+$/)
const cursor = z.number().int().nonnegative()
const seq = cursor.min(1)
const key = z.uuid()
export const maxAttachmentBytes = 100 * 1024 * 1024
export const downloadChunkSize = 512 * 1024
const range = { offset: cursor.max(maxAttachmentBytes), length: seq.max(downloadChunkSize) }
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/)
const session = z.strictObject({ sessionId: id })
const thread = session.extend({ threadId })
const download = session.extend({ downloadId: key })
const stage = session.extend({ stageId: key })
const chunkData = z.string().min(1).max(4 * Math.ceil(downloadChunkSize / 3)).base64()
const mode = z.enum(['full', 'delta'])
const deliver = z.enum(['draft', 'prompt'])
export const limit = z.number().int().min(1).max(40).optional()
const draftFields = {
  packet: handoffPacketV1Schema, attachmentPaths: z.array(attachmentPath).max(10).optional(),
  attachments: z.array(z.strictObject({ path: attachmentPath, replacesFileId: threadId.optional(),
    note: z.string().trim().min(1).optional() })).max(10).optional(),
  expectedMemberIds: z.array(id).max(101).optional(),
}
export const handoffDraft = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('new'), taskId: threadId, title: z.string().trim().min(1).max(500), memberIds: z.array(id).max(100).optional(),
    expectedRecipientIds: z.array(id).optional(), discussionMode: discussionModeSchema.optional(), mentions: z.array(id).max(100).optional(), ...draftFields }),
  z.strictObject({ kind: z.literal('append'), threadId, replyToSeq: seq.optional(), mentions: z.array(id).max(100).optional(),
    expectedRecipientIds: z.array(id).max(500).optional(), expectedMembershipRevision: seq.optional(), expectedMountRevision: seq.optional(),
    ...draftFields }),
]).refine(draft => !(draft.attachments && draft.attachmentPaths))
const fileInfo = z.strictObject({ filename: z.string(), sizeBytes: cursor, sha256: fingerprint })
const filePreview = fileInfo.extend({ replacesFileId: id.optional(), replacesLabel: z.string().optional(),
  note: z.string().optional(), unchanged: z.boolean().optional(), staleTip: versionConflictTipSchema.optional() })
const savedFile = fileInfo.extend({ fileId: id, localPath: z.string(), location: z.enum(['workspace', 'cache']),
  conflictSavedAs: z.string().optional() })
const replacement = z.strictObject({ threadId, fileId: id, artifactId: id, versionNo: seq, filename,
  modified: z.boolean(), unchanged: z.boolean() })
const pendingAck = z.strictObject({ threadId, toSeq: cursor })
export const conflictDetails = z.strictObject({ fileId: id, artifactId: id, expectedFileId: id, currentTip: versionConflictTipSchema })
const connection = {
  health: z.enum(['ok', 'unavailable']),
  identity: z.enum(['ok', 'unavailable', 'unauthorized', 'not_configured', 'server_upgrade_required', 'skipped_unsaved_origin']),
  user: v2MeUserSchema.optional(),
}
const credential = z.strictObject({ bound: z.boolean(), writable: z.boolean() })
const error = z.strictObject({ outcome: z.literal('error'), code: z.string() })
const contract = (request, result) => ({ request, result: z.union([z.strictObject({ outcome: z.literal('ok'), ...result }), error]) })
const syncResult = {
  threadId, title: z.string(), fromSeq: cursor, toSeq: cursor, syncedSeq: cursor, localDir: z.string(),
  downloadedFiles: z.array(savedFile), pendingAck: pendingAck.optional(), envelopeText: z.string(),
  quoteSummary: z.strictObject({ label: z.string(), title: z.string(), detail: z.string().optional(), body: z.string() }), delivered: deliver,
}
const toolResult = z.strictObject({ callId: z.string().max(256), toolName: id, isError: z.boolean(),
  summary: z.string().max(200).optional(), text: z.string(), truncated: z.boolean() })
export const rpc = {
  getConfig: contract(z.strictObject({}), { config: normalizedConfig, fingerprint, editable: z.boolean(), credential, ...connection }),
  saveConfig: contract(z.strictObject({ config: normalizedConfig, expectedFingerprint: fingerprint }),
    { config: normalizedConfig, fingerprint, reloadRequired: z.boolean() }),
  testConnection: contract(z.strictObject({ serverUrl: origin.optional() }), connection),
  saveCredential: contract(z.strictObject({ token: tokenSchema }), { bound: z.literal(true), user: v2MeUserSchema }),
  status: contract(session, { protocol: z.literal(2), configured: z.boolean(), serverUrl: origin,
    pollIntervalSeconds: z.number().int(), user: v2MeUserSchema.optional(), linkedThread: linkSchema.optional(), incompatibleServer: z.boolean().optional() }),
  listTasks: contract(session, { tasks: z.array(v2TaskSummarySchema), truncated: z.boolean() }),
  getInbox: contract(session.extend({ tab: z.enum(['waiting','sent']) }), v2InboxResponseSchema.shape),
  withdraw: contract(thread.extend({ nodeSeq: seq, askIndex: cursor }), withdrawalSchema.shape),
  listThreads: contract(session.extend({ status: threadStatusSchema.optional(), taskId: threadId.optional(), includeSubtree: z.boolean().optional() }), {
    threads: z.array(v2ThreadSchema), threadsTruncated: z.boolean().optional(), tasks: z.array(v2TaskSummarySchema), tasksTruncated: z.boolean(),
    users: z.array(userSchema), links: z.record(z.string(), linkSchema),
  }),
  getThreadDetail: contract(thread.extend({ expectedReaderId: id.optional() }), { thread: v2ThreadSchema, nodes: z.array(threadNodeSchema), files: z.array(nodeFileSchema),
    syncedSeq: cursor, readerId: id.optional() }),
  setThreadStatus: contract(thread.extend({ accountId: id, status: threadStatusSchema }), { thread: v2ThreadSchema }),
  setThreadMode: contract(thread.extend({ accountId: id, discussionMode: discussionModeSchema }), { thread: v2ThreadSchema }),
  markThreadRead: contract(thread.extend({ lastReadSeq: cursor, readerId: id }), { lastReadSeq: cursor }),
  checkPluginUpdate: contract(session, { installedVersion: z.string(), update: z.strictObject({
    version: z.string(), releaseUrl: z.url(), downloadUrl: z.url(),
    gitSpec: z.string().optional(), gitFallbackSpec: z.string().optional(), installSpec: z.string().optional(),
  }).nullable() }),
  getThreadFiles: contract(thread.extend({ view: z.enum(['latest', 'all']).optional(), artifactId: threadId.optional(),
    snapshotSeq: cursor.optional(), limit: seq.max(200).optional(), cursor: z.string().min(1).max(4096).optional() }),
    threadFilesResponseSchema.shape),
  listWorkspaceDir: contract(session.extend({ relPath: z.string().max(4096).default(''),
    query: z.string().max(200).optional(), showHidden: z.boolean().default(false) }), {
    available: z.boolean(), rootLabel: z.string(), rootPath: z.string().optional(), truncated: z.boolean(),
    entries: z.array(z.strictObject({ relPath: z.string(), path: z.string(), name: z.string(),
      kind: z.enum(['file', 'directory']), sizeBytes: cursor.optional(), mtimeMs: z.number().optional() })).max(200),
  }),
  stageBrowserFileStart: contract(session.extend({ filename, sizeBytes: cursor.max(maxAttachmentBytes) }), {
    stageId: key, filename, path: filename, chunkSize: z.literal(downloadChunkSize), done: z.boolean(),
    sizeBytes: cursor, sha256: fingerprint.optional(),
  }),
  stageBrowserFileChunk: contract(stage.extend({ offset: range.offset, dataBase64: chunkData }), {
    done: z.boolean(), path: filename, filename, sizeBytes: cursor, sha256: fingerprint.optional(),
  }),
  discardBrowserFile: contract(stage, {}),
  inspectTrayFiles: contract(session.extend({ paths: z.array(attachmentPath).max(10), threadId: threadId.optional() }), {
    files: z.array(z.discriminatedUnion('readable', [
      fileInfo.extend({ path: attachmentPath, readable: z.literal(true), suggestedReplace: replacement.optional() }),
      z.strictObject({ path: attachmentPath, filename, readable: z.literal(false), errorCode: id }),
    ])),
  }),
  prepareFileDownload: contract(thread.extend({ fileId: threadId }), {
    downloadId: key, filename, mimeType: z.string().nullable(), sizeBytes: cursor.max(maxAttachmentBytes),
    sha256: fingerprint, chunkSize: z.literal(downloadChunkSize),
  }),
  readFileDownloadChunk: contract(download.extend(range), {
    offset: range.offset, byteLength: range.length, done: z.boolean(),
    dataBase64: chunkData,
  }),
  cancelFileDownload: contract(download, {}),
  saveThreadFiles: contract(thread.extend({ fileIds: z.array(threadId).min(1).max(10), workspace: z.boolean().optional() }),
    { savedFiles: z.array(savedFile) }),
  ackSyncDelivery: contract(session.extend(pendingAck.shape), { syncedSeq: cursor }),
  pollSync: contract(session, { totalUnreadThreads: cursor, totalUnreadNodes: cursor, linked: z.strictObject({
    threadId, title: z.string(), status: threadStatusSchema, latestSeq: cursor, syncedSeq: cursor,
    behindCount: cursor, latestNode: nodeSummarySchema.nullable(),
  }).optional() }),
  getSessionTurns: contract(session.extend({ limit }), { turns: z.array(z.strictObject({
    turnSeq: cursor, displayTurn: seq, speaker: z.enum(['human', 'agent']), text: z.string(), hasAttachments: z.boolean(),
    toolResults: z.array(toolResult),
  })) }),
  postNote: contract(thread.extend({ bodyText: z.string().max(60_000).refine(value => !!value.trim()),
    replyToSeq: seq.optional(), resolveTargetIds: z.array(id).optional(), idempotencyKey: key.optional(), expectedRecipientIds: z.array(id).max(500).optional(),
    expectedMembershipRevision: seq.optional(), expectedMountRevision: seq.optional() }), { node: threadNodeSchema, autoJoined: z.boolean() }),
  prepareHandoff: contract(session.extend({ draft: handoffDraft }), { confirmationCode: key, idempotencyKey: key,
    expiresInSeconds: z.literal(300), preview: z.strictObject({ title: z.string(), discussionMode: discussionModeSchema,
      tasks: z.array(z.strictObject({ taskId: id, title: z.string() })), hasHiddenTasks: z.boolean(), recipients: z.array(userSchema), viewers: z.array(userSchema),
      willAutoJoin: z.boolean(), taskScopeNotice: z.string().optional(), conclusion: z.string(), excerptsCount: cursor, attachments: z.array(filePreview),
      totalAttachmentBytes: cursor, refs: z.array(pathRefSchema), privacyNotice: z.string() }) }),
  commitHandoff: { request: session.extend({ confirmationCode: key }), result: z.union([
    z.strictObject({ outcome: z.literal('ok'), thread: v2ThreadSchema, node: threadNodeSchema, autoJoined: z.boolean() }), error,
    z.strictObject({ outcome: z.literal('conflict'), code: z.literal('version_conflict'),
      conflict: conflictDetails.extend({ attachmentIndex: cursor }) }),
    z.strictObject({ outcome: z.literal('conflict'), code: z.literal('audience_changed'), audienceConflict: audienceConflictDetailsSchema,
      createdThreadId: threadId.optional() }),
  ]) },
  syncToSession: contract(thread.extend({ targetSessionId: id.optional(), mode, deliver }), syncResult),
}
