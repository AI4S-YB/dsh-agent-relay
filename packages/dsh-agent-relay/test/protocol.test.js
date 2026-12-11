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
  }
})

test('history preserves whitespace and speaker, omits tool and reasoning content, and supports fallback', async () => {
  const events = [
    { seq: 4, type: 'turn/start', data: {} },
    { seq: 5, type: 'user/message', data: { content: [{ type: 'text', text: ' \t原话\n' }, { type: 'image' }] } },
    { seq: 6, type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: ' piece ' }] } } },
    { seq: 7, type: 'tool/result', data: { content: 'hidden' } },
    { seq: 8, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'next\n' }] } } },
    { seq: 9, type: 'turn/end', data: {} },
    { seq: 10, type: 'user/message', data: { content: [{ type: 'text', text: 'another\n' }] } },
  ]
  const expected = [{ turnSeq: 4, speaker: 'human', text: ' \t原话\n', hasAttachments: true },
    { turnSeq: 4, speaker: 'agent', text: ' piece next\n', hasAttachments: false },
    { turnSeq: 10, speaker: 'human', text: 'another\n', hasAttachments: false }]
  assert.deepEqual(extractTurns(events.map(event => ({ type: 'event', event })), 3), expected)
  const ctx = { sessionController: { events: async () => { throw new Error('window unavailable') } },
    get: name => name === 'sessionQuery' ? { readSession: async () => ({ events }) } : undefined }
  assert.deepEqual(await readTurns(ctx, 'a', 3, new AbortController().signal), expected)
})

test('RPC request codecs are strict and separate root and session scope', () => {
  assert.equal(rpc.getConfig.request.safeParse({ sessionId: 's' }).success, false)
  assert.equal(rpc.prepareHandoff.request.safeParse({ sessionId: 's', draft: { kind: 'new', title: 'T', packet } }).success, true)
  assert.equal(rpc.prepareHandoff.request.safeParse({ sessionId: 's', draft: { kind: 'new', title: 'T', packet: { ...packet, extra: 1 } } }).success, false)
  assert.equal(rpc.syncToSession.request.safeParse({ sessionId: 's', threadId: '../escape', mode: 'full', deliver: 'draft' }).success, false)
})
