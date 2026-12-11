import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import {
  apiTokenSchema, authModeSchema, errorResponseSchema, fileResponseSchema, membersResponseSchema, nodeResponseSchema,
  nodesResponseSchema, syncSummarySchema, threadDetailResponseSchema, threadResponseSchema, threadsResponseSchema,
  tokenResponseSchema, tokensResponseSchema, userResponseSchema, usersResponseSchema,
} from '@local/agent-relay-shared'
import type { HandoffPacketV1 } from '@local/agent-relay-shared'
import { createApp } from '../src/app.js'
import { readConfig } from '../src/config.js'

const api = '/api/v1'
const at = '2000-01-01T00:00:00.000Z'
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const dev = (username = 'leader_a') => ({ 'X-Dev-User': username })
const packet: HandoffPacketV1 = {
  schemaVersion: 1, conclusion: 'Initial decision', locked: ['Stay under 100'],
  openAssumptions: ['Supplier A has stock'], ruledOut: [{ option: 'Supplier B', rejectedBecause: 'Delivery too slow' }],
}
const revised: HandoffPacketV1 = {
  schemaVersion: 1, conclusion: 'Supplier B can deliver', locked: ['Use verified delivery dates'],
  openAssumptions: ['Confirm cost'], supersedes: [{ targetSeq: 1, whatChanged: 'New delivery commitment' }],
}

async function fixture(t: TestContext, env: NodeJS.ProcessEnv = {}, web = false) {
  const parent = fileURLToPath(new URL('../../../.local/', import.meta.url))
  await mkdir(parent, { recursive: true })
  const dir = await mkdtemp(join(parent, 'test-'))
  let close: (() => void) | undefined
  t.after(async () => {
    close?.()
    await rm(dir, { recursive: true, force: true })
  })
  const storageRoot = join(dir, 'files')
  const webDistDir = join(dir, 'web')
  if (web) {
    await mkdir(webDistDir)
    await writeFile(join(webDistDir, 'index.html'), '<main>Relay SPA</main>')
    await writeFile(join(webDistDir, 'main.js'), 'console.log("relay");')
  }
  const config = readConfig({
    DEV_AUTH_BYPASS: 'true', SQLITE_PATH: join(dir, 'relay.sqlite'), STORAGE_ROOT: storageRoot,
    WEB_DIST_DIR: web ? webDistDir : undefined, ...env,
  })
  const errors: Error[] = []
  const result = createApp(config, { reportError: error => errors.push(error) })
  close = result.close
  const request = (path: string, init?: RequestInit) => result.app.request(`http://relay.test${path}`, init)
  async function json(path: string, body: unknown, options: { key?: string; headers?: HeadersInit; method?: string } = {}) {
    const headers = new Headers(options.headers)
    headers.set('Content-Type', 'application/json')
    if (options.key !== undefined) headers.set('Idempotency-Key', options.key)
    return request(path, { method: options.method ?? 'POST', headers, body: JSON.stringify(body) })
  }
  function upload(path: string, body: BodyInit, key: string, headers: Record<string, string> = {}) {
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST', duplex: 'half', body,
      headers: { ...dev(), 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent('预算.csv'),
        'X-Mime-Type': 'text/csv', 'Idempotency-Key': key, ...headers },
    }
    return request(path, init)
  }
  async function create(key: string, input: object = { title: 'Relay' }) {
    const response = await json(`${api}/threads`, input, { key, headers: dev() })
    assert.equal(response.status, 201)
    return threadResponseSchema.parse(await response.json()).thread
  }
  return { ...result, request, json, upload, create, config, storageRoot, errors }
}

function session(response: Response): string {
  const cookie = response.headers.get('Set-Cookie')
  assert.ok(cookie?.startsWith('agent_relay_session=ars_'))
  return cookie!.split(';')[0]
}

test('config defaults, empty-database seed and SQLite pragmas', async t => {
  const defaults = readConfig({})
  assert.equal(defaults.port, 8090)
  assert.equal(defaults.host, '127.0.0.1')
  assert.equal(defaults.maxFileBytes, 100 * 1024 * 1024)
  assert.equal(defaults.authMode, 'local')
  assert.equal(defaults.localAllowSelfRegister, true)
  assert.equal(defaults.devAuthBypass, false)
  assert.throws(() => readConfig({ DEV_AUTH_BYPASS: 'true', NODE_ENV: 'production' }), /forbidden in production/)
  assert.throws(() => readConfig({ AUTH_MODE: 'oidc' }), /enabled OIDC adapter/)
  assert.throws(() => readConfig({ PORT: 'bad' }), /PORT must be an integer/)
  assert.throws(() => readConfig({ LOCAL_USERS: 'same:A,same:B' }), /duplicate/)
  const f = await fixture(t)
  assert.throws(() => createApp({ ...f.config, nodeEnv: 'production' }), /forbidden in production/)
  assert.equal(f.db.pragma('journal_mode', { simple: true }), 'wal')
  assert.equal(f.db.pragma('foreign_keys', { simple: true }), 1)
  assert.equal(f.db.pragma('busy_timeout', { simple: true }), 5000)
  const users = usersResponseSchema.parse(await (await f.request(`${api}/users`, { headers: dev() })).json()).users
  assert.deepEqual(users.map(user => user.username), ['leader_a', 'member_b', 'member_c'])
  assert.deepEqual(users.map(user => user.displayName), ['领导A', '成员B', '成员C'])
  const reopened = createApp({ ...f.config, localUsers: [{ username: 'new_seed', displayName: 'Unused' }] })
  try {
    assert.equal(reopened.db.prepare('SELECT COUNT(*) AS count FROM users').pluck().get(), 3)
  } finally {
    reopened.close()
  }
})

test('local passcode, cookie login replay and logout, with dev bypass disabled', async t => {
  const f = await fixture(t, { LOCAL_TEAM_PASSCODE: 'fixture passcode', DEV_AUTH_BYPASS: 'false', COOKIE_SECURE: 'true' })
  assert.deepEqual(authModeSchema.parse(await (await f.request('/auth/mode')).json()), {
    authMode: 'local', allowSelfRegister: true, passcodeRequired: true, devHeaderEnabled: false,
  })
  assert.equal((await f.request(`${api}/me`, { headers: dev() })).status, 401)
  assert.equal((await f.json('/auth/local/login', { username: 'leader_a' })).status, 401)
  assert.equal((await f.json('/auth/local/login', { username: 'leader_a', passcode: 'wrong' })).status, 401)
  const login = { username: 'new_person', displayName: 'New Person', passcode: 'fixture passcode' }
  const response = await f.json('/auth/local/login', login, { key: 'login' })
  assert.equal(response.status, 200)
  const cookie = session(response)
  assert.match(response.headers.get('Set-Cookie')!, /; Path=\/;.*; HttpOnly; Secure; SameSite=Lax/i)
  const { user } = userResponseSchema.parse(await response.json())
  assert.equal(user.displayName, 'New Person')
  assert.deepEqual(userResponseSchema.parse(await (await f.request(`${api}/me`, { headers: { Cookie: cookie } })).json()), { user })
  const replay = await f.json('/auth/local/login', login, { key: 'login', headers: { Cookie: cookie } })
  assert.equal(session(replay), cookie)
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM web_sessions').pluck().get(), 1)
  assert.notEqual(f.db.prepare('SELECT token_hash FROM web_sessions').pluck().get(), cookie.split('=')[1])
  assert.equal((await f.json('/auth/local/login', { ...login, passcode: 'wrong' }, { key: 'login' })).status, 401)
  assert.equal((await f.json('/auth/local/login', { ...login, displayName: 'Changed' }, { key: 'login' })).status, 409)
  const logoutOptions = { method: 'POST', headers: { Cookie: cookie, 'Idempotency-Key': 'logout' } }
  const logout = await f.request('/auth/logout', logoutOptions)
  assert.equal(logout.status, 200)
  assert.match(logout.headers.get('Set-Cookie')!, /Max-Age=0/i)
  assert.equal((await f.request('/auth/logout', logoutOptions)).status, 200)
  assert.equal((await f.request(`${api}/me`, { headers: { Cookie: cookie } })).status, 401)
  assert.equal((await f.json('/auth/local/login', login, { key: 'login' })).status, 401)
})

test('self-registration can be disabled while seeded accounts still log in', async t => {
  const f = await fixture(t, { LOCAL_ALLOW_SELF_REGISTER: 'false', DEV_AUTH_BYPASS: 'false' })
  assert.equal((await f.json('/auth/local/login', { username: 'nobody' })).status, 401)
  const response = await f.json('/auth/local/login', { username: 'member_b', displayName: 'Ignored' })
  assert.equal(response.status, 200)
  assert.equal(userResponseSchema.parse(await response.json()).user.displayName, '成员B')
})

test('personal tokens are hashed, scoped, replayable without plaintext, and revocable', async t => {
  const f = await fixture(t)
  const path = `${api}/me/tokens`
  const options = { headers: dev('member_b'), key: 'create-token' }
  const body = { name: 'DSH fixture', expiresAt: new Date(Date.now() + 86_400_000).toISOString() }
  const response = await f.json(path, body, options)
  assert.equal(response.status, 201)
  const { token, plaintext } = tokenResponseSchema.parse(await response.json())
  assert.ok(plaintext?.startsWith('art_'))
  assert.equal(f.db.prepare('SELECT token_hash FROM api_tokens').pluck().get(), sha256(plaintext!))
  assert.doesNotMatch(String(f.db.prepare('SELECT response_json FROM idempotency_keys').pluck().get()), /art_/)
  const replay = await f.json(path, { expiresAt: body.expiresAt, name: body.name }, options)
  assert.equal(replay.status, 201)
  assert.deepEqual(tokenResponseSchema.parse(await replay.json()), { token })
  assert.equal((await f.json(path, { ...body, name: 'Changed' }, options)).status, 409)
  assert.equal((await f.json(path, body, { ...options, headers: dev('member_c') })).status, 409)
  const bearer = { Authorization: `Bearer ${plaintext}` }
  const me = userResponseSchema.parse(await (await f.request(`${api}/me`, { headers: bearer })).json())
  assert.equal(me.user.username, 'member_b')
  const list = tokensResponseSchema.parse(await (await f.request(path, { headers: dev('member_b') })).json())
  assert.ok(list.tokens[0].lastUsedAt)
  assert.equal(apiTokenSchema.parse(list.tokens[0]).id, token.id)
  assert.equal((await f.request(`${path}/${token.id}`, { method: 'DELETE', headers: dev('member_c') })).status, 404)
  assert.equal((await f.request(`${path}/${token.id}`, { method: 'DELETE', headers: bearer })).status, 200)
  assert.equal((await f.request(`${api}/me`, { headers: { ...bearer, ...dev() } })).status, 401)
  assert.equal((await f.json(path, { name: 'expired', expiresAt: at }, { headers: dev() })).status, 400)
  const expiring = tokenResponseSchema.parse(await (await f.json(path, { name: 'second' }, { headers: dev() })).json())
  f.db.prepare('UPDATE api_tokens SET expires_at = ? WHERE id = ?').run(at, expiring.token.id)
  assert.equal((await f.request(`${api}/me`, { headers: { Authorization: `Bearer ${expiring.plaintext}` } })).status, 401)
  assert.equal((await f.json(path, { tokenId: expiring.token.id }, { method: 'DELETE', headers: dev() })).status, 200)
})

test('three people relay an initial handoff, attachment, supersession and note', async t => {
  const f = await fixture(t)
  const { users } = usersResponseSchema.parse(await (await f.request(`${api}/users`, { headers: dev() })).json())
  const [leader, memberB, memberC] = users
  const initial = { title: 'Office relay', memberIds: [memberB.id, memberC.id],
    initialNode: { kind: 'handoff', packet, mentions: [memberB.id, memberC.id] } }
  const thread = await f.create('create-lifecycle', initial)
  assert.equal(thread.createdBy, leader.id)
  assert.equal(thread.lastReadSeq, 1)
  assert.deepEqual(thread.members.map(member => member.role), ['owner', 'member', 'member'])
  assert.deepEqual(await f.create('create-lifecycle', initial), thread)
  assert.equal((await f.json(`${api}/threads`, { ...initial, title: 'Other' }, { key: 'create-lifecycle', headers: dev() })).status, 409)
  const path = `${api}/threads/${thread.id}`
  const upload = await f.upload(`${path}/files`, 'a,b\n1,2\n', 'tabular', dev('member_b'))
  assert.equal(upload.status, 201)
  const { file } = fileResponseSchema.parse(await upload.json())
  assert.equal(file.nodeId, null)
  assert.equal(file.sha256, sha256('a,b\n1,2\n'))
  const append = { kind: 'handoff', packet: revised, fileIds: [file.id], replyToSeq: 1, mentions: [memberC.id] }
  const args = { headers: dev('member_b'), key: 'second-handoff' }
  const response = await f.json(`${path}/nodes`, append, args)
  assert.equal(response.status, 201)
  const { node } = nodeResponseSchema.parse(await response.json())
  assert.equal(node.seq, 2)
  assert.equal(node.files[0].nodeId, node.id)
  assert.equal(node.replyToSeq, 1)
  assert.deepEqual(nodeResponseSchema.parse(await (await f.json(`${path}/nodes`, append, args)).json()), { node })
  assert.equal((await f.json(`${path}/nodes`, { ...append, mentions: [] }, args)).status, 409)
  const member = dev('member_c')
  const threads = threadsResponseSchema.parse(await (await f.request(`${api}/threads?status=open`, { headers: member })).json()).threads
  const live = threads[0].liveState
  assert.equal(threads[0].unreadCount, 2)
  assert.equal(threads[0].hasUnreadMention, true)
  assert.equal(threads[0].latestNodeSummary?.authorDisplayName, memberB.displayName)
  assert.equal(live.latestHandoffSeq, 2)
  assert.equal(live.latestConclusion, revised.conclusion)
  assert.equal(live.activeLocked[0].supersededBySeq, 2)
  assert.equal(live.ruledOut[0].supersededBySeq, 2)
  assert.deepEqual(live.activeOpenAssumptions, [{ text: 'Confirm cost', sourceSeq: 2 }])
  assert.equal(live.latestFiles[0].fileId, file.id)
  const delta = nodesResponseSchema.parse(await (await f.request(`${path}/nodes?sinceSeq=1&kind=handoff`, { headers: member })).json())
  assert.deepEqual(delta.nodes, [node])
  const summary = syncSummarySchema.parse(await (await f.request(`${api}/sync/summary?threadIds=${thread.id}`, { headers: member })).json())
  assert.equal(summary.totalUnreadThreads, 1)
  assert.equal(summary.totalUnreadNodes, 2)
  assert.equal(summary.threads[0].title, initial.title)
  assert.equal(summary.threads[0].status, 'open')
  assert.equal(summary.threads[0].latestNode?.authorDisplayName, memberB.displayName)
  assert.equal(summary.threads[0].latestNode?.preview, revised.conclusion)
  assert.equal(summary.threads[0].lastReadSeq, 0)
  const download = await f.request(`${api}/files/${file.id}/download`, { headers: member })
  assert.equal(download.status, 200)
  assert.equal(await download.text(), 'a,b\n1,2\n')
  assert.equal(download.headers.get('Cache-Control'), 'private, no-store')
  assert.equal(download.headers.get('X-Content-Type-Options'), 'nosniff')
  assert.equal(download.headers.get('Content-Type'), 'text/csv')
  assert.match(download.headers.get('Content-Disposition')!, /filename\*=UTF-8''%E9%A2%84%E7%AE%97\.csv/)
  const head = await f.request(`${api}/files/${file.id}/download`, { method: 'HEAD', headers: member })
  assert.equal(head.headers.get('Content-Length'), String(file.sizeBytes))
  assert.equal(await head.text(), '')

  const noteUpload = await f.upload(`${path}/files`, 'Note file', 'note-file', member)
  assert.equal(noteUpload.status, 201)
  const noteFile = fileResponseSchema.parse(await noteUpload.json()).file
  const note = await f.json(`${path}/nodes`, { kind: 'note', bodyText: 'Acknowledged.\nNext line.', fileIds: [noteFile.id] }, { key: 'note', headers: member })
  assert.equal(note.status, 201)
  const noteNode = nodeResponseSchema.parse(await note.json()).node
  assert.equal(noteNode.seq, 3)
  assert.equal(noteNode.files[0].id, noteFile.id)
  const detail = threadDetailResponseSchema.parse(await (await f.request(path, { headers: member })).json())
  assert.equal(detail.thread.latestSeq, 3)
  assert.equal(detail.thread.lastReadSeq, 3)
  assert.equal(detail.thread.latestNodeSummary?.preview, 'Acknowledged. Next line.')
  assert.deepEqual(detail.thread.liveState, live)
  assert.deepEqual(detail.nodes.map(item => item.seq), [1, 2, 3])
  assert.deepEqual(new Set(detail.files.map(item => item.id)), new Set([file.id, noteFile.id]))
  const updated = await f.json(path, { title: 'Completed relay', status: 'resolved' }, { method: 'PATCH', headers: member })
  assert.equal(threadResponseSchema.parse(await updated.json()).thread.status, 'resolved')
  assert.deepEqual(threadsResponseSchema.parse(await (await f.request(`${api}/threads?status=open`, { headers: member })).json()), { threads: [] })
})

test('handoff ask recipients join explicit mentions and must be thread members', async t => {
  const f = await fixture(t)
  const { users } = usersResponseSchema.parse(await (await f.request(`${api}/users`, { headers: dev() })).json())
  const [leader, memberB, memberC] = users
  const thread = await f.create('ask-thread', { title: 'Directed request', memberIds: [memberB.id] })
  const path = `${api}/threads/${thread.id}/nodes`
  const before = syncSummarySchema.parse(await (await f.request(`${api}/sync/summary`, { headers: dev('member_b') })).json())
  assert.equal(before.threads[0].latestNode, null)
  assert.equal(before.threads[0].hasUnreadMention, false)

  const append = (toUserIds: string[], key: string) => f.json(path, {
    kind: 'handoff', mentions: [leader.id], packet: {
      ...packet, ask: [{ toUserIds, text: 'Review the budget' }, { text: 'All members can comment' }],
    },
  }, { key, headers: dev() })
  assert.equal((await append([memberC.id], 'non-member-ask')).status, 400)
  assert.equal((await append(['unknown-user'], 'unknown-ask')).status, 400)
  const response = await append([memberB.id, memberB.id, leader.id], 'valid-ask')
  assert.equal(response.status, 201)
  const { node } = nodeResponseSchema.parse(await response.json())
  assert.equal(node.seq, 1)
  assert.deepEqual(node.mentions, [leader.id, memberB.id])
  const summary = syncSummarySchema.parse(await (await f.request(`${api}/sync/summary`, { headers: dev('member_b') })).json())
  assert.equal(summary.threads[0].hasUnreadMention, true)
})

test('membership gates all thread and file routes and newly added members can sync', async t => {
  const f = await fixture(t)
  const thread = await f.create('private-create', { title: 'Private', initialNode: { kind: 'note', bodyText: 'First' } })
  const path = `${api}/threads/${thread.id}`
  const { file } = fileResponseSchema.parse(await (await f.upload(`${path}/files`, 'private', 'private-file')).json())
  const headers = dev('member_b')
  const blocked = [
    f.request(path, { headers }), f.request(`${path}/nodes`, { headers }),
    f.request(`${api}/files/${file.id}/download`, { headers }), f.request(`${api}/files/${file.id}/download`, { headers, method: 'HEAD' }),
    f.json(path, { title: 'No' }, { headers, method: 'PATCH' }), f.json(`${path}/members`, {}, { headers }),
    f.json(`${path}/read`, {}, { headers }), f.json(`${path}/nodes`, {}, { headers }),
    f.upload(`${path}/files`, 'x', 'blocked', headers),
  ]
  for (const response of await Promise.all(blocked)) {
    assert.equal(response.status, 404)
    if (response.body) assert.equal(errorResponseSchema.parse(await response.json()).error.code, 'not_found')
  }
  const hidden = syncSummarySchema.parse(await (await f.request(`${api}/sync/summary?threadIds=${thread.id}`, { headers })).json())
  assert.deepEqual(hidden, { totalUnreadThreads: 0, totalUnreadNodes: 0, threads: [] })
  const { user } = userResponseSchema.parse(await (await f.request(`${api}/me`, { headers })).json())
  const args = { headers: dev(), key: 'invite-member' }
  const invite = await f.json(`${path}/members`, { memberIds: [user.id, user.id] }, args)
  assert.equal(invite.status, 200)
  assert.equal(membersResponseSchema.parse(await invite.json()).members.length, 2)
  assert.equal((await f.json(`${path}/members`, { memberIds: [user.id] }, args)).status, 409)
  assert.equal((await f.json(`${path}/members`, { memberIds: [user.id] }, { headers: dev() })).status, 200)
  const allowed = await f.request(`${api}/files/${file.id}/download`, { headers })
  assert.equal(allowed.status, 200)
  assert.equal(await allowed.text(), 'private')
  const read = (lastReadSeq: number, key?: string) => f.json(`${path}/read`, { lastReadSeq }, { headers, key })
  assert.deepEqual(await (await read(300, 'read')).json(), { lastReadSeq: 1 })
  assert.deepEqual(await (await read(0)).json(), { lastReadSeq: 1 })
  assert.equal((await read(0, 'read')).status, 409)
  const summary = syncSummarySchema.parse(await (await f.request(`${api}/sync/summary?threadIds=unknown,${thread.id}`, { headers })).json())
  assert.equal(summary.totalUnreadNodes, 0)
  assert.equal(summary.threads[0].lastReadSeq, 1)
})

test('failed creation and node attachment roll back every database change', async t => {
  const f = await fixture(t)
  const { user } = userResponseSchema.parse(await (await f.request(`${api}/me`, { headers: dev('member_b') })).json())
  const badCreation = { title: 'Invalid initial node', memberIds: [user.id], initialNode: { kind: 'note', bodyText: 'x', replyToSeq: 1 } }
  assert.equal((await f.json(`${api}/threads`, badCreation, { key: 'retry', headers: dev() })).status, 400)
  for (const table of ['threads', 'thread_members', 'thread_nodes', 'idempotency_keys']) {
    assert.equal(f.db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get(), 0)
  }
  assert.equal((await f.json(`${api}/threads`, { title: 'Missing key' }, { headers: dev() })).status, 400)
  const thread = await f.create('retry')
  const foreign = await f.create('other-thread')
  const path = `${api}/threads/${thread.id}`
  const { file } = fileResponseSchema.parse(await (await f.upload(`${path}/files`, 'valid', 'valid-file')).json())
  const other = fileResponseSchema.parse(await (await f.upload(`${api}/threads/${foreign.id}/files`, 'foreign', 'other-file')).json()).file
  const args = { key: 'retry-append', headers: dev() }
  const base = { kind: 'note', bodyText: 'Attach' }
  assert.equal((await f.json(`${path}/nodes`, { ...base, mentions: [user.id] }, args)).status, 400)
  assert.equal((await f.json(`${path}/nodes`, { kind: 'handoff', packet: revised }, args)).status, 400)
  assert.equal((await f.json(`${path}/nodes`, { ...base, fileIds: [file.id, other.id] }, args)).status, 409)
  const detail = threadDetailResponseSchema.parse(await (await f.request(path, { headers: dev() })).json())
  assert.equal(detail.files[0].nodeId, null)
  assert.equal(detail.thread.latestSeq, 0)
  assert.deepEqual(detail.nodes, [])
  assert.equal((await f.json(`${path}/nodes`, { ...base, fileIds: [file.id] }, args)).status, 201)
  assert.equal((await f.json(`${path}/nodes`, { ...base, fileIds: [file.id] }, { ...args, key: 'cannot-reattach' })).status, 409)
  assert.equal((await f.request(`${path}/nodes?sinceSeq=9007199254740992`, { headers: dev() })).status, 400)
  assert.equal((await f.upload(`${path}/files`, 'x', '')).status, 400)
  assert.equal((await f.json(`${path}/nodes`, base, { headers: dev() })).status, 400)
})

test('concurrent appends allocate contiguous sequences and share an idempotent result', async t => {
  const f = await fixture(t)
  const thread = await f.create('concurrency')
  const path = `${api}/threads/${thread.id}/nodes`
  const body = { kind: 'note', bodyText: 'Concurrent note' }
  const keys = ['a', 'b', 'same', 'same', 'c', 'd', 'e']
  const nodes = await Promise.all(keys.map(async key => {
    const response = await f.json(path, body, { headers: dev(), key })
    assert.equal(response.status, 201)
    return nodeResponseSchema.parse(await response.json()).node
  }))
  assert.deepEqual(nodes[2], nodes[3])
  const all = nodesResponseSchema.parse(await (await f.request(path, { headers: dev() })).json()).nodes
  assert.deepEqual(all.map(node => node.seq), [1, 2, 3, 4, 5, 6])
})

test('stream limit, replay and database failure leave no orphan files', async t => {
  const f = await fixture(t, { MAX_FILE_BYTES: '6' })
  const thread = await f.create('upload-test')
  const path = `${api}/threads/${thread.id}/files`
  const chunks = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new Uint8Array([1, 2, 3, 4]))
    controller.enqueue(new Uint8Array([5, 6, 7]))
    controller.close()
  } })
  assert.equal((await f.upload(path, chunks, 'too-big')).status, 413)
  assert.deepEqual(await readdir(f.storageRoot), [])
  assert.equal((await f.upload(path, 'x', 'too-big-header', { 'Content-Length': '7' })).status, 413)
  assert.equal((await f.upload(path, 'x', 'length-mismatch', { 'Content-Length': '2' })).status, 400)
  assert.deepEqual(await readdir(f.storageRoot), [])
  assert.equal((await f.upload(path, 'x', 'bad-name', { 'X-Filename': '%zz' })).status, 400)
  assert.equal((await f.upload(path, 'x', 'bad-mime', { 'X-Mime-Type': 'noslash' })).status, 400)
  f.db.exec(`CREATE TRIGGER fail_upload BEFORE INSERT ON node_files BEGIN SELECT RAISE(ABORT, 'fixture upload failure'); END`)
  assert.equal((await f.upload(path, 'abcdef', 'same-upload')).status, 500)
  assert.match(f.errors[0].message, /fixture upload failure/)
  assert.deepEqual(await readdir(f.storageRoot), [])
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM node_files').pluck().get(), 0)
  f.db.exec('DROP TRIGGER fail_upload')
  const responses = await Promise.all([f.upload(path, 'abcdef', 'same-upload'), f.upload(path, 'abcdef', 'same-upload')])
  for (const response of responses) assert.equal(response.status, 201)
  const { file } = fileResponseSchema.parse(await responses[0].json())
  assert.deepEqual(fileResponseSchema.parse(await responses[1].json()), { file })
  assert.equal((await f.upload(path, 'abcdeg', 'same-upload')).status, 409)
  assert.equal((await f.upload(path, 'abcdef', 'same-upload', { 'X-Filename': 'another.csv' })).status, 409)
  assert.deepEqual(await readdir(f.storageRoot), [file.id])
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM node_files').pluck().get(), 1)
})

test('serves the configured SPA and streams an attachment over real loopback HTTP', async t => {
  const f = await fixture(t, { DEV_AUTH_BYPASS: 'false' }, true)
  const server = serve({ fetch: f.app.fetch, hostname: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
  }))
  const bound = server.address()
  assert.ok(bound && typeof bound !== 'string')
  const url = `http://127.0.0.1:${bound.port}`
  assert.deepEqual(await (await fetch(`${url}/healthz`)).json(), { ok: true })
  assert.match(await (await fetch(`${url}/`)).text(), /Relay SPA/)
  assert.match(await (await fetch(`${url}/thread/local`, { headers: { Accept: 'text/html' } })).text(), /Relay SPA/)
  assert.match(await (await fetch(`${url}/main.js`)).text(), /console\.log/)
  assert.equal((await fetch(`${url}/missing.js`)).status, 404)
  assert.equal((await fetch(`${url}/auth/missing`, { headers: { Accept: 'text/html' } })).status, 404)
  const login = await fetch(`${url}/auth/local/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'leader_a' }) })
  const cookie = session(login)
  await login.json()
  const created = await fetch(`${url}${api}/threads`, { method: 'POST', headers: { Cookie: cookie,
    'Content-Type': 'application/json', 'Idempotency-Key': 'loopback-thread' }, body: JSON.stringify({ title: 'HTTP' }) })
  assert.equal(created.status, 201)
  const { thread } = threadResponseSchema.parse(await created.json())
  const content = new Uint8Array([0, 1, 2, 127, 128, 255])
  const body = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(content.slice(0, 3))
    controller.enqueue(content.slice(3))
    controller.close()
  } })
  const options: RequestInit & { duplex: 'half' } = { method: 'POST', body, duplex: 'half', headers: {
    Cookie: cookie, 'Content-Type': 'application/octet-stream', 'Idempotency-Key': 'loopback-file', 'X-Filename': 'bytes.bin',
  } }
  const upload = await fetch(`${url}${api}/threads/${thread.id}/files`, options)
  assert.equal(upload.status, 201)
  const { file } = fileResponseSchema.parse(await upload.json())
  const download = await fetch(`${url}${api}/files/${file.id}/download`, { headers: { Cookie: cookie } })
  assert.equal(download.headers.get('Content-Length'), '6')
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), content)
  assert.deepEqual(f.errors, [])
})
