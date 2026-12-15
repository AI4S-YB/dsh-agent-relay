import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

test('client keeps draft trays separate and only acknowledges successful composer insertions', async () => {
  const source = await readFile(new URL('../src/client/shared.js', import.meta.url), 'utf8')
  const calls = []
  const events = new Map()
  const create = runInNewContext(source + '\ncreateClientServices', { AbortController, AbortSignal, h() {} })
  const services = create({
    sidebarRight: { mounted: { getSnapshot: () => 'a' } }, sessions: {}, effect() {},
    on: (key, callback) => events.set(key, callback),
    connection: { rpc: { call: async (_base, method, { args }) => {
      calls.push([method, args.request.sessionId, args.request.toSeq])
      return { ok: true, value: { outcome: 'ok' } }
    } } },
  })
  services.enqueue('a', 'attachments', 'report.xlsx')
  services.enqueue('a', 'attachments', 'report.xlsx')
  services.enqueue('b', 'refs', '/external')
  services.editDraft('a', { conclusion: 'Draft A', threadId: 'thread', pick: { first: 'quote' } })
  assert.equal(services.draftFor('a').attachments.length, 1)
  assert.equal(services.draftFor('b').attachments.length, 0)
  assert.equal(services.draftFor('b').conclusion, '')
  assert.equal(services.draftFor('a').refs.length, 0)
  const result = { envelopeText: 'handoff', pendingAck: { threadId: 'thread', toSeq: 3 } }
  const signal = AbortSignal.timeout(1000)
  const insert = (actions, id = 'a') => services.insertDraft(id, actions, result, {}, signal)
  await assert.rejects(insert({ insertQuote: async () => false, insertText: () => false }), /composer_busy/)
  await assert.rejects(insert({ insertQuote: () => true }, 'b'), /composer_busy/)
  assert.equal(calls.length, 0)
  await insert({ insertText: text => text === 'handoff' })
  assert.deepEqual(calls, [['agentRelay/ackSyncDelivery', 'a', 3]])
  services.editDraft('a', null)
  assert.equal(services.draftFor('a').attachments.length, 0)
  assert.equal(services.draftFor('b').refs.length, 1)
  events.get('connection/reset')()
  assert.equal(services.draftFor('b').refs.length, 0)
})
