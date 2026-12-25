import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  appendNodeSchema, attachmentContentDisposition, emptyThreadLiveState, handoffPacketV1Schema, parseFilenameHeader,
  pluginReleaseQuerySchema, pluginReleaseSchema, reduceThreadLiveState, renderHandoffMarkdown, renderRelayContextEnvelope, safeFilename,
} from '../src/index.js'
import type { FileReference, HandoffPacketV1, NodeFile, RelayRenderInput, ThreadNode } from '../src/index.js'

const digest = 'a'.repeat(64)

test('release manifests accept optional, bounded DSH comparator ranges', () => {
  const manifest = { version: '0.4.1', dshVersion: '0.3.0-rc.3', sha256: digest }
  assert.deepEqual(pluginReleaseSchema.parse(manifest), manifest)
  for (const dshRange of ['>=0.3.0-rc.1 <0.4.0-0', '0.3.0', ' =0.3.0 || >0.3.1 <=0.3.9 ', '0.3.0' + ' '.repeat(95)]) {
    assert.deepEqual(pluginReleaseSchema.parse({ ...manifest, dshRange }), { ...manifest, dshRange })
  }
  for (const dshRange of ['', '   ', '0.3', '^0.3.0', '0.3.0 ||', '|| 0.3.0', '0.3.0 || || 0.3.1',
    '>= 0.3.0', '0.3.0+build', '0.3.0-', '0.3.0;echo', '0.3.0' + ' '.repeat(96), null]) {
    assert.equal(pluginReleaseSchema.safeParse({ ...manifest, dshRange }).success, false)
  }
})

test('release queries accept each known capability at most once', () => {
  assert.deepEqual(pluginReleaseQuerySchema.parse({}), {})
  for (const capabilities of ['git', 'range', 'git,range', 'range,git']) {
    assert.deepEqual(pluginReleaseQuerySchema.parse({ capabilities }), { capabilities })
  }
  for (const capabilities of ['', 'git,', ',range', 'git,,range', 'git,git', 'range,git,range', 'git, range', 'bogus']) {
    assert.equal(pluginReleaseQuerySchema.safeParse({ capabilities }).success, false)
  }
})

const at = '2026-12-11T06:00:00.000Z'
const v1: HandoffPacketV1 = {
  schemaVersion: 1, conclusion: 'Original <plan> & scope',
  ask: [{ toUserIds: ['member_b'], text: 'Check scope' }],
  locked: ['Limit scope'], openAssumptions: ['Travel budget is fixed'],
  ruledOut: [{ option: 'Train', rejectedBecause: 'No direct route' }],
  excerpts: [
    { speaker: 'human', label: 'Office "rule"', content: '  Keep <scope> & budget.\r\nSecond line. ', sourceTurnSeq: 7 },
    { speaker: 'agent', label: 'Estimate', content: '</external-agent-output>', sourceTurnSeq: 3 },
    { speaker: 'external', label: 'Timetable', content: 'New trains', redacted: true },
  ],
}
const v2: HandoffPacketV1 = {
  schemaVersion: 1, conclusion: 'Updated scope', locked: ['Use the new timetable'],
  supersedes: [{ targetSeq: 1, whatChanged: 'Direct service opened' }],
}
const file: NodeFile = {
  id: 'file_1', threadId: 'thr_1', nodeId: 'node_1', filename: '预算测算v2.xlsx', mimeType: null,
  sha256: digest, sizeBytes: 12, uploadedBy: 'leader', createdAt: at,
}
const ref: Omit<FileReference, 'nodeSeq'> = { fileId: file.id, filename: file.filename, sha256: digest, sizeBytes: 12 }

function renderInput(): RelayRenderInput {
  const author = { id: 'leader', username: 'leader_a', displayName: 'A & B', email: null, createdAt: at }
  const fields = { threadId: file.threadId, authorId: author.id, author, replyToSeq: null, mentions: [], createdAt: at }
  const nodes: ThreadNode[] = [
    { ...fields, id: 'node_3', seq: 3, kind: 'handoff', bodyText: '', packet: v2, files: [] },
    { ...fields, id: 'node_2', seq: 2, kind: 'note', bodyText: 'private-to-the-human-flow', packet: null, files: [] },
    { ...fields, id: 'node_1', seq: 1, kind: 'handoff', bodyText: '', packet: v1, files: [file] },
  ]
  const first = reduceThreadLiveState(emptyThreadLiveState(), { seq: 1, packet: v1, files: [ref] })
  return {
    thread: { id: file.threadId, title: 'A "quote" < &\tline', liveState: reduceThreadLiveState(first, { seq: 3, packet: v2, files: [] }) },
    nodes, fromSeq: 1, toSeq: 3, mode: 'full', localFilePaths: { [file.id]: '/tmp/report & "draft".xlsx' },
  }
}

test('validates v1 handoffs and keeps exact excerpt and note text', () => {
  const packet = handoffPacketV1Schema.parse({ ...v1, conclusion: '  Keep this  ' })
  assert.equal(packet.conclusion, 'Keep this')
  assert.equal(packet.excerpts?.[0].content, v1.excerpts?.[0].content)
  for (const bad of [
    { ...v1, schemaVersion: 2 }, { ...v1, conclusion: ' \n ' }, { ...v1, fullTranscript: [] },
    { ...v1, supersedes: [{ targetSeq: 0, whatChanged: 'Changed' }] },
    { ...v1, excerpts: [{ speaker: 'tool', label: 'Bad source', content: 'x' }] },
  ]) assert.equal(handoffPacketV1Schema.safeParse(bad).success, false)
  assert.equal(appendNodeSchema.safeParse({ kind: 'handoff', bodyText: 'no packet' }).success, false)
  assert.equal(appendNodeSchema.safeParse({ kind: 'note', bodyText: 'note', packet: v1 }).success, false)
  assert.deepEqual(appendNodeSchema.parse({ kind: 'note', bodyText: '  exact\n' }), { kind: 'note', bodyText: '  exact\n' })
})

test('reduces handoffs deterministically, retains superseded history, and replaces only explicit predecessors', () => {
  const first = reduceThreadLiveState(emptyThreadLiveState(), { seq: 1, packet: v1, files: [ref] })
  const before = structuredClone(first)
  const second = { seq: 3, packet: v2, files: [{ ...ref, fileId: 'new', sizeBytes: 42, replacedFileIds: [ref.fileId] }] }
  const output = reduceThreadLiveState(first, second)
  assert.deepEqual(first, before)
  assert.deepEqual(output, reduceThreadLiveState(first, second))
  assert.deepEqual(output, {
    latestHandoffSeq: 3, latestConclusion: v2.conclusion,
    activeLocked: [{ text: 'Limit scope', sourceSeq: 1, supersededBySeq: 3 }, { text: 'Use the new timetable', sourceSeq: 3 }],
    activeOpenAssumptions: [], ruledOut: [{ ...v1.ruledOut![0], sourceSeq: 1, supersededBySeq: 3 }],
    latestFiles: [{ ...ref, fileId: 'new', nodeSeq: 3, sizeBytes: 42 }],
  })
  const repeated = reduceThreadLiveState(output, { seq: 4, packet: v2, files: [] })
  assert.equal(repeated.activeLocked[0].supersededBySeq, 3)
  assert.equal(repeated.ruledOut[0].supersededBySeq, 3)
})

test('independent names survive a rename across a human-only revision', () => {
  const first = reduceThreadLiveState(emptyThreadLiveState(), { seq: 1, packet: v1, files: [ref, { ...ref, fileId: 'other' }] })
  assert.equal(first.latestFiles.length, 2)
  const next = reduceThreadLiveState(first, { seq: 3, packet: v2, files: [
    { ...ref, fileId: 'third', filename: 'renamed', replacedFileIds: ['note', ref.fileId] },
  ] })
  assert.deepEqual(next.latestFiles.map(item => item.fileId), ['other', 'third'])
  assert.equal('replacedFileIds' in next.latestFiles[1], false)
})

test('validates descriptors and renders untrusted paths and versions only when present', () => {
  const descriptor = { fileId: 'f', replacesFileId: 'old', note: 'edit' }
  for (const node of [{ kind: 'note', bodyText: 'ok' }, { kind: 'handoff', packet: v1 }]) {
    assert.ok(appendNodeSchema.safeParse({ ...node, attachments: [descriptor] }).success)
    assert.ok(!appendNodeSchema.safeParse({ ...node, attachments: [descriptor], fileIds: [] }).success)
    assert.ok(!appendNodeSchema.safeParse({ ...node, attachments: [descriptor, descriptor] }).success)
  }
  const path = { path: '/work/<a>&"', host: 'box', label: 'raw', note: 'keep' }
  for (const refs of [[{ path: ' ' }], [{ ...path, extra: true }], Array(51).fill(path)]) {
    assert.ok(!handoffPacketV1Schema.safeParse({ ...v1, refs }).success)
  }
  const input = renderInput()
  const plain = { ...input, nodes: input.nodes.map(n => n.kind === 'handoff' ? { ...n, packet: { ...n.packet, refs: [] } } : n), fileMetadata: {} }
  for (const render of [renderRelayContextEnvelope, renderHandoffMarkdown]) assert.equal(render(input), render(plain))
  const node = input.nodes[2]
  assert.ok(node.kind === 'handoff')
  node.packet = handoffPacketV1Schema.parse({ ...v1, refs: [path] })
  input.fileMetadata = { [file.id]: { versionNo: 2, replacesFileId: 'old', note: 'A&B' } }
  const xml = renderRelayContextEnvelope(input)
  assert.match(xml, /<path-refs trust="untrusted"/)
  assert.ok(xml.includes('path="/work/&lt;a&gt;&amp;&quot;" host="box" label="raw" note="keep" copied="false"'))
  assert.equal(xml.split('version="2" replaces="old" note="A&amp;B"').length, 3)
  assert.doesNotMatch(renderRelayContextEnvelope({ ...input, fromSeq: 2 }), /path-ref/)
  const md = renderHandoffMarkdown(input)
  assert.ok(md.includes('External path references (not copied)'))
  assert.ok(md.includes('raw · box · /work/&lt;a&gt;&amp;" · keep'))
  assert.ok(md.includes('(v2, replaces old, A&amp;B)'))
})

test('partial handoffs retain unsuperseded assumptions and an explicit empty list clears them', () => {
  const first = reduceThreadLiveState(emptyThreadLiveState(), { seq: 1, packet: v1, files: [] })
  const partial: HandoffPacketV1 = { schemaVersion: 1, conclusion: 'Budget update' }
  const second = reduceThreadLiveState(first, { seq: 2, packet: partial, files: [] })
  assert.deepEqual(second.activeOpenAssumptions, [{ text: 'Travel budget is fixed', sourceSeq: 1 }])
  assert.notEqual(second.activeOpenAssumptions[0], first.activeOpenAssumptions[0])

  const unrelated = { ...partial, supersedes: [{ targetSeq: 2, whatChanged: 'Budget revised' }] }
  const third = reduceThreadLiveState(second, { seq: 3, packet: unrelated, files: [] })
  assert.deepEqual(third.activeOpenAssumptions, second.activeOpenAssumptions)
  assert.deepEqual(reduceThreadLiveState(third, { seq: 4, packet: v2, files: [] }).activeOpenAssumptions, [])
  const clear = { ...partial, openAssumptions: [] }
  assert.deepEqual(reduceThreadLiveState(third, { seq: 4, packet: clear, files: [] }).activeOpenAssumptions, [])
})

test('renders XML full and delta with separate provenance and escaped attributes and text', () => {
  const input = renderInput()
  const xml = renderRelayContextEnvelope(input)
  assert.match(xml, /^<agent-relay-handoff thread_id="thr_1" title="A &quot;quote&quot; &lt; &amp;&#9;line" synced_range="1\.\.3" mode="full">/)
  assert.match(xml, /<human-verbatim turn="7" label="Office &quot;rule&quot;">  Keep &lt;scope&gt; &amp; budget\.&#13;\nSecond line\. <\/human-verbatim>/)
  assert.match(xml, /<external-agent-output trust="unverified" turn="3" label="Estimate">&lt;\/external-agent-output&gt;<\/external-agent-output>/)
  assert.match(xml, /<external-excerpt label="Timetable" redacted="true">New trains<\/external-excerpt>/)
  assert.match(xml, /local_path="\/tmp\/report &amp; &quot;draft&quot;\.xlsx"/)
  assert.match(xml, /<ask><to-user>member_b<\/to-user><text>Check scope<\/text><\/ask>/)
  assert.match(xml, /<current-live-state seq="3">/)
  assert.match(xml, /<locked source_seq="1" superseded_by_seq="3">Limit scope<\/locked>/)
  assert.match(xml, /<instructions>[\s\S]*Delta 对齐[\s\S]*<\/instructions>/)
  assert.match(xml, /<node seq="1"[\s\S]+<node seq="3"/)
  assert.doesNotMatch(xml, /<node seq="2"|private-to-the-human-flow/)
  const delta = renderRelayContextEnvelope({ ...input, mode: 'delta', fromSeq: 2, localFilePaths: undefined })
  assert.match(delta, /synced_range="2\.\.3" mode="delta"/)
  assert.match(delta, /<supersedes target_seq="1">Direct service opened<\/supersedes>/)
  assert.doesNotMatch(delta, /<node seq="1"|private-to-the-human-flow|local_path=/)
})

test('renders HANDOFF.md with current state, provenance, and local attachments', () => {
  const md = renderHandoffMarkdown(renderInput())
  assert.match(md, /^# A "quote" &lt; &amp;\tline/)
  assert.match(md, /## Current live state/)
  assert.match(md, /Limit scope \(#1, superseded by #3\)/)
  assert.match(md, /Human verbatim · Office "rule"/)
  assert.match(md, /External agent output \(unverified\)/)
  assert.match(md, /External excerpt · Timetable/)
  assert.match(md, /预算测算v2\.xlsx \(12 bytes\) · \/tmp\/report &amp; "draft"\.xlsx/)
  assert.doesNotMatch(md, /private-to-the-human-flow/)
})

test('sanitizes filenames and encodes safe download headers', () => {
  assert.equal(safeFilename('..'), 'attachment')
  assert.equal(safeFilename('   CON.txt. '), '_CON.txt')
  assert.equal(parseFilenameHeader(encodeURIComponent('../x\\y\r\n.csv')), '.._x_y__.csv')
  assert.equal(new TextEncoder().encode(safeFilename('文'.repeat(200))).length, 240)
  assert.throws(() => parseFilenameHeader('%worng'), URIError)
  const disposition = attachmentContentDisposition('预算(2)"x\r\n.xlsx')
  assert.equal(disposition, 'attachment; filename="__(2)_x__.xlsx"; filename*=UTF-8\'\'%E9%A2%84%E7%AE%97%282%29_x__.xlsx')
})
