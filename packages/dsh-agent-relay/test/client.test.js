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
  services.navigation.set('b', { threadId: 'old-account-thread' })
  events.get('connection/reset')()
  assert.equal(services.draftFor('b').refs.length, 0)
  assert.equal(services.navigation.size, 0)
})

test('closing progress hides both banners until a newer pending handoff in the same session', async () => {
  const source = await readFile(new URL('../src/client/shared.js', import.meta.url), 'utf8')
  const stored = new Map()
  const window = { sessionStorage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) } }
  const React = { useRef: current => ({ current }), useState: value => [value, () => {}], useEffect() {},
    useSyncExternalStore: (_, read) => read() }
  const h = (tag, props, ...children) => ({ tag, props, children })
  const { DeltaBanner, createClientServices } = runInNewContext(source + '\n;({ DeltaBanner, createClientServices })',
    { AbortController, React, h, window })
  const context = { sidebarRight: { mounted: {} }, sessions: {}, effect() {}, on() {},
    connection: { rpc: { call() { assert.fail('Closing a banner must not make an RPC') } } } }
  let services = createClientServices(context)
  const latestNode = { seq: 2, authorDisplayName: 'A', preview: 'New handoff' }
  const linked = { threadId: 'thread-a', title: 'Thread', behindCount: 1, latestNode }
  const summary = { configured: true, serverUrl: 'https://relay.example', user: { id: 'a' }, linked }
  const render = props => DeltaBanner({ services, sessionId: 'session-a', summary,
    onView() { assert.fail('Closing a banner must not navigate') }, ...props })
  const close = render().children[1].children.find(item => item?.props?.['aria-label'] === '关闭本次进展提示')
  close.props.onClick()
  assert.equal(render(), null)
  assert.equal(render({ dock: true }), null)
  assert.equal(render({ summary: { ...summary, linked: { ...linked, latestSeq: 3 } } }), null)
  services = createClientServices(context)
  assert.equal(render(), null, 'A reload in the same tab preserves the dismissal')
  assert.ok(render({ sessionId: 'session-b' }))
  assert.ok(render({ summary: { ...summary, user: { id: 'b' } } }))
  assert.ok(render({ summary: { ...summary, serverUrl: 'https://other.example' } }))
  assert.ok(render({ summary: { ...summary, linked: { ...linked, threadId: 'thread-b' } } }))
  assert.ok(render({ summary: { ...summary, linked: { ...linked, latestNode: { ...latestNode, seq: 4 } } } }))
})

test('native plugin update RPC survives client teardown', async () => {
  const source = await readFile(new URL('../src/client/shared.js', import.meta.url), 'utf8')
  const calls = []
  const active = { subscribe: () => () => {} }
  let unload
  let complete
  const pending = new Promise(resolve => { complete = resolve })
  const page = { addEventListener() {}, removeEventListener() {} }
  const create = runInNewContext(source + '\ncreateClientServices', {
    AbortController, AbortSignal, crypto, h() {}, document: page, window: page,
  })
  const services = create({
    sidebarRight: { mounted: active }, sessions: {},
    effect(callback) { unload = callback() },
    on() {},
    connection: { rpc: { call(...args) { calls.push(args); return pending } } },
  })
  const version = '0.3.5'
  const spec = 'github:AI4S-YB/dsh-agent-relay#' + 'a'.repeat(40) + '&path:packages/dsh-agent-relay'
  const update = services.updatePlugin(version, spec)
  assert.equal(calls.length, 1)
  const [base, method, payload] = calls[0]
  assert.equal(base, '/api')
  assert.equal(method, 'pluginManager/updateBundle')
  assert.equal(calls[0].length, 3)
  const { requestId } = payload.args.options
  assert.match(requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.deepEqual(JSON.parse(JSON.stringify(payload)), {
    args: { name: '@local/dsh-agent-relay', version, options: { spec, requestId } },
  })
  unload()
  const value = { result: { application: 'applied' } }
  complete({ ok: true, value })
  assert.equal(await update, value)
})

test('native plugin update retries a GitHub check failure over SSH', async () => {
  const source = await readFile(new URL('../src/client/shared.js', import.meta.url), 'utf8')
  const calls = []
  const responses = [
    { ok: true, value: { step: 'check', result: { changed: false, application: 'failed', failedAt: 'spec-host' } } },
    { ok: true, value: { step: 'install', result: { application: 'applied' } } },
  ]
  const create = runInNewContext(source + '\ncreateClientServices', {
    AbortController, AbortSignal, crypto, h() {}, document: {}, window: {},
  })
  const services = create({
    sidebarRight: { mounted: { getSnapshot: () => undefined } }, sessions: {}, effect() {}, on() {},
    connection: { rpc: { call: async (_base, method, { args }) => {
      calls.push([method, args.options.spec])
      return responses.shift()
    } } },
  })
  const version = '0.3.5'
  const spec = 'github:AI4S-YB/dsh-agent-relay#' + 'a'.repeat(40) + '&path:packages/dsh-agent-relay'
  const fallback = 'git+ssh://git@github.com/AI4S-YB/dsh-agent-relay.git#' + 'a'.repeat(40) + '&path:packages/dsh-agent-relay'
  const result = await services.updatePlugin(version, spec, fallback)
  assert.deepEqual(result, { step: 'install', result: { application: 'applied' } })
  assert.deepEqual(calls, [['pluginManager/updateBundle', spec], ['pluginManager/updateBundle', fallback]])
})

test('native plugin update does not retry other failures or completed checks', async () => {
  const source = await readFile(new URL('../src/client/shared.js', import.meta.url), 'utf8')
  const create = runInNewContext(source + '\ncreateClientServices', {
    AbortController, AbortSignal, crypto, h() {}, document: {}, window: {},
  })
  const spec = 'github:AI4S-YB/dsh-agent-relay#' + 'a'.repeat(40) + '&path:packages/dsh-agent-relay'
  const fallback = 'git+ssh://git@github.com/AI4S-YB/dsh-agent-relay.git#' + 'a'.repeat(40) + '&path:packages/dsh-agent-relay'
  for (const value of [
    { step: 'install', result: { application: 'failed', failedAt: 'install' } },
    { step: 'check', result: { changed: true, application: 'applied' } },
  ]) {
    const calls = []
    const services = create({
      sidebarRight: { mounted: { getSnapshot: () => undefined } }, sessions: {}, effect() {}, on() {},
      connection: { rpc: { call: async (_base, method, { args }) => {
        calls.push([method, args.options.spec])
        return { ok: true, value }
      } } },
    })
    assert.deepEqual(await services.updatePlugin('0.3.5', spec, fallback), value)
    assert.deepEqual(calls, [['pluginManager/updateBundle', spec]])
  }
})

test('plugin update notice stays in the page after the message center unmounts', async () => {
  const source = await readFile(new URL('../src/client/center.js', import.meta.url), 'utf8')
  const page = []
  const document = {
    createElement: () => ({
      children: [], style: {}, setAttribute() {},
      append(...children) { this.children.push(...children) },
      addEventListener(type, listener) { this[type] = listener },
      remove() { page.splice(page.indexOf(this), 1) },
    }),
    getElementById: id => page.find(item => item.id === id),
    body: { append: element => page.push(element) },
  }
  let finish
  let unmount
  const pending = new Promise(resolve => { finish = resolve })
  const PluginUpdateBanner = runInNewContext(source + '\nPluginUpdateBanner', {
    document, h: (_tag, _props, ...children) => children, group: (...children) => children,
    button: (_label, click) => click, notice() {},
    React: { useState: () => [null, value => assert.equal(value, null)] },
    useJob: () => ({ async run(work, done) {
      let mounted = true
      unmount = () => { mounted = false }
      const result = await work()
      if (mounted) done(result)
    } }),
  })
  const version = '0.3.9'
  const gitSpec = 'github:AI4S-YB/dsh-agent-relay#' + 'f'.repeat(40) + '&path:packages/dsh-agent-relay'
  const gitFallbackSpec = 'git+ssh://git@github.com/AI4S-YB/dsh-agent-relay.git#' + 'f'.repeat(40) + '&path:packages/dsh-agent-relay'
  const services = { updatePlugin(target, spec, fallback) {
    assert.equal(target, version)
    assert.equal(spec, gitSpec)
    assert.equal(fallback, gitFallbackSpec)
    assert.match(page[0].children[0].textContent, /正在更新.*0\.3\.9/)
    return pending
  } }
  const [[start]] = PluginUpdateBanner({ services, update: { version, gitSpec, gitFallbackSpec }, installedVersion: '0.3.8' })
  const update = start()
  unmount()
  finish({ result: { application: 'applied' } })
  await update
  const [message, close] = page[0].children
  assert.match(message.textContent, /已安装 Agent Relay 0\.3\.9.*设置 → 插件.*批准/)
  close.click()
  assert.equal(page.length, 0)
})

test('plugin update feedback reports fallback install failure and rollback', async () => {
  const source = await readFile(new URL('../src/client/center.js', import.meta.url), 'utf8')
  const pluginUpdateFeedback = runInNewContext(source + '\npluginUpdateFeedback', {})
  const feedback = pluginUpdateFeedback('0.3.9', {
    result: { application: 'failed', error: { code: 'install_failed' } },
    restore: { application: 'applied' },
  })
  assert.equal(feedback.success, undefined)
  assert.match(feedback.text, /更新失败（install_failed）/)
  assert.match(feedback.text, /已自动回滚到原版本。/)
})

test('message center starts a fresh view when the Relay account changes', async () => {
  const source = await readFile(new URL('../src/client/center.js', import.meta.url), 'utf8')
  const Center = runInNewContext(source + '\nCenter', { h: (type, props) => ({ type, props }) })
  let summary = { configured: true, user: { id: 'account-a' } }
  const services = { usePoll: () => summary }
  const render = () => Center({ services, sessionId: 'session' }).props.key
  assert.equal(render(), 'account-a')
  summary = { configured: true, user: { id: 'account-a' }, totalUnreadThreads: 2 }
  assert.equal(render(), 'account-a')
  summary = {}
  assert.equal(render(), '')
  summary = { configured: true, user: { id: 'account-b' } }
  assert.equal(render(), 'account-b')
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

test('Pack toggles files, refs, local chunks and colleagues without loading collapsed history', async () => {
  const source = await Promise.all(['shared', 'pack'].map(name =>
    readFile(new URL('../src/client/' + name + '.js', import.meta.url), 'utf8')))
  const nodes = []
  function h(type, props, ...children) {
    if (typeof type === 'function') return type(props)
    const text = children.flat(Infinity).join(' ')
    nodes.push({ ...props, type, text })
    return text
  }
  const React = { useState: value => [value, () => {}], useEffect() {}, useRef: current => ({ current }),
    useSyncExternalStore: (_, read) => read() }
  const { Pack, createClientServices } = runInNewContext(source.join('\n') + `
    useRequest = (_, key) => key?.startsWith('["session",') ? { data: {
      available: true, rootLabel: 'workspace', entries: [
        { path: '/work/qc', relPath: 'qc', name: 'qc', kind: 'directory' },
        { path: '/work/data.h5ad', relPath: 'data.h5ad', name: 'data.h5ad', kind: 'file', sizeBytes: 23 }
      ]
    } } : {}
    ;({ Pack, createClientServices })`, { React, h, AbortController, AbortSignal, btoa })
  const calls = []
  const services = createClientServices({ sidebarRight: { mounted: {} }, sessions: {}, effect() {}, on() {},
    connection: { rpc: { call: async (_, method, { args: { request } }) => {
      calls.push({ method, request })
      const result = method.endsWith('Start') ? { stageId: 'local', path: '/.browser-staged/local/sample.bin', chunkSize: 3 } :
        { done: request.offset === 3 }
      return { ok: true, value: { outcome: 'ok', ...result } }
    } } } })
  const draft = () => services.draftFor('session')
  function render() {
    nodes.length = 0
    return Pack({ services, sessionId: 'session', data: { threads: [], users: [{ id: 'u', displayName: '小林', username: 'lin' }] } })
  }
  const find = label => nodes.find(node => node['aria-label'] === label)
  assert.match(render(), /工作区：workspace.*data.h5ad/)
  assert.equal(nodes.filter(node => node.type === 'details' && !node.open).length, 5)
  find('data.h5ad').onChange()
  assert.equal(draft().attachments[0].path, '/work/data.h5ad')
  render()
  assert.equal(find('data.h5ad').checked, true)
  find('data.h5ad').onChange()
  assert.equal(draft().attachments.length, 0)
  render()
  nodes.find(node => node.text === '+ 引用').onClick()
  assert.equal(draft().refs[0].path, '/work/qc')
  render()
  assert.equal(nodes.find(node => node.className === 'ar-refs').open, true)
  nodes.find(node => node.title === '@lin').onClick()
  assert.equal(draft().members[0], 'u')
  render()
  assert.equal(nodes.find(node => node.title === '@lin')['aria-pressed'], true)
  nodes.find(node => node.title === '@lin').onClick()
  assert.equal(draft().members.length, 0)
  const bytes = Buffer.from([0, 255, 8, 7, 6])
  nodes.find(node => node.type === 'input' && node.multiple).onChange({ target: { files: [new File([bytes], 'sample.bin')] } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls.map(call => call.method), ['agentRelay/stageBrowserFileStart', 'agentRelay/stageBrowserFileChunk',
    'agentRelay/stageBrowserFileChunk'])
  assert.deepEqual(calls.slice(1).map(call => call.request.offset), [0, 3])
  assert.deepEqual(Buffer.concat(calls.slice(1).map(call => Buffer.from(call.request.dataBase64, 'base64'))), bytes)
  assert.equal(draft().attachments[0].source, 'browser')
  assert.equal(draft().attachments[0].stageId, 'local')
  const text = render()
  assert.match(text, /本地选取/)
  assert.doesNotMatch(text, /browser-staged/)
  find('移除附件 sample.bin').onClick()
  assert.equal(calls.at(-1).method, 'agentRelay/discardBrowserFile')
  assert.equal(draft().attachments.length, 0)
})

test('client task helpers keep hidden parents visible and stop cycles', async () => {
  const source = await readFile(new URL('../src/client/shared.js', import.meta.url), 'utf8')
  const helpers = runInNewContext(source + '\n;({ orderTasksDfs, visibleSubtreeIds, effectiveRecipientIds })', { h() {} })
  const tasks = [
    { id: 'child', parentTaskId: 'missing', title: 'Child' },
    { id: 'root', parentTaskId: null, title: 'Root' },
    { id: 'loop-a', parentTaskId: 'loop-b', title: 'A' },
    { id: 'loop-b', parentTaskId: 'loop-a', title: 'B' },
  ]
  const ordered = helpers.orderTasksDfs(tasks)
  assert.deepEqual(Array.from(ordered, row => row.task.id), ['child', 'root', 'loop-a', 'loop-b'])
  assert.equal(ordered.find(row => row.task.id === 'loop-b').depth, 1)
  assert.deepEqual(Array.from(helpers.visibleSubtreeIds(tasks, 'loop-a')).sort(), ['loop-a', 'loop-b'])
  assert.deepEqual(Array.from(helpers.effectiveRecipientIds({ members: [{ userId: 'z' }, { userId: 'a' }], viewers: [{ id: 'z' }, { id: 'b' }] })), ['a', 'b', 'z'])
})

test('client call preserves conflict RPC values', async () => {
  const source = await readFile(new URL('../src/client/shared.js', import.meta.url), 'utf8')
  const { createClientServices } = runInNewContext(source + '\n;({ createClientServices })', {
    AbortController, AbortSignal, React: { useSyncExternalStore() {} }, document: { hidden: true }, window: {}, h() {},
  })
  const services = createClientServices({ sidebarRight: { mounted: {} }, sessions: {}, effect() {}, on() {},
    connection: { rpc: { call: async () => ({ ok: true, value: { outcome: 'conflict', code: 'audience_changed' } }) } } })
  assert.deepEqual(await services.call('commitHandoff', { sessionId: 's' }, AbortSignal.timeout(1000)),
    { outcome: 'conflict', code: 'audience_changed' })
})
