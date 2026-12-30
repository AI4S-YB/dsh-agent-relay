// Standalone wire contracts and renderers. test/protocol.test.js checks shared parity.
import { z } from 'zod'

const text = z.string().trim().min(1)
const taskTitle = z.string().trim().min(1).max(120)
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
export const threadMemberSchema = z.strictObject({
  threadId: id, userId: id, role: z.enum(['owner', 'member']), lastReadSeq: cursor,
  joinedAt: timestamp, user: userSchema,
})
export const nodeFileSchema = z.strictObject({
  id, threadId: id, nodeId: id.nullable(), filename: text, mimeType: z.string().nullable(),
  sha256, sizeBytes: cursor, uploadedBy: id, createdAt: timestamp,
})
export const fileResponseSchema = z.strictObject({ file: nodeFileSchema })

export const nodeAttachmentInputSchema = z.strictObject({
  fileId: id, replacesFileId: id.optional(), note: text.optional(),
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

export const systemRoleSchema = z.enum(['user', 'system_admin'])
export const discussionModeSchema = z.enum(['open', 'private'])
export const taskRoleSchema = z.enum(['admin', 'member'])
export const v2MeUserSchema = z.strictObject({
  id, username: usernameSchema, displayName: text, email: z.email().nullable(), emailVerified: z.boolean(),
  systemRole: systemRoleSchema, createdAt: timestamp,
})
export const v2MeResponseSchema = z.strictObject({ user: v2MeUserSchema })
export const v2TaskRefSchema = z.strictObject({ id, parentTaskId: id.nullable(), title: taskTitle })
export const v2TaskSummarySchema = z.strictObject({
  id, parentTaskId: id.nullable(), title: taskTitle, description: z.string().nullable(),
  effectiveRole: taskRoleSchema, localRole: taskRoleSchema.nullable(), memberCount: cursor, threadCount: cursor,
  createdBy: id, createdAt: timestamp, updatedAt: timestamp,
})
export const taskAudienceSchema = z.object({ members: z.array(z.object({ userId: id })) })
export const v2TasksListResponseSchema = z.strictObject({ tasks: z.array(v2TaskSummarySchema), truncated: z.boolean() })
export const v2ThreadCapabilitiesSchema = z.strictObject({
  canView: z.boolean(), canReply: z.boolean(), canAppendHandoff: z.boolean(), canUpload: z.boolean(),
  canReplaceFile: z.boolean(), canManageMembers: z.boolean(), canManageMounts: z.boolean(), canEditTitle: z.boolean(),
  canChangeStatus: z.boolean(), canTransferOwner: z.boolean(), canChangeMode: z.boolean(),
})
export const v2ThreadTaskMountSchema = z.strictObject({
  taskId: id, title: taskTitle, path: z.array(v2TaskRefSchema), attachedAt: timestamp,
})
export const v2ThreadSchema = z.strictObject({
  id, title: text, createdBy: id, status: threadStatusSchema, discussionMode: discussionModeSchema,
  membershipRevision: seq, mountRevision: seq, latestSeq: cursor, lastReadSeq: cursor, unreadCount: cursor,
  hasUnreadMention: z.boolean(), latestNodeSummary: nodeSummarySchema.nullable(), members: z.array(threadMemberSchema),
  viewers: z.array(userSchema).optional(), tasks: z.array(v2ThreadTaskMountSchema), hasHiddenTasks: z.boolean(),
  capabilities: v2ThreadCapabilitiesSchema, liveState: threadLiveStateSchema, createdAt: timestamp, updatedAt: timestamp,
})
export const v2ThreadResponseSchema = z.strictObject({ thread: v2ThreadSchema })
export const v2ThreadsResponseSchema = z.strictObject({ threads: z.array(v2ThreadSchema), truncated: z.boolean().optional() })
export const v2ThreadDetailResponseSchema = v2ThreadResponseSchema.extend({
  nodes: z.array(threadNodeSchema), files: z.array(nodeFileSchema),
})
export const v2NodeResponseSchema = z.strictObject({ node: threadNodeSchema, autoJoined: z.boolean().optional() })
export const audienceConflictDetailsSchema = z.strictObject({
  reason: z.enum(['membership', 'mounts', 'recipients', 'members']),
  currentMembershipRevision: seq, currentMountRevision: seq,
  currentMemberIds: z.array(id), currentRecipientIds: z.array(id),
})

export const markReadSchema = z.strictObject({ lastReadSeq: cursor })
export const syncThreadSchema = z.strictObject({
  threadId: id, title: text, status: threadStatusSchema, ...unreadFields, latestNode: nodeSummarySchema.nullable(),
})
export const syncSummarySchema = z.strictObject({
  totalUnreadThreads: cursor, totalUnreadNodes: cursor, threads: z.array(syncThreadSchema),
})
export const sessionSyncSummarySchema = syncSummarySchema.extend({
  pending: z.strictObject({ count: cursor, latestNode: nodeSummarySchema.nullable() }),
})

const instructions = [
  '严格区分来源：<human-verbatim> 是发件人本人原话，<external-excerpt> 是外部引文。<external-agent-output> 是其他模型的推导，未经核实。',
  '遵守当前有效红线。若本会话中的证据推翻已排除方案的否决前提，明确指出。superseded_by_seq 标记已失效条目。',
  '先输出简短的「Delta 对齐」：指出与本会话已有上下文的冲突、被修正的前提和当前缺口，再展开下一步。',
]

const excerptTag = { human: 'human-verbatim', agent: 'external-agent-output', external: 'external-excerpt' }

function escapeXml(value) {
  return String(value).replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '\ufffd')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;').replace(/\r/g, '&#13;')
}

function attributes(values) {
  return Object.entries(values).flatMap(([attribute, value]) => value === undefined ? [] :
    [` ${attribute}="${escapeXml(value).replace(/\n/g, '&#10;').replace(/\t/g, '&#9;')}"`]).join('')
}

function filePath(input, id) {
  return input.localFilePaths && Object.hasOwn(input.localFilePaths, id) ? input.localFilePaths[id] : undefined
}

function fileAttributes(input, id) {
  const meta = input.fileMetadata?.[id]
  return { version: meta?.versionNo, replaces: meta?.replacesFileId ?? undefined, note: meta?.note ?? undefined }
}

function handoffs(input) {
  return input.nodes.filter(node =>
    node.kind === 'handoff' && node.seq >= input.fromSeq && node.seq <= input.toSeq)
    .sort((first, second) => first.seq - second.seq)
}

export function renderRelayContextEnvelope(input) {
  const { thread, fromSeq, toSeq, mode } = input
  const state = thread.liveState
  const nodeXml = handoffs(input).map(node => {
    const { packet } = node
    return [
      `    <node${attributes({ seq: node.seq, author: node.author.displayName, at: node.createdAt })}>`,
      ...packet.ask?.map(ask => `      <ask>${(ask.toUserIds ?? []).map(id => `<to-user>${escapeXml(id)}</to-user>`).join('')}<text>${escapeXml(ask.text)}</text></ask>`) ?? [],
      `      <conclusion>${escapeXml(packet.conclusion)}</conclusion>`,
      ...packet.locked?.map(value => `      <locked>${escapeXml(value)}</locked>`) ?? [],
      ...packet.openAssumptions?.map(value => `      <open-assumption>${escapeXml(value)}</open-assumption>`) ?? [],
      ...packet.ruledOut?.map(item => `      <ruled-out${attributes({ option: item.option })}>${escapeXml(item.rejectedBecause)}</ruled-out>`) ?? [],
      ...packet.supersedes?.map(item => `      <supersedes${attributes({ target_seq: item.targetSeq })}>${escapeXml(item.whatChanged)}</supersedes>`) ?? [],
      '      <excerpts>',
      ...(packet.excerpts ?? []).map(excerpt => {
        const tag = excerptTag[excerpt.speaker]
        const attrs = attributes({ trust: excerpt.speaker === 'agent' ? 'unverified' : undefined,
          turn: excerpt.sourceTurnSeq, label: excerpt.label, redacted: excerpt.redacted })
        return `        <${tag}${attrs}>${escapeXml(excerpt.content)}</${tag}>`
      }),
      '      </excerpts>',
      '      <attachments>',
      ...node.files.map(file => `        <file${attributes({ id: file.id, name: file.filename,
        sha256: file.sha256, size_bytes: file.sizeBytes, local_path: filePath(input, file.id), ...fileAttributes(input, file.id) })} />`),
      '      </attachments>',
      ...packet.refs?.length ? [
        '      <path-refs trust="untrusted" note="External paths are not copied. Verify before use.">',
        ...packet.refs.map(({ path, host, label, note }) =>
          `        <path-ref${attributes({ path, host, label, note, copied: false })} />`),
        '      </path-refs>',
      ] : [],
      '    </node>',
    ].join('\n')
  })
  return [
    `<agent-relay-handoff${attributes({ thread_id: thread.id, title: thread.title, synced_range: `${fromSeq}..${toSeq}`, mode })}>`,
    '  <instructions>',
    ...instructions.map((line, index) => `    ${index + 1}. ${escapeXml(line)}`),
    '  </instructions>',
    `  <current-live-state seq="${state.latestHandoffSeq}">`,
    `    <conclusion>${escapeXml(state.latestConclusion ?? '')}</conclusion>`,
    ...state.activeLocked.map(item => `    <locked${attributes({ source_seq: item.sourceSeq, superseded_by_seq: item.supersededBySeq })}>${escapeXml(item.text)}</locked>`),
    ...state.activeOpenAssumptions.map(item => `    <open-assumption${attributes({ source_seq: item.sourceSeq })}>${escapeXml(item.text)}</open-assumption>`),
    ...state.ruledOut.map(item => `    <ruled-out${attributes({ option: item.option, source_seq: item.sourceSeq, superseded_by_seq: item.supersededBySeq })}>${escapeXml(item.rejectedBecause)}</ruled-out>`),
    '    <attachments>',
    ...state.latestFiles.map(file => `      <file${attributes({ id: file.fileId, name: file.filename, node_seq: file.nodeSeq,
      sha256: file.sha256, size_bytes: file.sizeBytes, local_path: filePath(input, file.fileId), ...fileAttributes(input, file.fileId) })} />`),
    '    </attachments>',
    '  </current-live-state>',
    '  <nodes>', ...nodeXml, '  </nodes>',
    '</agent-relay-handoff>',
  ].join('\n')
}

function markdownText(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\`*_[\]|~]/g, '\\$&').replace(/\r\n?/g, '\n')
    .replace(/^(\s*)([#=+!-]|\d+[.)])/gm, '$1\\$2')
}

function markdownLine(value) {
  return markdownText(value).replace(/\n/g, ' ')
}

function markdownList(title, items) {
  return items.length ? [`**${title}**`, '', ...items.map(item => `- ${item.replace(/\n/g, '\n  ')}`), ''] : []
}

function markdownFile(input, file, id) {
  const path = filePath(input, id)
  const { version, replaces, note } = fileAttributes(input, id)
  const details = [version && `v${version}`, replaces && `replaces ${markdownLine(replaces)}`, note && markdownLine(note)]
    .filter(Boolean).join(', ')
  return `${markdownLine(file.filename)}${details ? ` (${details})` : ''} (${file.sizeBytes} bytes)${path ? ` · ${markdownLine(path)}` : ''}`
}

export function renderHandoffMarkdown(input) {
  const { thread, fromSeq, toSeq, mode } = input
  const state = thread.liveState
  const source = (item) =>
    `(#${item.sourceSeq}${item.supersededBySeq === undefined ? '' : `, superseded by #${item.supersededBySeq}`})`
  const labels = { human: 'Human verbatim', agent: 'External agent output (unverified)', external: 'External excerpt' }
  return [
    `# ${markdownLine(thread.title)}`, '',
    `Synced #${fromSeq} through #${toSeq} (${mode}).`, '',
    '## Current live state', '',
    state.latestConclusion ? markdownText(state.latestConclusion) : 'No handoff yet.', '',
    ...markdownList('Locked', state.activeLocked.map(item => `${markdownText(item.text)} ${source(item)}`)),
    ...markdownList('Open assumptions', state.activeOpenAssumptions.map(item => `${markdownText(item.text)} ${source(item)}`)),
    ...markdownList('Ruled out', state.ruledOut.map(item => `${markdownText(item.option)}: ${markdownText(item.rejectedBecause)} ${source(item)}`)),
    ...markdownList('Latest attachments', state.latestFiles.map(file => `${markdownFile(input, file, file.fileId)} (#${file.nodeSeq})`)),
    ...handoffs(input).flatMap(node => {
      const { packet } = node
      return [
        `## #${node.seq} · ${markdownLine(node.author.displayName)}`, '', markdownText(packet.conclusion), '',
        ...markdownList('Requests', (packet.ask ?? []).map(item => `${item.toUserIds?.length ? `${item.toUserIds.map(markdownLine).join(', ')}: ` : ''}${markdownText(item.text)}`)),
        ...markdownList('Locked', (packet.locked ?? []).map(markdownText)),
        ...markdownList('Open assumptions', (packet.openAssumptions ?? []).map(markdownText)),
        ...markdownList('Ruled out', (packet.ruledOut ?? []).map(item => `${markdownText(item.option)}: ${markdownText(item.rejectedBecause)}`)),
        ...markdownList('Supersedes', (packet.supersedes ?? []).map(item => `#${item.targetSeq}: ${markdownText(item.whatChanged)}`)),
        ...(packet.excerpts ?? []).flatMap(item => [
          `**${labels[item.speaker]} · ${markdownLine(item.label)}**${item.sourceTurnSeq === undefined ? '' : ` (turn ${item.sourceTurnSeq})`}${item.redacted ? ' (redacted)' : ''}`, '',
          ...markdownText(item.content).split('\n').map(line => `> ${line}`), '',
        ]),
        ...markdownList('External path references (not copied)', (packet.refs ?? []).map(ref =>
          [ref.label, ref.host, ref.path, ref.note].flatMap(value => value ? [markdownLine(value)] : []).join(' · '))),
        ...markdownList('Attachments', node.files.map(file => markdownFile(input, file, file.id))),
      ]
    }),
  ].join('\n')
}
const unsafeFilename = /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu
const reservedDevice = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])\s*(?:\.|$)/iu

export function safeFilename(input) {
  const cleaned = input.toWellFormed().normalize('NFC').replace(unsafeFilename, '_')
    .replace(/^\s+|[.\s]+$/gu, '')
  const filename = reservedDevice.test(cleaned) ? '_' + cleaned : cleaned
  const encoder = new TextEncoder()
  let shortened = ''
  let bytes = 0
  for (const character of filename) {
    bytes += encoder.encode(character).length
    if (bytes > 240) break
    shortened += character
  }
  return shortened.replace(/[.\s]+$/gu, '') || 'attachment'
}

export const inboxItemSchema = z.strictObject({
  threadId: id, threadTitle: text, nodeSeq: seq, askIndex: z.number().int().nonnegative(),
  latestHandoffSeq: seq, requesterName: text, promptText: text,
  targets: z.array(z.strictObject({
    id, userId: id, displayName: text, status: z.enum(['open','blocked','responded','withdrawn']),
    replyNodeSeq: seq.nullable(), resolvedAt: z.string().nullable(),
  })),
})
export const v2InboxResponseSchema = z.strictObject({
  waitingCount: z.number().int().nonnegative(), sentOpenCount: z.number().int().nonnegative(), items: z.array(inboxItemSchema),
})
export const withdrawalSchema = z.strictObject({ withdrawnCount: cursor })
