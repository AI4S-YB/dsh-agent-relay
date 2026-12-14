import { z } from 'zod'
import { linkSchema } from './links.js'
import { handoffPacketV1Schema, nodeSummarySchema, threadStatusSchema, threadNodeSchema, threadSchema,
  nodeFileSchema, userSchema } from './protocol.js'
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
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/)
const session = z.strictObject({ sessionId: id })
const thread = session.extend({ threadId })
const mode = z.enum(['full', 'delta'])
const deliver = z.enum(['draft', 'prompt'])
export const limit = z.number().int().min(1).max(40).optional()
export const handoffDraft = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('new'), title: z.string().trim().min(1).max(500), memberIds: z.array(id).max(100).optional(),
    packet: handoffPacketV1Schema, attachmentPaths: z.array(filename).max(10).optional() }),
  z.strictObject({ kind: z.literal('append'), threadId, replyToSeq: seq.optional(), mentions: z.array(id).max(100).optional(),
    packet: handoffPacketV1Schema, attachmentPaths: z.array(filename).max(10).optional() }),
])
const filePreview = z.strictObject({ filename: z.string(), sizeBytes: cursor, sha256: fingerprint })
const connection = {
  health: z.enum(['ok', 'unavailable']),
  identity: z.enum(['ok', 'unavailable', 'unauthorized', 'not_configured', 'skipped_unsaved_origin']),
  user: userSchema.optional(),
}
const credential = z.strictObject({ bound: z.boolean(), writable: z.boolean() })
const error = z.strictObject({ outcome: z.literal('error'), code: z.string() })
const contract = (request, result) => ({ request, result: z.union([z.strictObject({ outcome: z.literal('ok'), ...result }), error]) })
const syncResult = {
  threadId, title: z.string(), fromSeq: seq, toSeq: cursor, syncedSeq: cursor, localDir: z.string(),
  downloadedFiles: z.array(filePreview.extend({ fileId: id, localPath: z.string() })), envelopeText: z.string(),
  quoteSummary: z.strictObject({ label: z.string(), title: z.string(), detail: z.string().optional(), body: z.string() }), delivered: deliver,
}
const toolResult = z.strictObject({ callId: z.string().max(256), toolName: id, isError: z.boolean(),
  summary: z.string().max(200).optional(), text: z.string(), truncated: z.boolean() })
export const rpc = {
  getConfig: contract(z.strictObject({}), { config: normalizedConfig, fingerprint, editable: z.boolean(), credential, ...connection }),
  saveConfig: contract(z.strictObject({ config: normalizedConfig, expectedFingerprint: fingerprint }),
    { config: normalizedConfig, fingerprint, reloadRequired: z.boolean() }),
  testConnection: contract(z.strictObject({ serverUrl: origin.optional() }), connection),
  saveCredential: contract(z.strictObject({ token: tokenSchema }), { bound: z.literal(true), user: userSchema }),
  status: contract(session, { protocol: z.literal(1), configured: z.boolean(), serverUrl: origin,
    pollIntervalSeconds: z.number().int(), user: userSchema.optional(), linkedThread: linkSchema.optional() }),
  listThreads: contract(session, { threads: z.array(threadSchema), users: z.array(userSchema), links: z.record(z.string(), linkSchema) }),
  getThreadDetail: contract(thread, { thread: threadSchema, nodes: z.array(threadNodeSchema), files: z.array(nodeFileSchema), syncedSeq: cursor }),
  pollSync: contract(session, { totalUnreadThreads: cursor, totalUnreadNodes: cursor, linked: z.strictObject({
    threadId, title: z.string(), status: threadStatusSchema, latestSeq: cursor, syncedSeq: cursor,
    behindCount: cursor, latestNode: nodeSummarySchema.nullable(),
  }).optional() }),
  getSessionTurns: contract(session.extend({ limit }), { turns: z.array(z.strictObject({
    turnSeq: cursor, displayTurn: seq, speaker: z.enum(['human', 'agent']), text: z.string(), hasAttachments: z.boolean(),
    toolResults: z.array(toolResult),
  })) }),
  postNote: contract(thread.extend({ bodyText: z.string().max(60_000).refine(value => !!value.trim()),
    replyToSeq: seq.optional(), idempotencyKey: key.optional() }), { node: threadNodeSchema }),
  prepareHandoff: contract(session.extend({ draft: handoffDraft }), { confirmationCode: key, idempotencyKey: key,
    expiresInSeconds: z.literal(300), preview: z.strictObject({ title: z.string(), recipients: z.array(userSchema),
      conclusion: z.string(), excerptsCount: cursor, attachments: z.array(filePreview), privacyNotice: z.string() }) }),
  commitHandoff: contract(session.extend({ confirmationCode: key }), { thread: threadSchema, node: threadNodeSchema }),
  syncToSession: contract(thread.extend({ targetSessionId: id.optional(), mode, deliver }), syncResult),
}
