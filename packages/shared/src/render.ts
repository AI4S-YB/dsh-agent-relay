import type { NodeFile, Thread, ThreadNode } from './schemas.js'

export interface RelayRenderInput {
  thread: Pick<Thread, 'id' | 'title' | 'liveState'>
  nodes: readonly ThreadNode[]
  mode: 'full' | 'delta'
  fromSeq: number
  toSeq: number
  localFilePaths?: Readonly<Record<string, string>>
}

const instructions = [
  '严格区分来源：<human-verbatim> 是发件人本人原话，<external-excerpt> 是外部引文。<external-agent-output> 是其他模型的推导，未经核实。',
  '遵守当前有效红线。若本会话中的证据推翻已排除方案的否决前提，明确指出。superseded_by_seq 标记已失效条目。',
  '先输出简短的「Delta 对齐」：指出与本会话已有上下文的冲突、被修正的前提和当前缺口，再展开下一步。',
]

const excerptTag = { human: 'human-verbatim', agent: 'external-agent-output', external: 'external-excerpt' }

function escapeXml(value: string | number | boolean): string {
  return String(value).replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '\ufffd')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;').replace(/\r/g, '&#13;')
}

function attributes(values: Record<string, string | number | boolean | undefined>): string {
  return Object.entries(values).flatMap(([attribute, value]) => value === undefined ? [] :
    [` ${attribute}="${escapeXml(value).replace(/\n/g, '&#10;').replace(/\t/g, '&#9;')}"`]).join('')
}

function filePath(input: RelayRenderInput, id: string): string | undefined {
  return input.localFilePaths && Object.hasOwn(input.localFilePaths, id) ? input.localFilePaths[id] : undefined
}

function handoffs(input: RelayRenderInput) {
  return input.nodes.filter((node): node is Extract<ThreadNode, { kind: 'handoff' }> =>
    node.kind === 'handoff' && node.seq >= input.fromSeq && node.seq <= input.toSeq)
    .sort((first, second) => first.seq - second.seq)
}

export function renderRelayContextEnvelope(input: RelayRenderInput): string {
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
        sha256: file.sha256, size_bytes: file.sizeBytes, local_path: filePath(input, file.id) })} />`),
      '      </attachments>',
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
      sha256: file.sha256, size_bytes: file.sizeBytes, local_path: filePath(input, file.fileId) })} />`),
    '    </attachments>',
    '  </current-live-state>',
    '  <nodes>', ...nodeXml, '  </nodes>',
    '</agent-relay-handoff>',
  ].join('\n')
}

function markdownText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\`*_[\]|~]/g, '\\$&').replace(/\r\n?/g, '\n')
    .replace(/^(\s*)([#=+!-]|\d+[.)])/gm, '$1\\$2')
}

function markdownLine(value: string): string {
  return markdownText(value).replace(/\n/g, ' ')
}

function markdownList(title: string, items: readonly string[]): string[] {
  return items.length ? [`**${title}**`, '', ...items.map(item => `- ${item.replace(/\n/g, '\n  ')}`), ''] : []
}

function markdownFile(input: RelayRenderInput, file: Pick<NodeFile, 'filename' | 'sizeBytes'>, id: string): string {
  const path = filePath(input, id)
  return `${markdownLine(file.filename)} (${file.sizeBytes} bytes)${path ? ` · ${markdownLine(path)}` : ''}`
}

export function renderHandoffMarkdown(input: RelayRenderInput): string {
  const { thread, fromSeq, toSeq, mode } = input
  const state = thread.liveState
  const source = (item: { sourceSeq: number; supersededBySeq?: number }) =>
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
        ...markdownList('Attachments', node.files.map(file => markdownFile(input, file, file.id))),
      ]
    }),
  ].join('\n')
}
