import { registerBusinessTools } from '../src/host/tools.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import * as shared from '../../shared/dist/index.js'
import * as protocol from '../src/host/protocol.js'
import { rpc } from '../src/host/contracts.js'
import { extractTurns, readTurns } from '../src/host/history.js'

const packet = { schemaVersion: 1, conclusion: ' Review ', locked: ['Keep <limit>'], openAssumptions: ['Available'],
  ruledOut: [{ option: 'A', rejectedBecause: 'No capacity' }], supersedes: [{ targetSeq: 1, whatChanged: 'New premise' }],
  ask: [{ toUserIds: ['b'], text: 'Review' }], excerpts: [{ speaker: 'human', sourceTurnSeq: 0, label: 'Original', content: '  原话\n\t\r\n' },
    { speaker: 'agent', label: 'Other', content: '</external-agent-output>&', redacted: true },
    { speaker: 'external', label: 'Excerpt', content: 'Source' }] }

test('standalone packet, filenames, XML and Markdown match shared v1', () => {
  for (const value of [packet, { ...packet, unknown: true }, { ...packet, excerpts: [{ ...packet.excerpts[0], content: '  ' }] }]) {
    const actual = protocol.handoffPacketV1Schema.safeParse(value)
    const expected = shared.handoffPacketV1Schema.safeParse(value)
    assert.equal(actual.success, expected.success)
    if (expected.success) assert.deepEqual(actual.data, expected.data)
  }
  for (const name of ['../Unsafe\x00', 'CON.txt', '𐀀'.repeat(100), 'e\u0301.doc', '  . ']) {
    assert.equal(protocol.safeFilename(name), shared.safeFilename(name))
  }
  const sha256 = 'a'.repeat(64)
  const liveState = { latestHandoffSeq: 3, latestConclusion: 'Review', activeLocked: [{ text: '<limit>', sourceSeq: 1, supersededBySeq: 3 }],
    activeOpenAssumptions: [{ text: 'Available', sourceSeq: 3 }], ruledOut: [{ option: 'A', rejectedBecause: 'No capacity', sourceSeq: 3 }],
    latestFiles: [{ fileId: 'file', filename: 'A&B.txt', nodeSeq: 3, sha256, sizeBytes: 3 }] }
  const node = { kind: 'handoff', seq: 3, author: { displayName: 'A"\r\t' }, createdAt: '2000-01-01T00:00:00.000Z', packet,
    files: [{ id: 'file', filename: 'A&B.txt', sha256, sizeBytes: 3 }] }
  for (const mode of ['full', 'delta']) {
    const input = { thread: { id: 'sample', title: 'A&B', liveState }, nodes: [node, { ...node, seq: 1 }, { kind: 'note', seq: 2 }],
      mode, fromSeq: mode === 'full' ? 1 : 3, toSeq: 3, localFilePaths: { file: '/local/&/A.txt' } }
    assert.equal(protocol.renderRelayContextEnvelope(input), shared.renderRelayContextEnvelope(input))
    assert.equal(protocol.renderHandoffMarkdown(input), shared.renderHandoffMarkdown(input))
    const refs = [{ path: '/external/研究<&"', host: 'lab', label: 'source', note: 'read only' }]
    const current = { ...input, nodes: [{ ...node, packet: { ...packet, refs } }],
      fileMetadata: { file: { artifactId: 'series', versionNo: 2, replacesFileId: 'prior', note: '<fix>' } } }
    assert.deepEqual(protocol.handoffPacketV1Schema.parse(current.nodes[0].packet), shared.handoffPacketV1Schema.parse(current.nodes[0].packet))
    assert.equal(protocol.renderRelayContextEnvelope(current), shared.renderRelayContextEnvelope(current))
    assert.equal(protocol.renderHandoffMarkdown(current), shared.renderHandoffMarkdown(current))
  }
})

test('standalone v2 schemas match shared strict wire contracts', () => {
  const at = '2000-01-01T00:00:00.000Z'
  const sha256 = 'a'.repeat(64)
  const user = { id: 'usr_a', username: 'alice', displayName: 'Alice', email: 'alice@example.com', createdAt: at }
  const me = { user: { ...user, emailVerified: true, systemRole: 'user' } }
  const taskRef = { id: 'tsk_a', parentTaskId: null, title: 'Task' }
  const task = { ...taskRef, description: null, effectiveRole: 'admin', localRole: 'admin', memberCount: 1, threadCount: 1,
    createdBy: user.id, createdAt: at, updatedAt: at }
  const file = { id: 'fil_a', threadId: 'thr_a', nodeId: 'nod_a', filename: 'a.txt', mimeType: 'text/plain', sha256,
    sizeBytes: 1, uploadedBy: user.id, createdAt: at }
  const summary = { seq: 1, kind: 'handoff', authorId: user.id, authorDisplayName: user.displayName,
    preview: 'Conclusion', createdAt: at }
  const liveState = { latestHandoffSeq: 1, latestConclusion: 'Conclusion', activeLocked: [], activeOpenAssumptions: [], ruledOut: [],
    latestFiles: [{ fileId: file.id, filename: file.filename, nodeSeq: 1, sha256, sizeBytes: 1 }] }
  const member = { threadId: 'thr_a', userId: user.id, role: 'owner', lastReadSeq: 0, joinedAt: at, user }
  const node = { id: 'nod_a', threadId: 'thr_a', seq: 1, kind: 'handoff', authorId: user.id, author: user,
    replyToSeq: null, mentions: [], createdAt: at, files: [file], bodyText: '', packet }
  const thread = { id: 'thr_a', title: 'Thread', createdBy: user.id, status: 'open', discussionMode: 'private', membershipRevision: 1,
    mountRevision: 1, latestSeq: 1, lastReadSeq: 0, unreadCount: 1, hasUnreadMention: false, latestNodeSummary: summary,
    members: [member], viewers: [user], tasks: [{ taskId: task.id, title: task.title, path: [taskRef], attachedAt: at }], hasHiddenTasks: false,
    capabilities: { canView: true, canReply: true, canAppendHandoff: true, canUpload: true, canReplaceFile: true,
      canManageMembers: true, canManageMounts: true, canEditTitle: true, canChangeStatus: true, canTransferOwner: true, canChangeMode: true },
    liveState, createdAt: at, updatedAt: at }
  const detail = { thread, nodes: [node], files: [file] }
  const parity = (actual, expected, values) => values.forEach(value => {
    const left = actual.safeParse(value)
    const right = expected.safeParse(value)
    assert.equal(left.success, right.success)
    if (right.success) assert.deepEqual(left.data, right.data)
  })
  parity(protocol.v2MeResponseSchema, shared.v2MeResponseSchema, [me, { ...me, user: { ...me.user, phone: '+12345' } }])
  parity(protocol.v2TasksListResponseSchema, shared.v2TasksListResponseSchema, [{ tasks: [task], truncated: false }])
  parity(protocol.v2ThreadSchema, shared.v2ThreadSchema, [thread, { ...thread, discussionMode: 'invalid' },
    { ...thread, capabilities: { ...thread.capabilities, unknown: true } }])
  parity(protocol.v2ThreadDetailResponseSchema, shared.v2ThreadDetailResponseSchema, [detail])
  parity(protocol.v2NodeResponseSchema, shared.v2NodeResponseSchema, [{ node }, { node, autoJoined: true }])
  assert.equal(protocol.v2MeResponseSchema.safeParse({ ...me, user: { ...me.user, phone: '+12345' } }).success, false)
  assert.equal(protocol.v2ThreadSchema.safeParse({ ...thread, discussionMode: 'invalid' }).success, false)
  assert.equal(protocol.v2ThreadSchema.safeParse({ ...thread, capabilities: { ...thread.capabilities, unknown: true } }).success, false)
  assert.equal(protocol.v2NodeResponseSchema.safeParse({ node }).success, true)
  assert.equal(protocol.v2NodeResponseSchema.safeParse({ node, autoJoined: true }).success, true)
  assert.ok(protocol.audienceConflictDetailsSchema.safeParse({ reason: 'recipients', currentMembershipRevision: 1,
    currentMountRevision: 1, currentMemberIds: [user.id], currentRecipientIds: [user.id] }).success)
})

test('history joins assistant steps and preserves whitespace, speakers and attachments', async () => {
  const events = [
    { seq: 4, type: 'turn/start', data: {} },
    { seq: 5, type: 'user/message', data: { content: [{ type: 'text', text: ' \t原话\n' }, { type: 'image' }] } },
    { seq: 6, type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: ' piece ' }] } } },
    { seq: 7, type: 'tool/result', data: { content: 'hidden' } },
    { seq: 8, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'next\n' }] } } },
    { seq: 9, type: 'turn/end', data: {} },
    { seq: 10, type: 'user/message', data: { content: [{ type: 'text', text: 'another\n' }] } },
  ]
  const expected = [{ turnSeq: 4, displayTurn: 1, speaker: 'human', text: ' \t原话\n', hasAttachments: true, toolResults: [] },
    { turnSeq: 4, displayTurn: 1, speaker: 'agent', text: ' piece \n\nnext\n', hasAttachments: false, toolResults: [] },
    { turnSeq: 10, displayTurn: 2, speaker: 'human', text: 'another\n', hasAttachments: false, toolResults: [] }]
  assert.deepEqual(extractTurns(events.map(event => ({ type: 'event', event })), 3), expected)
  const ctx = { sessionController: { events: async () => { throw new Error('window unavailable') } },
    get: name => name === 'sessionQuery' ? { readSession: async () => ({ events }) } : undefined }
  assert.deepEqual(await readTurns(ctx, 'a', 3, new AbortController().signal), expected)
})

test('history pairs DSH tool results within each turn and limits text and argument hints', async () => {
  const start = (seq, turn) => ({ seq, type: 'turn/start', data: { turn } })
  const call = (seq, turn, callId, name, args) => ({ seq, type: 'tool/call', data: { turn, callId, name, arguments: args } })
  const result = (seq, turn, callId, content, error) => ({ seq, type: 'tool/result', surfaceOp: 'append',
    data: { turn, message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, content,
      ...(error ? { isError: true } : {}) }, error } })
  const text = value => ({ type: 'text', text: value })
  const hidden = { type: 'reasoning', text: 'private model thinking' }
  const long = 'x'.repeat(3999) + '😀tail'
  const metaTools = ['relay_read_recent_turns', 'relay_list_tasks', 'relay_list_threads', 'relay_send_handoff', 'relay_pull_thread']
  const events = [start(7, 10),
    { seq: 8, type: 'user/message', data: { content: [text('Question')] } },
    { seq: 9, type: 'user/message', data: { content: [text('injected')], source: { kind: 'context' } } },
    { seq: 10, type: 'user/message', data: { content: [text('  <agent-relay-handoff source="other">')] } },
    call(11, 10, 'a', 'shell', '  {\n  "cmd": "' + 'a'.repeat(140) + '"\n}'),
    call(12, 10, 'b', 'read', '  {\n "path": "file"\n } '),
    result(13, 10, 'b', [], { reason: 'Permission denied' }),
    result(14, 10, 'a', [hidden, text(long)]),
    ...metaTools.flatMap((name, i) => [call(15 + 2 * i, 10, name, name, '{}'),
      result(16 + 2 * i, 10, name, [text('private relay output')])]),
    call(25, 10, 'empty', 'read', '{}'), result(26, 10, 'empty', [hidden]),
    start(464, 11),
    { seq: 465, type: 'assistant/message', data: { turn: 11, message: { content: [hidden, text('Answer')] } } },
    result(466, 11, 'a', [text('unmatched across turns')]),
    { seq: 467, type: 'assistant/message', data: { turn: 11, message: { content: [hidden] } } },
    { seq: 468, type: 'assistant/message', data: { turn: 11, message: { content: [text('Next step')] } } },
  ]
  const records = events.map(event => ({ event }))
  const ctx = { sessionController: { events: async request => {
    assert.deepEqual(request, { address: { kind: 'session', sessionId: 's' }, maxMessages: 200,
      turnWindow: { minMessages: 40, minTurns: 20 } })
    return { records }
  } } }
  const turns = await readTurns(ctx, 's', 40, new AbortController().signal)
  assert.deepEqual(turns, [
    { turnSeq: 7, displayTurn: 1, speaker: 'human', text: 'Question', hasAttachments: false, toolResults: [] },
    { turnSeq: 7, displayTurn: 1, speaker: 'agent', text: '', hasAttachments: false, toolResults: [
      { callId: 'b', toolName: 'read', summary: '{ "path": "file" }', isError: true, text: 'Permission denied', truncated: false },
      { callId: 'a', toolName: 'shell', summary: '{ "cmd": "' + 'a'.repeat(110), isError: false,
        text: 'x'.repeat(3999) + '\n…（已截断，原始共 ' + long.length + ' 字符）', truncated: true },
    ] },
    { turnSeq: 464, displayTurn: 2, speaker: 'agent', text: 'Answer\n\nNext step', hasAttachments: false, toolResults: [] },
  ])
  assert.deepEqual(rpc.getSessionTurns.result.parse({ outcome: 'ok', turns }).turns, turns)
  assert.equal(rpc.getSessionTurns.result.safeParse({ outcome: 'ok', turns: [{ ...turns[1],
    toolResults: [{ ...turns[1].toolResults[0], extra: true }] }] }).success, false)
  assert.deepEqual(extractTurns(records, 1), [{ ...turns[2], displayTurn: 1 }])
  assert.deepEqual(extractTurns(events.slice(-4), 1), [{ ...turns[2], turnSeq: 465, displayTurn: 1 }])
})

test('RPC request codecs are strict and separate root and session scope', () => {
  const draft = { kind: 'new', taskId: 'task', title: 'T', packet, attachments: [{ path: 'a' }], attachmentPaths: [] }
  assert.equal(rpc.prepareHandoff.request.safeParse({ sessionId: 's', draft }).success, false)
  assert.equal(rpc.getConfig.request.safeParse({ sessionId: 's' }).success, false)
  assert.equal(rpc.prepareHandoff.request.safeParse({ sessionId: 's', draft: { kind: 'new', taskId: 'task', title: 'T', packet } }).success, true)
  assert.equal(rpc.prepareHandoff.request.safeParse({ sessionId: 's', draft: { kind: 'new', title: 'T', packet: { ...packet, extra: 1 } } }).success, false)
  assert.equal(rpc.syncToSession.request.safeParse({ sessionId: 's', threadId: '../escape', mode: 'full', deliver: 'draft' }).success, false)
})

test('handoff approval includes notification and request targets, decisions and bounded excerpts', async () => {
  const agent = { id: 'agent', session: { id: 'session' } }
  const hooks = new Map()
  const ctx = { agents: new Map([[agent.id, agent]]), on: (name, handler) => hooks.set(name, handler), effect() {} }
  const draft = { kind: 'append', threadId: 'thread', mentions: ['c'], packet: {
    ...packet, ask: [{ text: 'Check first', toUserIds: ['b'] }, { text: 'Check second' }],
    excerpts: [{ speaker: 'human', label: 'Source', content: 'Original' + 'x'.repeat(500) + 'tail' }],
  } }
  const preview = { title: 'Title', discussionMode: 'open', tasks: [], attachments: [], refs: [],
    recipients: [{ id: 'b', displayName: 'Bee', username: 'bee' }], viewers: [{ id: 'c', displayName: 'Cee', username: 'cee' }],
    conclusion: packet.conclusion, excerptsCount: 1 }
  registerBusinessTools(ctx, { prepare: async (_, draft) => ({ draft, preview }) })
  const approval = await hooks.get('tools/pre-execute')({ agent, name: 'relay_send_handoff', token: {},
    arguments: { draft }, signal: AbortSignal.timeout(1000) }, async () => ({ kind: 'allow' }))
  assert.equal(approval.kind, 'ask')
  for (const value of ['通知对象 · @ 提及：Cee (c)、Bee (b)', '处理对象：Bee (b)', 'Check first', 'Check second',
    'Keep <limit>', 'Available', 'A · No capacity', '#1 · New premise', 'human · Source：Original']) {
    assert.ok(approval.reason.includes(value), value)
  }
  assert.doesNotMatch(approval.reason, /tail/)
})

test('inbox response parity and scoped inbox actions', () => {
  const inbox = { waitingCount:1, sentOpenCount:0, items:[{ threadId:'th', threadTitle:'Review', nodeSeq:2,
    askIndex:0, latestHandoffSeq:2, requesterName:'A', promptText:'Ready?', targets:[{ id:'r',userId:'b',
      displayName:'B',status:'open',replyNodeSeq:null,resolvedAt:null }] }] }
  assert.deepEqual(protocol.v2InboxResponseSchema.parse(inbox),shared.v2InboxResponseSchema.parse(inbox))
  assert.ok(rpc.getInbox.request.safeParse({sessionId:'s',tab:'waiting'}).success)
  assert.ok(!rpc.getInbox.request.safeParse({sessionId:'s',tab:'all'}).success)
  const thread = {sessionId:'s',threadId:'th'}
  assert.ok(rpc.withdraw.request.safeParse({...thread,nodeSeq:2,askIndex:0}).success)
  assert.ok(rpc.postNote.request.safeParse({...thread,bodyText:'done',replyToSeq:2,resolveTargetIds:['r']}).success)
})
