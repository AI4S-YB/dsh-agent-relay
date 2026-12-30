import { z } from 'zod'

const text = z.string().trim().min(1)
const verbatim = z.string().refine(value => value.trim().length > 0, 'Must contain text')
const id = z.string().min(1)
const seq = z.number().int().positive()
const cursor = z.number().int().nonnegative()
const timestamp = z.iso.datetime()
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
export const usernameSchema = z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)
export const threadStatusSchema = z.enum(['open', 'resolved', 'archived'])
export const nodeKindSchema = z.enum(['handoff', 'note'])

const ruledOutItem = z.strictObject({ option: text, rejectedBecause: text })
export const pathRefSchema = z.strictObject({
  path: text, host: text.optional(), label: text.optional(), note: text.optional(),
})
export const handoffPacketV1Schema = z.strictObject({
  schemaVersion: z.literal(1),
  conclusion: text,
  refs: z.array(pathRefSchema).max(50).optional(),
  ask: z.array(z.strictObject({ toUserIds: z.array(id).optional(), text })).optional(),
  locked: z.array(text).optional(),
  openAssumptions: z.array(text).optional(),
  ruledOut: z.array(ruledOutItem).optional(),
  supersedes: z.array(z.strictObject({ targetSeq: seq, whatChanged: text })).optional(),
  excerpts: z.array(z.strictObject({
    speaker: z.enum(['human', 'agent', 'external']),
    sourceTurnSeq: cursor.optional(),
    label: text,
    content: verbatim,
    redacted: z.boolean().optional(),
  })).optional(),
})

export const fileReferenceSchema = z.strictObject({
  fileId: id, filename: text, nodeSeq: seq, sha256, sizeBytes: cursor,
})
const sourcedText = z.strictObject({ text, sourceSeq: seq })
export const threadLiveStateSchema = z.strictObject({
  latestHandoffSeq: cursor,
  latestConclusion: text.nullable(),
  activeLocked: z.array(sourcedText.extend({ supersededBySeq: seq.optional() })),
  activeOpenAssumptions: z.array(sourcedText),
  ruledOut: z.array(ruledOutItem.extend({ sourceSeq: seq, supersededBySeq: seq.optional() })),
  latestFiles: z.array(fileReferenceSchema),
})

export const userSchema = z.strictObject({
  id, username: usernameSchema, displayName: text, email: z.email().nullable(), createdAt: timestamp,
})
export const userResponseSchema = z.strictObject({ user: userSchema })
export const usersResponseSchema = z.strictObject({ users: z.array(userSchema) })
export const authModeSchema = z.strictObject({
  authMode: z.enum(['local', 'password', 'oidc']), allowSelfRegister: z.boolean(),
  passcodeRequired: z.boolean(), devHeaderEnabled: z.boolean(),
})
export const localLoginSchema = z.strictObject({ username: usernameSchema, displayName: text.optional(), passcode: z.string().optional() })
export const okResponseSchema = z.strictObject({ ok: z.literal(true) })
export const apiTokenSchema = z.strictObject({
  scope: z.enum(['full', 'cli_draft']).optional(),
  id, name: text, lastUsedAt: timestamp.nullable(), expiresAt: timestamp.nullable(),
  revokedAt: timestamp.nullable(), createdAt: timestamp,
})
export const createTokenSchema = z.strictObject({ scope: z.enum(['full', 'cli_draft']).optional(), name: text, expiresAt: timestamp.optional() })
export const revokeTokenSchema = z.strictObject({ tokenId: id })
export const tokenResponseSchema = z.strictObject({ token: apiTokenSchema, plaintext: z.string().optional() })
export const tokensResponseSchema = z.strictObject({ tokens: z.array(apiTokenSchema) })

export const threadMemberSchema = z.strictObject({
  threadId: id, userId: id, role: z.enum(['owner', 'member']), lastReadSeq: cursor,
  joinedAt: timestamp, user: userSchema,
})
export const nodeFileSchema = z.strictObject({
  id, threadId: id, nodeId: id.nullable(), filename: text, mimeType: z.string().nullable(),
  sha256, sizeBytes: cursor, uploadedBy: id, createdAt: timestamp,
})
export const fileResponseSchema = z.strictObject({ file: nodeFileSchema })
export const uploadFileHeadersSchema = z.strictObject({ filename: text, mimeType: z.string().optional() })

export const nodeAttachmentInputSchema = z.strictObject({
  fileId: id, replacesFileId: id.optional(), note: text.optional(),
})
const newNodeFields = {
  attachments: z.array(nodeAttachmentInputSchema).optional(), expectedMemberIds: z.array(id).optional(),
  replyToSeq: seq.optional(), mentions: z.array(id).optional(), fileIds: z.array(id).optional(),
}
export const appendNodeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...newNodeFields, kind: z.literal('handoff'), bodyText: z.string().optional(), packet: handoffPacketV1Schema }),
  z.strictObject({ ...newNodeFields, kind: z.literal('note'), bodyText: verbatim }),
]).refine(input => !input.fileIds || !input.attachments, { path: ['attachments'], message: 'Use fileIds or attachments, not both' })
  .refine(input => {
    const ids = input.fileIds ?? input.attachments?.map(item => item.fileId) ?? []
    return new Set(ids).size === ids.length
  }, { path: ['attachments'], message: 'Duplicate attachment' })
const nodeFields = {
  id, threadId: id, seq, authorId: id, author: userSchema, replyToSeq: seq.nullable(),
  mentions: z.array(id), createdAt: timestamp, files: z.array(nodeFileSchema),
}
export const threadNodeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...nodeFields, kind: z.literal('handoff'), bodyText: z.string(), packet: handoffPacketV1Schema }),
  z.strictObject({ ...nodeFields, kind: z.literal('note'), bodyText: verbatim, packet: z.null() }),
])
export const nodeResponseSchema = z.strictObject({ node: threadNodeSchema })
export const nodesResponseSchema = z.strictObject({ nodes: z.array(threadNodeSchema) })

export const nodeSummarySchema = z.strictObject({
  seq, kind: nodeKindSchema, authorId: id, authorDisplayName: text, preview: z.string(), createdAt: timestamp,
})
const unreadFields = {
  latestSeq: cursor, lastReadSeq: cursor, unreadCount: cursor, hasUnreadMention: z.boolean(),
}
export const threadSchema = z.strictObject({
  id, title: text, createdBy: id, status: threadStatusSchema, ...unreadFields,
  latestNodeSummary: nodeSummarySchema.nullable(), members: z.array(threadMemberSchema),
  liveState: threadLiveStateSchema, createdAt: timestamp, updatedAt: timestamp,
})
export const threadResponseSchema = z.strictObject({ thread: threadSchema })
export const threadsResponseSchema = z.strictObject({ threads: z.array(threadSchema) })
export const threadDetailResponseSchema = threadResponseSchema.extend({
  nodes: z.array(threadNodeSchema), files: z.array(nodeFileSchema),
})
export const createThreadSchema = z.strictObject({ title: text, taskId: id.optional(), memberIds: z.array(id).optional(), initialNode: appendNodeSchema.optional() })
export const updateThreadSchema = z.strictObject({ title: text.optional(), status: threadStatusSchema.optional() })
  .refine(input => input.title !== undefined || input.status !== undefined, 'Provide title or status')
export const addMembersSchema = z.strictObject({ memberIds: z.array(id).min(1) })
export const membersResponseSchema = z.strictObject({ members: z.array(threadMemberSchema) })
export const markReadSchema = z.strictObject({ lastReadSeq: cursor })
export const markReadResponseSchema = markReadSchema
const querySeq = z.string().regex(/^\d+$/).transform(Number).pipe(cursor)
export const listThreadFilesQuerySchema = z.strictObject({
  view: z.enum(['latest', 'all']).default('latest'), artifactId: id.optional(), snapshotSeq: querySeq.optional(),
  limit: querySeq.pipe(z.number().int().min(1).max(200)).default(50), cursor: text.optional(),
})
export const versionConflictTipSchema = z.strictObject({
  fileId: id, filename: text, versionNo: seq, nodeSeq: seq, nodeKind: nodeKindSchema,
  uploadedBy: id, authorDisplayName: text, createdAt: timestamp,
})
export const vaultFileSchema = z.strictObject({
  fileId: id, artifactId: id, versionNo: seq, replacesFileId: id.nullable(), filename: text,
  mimeType: z.string().nullable(), sha256, sizeBytes: cursor, note: z.string().nullable(), meta: z.unknown().nullable(),
  nodeId: id, nodeSeq: seq, nodeKind: nodeKindSchema, agentEligible: z.boolean(), uploadedBy: id,
  author: userSchema, createdAt: timestamp, versionCount: seq.optional(), latestAgentFileId: id.nullable().optional(),
})
export const threadFilesResponseSchema = z.strictObject({
  snapshotSeq: cursor, items: z.array(vaultFileSchema), nextCursor: z.string().nullable(),
})
export const listNodesQuerySchema = z.strictObject({ sinceSeq: querySeq.optional(), kind: nodeKindSchema.optional() })
export const listThreadsQuerySchema = z.strictObject({ status: threadStatusSchema.optional() })
export const syncSummaryQuerySchema = z.strictObject({ threadIds: z.string().optional() })
export const syncThreadSchema = z.strictObject({
  threadId: id, title: text, status: threadStatusSchema, ...unreadFields, latestNode: nodeSummarySchema.nullable(),
})
export const syncSummarySchema = z.strictObject({
  totalUnreadThreads: cursor, totalUnreadNodes: cursor, threads: z.array(syncThreadSchema),
})
export const sessionSyncQuerySchema = z.strictObject({ threadId: id, sinceSeq: querySeq })
export const sessionSyncSummarySchema = syncSummarySchema.extend({
  pending: z.strictObject({ count: cursor, latestNode: nodeSummarySchema.nullable() }),
})
const dshComparator = /^(?:[<>]=?|=)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
export const dshRangeSchema = z.string().max(100).refine(range =>
  range.split('||').every(branch => branch.trim().split(/\s+/).every(token => dshComparator.test(token))))
export const pluginReleaseSchema = z.strictObject({
  version: z.string().regex(/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/),
  dshVersion: z.string().max(100).regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
  dshRange: dshRangeSchema.optional(),
  sha256,
})
export const pluginCommitSchema = z.string().regex(/^[0-9a-f]{40}$/)
export const pluginGitReleaseSchema = pluginReleaseSchema.extend({ commit: pluginCommitSchema.optional() })
export type PluginGitRelease = z.infer<typeof pluginGitReleaseSchema>
export const pluginReleaseQuerySchema = z.strictObject({
  capabilities: z.string().refine(value => {
    const tokens = value.split(',')
    return new Set(tokens).size === tokens.length && tokens.every(token => token === 'git' || token === 'range')
  }).optional(),
})
export const errorResponseSchema = z.strictObject({
  error: z.strictObject({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
})

export type PathRef = z.infer<typeof pathRefSchema>
export type NodeAttachmentInput = z.infer<typeof nodeAttachmentInputSchema>
export type VersionConflictTip = z.infer<typeof versionConflictTipSchema>
export type VaultFile = z.infer<typeof vaultFileSchema>
export type ThreadFilesResponse = z.infer<typeof threadFilesResponseSchema>
export type ListThreadFilesQuery = z.infer<typeof listThreadFilesQuerySchema>
export type HandoffPacketV1 = z.infer<typeof handoffPacketV1Schema>
export type ThreadLiveState = z.infer<typeof threadLiveStateSchema>
export type FileReference = z.infer<typeof fileReferenceSchema>
export type User = z.infer<typeof userSchema>
export type AuthMode = z.infer<typeof authModeSchema>
export type LocalLoginRequest = z.infer<typeof localLoginSchema>
export type ApiToken = z.infer<typeof apiTokenSchema>
export type CreateTokenRequest = z.infer<typeof createTokenSchema>
export type RevokeTokenRequest = z.infer<typeof revokeTokenSchema>
export type TokenResponse = z.infer<typeof tokenResponseSchema>
export type ThreadStatus = z.infer<typeof threadStatusSchema>
export type NodeKind = z.infer<typeof nodeKindSchema>
export type ThreadMember = z.infer<typeof threadMemberSchema>
export type NodeFile = z.infer<typeof nodeFileSchema>
export type AppendNodeRequest = z.infer<typeof appendNodeSchema>
export type ThreadNode = z.infer<typeof threadNodeSchema>
export type NodeSummary = z.infer<typeof nodeSummarySchema>
export type Thread = z.infer<typeof threadSchema>
export type ThreadDetailResponse = z.infer<typeof threadDetailResponseSchema>
export type CreateThreadRequest = z.infer<typeof createThreadSchema>
export type UpdateThreadRequest = z.infer<typeof updateThreadSchema>
export type AddMembersRequest = z.infer<typeof addMembersSchema>
export type MarkReadRequest = z.infer<typeof markReadSchema>
export type SyncThread = z.infer<typeof syncThreadSchema>
export type SyncSummary = z.infer<typeof syncSummarySchema>
export type ErrorResponse = z.infer<typeof errorResponseSchema>
export type UserResponse = z.infer<typeof userResponseSchema>
export type UsersResponse = z.infer<typeof usersResponseSchema>
export type OkResponse = z.infer<typeof okResponseSchema>
export type TokensResponse = z.infer<typeof tokensResponseSchema>
export type FileResponse = z.infer<typeof fileResponseSchema>
export type UploadFileHeaders = z.infer<typeof uploadFileHeadersSchema>
export type NodeResponse = z.infer<typeof nodeResponseSchema>
export type NodesResponse = z.infer<typeof nodesResponseSchema>
export type ThreadResponse = z.infer<typeof threadResponseSchema>
export type ThreadsResponse = z.infer<typeof threadsResponseSchema>
export type MembersResponse = z.infer<typeof membersResponseSchema>
export type MarkReadResponse = z.infer<typeof markReadResponseSchema>
export type ListNodesQuery = z.input<typeof listNodesQuerySchema>
export type ListThreadsQuery = z.input<typeof listThreadsQuerySchema>
export type SyncSummaryQuery = z.input<typeof syncSummaryQuerySchema>
