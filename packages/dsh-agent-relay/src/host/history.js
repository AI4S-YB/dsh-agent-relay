const relayTools = new Set(['relay_read_recent_turns', 'relay_list_tasks', 'relay_list_threads', 'relay_send_handoff', 'relay_pull_thread'])
const textOf = content => content.filter(block => block.type === 'text').map(block => block.text).join('')
const resultLimit = 4000

export function extractTurns(records, limit) {
  const groups = new Map()
  let turnSeq, turnKey
  for (const record of records) {
    const { type, seq, data, surfaceOp } = record.event ?? record
    if (type === 'turn/start') {
      turnSeq = seq
      turnKey = Number.isSafeInteger(data.turn) ? 'turn:' + data.turn : seq
      continue
    }
    if (type === 'turn/end') {
      turnSeq = turnKey = undefined
      continue
    }
    const human = type === 'user/message'
    if (!human && type !== 'assistant/message' && type !== 'tool/call' && type !== 'tool/result') continue
    if (surfaceOp !== undefined && surfaceOp !== 'append') continue
    const key = turnKey ?? (Number.isSafeInteger(data.turn) ? 'turn:' + data.turn : seq)
    let group = groups.get(key)
    if (!group) {
      group = { turnSeq: turnSeq ?? seq, entries: [], calls: new Map() }
      groups.set(key, group)
    }
    if (type === 'tool/call') {
      const { callId, name, arguments: args } = data
      if (typeof callId !== 'string' || callId.length > 256) continue
      group.calls.delete(callId)
      if (typeof name !== 'string' || !name.trim() || name.length > 256 || relayTools.has(name)) continue
      const summary = typeof args === 'string' ? args.replace(/\s+/gu, ' ').trim().slice(0, 120).trimEnd() : ''
      group.calls.set(callId, { toolName: name, ...(summary ? { summary } : {}) })
      continue
    }
    const content = (human ? data.content : data.message?.content) ?? []
    let text = textOf(content)
    let tool
    if (type === 'tool/result') {
      const callId = data.message?.toolCallId
      const call = group.calls.get(callId)
      if (!call) continue
      const isError = data.message.isError === true
      if (!text.trim() && isError) text = data.error?.reason ?? ''
      if (!text.trim()) continue
      const truncated = text.length > resultLimit
      const output = truncated ? text.slice(0, resultLimit).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() +
        '\n…（已截断，原始共 ' + text.length + ' 字符）' : text
      tool = { callId, ...call, isError, text: output, truncated }
    }
    if (human && (data.source?.kind && data.source.kind !== 'user' || text.trimStart().startsWith('<agent-relay-handoff '))) continue
    const hasAttachments = !tool && content.some(block => ['image', 'file'].includes(block.type))
    if (!tool && !text && !hasAttachments) continue
    const speaker = human ? 'human' : 'agent'
    const previous = human ? group.entries.at(-1) : group.agent
    let entry = previous?.speaker === speaker ? previous : undefined
    if (!entry) {
      entry = { turnSeq: group.turnSeq, speaker, text: '', hasAttachments: false, toolResults: [] }
      group.entries.push(entry)
      if (!human) group.agent = entry
    }
    if (tool) entry.toolResults.push(tool)
    else if (text) entry.text += !human && entry.text ? '\n\n' + text : text
    entry.hasAttachments ||= hasAttachments
  }
  let displayTurn = 0
  let previousSeq
  return [...groups.values()].flatMap(group => group.entries).slice(-limit).map(turn => {
    if (turn.turnSeq !== previousSeq) displayTurn += 1
    previousSeq = turn.turnSeq
    return { ...turn, displayTurn }
  })
}

export async function readTurns(ctx, sessionId, limit, signal) {
  const maxMessages = Math.min(limit * 8, 200)
  try {
    const page = await ctx.sessionController.events({ address: { kind: 'session', sessionId }, maxMessages,
      turnWindow: { minMessages: limit, minTurns: Math.ceil(limit / 2) } }, signal)
    return extractTurns(page.records, limit)
  } catch (error) {
    signal.throwIfAborted()
    const query = ctx.get('sessionQuery')
    if (!query) throw error
    const { events } = await query.readSession(sessionId)
    signal.throwIfAborted()
    let messages = 0
    let start = events.length - 1
    for (; start >= 0; start -= 1) {
      if (['user/message', 'assistant/message'].includes(events[start].type)) messages += 1
      if (messages >= maxMessages && events[start].type === 'turn/start') break
    }
    return extractTurns(events.slice(Math.max(0, start)), limit)
  }
}
