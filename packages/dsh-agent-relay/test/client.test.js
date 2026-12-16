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

test('current files, history and node cards download exact bytes through the host and save the selected version', async () => {
  const source = await Promise.all(['shared', 'center'].map(name =>
    readFile(new URL('../src/client/' + name + '.js', import.meta.url), 'utf8')))
  const buttons = []
  const React = { useRef: current => ({ current }), useState: value => [value, () => {}], useEffect() {} }
  function h(type, props, ...children) {
    if (typeof type === 'function') return type(props)
    if (type === 'button') buttons.push({ label: children[0], click: props.onClick })
    return children.flat(Infinity).join(' ')
  }
  const bytes = Buffer.from([0, 255, 42, 128, 5])
  const clicks = []
  const blobs = new Map()
  const document = {
    body: { append(link) { assert.equal(link.href, 'blob:relay') } },
    createElement(tag) {
      assert.equal(tag, 'a')
      return { click() { clicks.push([this.download, blobs.get(this.href)]) }, remove() {} }
    },
  }
  const URLMock = {
    createObjectURL(blob) { blobs.set('blob:relay', blob); return 'blob:relay' },
    revokeObjectURL(url) { blobs.delete(url) },
  }
  const { createClientServices, FileRow, NodeStream, fileSeries } = runInNewContext(
    source.join('\n') + '\n;({ createClientServices, FileRow, NodeStream, fileSeries })',
    { React, h, AbortController, AbortSignal, Blob, atob, URL: URLMock, document, setTimeout: callback => callback() })
  const calls = []
  const services = createClientServices({
    sidebarRight: { mounted: {} }, sessions: {}, effect() {}, on() {},
    connection: { rpc: { call: async (_base, method, { args: { request } }) => {
      calls.push([method, request])
      const { fileId, offset, length } = request
      const result = method === 'agentRelay/prepareFileDownload'
        ? { downloadId: fileId, filename: fileId + '.bin', chunkSize: 3, sizeBytes: fileId === 'empty' ? 0 : bytes.length }
        : method === 'agentRelay/readFileDownloadChunk'
          ? { offset, byteLength: length, dataBase64: bytes.subarray(offset, offset + length).toString('base64'),
            done: offset + length === bytes.length }
          : { savedFiles: [] }
      return { ok: true, value: { outcome: 'ok', ...result } }
    } } },
  })
  const request = { sessionId: 'session', threadId: 'thread' }
  const author = { displayName: 'Member' }
  const v1 = { fileId: 'old', artifactId: 'series', filename: 'old.bin', author, versionNo: 1, sizeBytes: 5, note: 'first', agentEligible: true }
  const v2 = { ...v1, fileId: 'new', filename: 'new.bin', versionNo: 2, note: 'second', agentEligible: false }
  const [series] = fileSeries([v2, v1])
  assert.equal(series.file.latestAgentFileId, 'old')
  const row = FileRow({ ...series, services, request, onReplace() {} })
  assert.match(row, /历史（2 版）/)
  assert.deepEqual(buttons.map(button => button.label), ['下载', '保存到工作区', '发新版'])
  await buttons[0].click()
  buttons.length = 0
  FileRow({ file: v1, services, request })
  assert.deepEqual(buttons.map(button => button.label), ['下载', '保存到工作区'])
  buttons.length = 0
  const nodes = [v1, v2].map(file => ({ id: file.fileId, author, files: [{ id: file.fileId, filename: file.filename, sizeBytes: 5 }] }))
  const stream = NodeStream({ nodes, members: new Map(), files: [v2, v1], services, request })
  assert.match(stream, /old.bin.*v1.*5 B.*first.*new.bin.*v2.*second/)
  assert.deepEqual(buttons.map(button => button.label), ['下载', '保存', '下载', '保存'])
  await buttons[0].click()
  await buttons[1].click()
  assert.deepEqual(calls.map(([method]) => method), [
    'agentRelay/prepareFileDownload', 'agentRelay/readFileDownloadChunk', 'agentRelay/readFileDownloadChunk',
    'agentRelay/prepareFileDownload', 'agentRelay/readFileDownloadChunk', 'agentRelay/readFileDownloadChunk', 'agentRelay/saveThreadFiles',
  ])
  assert.deepEqual(calls.slice(4, 6).map(([, req]) => [req.downloadId, req.offset, req.length]), [['old', 0, 3], ['old', 3, 2]])
  assert.equal(calls.at(-1)[1].fileIds[0], 'old')
  assert.deepEqual(clicks.map(([name]) => name), ['new.bin', 'old.bin'])
  for (const [, blob] of clicks) assert.deepEqual(Buffer.from(await blob.arrayBuffer()), bytes)
  assert.equal(blobs.size, 0)
  await services.downloadFile('session', 'thread', 'empty', undefined, AbortSignal.timeout(1000))
  assert.equal(clicks.at(-1)[1].size, 0)
  assert.equal(calls.at(-1)[0], 'agentRelay/prepareFileDownload')
  const abort = new AbortController()
  await assert.rejects(services.downloadFile('session', 'thread', 'old', () => abort.abort(), abort.signal), { name: 'AbortError' })
  assert.equal(calls.at(-1)[0], 'agentRelay/cancelFileDownload')
  assert.equal(clicks.length, 3)
})
