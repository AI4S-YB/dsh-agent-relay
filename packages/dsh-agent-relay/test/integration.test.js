import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, stat, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { createApp } from '../../server/dist/app.js'
import { readConfig } from '../../server/dist/config.js'
import { renderRelayContextEnvelope, v2ThreadDetailResponseSchema } from '../../shared/dist/index.js'
import { sessionKey } from '../src/host/links.js'
import { compatibleUpdate, pluginReleaseSchema, satisfiesDshRange } from '../src/host/plugin-release.js'
import { registerBusinessTools } from '../src/host/tools.js'
import { createRuntime } from '../src/host/runtime.js'
import { downloadChunkSize, rpc } from '../src/host/contracts.js'
import { supportedDshRange, withScratch } from '../scripts/check.mjs'

const require = createRequire(new URL('../../server/package.json', import.meta.url))
const { serve } = await import(pathToFileURL(require.resolve('@hono/node-server')))
const signal = () => AbortSignal.timeout(15_000)
const close = server => new Promise(resolve => server.close(resolve))

test('DSH range covers supported 0.3 and 0.4 releases', () => {
  const release = { version: '0.4.1', dshVersion: '0.4.0-rc.1', dshRange: supportedDshRange, sha256: 'a'.repeat(64) }
  assert.deepEqual(pluginReleaseSchema.parse({ release }), { release })
  for (const running of ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.10', '0.3.0', '0.3.5', '0.3.99', '0.3.1-alpha',
    '0.4.0-rc.1', '0.4.0-rc.2', '0.4.0', '0.4.1', '0.4.99']) {
    assert.equal(satisfiesDshRange(running, supportedDshRange), true, running)
    assert.equal(compatibleUpdate(release, '0.4.0', running)?.version, release.version)
  }
  for (const running of ['0.2.9', '0.3.0-rc.0', '0.3.0-alpha.1', '0.4.0-0', '0.4.0-alpha.1', '0.5.0-0',
    '0.5.0', '1.0.0', '', 'invalid', '0.3.0-', '0.3.0-rc.01', '0.3.0-rc..1', '0.03.0', null]) {
    assert.equal(satisfiesDshRange(running, supportedDshRange), false, running)
    assert.equal(compatibleUpdate(release, '0.4.0', running), null)
  }
  assert.equal(compatibleUpdate({ ...release, dshRange: '>0.4.0' }, '0.4.0', release.dshVersion), null)
})

test('DSH ranges compare prerelease identifiers and reject malformed branches', () => {
  for (const [running, range] of [
    ['0.3.0-rc.10', '>0.3.0-rc.2 <0.3.0'],
    ['0.3.0-rc.1', '>0.3.0-rc <=0.3.0-rc.1'],
    ['0.3.0-rc.a', '>0.3.0-rc.99'],
    ['0.3.0-01alpha', '>0.3.0-99'],
    ['0.3.0-rc.9007199254740993', '>0.3.0-rc.9007199254740992'],
    ['0.3.0', '0.2.0 || =0.3.0'],
    ['0.3.0', '0.3.0'],
    ['0.3.0-rc.2', '>=0.3.0-rc.2\t<0.3.0-rc.10'],
  ]) assert.equal(satisfiesDshRange(running, range), true, range)
  for (const range of ['', ' ', null, '0.3.0 ||', '0.3.0 || invalid', '0.3.0 || 0.3.0-01', '>= 0.3.0',
    '0.3.0 || 0.3.0-alpha..1', '0.3.0 || 00.3.0', '0.3.0' + ' '.repeat(96), '>=0.3.0 <0.3.0']) {
    assert.equal(satisfiesDshRange('0.3.0', range), false, range)
  }
})

test('release offers only a newer stable plugin for the running DSH', () => {
  const release = { version: '0.4.1', dshVersion: '0.3.0-rc.3', sha256: 'a'.repeat(64) }
  assert.equal(compatibleUpdate(release, '0.3.3', '0.3.0-rc.3').version, '0.4.1')
  assert.equal(compatibleUpdate(release, '0.4.1', '0.3.0-rc.3'), null)
  assert.equal(compatibleUpdate(release, '0.3.3', '0.3.0'), null)
})

test('Git release updates preserve each pinned Relay transport and keep a tarball fallback', () => {
  const release = { version: '0.3.10', dshVersion: '0.3.0-rc.3', sha256: 'a'.repeat(64), commit: 'b'.repeat(40) }
  const prior = 'c'.repeat(40)
  const path = 'packages/dsh-agent-relay'
  const next = '#' + release.commit + '&path:' + path
  const repository = 'AI4S-YB/dsh-agent-relay'
  const expected = 'github:' + repository + next
  for (const prefix of ['github:' + repository, 'https://github.com/' + repository + '.git',
    'git+https://GitHub.COM/' + repository + '.git/', 'git+ssh://git@github.com/' + repository + '.git',
    'git@github.com:' + repository + '.git']) {
    const update = compatibleUpdate(release, '0.3.4', release.dshVersion, prefix + '#path:/' + path + '/&' + prior.toUpperCase())
    assert.equal(update.gitSpec, prefix + next)
    const fallback = /^(?:github:|https?:\/\/)/i.test(prefix)
      ? 'git+ssh://git@github.com/' + repository + '.git' + next : undefined
    assert.equal(update.gitFallbackSpec, fallback)
    assert.equal(update.installSpec, expected)
  }
  for (const source of [
    'https://user@github.com/' + repository + '#' + prior + '&path:' + path,
    'git+ssh://other@github.com/' + repository + '#' + prior + '&path:' + path,
    'git+file://github.com/' + repository + '#' + prior + '&path:' + path,
    'http://github.com/' + repository + '#' + prior + '&path:' + path,
    'github:somewhere/else#' + prior + '&path:' + path,
    'https://github.com.example.test/' + repository + '#' + prior + '&path:' + path,
    'github:' + repository + '#main&path:' + path,
    'github:' + repository + '#1234&path:' + path,
    'github:' + repository + '#' + prior,
    'github:' + repository + '#' + prior + '&path:.',
    'github:' + repository + '#' + prior + '&path:' + path + '&path:' + path,
    'github:' + repository + '#' + prior + '&path:' + path + '&main',
    '/fixtures/local-dsh-agent-relay-0.3.4.tgz',
    '/fixtures/plugin', undefined,
  ]) {
    const update = compatibleUpdate(release, '0.3.4', release.dshVersion, source)
    assert.equal(update.gitSpec, undefined, source)
    assert.equal(update.installSpec, expected)
    assert.match(update.downloadUrl, /\/local-dsh-agent-relay-0\.3\.10\.tgz$/)
  }
})

async function seed(origin, username) {
  const login = await fetch(origin + '/auth/local/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username }) })
  const response = await fetch(origin + '/api/v1/me/tokens', { method: 'POST',
    headers: { Cookie: login.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'test relay' }) })
  assert.equal(response.status, 201)
  return { user: (await login.json()).user, token: (await response.json()).plaintext }
}

test('real Relay REST integration covers confirmations, file verification, full/delta sync, prompt target and origin safety',
  t => withScratch('relay-integration-', async dir => {
    const config = readConfig({ SQLITE_PATH: ':memory:', LOCAL_USERS: 'a:Test A,b:Test B', STORAGE_ROOT: join(dir, 'storage') })
    const application = createApp(config)
    const relay = serve({ fetch: application.app.fetch, hostname: '127.0.0.1', port: 0 })
    const received = []
    const candidate = createServer((request, response) => {
      received.push({ path: request.url, bearer: request.headers.authorization !== undefined })
      response.setHeader('Content-Type', 'application/json')
      response.end('{"ok":true}')
    })
    candidate.listen(0, '127.0.0.1')
    try {
      for (const server of [relay, candidate]) if (!server.listening) await once(server, 'listening')
      const origin = 'http://127.0.0.1:' + relay.address().port
      const userA = await seed(origin, 'a')
      const userB = await seed(origin, 'b')
      const taskResponse = await fetch(origin + '/api/v2/tasks', { method: 'POST', headers: { Authorization: 'Bearer ' + userA.token,
        'Content-Type': 'application/json', 'Idempotency-Key': 'integration-task' }, body: JSON.stringify({ title: 'Integration task' }) })
      assert.equal(taskResponse.status, 201)
      const taskId = (await taskResponse.json()).task.id
      const agents = new Map(['source', 'target'].map(id => [id, { id, session: { id } }]))
      const prompts = []
       const workspace = join(dir, 'workspace')
       await mkdir(workspace)
       const installAnchor = join(dir, 'dsh-package.json')
       await writeFile(installAnchor, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.3' }))
      let accepted = true
       let reads = 0
       let rebindOnRead = false
      let token
      let corrupt = false
      let expire = false
       let remote = false
       let legacy = false
      const releaseQueries = []
      let rangeError = 'invalid'
      let releaseCommit
      let pluginManager
      const creds = { resolve: async () => token && { value: token }, describe: async () => ({ configured: !!token, writable: true }),
        set: async (_ref, value) => { token = value } }
      let raw = { serverUrl: origin, filesRoot: join(dir, 'inbox'), pollIntervalSeconds: 5 }
      const editor = { edit: async (_entry, change) => { raw = change(raw) } }
       const runtime = createRuntime({ agents, fiber: { entry: {} }, get: name => ({ credentials: creds, configEditor: editor,
         profileContext: { installAnchor }, pluginManager,
         workingDirectory: { get: () => workspace, host: () => remote ? { id: 'remote' } : undefined } })[name], sessionController: {
        resolveAgent: async id => ({ agent: agents.get(id) }), prompt: async value => { prompts.push(value); return { accepted } },
        events: async () => ({ records: [] }),
      } }, raw, 'AGENT_RELAY_TOKEN', (path, options) => {
         if (path.endsWith('/read')) {
           assert.equal(options.headers.Authorization, 'Bearer ' + userA.token)
           reads++
           if (rebindOnRead) {
             rebindOnRead = false
             token = userB.token
             return Promise.reject(new TypeError('simulated connection reset'))
           }
         }
        if (legacy && (path.includes('/sync/session-summary?') || path.includes('/plugin-release?'))) {
          return Response.json({ error: { code: 'not_found' } }, { status: 404 })
        }
        if (path.includes('/plugin-release?')) {
          const capabilities = new URL(path).searchParams.get('capabilities')
          releaseQueries.push(capabilities)
          if (capabilities === 'git,range' && rangeError) {
            return Response.json({ error: { code: rangeError } }, { status: 400 })
          }
          return Response.json({ release: { version: '0.5.1', dshVersion: '0.3.0-rc.3',
            ...(capabilities === 'git,range' ? { dshRange: supportedDshRange } : {}),
            sha256: 'a'.repeat(64), commit: releaseCommit } })
        }
        if (expire && path.endsWith('/nodes') && options.method === 'POST') {
          return Response.json({ error: { code: 'stage_expired' } }, { status: 410 })
        }
        return corrupt && path.endsWith('/download') ? new Response('YYYY') : fetch(path, options)
      })
      async function call(method, request) {
        const parsed = rpc[method].request.parse(request)
        const agent = request.sessionId ? await runtime.resolveAgent(request.sessionId, signal()) : undefined
        const methods = agent ? runtime.session : runtime.settings
        const result = await methods[method](parsed, signal(), agent)
        return rpc[method].result.parse(runtime.ok(result))
      }
      const before = await call('getConfig', {})
      assert.equal(before.credential.bound, false)
      await assert.rejects(call('saveConfig', { config: before.config, expectedFingerprint: 'a'.repeat(64) }), { code: 'configuration_conflict' })
      assert.equal((await call('saveConfig', { config: before.config, expectedFingerprint: before.fingerprint })).reloadRequired, false)
      await assert.rejects(call('saveCredential', { token: 'wrong-token' }), { code: 'authorization_required' })
      assert.equal(token, undefined)
      assert.equal((await call('saveCredential', { token: userA.token })).user.id, userA.user.id)
      assert.equal((await call('testConnection', {})).identity, 'ok')
      const probe = await call('testConnection', { serverUrl: 'http://127.0.0.1:' + candidate.address().port })
      assert.equal(probe.identity, 'skipped_unsaved_origin')
      assert.deepEqual(received, [{ path: '/healthz', bearer: false }])
      await assert.rejects(call('status', { sessionId: 'unknown' }), { code: 'session_not_accessible' })
       const source = { sessionId: 'source' }
       const target = { sessionId: 'target' }
      const priorRelease = (await call('checkPluginUpdate', source)).update
      assert.deepEqual(releaseQueries.splice(0), ['git,range', 'git'])
      assert.equal(priorRelease.version, '0.5.1')
      rangeError = 'release_unavailable'
      await assert.rejects(call('checkPluginUpdate', source), { code: rangeError })
      assert.deepEqual(releaseQueries.splice(0), ['git,range'])
      rangeError = undefined
      assert.deepEqual((await call('checkPluginUpdate', source)).update, priorRelease)
      assert.deepEqual(releaseQueries.splice(0), ['git,range'])
      assert.equal(priorRelease.installSpec, undefined)
      releaseCommit = 'c'.repeat(40)
      const name = '@local/dsh-agent-relay'
      const prefix = 'git+ssh://git@github.com/AI4S-YB/dsh-agent-relay.git'
      const pin = '&path:packages/dsh-agent-relay'
      const list = [{ name, source: prefix + '#' + 'a'.repeat(40) + pin }]
      for (const result of [list, Promise.resolve(list)]) {
        pluginManager = { listBundles(options) { assert.deepEqual(options, { names: [name] }); return result } }
        assert.equal((await call('checkPluginUpdate', source)).update.gitSpec, prefix + '#' + releaseCommit + pin)
      }
      for (const manager of [undefined, { listBundles: async () => { throw new Error('manager unavailable') } }]) {
        pluginManager = manager
        const { update } = await call('checkPluginUpdate', source)
        assert.equal(update.gitSpec, undefined)
        assert.equal(update.installSpec, 'github:AI4S-YB/dsh-agent-relay#' + releaseCommit + pin)
      }
      assert.equal((await call('getSessionTurns', source)).turns.length, 0)
      assert.equal((await call('listThreads', source)).users.length, 2)
      const filename = '案例.txt'
      const path = join(workspace, filename)
      await writeFile(path, 'test')
      const packet = { schemaVersion: 1, conclusion: 'Original', locked: ['Budget'], excerpts: [
        { speaker: 'human', label: 'Quote', sourceTurnSeq: 7, content: '  Keep whitespace\n' },
      ] }
      const draft = { kind: 'new', taskId, title: 'Thread <1>', memberIds: [userB.user.id], packet, attachmentPaths: [filename] }
      const oldPreview = await call('prepareHandoff', { ...source, draft })
      await writeFile(path, 'edit')
      await assert.rejects(call('commitHandoff', { ...source, confirmationCode: oldPreview.confirmationCode }), { code: 'attachment_changed' })
      assert.equal((await call('listThreads', source)).threads.length, 0)
      await writeFile(path, 'test')
      const preview = await call('prepareHandoff', { ...source, draft })
      assert.equal(preview.preview.recipients[0].id, userB.user.id)
      await assert.rejects(call('commitHandoff', { ...target, confirmationCode: preview.confirmationCode }), { code: 'confirmation_expired' })
      const receive = await call('commitHandoff', { ...source, confirmationCode: preview.confirmationCode })
      const threadId = receive.thread.id
      assert.equal(receive.node.seq, 1)
      await assert.rejects(call('commitHandoff', { ...source, confirmationCode: preview.confirmationCode }), { code: 'confirmation_expired' })
      const linksPath = join(raw.filesRoot, 'links', sessionKey('source') + '.json')
      assert.equal((await stat(linksPath)).mode & 0o777, 0o600)
       assert.equal((await call('pollSync', source)).linked.behindCount, 0)
       const setStatus = (accountId, status) => call('setThreadStatus', { ...source, threadId, accountId, status })
       token = userB.token
       await assert.rejects(setStatus(userA.user.id, 'resolved'), { code: 'authorization_required' })
       await assert.rejects(setStatus(userB.user.id, 'resolved'), { code: 'forbidden' })
       token = userA.token
       assert.equal((await setStatus(userA.user.id, 'resolved')).thread.status, 'resolved')
       assert.equal((await setStatus(userA.user.id, 'open')).thread.status, 'open')
      const fullRequest = { ...source, targetSessionId: target.sessionId, threadId, mode: 'full', deliver: 'draft' }
      corrupt = true
      await assert.rejects(call('syncToSession', fullRequest), { code: 'attachment_checksum_mismatch' })
      assert.equal(await runtime.getLink(target.sessionId), undefined)
      corrupt = false
      const full = await call('syncToSession', fullRequest)
      assert.equal(full.syncedSeq, 0)
      assert.equal(reads, 0)
      assert.equal(await runtime.getLink('target'), undefined)
      await assert.rejects(call('ackSyncDelivery', { ...source, ...full.pendingAck }), { code: 'confirmation_expired' })
      await assert.rejects(call('ackSyncDelivery', { ...target, ...full.pendingAck, toSeq: 2 }), { code: 'confirmation_expired' })
      assert.equal((await call('ackSyncDelivery', { ...target, ...full.pendingAck })).syncedSeq, 1)
       assert.equal(reads, 0)
      assert.equal(full.localDir, join(raw.filesRoot, 'sessions', sessionKey('target'), threadId))
      assert.deepEqual(full.quoteSummary, { label: '议题交接', title: 'Thread <1>', detail: '#1–#1', body: 'Original' })
      assert.equal(full.downloadedFiles[0].sha256, createHash('sha256').update('test').digest('hex'))
      assert.equal(full.downloadedFiles[0].location, 'workspace')
      assert.equal(await readFile(full.downloadedFiles[0].localPath, 'utf8'), 'test')
      const other = await call('syncToSession', { ...source, threadId, mode: 'full', deliver: 'draft' })
      assert.notEqual(other.localDir, full.localDir)
      assert.match(await readFile(join(full.localDir, 'HANDOFF.md'), 'utf8'), /Original/)
      const fullEnvelope = JSON.parse(await readFile(join(full.localDir, 'envelope.json'), 'utf8'))
      assert.equal(full.envelopeText, renderRelayContextEnvelope(fullEnvelope))
      const attachments = await call('getThreadDetail', { ...source, threadId })
      assert.equal(attachments.syncedSeq, 1)
      assert.ok(v2ThreadDetailResponseSchema.safeParse({ thread: attachments.thread, nodes: attachments.nodes, files: attachments.files }).success)
      const append = await fetch(origin + '/api/v2/threads/' + threadId + '/nodes', { method: 'POST',
        headers: { Authorization: 'Bearer ' + userB.token, 'Content-Type': 'application/json', 'Idempotency-Key': 'test-append-unique' },
        body: JSON.stringify({ kind: 'handoff', packet: { ...packet, conclusion: 'Revised' }, mentions: [userA.user.id] }) })
      assert.equal(append.status, 201)
      assert.equal((await call('pollSync', target)).linked.behindCount, 1)
      assert.equal((await call('postNote', { ...source, threadId, bodyText: 'Ack' })).node.kind, 'note')
       const beforeRead = await call('pollSync', target)
       assert.deepEqual([beforeRead.totalUnreadNodes, beforeRead.linked.behindCount, beforeRead.linked.latestNode.seq], [1, 1, 2])
       legacy = true
       const legacySummary = await call('pollSync', target)
       assert.deepEqual([legacySummary.totalUnreadNodes, legacySummary.linked], [1, undefined])
       assert.equal((await call('checkPluginUpdate', target)).update, null)
       legacy = false
        const detailRequest = { ...source, threadId, expectedReaderId: userA.user.id }
        const seen = await call('getThreadDetail', detailRequest)
       const readRequest = { ...source, threadId, lastReadSeq: seen.thread.latestSeq, readerId: seen.readerId }
        token = userB.token
        await assert.rejects(call('getThreadDetail', detailRequest), { code: 'authorization_required' })
        await assert.rejects(call('markThreadRead', readRequest), { code: 'authorization_required' })
       token = userA.token
       rebindOnRead = true
       assert.equal((await call('markThreadRead', readRequest)).lastReadSeq, 3)
       token = userA.token
       const afterRead = await call('pollSync', target)
       assert.deepEqual([afterRead.totalUnreadNodes, afterRead.linked.behindCount], [0, 1])
       const delta = await call('syncToSession', { ...fullRequest, mode: 'delta', deliver: 'prompt' })
      assert.deepEqual([delta.fromSeq, delta.toSeq, delta.syncedSeq], [2, 3, 3])
      assert.equal(prompts.length, 1)
      assert.equal(prompts[0].sessionId, 'target')
      assert.equal(prompts[0].mode, 'queue')
      assert.equal(prompts[0].content[0].text, delta.envelopeText)
      const deltaEnvelope = JSON.parse(await readFile(join(full.localDir, 'envelope.json'), 'utf8'))
      assert.equal(delta.envelopeText, renderRelayContextEnvelope(deltaEnvelope))
      assert.match(delta.envelopeText, /<node seq="2"/)
      assert.doesNotMatch(delta.envelopeText, /<node seq="1"/)
      assert.equal((await call('pollSync', target)).linked.behindCount, 0)
      assert.equal((await runtime.getLink(source.sessionId)).syncedSeq, 1)
      const appendedPreview = await call('prepareHandoff', { ...source, draft: { kind: 'append', threadId, packet } })
      const appended = await call('commitHandoff', { ...source, confirmationCode: appendedPreview.confirmationCode })
      assert.equal(appended.node.seq, 4)
      assert.equal((await runtime.getLink('source')).syncedSeq, 1)
      assert.equal(JSON.parse(await readFile(join(other.localDir, 'envelope.json'))).mode, 'full')
      accepted = false
      await assert.rejects(call('syncToSession', { ...fullRequest, deliver: 'prompt' }), { code: 'prompt_rejected' })
       assert.equal(reads, 2)
      assert.equal((await runtime.getLink('target')).syncedSeq, 3)
      const v1 = (await call('getThreadFiles', { ...source, threadId })).items[0]
      await writeFile(path, 'revised')
      const replace = { kind: 'append', threadId, packet: { ...packet, refs: [{ path: '/outside' }] },
        attachments: [{ path, replacesFileId: v1.fileId, note: 'changed' }] }
      await assert.rejects(call('prepareHandoff', { ...target, draft: { ...replace, expectedMemberIds: [userA.user.id] } }),
        { code: 'audience_changed' })
      const expired = await call('prepareHandoff', { ...target, draft: replace })
      expire = true
      await assert.rejects(call('commitHandoff', { ...target, confirmationCode: expired.confirmationCode }), { code: 'stage_expired' })
      expire = false
      const preview2 = await call('prepareHandoff', { ...target, draft: replace })
      assert.notEqual(expired.idempotencyKey, preview2.idempotencyKey)
      assert.equal(preview2.preview.totalAttachmentBytes, 7)
      assert.equal(preview2.preview.attachments[0].replacesLabel, filename + ' v1')
      const v2 = await call('commitHandoff', { ...target, confirmationCode: preview2.confirmationCode })
      const stale = await call('prepareHandoff', { ...target, draft: replace })
      assert.equal(stale.preview.attachments[0].staleTip.versionNo, 2)
      const conflict = await call('commitHandoff', { ...target, confirmationCode: stale.confirmationCode })
      assert.equal(conflict.outcome, 'conflict')
      assert.equal(conflict.conflict.currentTip.fileId, v2.node.files[0].id)
      assert.equal(conflict.conflict.attachmentIndex, 0)
      const latest = await call('syncToSession', fullRequest)
      assert.deepEqual(latest.downloadedFiles.map(file => file.fileId), [v2.node.files[0].id])
      assert.equal(latest.downloadedFiles[0].localPath, full.downloadedFiles[0].localPath)
      assert.match(latest.envelopeText, /version="2".*note="changed"/)
      assert.match(latest.envelopeText, /path-ref path="\/outside"/)
      await call('ackSyncDelivery', { ...target, ...latest.pendingAck })
      const empty = await call('syncToSession', { ...fullRequest, mode: 'delta' })
      assert.match(empty.quoteSummary.detail, /无新增交接/)
      assert.ok(empty.fromSeq <= empty.toSeq)
      const history = await call('getThreadFiles', { ...target, threadId, artifactId: v1.artifactId, view: 'all', limit: 1 })
      assert.ok(history.nextCursor)
      const historical = await call('saveThreadFiles', { ...target, threadId, fileIds: [v1.fileId], workspace: false })
      assert.equal(historical.savedFiles[0].location, 'cache')
      assert.equal(await readFile(historical.savedFiles[0].localPath, 'utf8'), 'test')
      assert.equal(await readFile(full.downloadedFiles[0].localPath, 'utf8'), 'revised')
      const upload = await fetch(origin + '/api/v2/threads/' + threadId + '/files', { method: 'POST',
        headers: { Authorization: 'Bearer ' + userB.token, 'Content-Type': 'application/octet-stream',
          'X-Filename': 'private.txt', 'Idempotency-Key': 'human-only-file' }, body: 'human only' })
      const { file } = await upload.json()
      for (const fileId of [file.id, 'absent']) {
        await assert.rejects(call('prepareFileDownload', { ...source, threadId, fileId }), { code: 'invalid_attachment' })
      }
      const note = await fetch(origin + '/api/v2/threads/' + threadId + '/nodes', { method: 'POST',
        headers: { Authorization: 'Bearer ' + userB.token, 'Content-Type': 'application/json', 'Idempotency-Key': 'human-only-note' },
        body: JSON.stringify({ kind: 'note', bodyText: 'private', attachments: [{ fileId: file.id, note: 'private note',
          replacesFileId: v2.node.files[0].id }] }) })
      assert.equal(note.status, 201)
      remote = true
      assert.equal((await call('listWorkspaceDir', source)).available, false)
      const onlyNote = await call('syncToSession', { ...fullRequest, mode: 'delta' })
      assert.match(onlyNote.quoteSummary.detail, /无新增交接/)
      assert.equal(onlyNote.downloadedFiles[0].location, 'cache')
      assert.deepEqual(onlyNote.downloadedFiles.map(row => row.fileId), [v2.node.files[0].id])
      assert.doesNotMatch(await readFile(join(onlyNote.localDir, 'envelope.json'), 'utf8'), /private\.txt|private note/)
      const tools = new Map()
      const toolHooks = new Map()
      registerBusinessTools({ agents, on: (name, hook) => toolHooks.set(name, hook), effect: register => register(),
        commands: { register() {} }, tools: { guard() {}, register: tool => tools.set(tool.name, tool) } }, runtime, tool => tool)
      const pull = () => tools.get('relay_pull_thread').execute({ mode: 'delta' }, { agent: agents.get('source'), signal: signal() })
      const firstPull = await pull()
      assert.match(firstPull.result.envelopeText, /<node seq="5"/)
      assert.equal((await runtime.getLink('source')).syncedSeq, onlyNote.toSeq)
      const nextPull = await pull()
      assert.doesNotMatch(nextPull.result.envelopeText, /<node seq=/)
      const inlinePreview = await call('prepareHandoff', { ...source, draft: { kind: 'new', taskId, title: 'No attachments', packet } })
       const inline = await call('commitHandoff', { ...source, confirmationCode: inlinePreview.confirmationCode })
       assert.equal(inline.node.seq, 1)
       assert.equal(inline.node.files.length, 0)
       const inlineThread = inline.thread.id
       await call('postNote', { ...source, threadId: inlineThread, bodyText: 'Human reply' })
       assert.equal((await runtime.getLink('source')).syncedSeq, 1)
       const followup = await call('prepareHandoff', { ...source, draft: { kind: 'append', threadId: inlineThread, packet } })
       assert.equal((await call('commitHandoff', { ...source, confirmationCode: followup.confirmationCode })).node.seq, 3)
       assert.equal((await runtime.getLink('source')).syncedSeq, 3)

      await t.test('local file staging enforces session, order, bounds, commit and discard cleanup', async () => {
        remote = false
        const exact = join(workspace, 'exact ')
        await writeFile(exact, 'exact')
        assert.ok((await call('listWorkspaceDir', source)).entries.some(entry => entry.path === exact))
        assert.equal((await call('inspectTrayFiles', { ...source, paths: [exact] })).files[0].sizeBytes, 5)
        await assert.rejects(call('listWorkspaceDir', { ...source, query: 'x'.repeat(201) }))
        const start = sizeBytes => call('stageBrowserFileStart', { ...source, filename: '../local.bin', sizeBytes })
        await assert.rejects(start(100 * 1024 * 1024 + 1))
        const zero = await start(0)
        assert.equal(zero.done, true)
        assert.equal(zero.sha256, createHash('sha256').digest('hex'))
        const discard = stageId => call('discardBrowserFile', { ...source, stageId })
        await discard(zero.stageId)
        await assert.rejects(stat(dirname(zero.path)), { code: 'ENOENT' })
        const partial = await start(10)
        await discard(partial.stageId)
        await assert.rejects(stat(partial.path), { code: 'ENOENT' })
        const binary = Buffer.alloc(downloadChunkSize + 17, 255)
        const stage = await start(binary.length)
        assert.equal(stage.chunkSize, downloadChunkSize)
        assert.equal(dirname(stage.path), join(raw.filesRoot, '.browser-staged', stage.stageId))
        assert.equal((await stat(dirname(stage.path))).mode & 0o777, 0o700)
        assert.equal((await stat(stage.path)).mode & 0o777, 0o600)
        const key = { ...source, stageId: stage.stageId }
        const chunk = (offset, bytes, other = {}) => call('stageBrowserFileChunk', { ...key,
          offset, dataBase64: bytes.toString('base64'), ...other })
        const rejected = { code: 'browser_stage_expired' }
        const first = binary.subarray(0, downloadChunkSize)
        await assert.rejects(chunk(0, first, target), rejected)
        await assert.rejects(call('discardBrowserFile', { ...key, ...target }), rejected)
        await assert.rejects(chunk(1, first), { code: 'invalid_input' })
        await assert.rejects(chunk(0, binary.subarray(0, downloadChunkSize + 1)))
        const send = { kind: 'new', taskId, title: 'Local', packet, attachments: [{ path: stage.path, note: 'binary' }] }
        await assert.rejects(call('prepareHandoff', { ...source, draft: send }), { code: 'invalid_input' })
        assert.equal((await chunk(0, first)).done, false)
        await assert.rejects(chunk(0, first), { code: 'invalid_input' })
        await assert.rejects(chunk(first.length, first), { code: 'invalid_input' })
        const final = await chunk(first.length, binary.subarray(first.length))
        assert.equal(final.done, true)
        assert.equal(final.sha256, createHash('sha256').update(binary).digest('hex'))
        assert.deepEqual(await readFile(final.path), binary)
        await assert.rejects(call('prepareHandoff', { ...target, draft: send }), rejected)
        await assert.rejects(call('inspectTrayFiles', { ...target, paths: [stage.path] }), rejected)
        const plan = await call('prepareHandoff', { ...source, draft: send })
        assert.equal(plan.preview.attachments[0].sha256, final.sha256)
        const sent = await call('commitHandoff', { ...source, confirmationCode: plan.confirmationCode })
        assert.equal(sent.node.files[0].sha256, final.sha256)
        await assert.rejects(stat(dirname(stage.path)), { code: 'ENOENT' })
      })

      await t.test('browser downloads verify binary chunks, empty files, bounds and session ownership', async () => {
        const binary = Buffer.alloc(downloadChunkSize + 19)
        for (let i = 0; i < binary.length; i++) binary[i] = i % 256
        await writeFile(join(workspace, 'binary.bin'), binary)
        await writeFile(join(workspace, 'empty.txt'), '')
        remote = false
        const plan = await call('prepareHandoff', { ...source, draft: { ...draft, attachmentPaths: ['binary.bin', 'empty.txt'] } })
        const sent = await call('commitHandoff', { ...source, confirmationCode: plan.confirmationCode })
        const prepare = filename => call('prepareFileDownload', { ...source, threadId: sent.thread.id,
          fileId: sent.node.files.find(row => row.filename === filename).id })
        const zero = await prepare('empty.txt')
        assert.equal(zero.sizeBytes, 0)
        assert.equal(zero.sha256, createHash('sha256').digest('hex'))
        const info = await prepare('binary.bin')
        assert.equal(info.filename, 'binary.bin')
        assert.equal(info.sizeBytes, binary.length)
        assert.equal(info.chunkSize, 512 * 1024)
        assert.ok(!JSON.stringify(info).includes(token))
        assert.ok(!JSON.stringify(info).includes(raw.filesRoot))
        const first = { ...source, downloadId: info.downloadId, offset: 0, length: info.chunkSize }
        const read = changes => call('readFileDownloadChunk', { ...first, ...changes })
        const rejected = { code: 'confirmation_expired' }
        await assert.rejects(read(target), rejected)
        await assert.rejects(runtime.session.readFileDownloadChunk(first, signal(), agents.get('target')), rejected)
        await assert.rejects(call('cancelFileDownload', { ...target, downloadId: info.downloadId }), rejected)
        for (const changes of [{ offset: -1 }, { length: 0 }, { length: 1.5 }, { length: info.chunkSize + 1 }]) {
          assert.equal(rpc.readFileDownloadChunk.request.safeParse({ ...first, ...changes }).success, false)
        }
        await assert.rejects(read({ offset: binary.length, length: 1 }), { code: 'invalid_input' })
        await assert.rejects(read({ offset: info.chunkSize, length: 20 }), { code: 'invalid_input' })
        const a = await read()
        const b = await read({ offset: info.chunkSize, length: 19 })
        assert.deepEqual([a.offset, a.byteLength, a.done, b.offset, b.byteLength, b.done], [0, info.chunkSize, false, info.chunkSize, 19, true])
        const bytes = Buffer.concat([a, b].map(chunk => Buffer.from(chunk.dataBase64, 'base64')))
        assert.deepEqual(bytes, binary)
        assert.equal(createHash('sha256').update(bytes).digest('hex'), info.sha256)
        await assert.rejects(read(), rejected)
        const { downloadId } = await prepare('binary.bin')
        await call('cancelFileDownload', { ...source, downloadId })
        await assert.rejects(read({ downloadId }), rejected)
        const rotated = await prepare('binary.bin')
        token = userB.token
        await assert.rejects(read({ downloadId: rotated.downloadId }), rejected)
        token = userA.token
        const changed = await prepare('binary.bin')
        const id = sent.node.files.find(row => row.filename === 'binary.bin').id
        const cache = join(raw.filesRoot, 'cache', sent.thread.id, id, 'binary.bin')
        await writeFile(cache, Buffer.alloc(binary.length, 9))
        await assert.rejects(read({ downloadId: changed.downloadId }), { code: 'attachment_changed' })
        await assert.rejects(prepare('binary.bin'), { code: 'attachment_checksum_mismatch' })
      })

      await t.test('agent sends an encoded draft with eight excerpts and a 52.7 KiB attachment after approval', async () => {
        const sessionId = 'multi-excerpt-test'
        const agent = { id: sessionId, session: { id: sessionId } }
        agents.set(sessionId, agent)
        const initial = await call('prepareHandoff', { sessionId, draft: { kind: 'new', taskId,
          title: 'Eight-excerpt test', memberIds: [userB.user.id], packet: { schemaVersion: 1, conclusion: 'Test only' } } })
        const { thread } = await call('commitHandoff', { sessionId, confirmationCode: initial.confirmationCode })
        const attachment = join(workspace, '需求测试.md')
        const content = Buffer.from('# Test requirements\n\n'.padEnd(54007, 'x'))
        await writeFile(attachment, content)
        const excerpts = [671, 26, 368, 10, 137, 336, 11, 1637].map((length, index) => ({
          speaker: index % 2 ? 'agent' : 'human', sourceTurnSeq: index + 1, label: '原话 ' + (index + 1),
          content: ('第' + (index + 1) + '条\n测试 [引用] "原话"\\尾 ').padEnd(length, '例').slice(0, length),
        }))
        const draft = { kind: 'append', threadId: thread.id,
          packet: { schemaVersion: 1, conclusion: '八条摘录一次提交', excerpts },
          attachments: [{ path: attachment }] }
        const name = 'relay_send_handoff'
        const invoke = argumentsDraft => ({
          name, agent, token: {}, signal: signal(), arguments: { draft: argumentsDraft },
        })
        const prepare = exec => toolHooks.get('tools/pre-execute')(exec, async () => ({ kind: 'allow' }))
        const execute = exec => tools.get(name).execute(exec.arguments, exec)
        const detail = () => call('getThreadDetail', { sessionId, threadId: thread.id })
        // Match the Session log transport: decode the arguments once, then leave draft to the tool.
        const loggedArguments = JSON.stringify({ draft: JSON.stringify(draft) })
        const encodedDraft = JSON.parse(loggedArguments).draft
        const invalidAttachments = { ...draft, attachmentPaths: [attachment] }
        for (const invalid of [
          '{', 'null', '[]', JSON.stringify(encodedDraft), invalidAttachments, JSON.stringify(invalidAttachments),
          JSON.stringify({ ...draft, packet: { ...draft.packet, excerpts: [{ ...excerpts[0], speaker: 'invalid' }] } }),
        ]) {
          const exec = invoke(invalid)
          assert.deepEqual(await prepare(exec), { kind: 'deny', reason: '无法准备交接（invalid_input）。' })
          await assert.rejects(execute(exec), { code: 'confirmation_expired' })
        }
        assert.equal((await detail()).thread.latestSeq, 1)
        const objectCall = invoke(draft)
        assert.equal((await prepare(objectCall)).kind, 'ask')
        toolHooks.get('tools/result')(objectCall)

        const exec = invoke(encodedDraft)
        const approval = await prepare(exec)
        assert.equal(approval.kind, 'ask')
        assert.match(approval.reason, /摘录：8 条/)
        assert.match(approval.reason, /54007 B/)
        assert.equal((await detail()).thread.latestSeq, 1)
        const { result } = await execute(exec)
        assert.deepEqual([result.threadId, result.seq, result.attachments], [thread.id, 2, 1])
        const { nodes } = await detail()
        assert.deepEqual(nodes[1].packet.excerpts, excerpts)
        assert.equal(nodes[1].files[0].filename, '需求测试.md')
        const response = await fetch(origin + '/api/v2/files/' + nodes[1].files[0].id + '/download',
          { headers: { Authorization: 'Bearer ' + userB.token }, signal: signal() })
        assert.equal(response.status, 200)
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), content)
      })
    } finally {
      await Promise.all([close(relay), close(candidate)])
      application.close()
    }
  }))


test('v2 host enforces viewer capabilities, open auto-join, and task-admin status', t => withScratch('relay-v2-host-', async dir => {
  const config = readConfig({ SQLITE_PATH: ':memory:', LOCAL_USERS: 'a:Test A,b:Test B,c:Test C', STORAGE_ROOT: join(dir, 'storage') })
  const application = createApp(config)
  const relay = serve({ fetch: application.app.fetch, hostname: 'localhost', port: 0 })
  try {
    if (!relay.listening) await once(relay, 'listening')
    const origin = 'http://localhost:' + relay.address().port
    const userA = await seed(origin, 'a')
    const userB = await seed(origin, 'b')
    const userC = await seed(origin, 'c')
    const request = (path, token, body, method = 'POST', key) => fetch(origin + path, { method,
      headers: { Authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(key ? { 'Idempotency-Key': key } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const task = (await (await request('/api/v2/tasks', userA.token, { title: 'Viewer task' }, 'POST', 'host-task')).json()).task
    await request(`/api/v2/tasks/${task.id}/members`, userA.token, { userId: userB.user.id, role: 'member' }, 'POST', 'host-task-b')
    const create = async (title, discussionMode, key) => (await (await request('/api/v2/threads', userA.token,
      { taskId: task.id, title, discussionMode, initialNode: { kind: 'handoff', packet: { schemaVersion: 1, conclusion: 'seed' } } }, 'POST', key)).json()).thread
    const privateThread = await create('Private viewer', 'private', 'host-private')
    const openThread = await create('Open viewer', 'open', 'host-open')
    const makeRuntime = (token, sessionId) => {
      const agent = { id: sessionId, session: { id: sessionId } }
      const agents = new Map([[sessionId, agent]])
      const creds = { resolve: async () => ({ value: token }), describe: async () => ({ configured: true, writable: true }), set: async () => {} }
      const ctx = { agents, fiber: { entry: {} }, get: name => name === 'credentials' ? creds : undefined,
        sessionController: { resolveAgent: async id => ({ agent: agents.get(id) }), prompt: async () => ({ accepted: true }) } }
      return { runtime: createRuntime(ctx, { serverUrl: origin, filesRoot: join(dir, sessionId), pollIntervalSeconds: 5 }, 'AGENT_RELAY_TOKEN'), agent }
    }
    const viewer = makeRuntime(userB.token, 'viewer')
    const listed = await viewer.runtime.session.listThreads({ sessionId: 'viewer' }, AbortSignal.timeout(5_000))
    assert.ok(listed.threads.some(thread => thread.id === privateThread.id))
    const privateDetail = await viewer.runtime.session.getThreadDetail({ sessionId: 'viewer', threadId: privateThread.id }, AbortSignal.timeout(5_000))
    assert.equal(privateDetail.thread.capabilities.canView, true)
    assert.equal(privateDetail.thread.capabilities.canReply, false)
    assert.equal((await viewer.runtime.session.markThreadRead({ threadId: privateThread.id, lastReadSeq: privateDetail.thread.latestSeq,
      readerId: userB.user.id }, AbortSignal.timeout(5_000))).lastReadSeq, privateDetail.thread.latestSeq)
    await assert.rejects(viewer.runtime.prepare(viewer.agent, { kind: 'append', threadId: privateThread.id,
      packet: { schemaVersion: 1, conclusion: 'blocked' } }, AbortSignal.timeout(5_000)), { code: 'read_only_thread' })
    await assert.rejects(viewer.runtime.session.postNote({ threadId: privateThread.id, bodyText: 'blocked' }, AbortSignal.timeout(5_000)), { code: 'forbidden' })
    await assert.rejects(viewer.runtime.session.setThreadStatus({ threadId: privateThread.id, accountId: userB.user.id, status: 'resolved' }, AbortSignal.timeout(5_000)), { code: 'forbidden' })
    const openPlan = await viewer.runtime.prepare(viewer.agent, { kind: 'append', threadId: openThread.id,
      packet: { schemaVersion: 1, conclusion: 'open reply' } }, AbortSignal.timeout(5_000))
    assert.equal(openPlan.preview.willAutoJoin, true)
    const openResult = await viewer.runtime.commit(openPlan, AbortSignal.timeout(5_000))
    assert.equal(openResult.autoJoined, true)
    const openAfter = await viewer.runtime.session.getThreadDetail({ sessionId: 'viewer', threadId: openThread.id }, AbortSignal.timeout(5_000))
    assert.ok(openAfter.thread.members.some(member => member.userId === userB.user.id))
    const note = await viewer.runtime.session.postNote({ threadId: openThread.id, bodyText: 'follow-up',
      expectedRecipientIds: [...new Set([...openAfter.thread.members.map(member => member.userId), ...(openAfter.thread.viewers ?? []).map(user => user.id)])].sort(),
      expectedMembershipRevision: openAfter.thread.membershipRevision, expectedMountRevision: openAfter.thread.mountRevision }, AbortSignal.timeout(5_000))
    assert.equal(note.autoJoined, false)
    await request(`/api/v2/tasks/${task.id}/members`, userA.token, { userId: userC.user.id, role: 'admin' }, 'POST', 'host-task-c')
    const admin = makeRuntime(userC.token, 'admin')
    const managed = await create('Managed status', 'private', 'host-managed')
    const changed = await admin.runtime.session.setThreadStatus({ threadId: managed.id, accountId: userC.user.id, status: 'resolved' }, AbortSignal.timeout(5_000))
    assert.equal(changed.thread.status, 'resolved')
    await assert.rejects(admin.runtime.session.setThreadMode({ threadId: managed.id, accountId: userC.user.id, discussionMode: 'open' }, AbortSignal.timeout(5_000)), { code: 'forbidden' })
    const owner = makeRuntime(userA.token, 'owner')
    const ask = await request('/api/v2/threads/' + openThread.id + '/nodes', userA.token, {
      kind: 'handoff', packet: { schemaVersion: 1, conclusion: 'Review', ask: [{ text: 'First' }, { text: 'Second' }] },
      requestTargets: [0,1].map(askIndex => ({ askIndex, userIds: [userB.user.id] })),
    }, 'POST', 'host-inbox')
    assert.equal(ask.status, 201)
    const waiting = () => viewer.runtime.session.getInbox({ tab: 'waiting' }, signal())
    const inbox = await waiting()
    assert.equal(inbox.waitingCount, 2)
    const [one,two] = inbox.items
    await viewer.runtime.session.postNote({ threadId: one.threadId, bodyText: 'done', replyToSeq: one.nodeSeq,
      resolveTargetIds: [one.targets[0].id] }, signal())
    assert.equal((await waiting()).waitingCount, 1)
    assert.equal((await owner.runtime.session.withdraw(two, signal())).withdrawnCount, 1)
    assert.equal((await waiting()).waitingCount, 0)
    const sent = await owner.runtime.session.getInbox({ tab: 'sent' }, signal())
    assert.deepEqual(sent.items.map(i => i.targets[0].status).sort(), ['responded','withdrawn'])
    const opened = await owner.runtime.session.setThreadMode({ threadId: managed.id, accountId: userA.user.id, discussionMode: 'open' }, AbortSignal.timeout(5_000))
    assert.equal(opened.thread.discussionMode, 'open')
    await owner.runtime.session.setThreadStatus({ threadId: managed.id, accountId: userA.user.id, status: 'archived' }, AbortSignal.timeout(5_000))
    await assert.rejects(owner.runtime.session.setThreadMode({ threadId: managed.id, accountId: userA.user.id, discussionMode: 'private' }, AbortSignal.timeout(5_000)), { code: 'thread_archived' })
  } finally {
    await close(relay)
    application.close()
  }
}))

test('v1-only servers map JSON and HTML v2 identity 404s to upgrade-required', async () => {
  await withScratch('relay-upgrade-', async dir => {
    for (const failure of [Response.json({ error: { code: 'not_found' } }, { status: 404 }), new Response('<html>404</html>', { status: 404 })]) {
      let credential = 'x'
      const creds = { resolve: async () => ({ value: credential }), describe: async () => ({ configured: true, writable: true }), set: async (_ref, value) => { credential = value } }
      const ctx = { agents: new Map(), fiber: { entry: {} }, get: name => name === 'credentials' ? creds : undefined }
      const runtime = createRuntime(ctx, { serverUrl: 'http://relay.test', filesRoot: dir, pollIntervalSeconds: 5 }, 'AGENT_RELAY_TOKEN', path =>
        path.endsWith('/healthz') ? Response.json({ ok: true }) : failure.clone())
      const probe = await runtime.settings.testConnection({}, AbortSignal.timeout(5_000))
      assert.deepEqual(probe, { health: 'ok', identity: 'server_upgrade_required' })
      await assert.rejects(runtime.settings.saveCredential({ token: 'x' }, AbortSignal.timeout(5_000)), { code: 'server_upgrade_required' })
      const status = await runtime.session.status({ sessionId: 'upgrade-session' }, AbortSignal.timeout(5_000))
      assert.deepEqual({ protocol: status.protocol, configured: status.configured, incompatibleServer: status.incompatibleServer },
        { protocol: 2, configured: true, incompatibleServer: true })
    }
  })
})
