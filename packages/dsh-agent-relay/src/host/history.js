export function extractTurns(records, limit) {
  const turns = []
  let turnSeq
  for (const record of records) {
    const event = record.event ?? record
    if (event.type === 'turn/start') turnSeq = event.seq
    if (event.type === 'turn/end') turnSeq = undefined
    const human = event.type === 'user/message'
    if (!human && event.type !== 'assistant/message') continue
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue
    const content = (human ? event.data.content : event.data.message?.content) ?? []
    const hasAttachments = content.some(block => !['text', 'reasoning', 'tool-call'].includes(block.type))
    const text = content.filter(block => block.type === 'text').map(block => block.text).join('')
    if (human && (event.data.source?.kind && event.data.source.kind !== 'user' || text.trimStart().startsWith('<agent-relay-handoff '))) continue
    if (!text && !hasAttachments) continue
    const seq = turnSeq ?? event.seq
    const speaker = human ? 'human' : 'agent'
    const previous = turns.at(-1)
    if (previous?.turnSeq === seq && previous.speaker === speaker) {
      previous.text += text
      previous.hasAttachments ||= hasAttachments
    } else turns.push({ turnSeq: seq, speaker, text, hasAttachments })
  }
  return turns.slice(-limit)
}

export async function readTurns(ctx, sessionId, limit, signal) {
  const maxMessages = limit * 3
  try {
    const page = await ctx.sessionController.events({ address: { kind: 'session', sessionId }, maxMessages,
      turnWindow: { minMessages: limit, minTurns: 1 } }, signal)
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
