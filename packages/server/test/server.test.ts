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
  nodesResponseSchema, pluginGitReleaseSchema, pluginReleaseSchema, sessionSyncSummarySchema, syncSummarySchema,
  threadDetailResponseSchema, threadResponseSchema, threadsResponseSchema,
  threadFilesResponseSchema, versionConflictTipSchema, tokenResponseSchema, tokensResponseSchema, userResponseSchema, usersResponseSchema,
} from '@local/agent-relay-shared'
import type { HandoffPacketV1 } from '@local/agent-relay-shared'
import Database from 'better-sqlite3'
import { z } from 'zod'
import { openDatabase } from '../src/database.js'
import { createApp } from '../src/app.js'
import { readConfig } from '../src/config.js'
import { createPluginReleaseCheck } from '../src/plugin-release.js'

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

const releaseManifest = { version: '0.3.4', dshVersion: '0.3.0-rc.1', sha256: 'a'.repeat(64) }
const releaseCommit = 'c'.repeat(40)
const annotatedTag = 'b'.repeat(40)
const assetLocation = 'https://release-assets.githubusercontent.com/mock'
const githubRepository = 'https://api.github.com/repos/AI4S-YB/dsh-agent-relay'

function releaseFetcher(ref: 'commit' | 'tag' | 'failed' | 'invalid' = 'commit', digest = releaseManifest.sha256,
  manifest: typeof releaseManifest & { dshRange?: string } = releaseManifest) {
  const requests: Array<{ url: string; auth: string | null; signal?: AbortSignal | null }> = []
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    requests.push({ url, auth: new Headers(init?.headers).get('Authorization'), signal: init?.signal })
    switch (url) {
      case githubRepository + '/releases/latest':
        return Response.json({ tag_name: 'v0.3.4', draft: false, prerelease: false, assets: [
          { id: 1, name: 'dsh-agent-relay-update.json', size: 100 },
          { id: 2, name: 'local-dsh-agent-relay-0.3.4.tgz', size: 100, digest: `sha256:${digest}` },
        ] })
      case githubRepository + '/releases/assets/1': return Response.redirect(assetLocation)
      case assetLocation: return Response.json(manifest)
      case githubRepository + '/git/ref/tags/v0.3.4':
        if (ref === 'failed') return new Response(null, { status: 502 })
        if (ref === 'tag') return Response.json({ object: { type: 'tag', sha: annotatedTag } })
        return Response.json({ object: { type: 'commit', sha: ref === 'invalid' ? 'bad' : releaseCommit } })
      case githubRepository + '/git/tags/' + annotatedTag:
        return Response.json({ object: { type: 'commit', sha: releaseCommit } })
      default: throw new Error('Unexpected GitHub request')
    }
  }
  return { fetcher, requests }
}

test('plugin update validates assets, resolves a lightweight tag and caches the result', async () => {
  const { fetcher, requests } = releaseFetcher()
  const check = createPluginReleaseCheck('test-token', fetcher)
  const expected = { ...releaseManifest, commit: releaseCommit }
  assert.deepEqual(await Promise.all([check(), check()]), [expected, expected])
  assert.deepEqual(await check(), expected)
  assert.deepEqual(requests.map(({ auth }) => auth), ['Bearer test-token', 'Bearer test-token', null, 'Bearer test-token'])
  assert.ok(requests.every(({ signal }) => signal && signal === requests[0].signal))
  await assert.rejects(createPluginReleaseCheck(undefined, releaseFetcher('commit', 'b'.repeat(64)).fetcher)(),
    { code: 'release_unavailable' })
})

test('plugin update dereferences an annotated tag and drops malformed commits', async () => {
  const { fetcher, requests } = releaseFetcher('tag')
  assert.deepEqual(await createPluginReleaseCheck('test-token', fetcher)(), { ...releaseManifest, commit: releaseCommit })
  assert.deepEqual(requests.slice(-2).map(({ url, auth }) => [url, auth]), [
    [githubRepository + '/git/ref/tags/v0.3.4', 'Bearer test-token'],
    [githubRepository + '/git/tags/' + annotatedTag, 'Bearer test-token'],
  ])
  const diagnostics: Error[] = []
  assert.deepEqual(await createPluginReleaseCheck(undefined, releaseFetcher('invalid').fetcher, error => diagnostics.push(error))(),
    releaseManifest)
  assert.equal(diagnostics.length, 1)
})

test('release lookup distinguishes an empty repository from inaccessible metadata', async () => {
  const stub = (repoStatus: number) => async (url: string | URL | Request) =>
    new Response(null, { status: String(url).endsWith('/latest') ? 404 : repoStatus })
  const diagnostics: Error[] = []
  assert.equal(await createPluginReleaseCheck('token', stub(200))(), null)
  const check = createPluginReleaseCheck('token', stub(404), error => diagnostics.push(error))
  await assert.rejects(check(), { code: 'release_unavailable' })
  await assert.rejects(check(), { code: 'release_unavailable' })
  assert.deepEqual(diagnostics.map(error => error.message), ['GitHub release repository lookup returned HTTP 404'])
})

async function fixture(t: TestContext, env: NodeJS.ProcessEnv = {}, web = false) {
  const parent = fileURLToPath(new URL('../dist/', import.meta.url))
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
    GC_INTERVAL_MS: '0', DEV_AUTH_BYPASS: 'true', SQLITE_PATH: join(dir, 'relay.sqlite'), STORAGE_ROOT: storageRoot,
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

test('plugin release endpoint negotiates Git metadata and preserves strict legacy clients', async t => {
  const manifest = { ...releaseManifest, dshRange: '>=0.3.0-rc.1 <0.4.0-0' }
  const { fetcher, requests } = releaseFetcher('commit', manifest.sha256, manifest)
  t.mock.method(globalThis, 'fetch', fetcher)
  const f = await fixture(t)
  const route = api + '/plugin-release'
  const legacy = z.strictObject({ release: pluginReleaseSchema.omit({ dshRange: true }).nullable() })
  const git = z.strictObject({ release: pluginGitReleaseSchema.omit({ dshRange: true }).nullable() })
  const request = (query = '') => f.request(route + query, { headers: dev() })
  const plain = await request()
  assert.equal(plain.status, 200)
  assert.deepEqual(legacy.parse(await plain.json()), { release: releaseManifest })
  const extended = await request('?capabilities=git')
  assert.equal(extended.status, 200)
  assert.deepEqual(git.parse(await extended.json()), { release: { ...releaseManifest, commit: releaseCommit } })
  const range = await request('?capabilities=range')
  assert.equal(range.status, 200)
  assert.deepEqual(await range.json(), { release: manifest })
  for (const capabilities of ['git,range', 'range,git']) {
    const both = await request('?capabilities=' + capabilities)
    assert.equal(both.status, 200)
    assert.deepEqual(await both.json(), { release: { ...manifest, commit: releaseCommit } })
  }
  assert.equal((await request('?capabilities=bogus')).status, 400)
  assert.equal((await request('?unexpected=git')).status, 400)
  assert.equal(requests.length, 4)
})

test('plugin release endpoint still serves the tarball when the Git ref lookup fails', async t => {
  const { fetcher, requests } = releaseFetcher('failed')
  t.mock.method(globalThis, 'fetch', fetcher)
  const f = await fixture(t)
  for (const query of ['?capabilities=git', '?capabilities=git,range', '']) {
    const response = await f.request(api + '/plugin-release' + query, { headers: dev() })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { release: releaseManifest })
  }
  assert.equal(requests.length, 4)
  assert.deepEqual(f.errors.map(error => error.message), ['GitHub release request returned HTTP 502'])
})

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
  assert.equal(thread.lastReadSeq, 0)
  assert.equal(thread.unreadCount, 0)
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
  assert.equal(detail.thread.lastReadSeq, 0)
  assert.equal(detail.thread.unreadCount, 2)
  const sessionSummary = async (headers: HeadersInit) => sessionSyncSummarySchema.parse(await (await f.request(
    `${api}/sync/session-summary?threadId=${thread.id}&sinceSeq=1`, { headers })).json())
  const pending = await sessionSummary(member)
  assert.equal(pending.pending.count, 1)
  assert.equal(pending.pending.latestNode?.seq, 2)
  assert.deepEqual((await sessionSummary(dev('member_b'))).pending, { count: 0, latestNode: null })
  assert.equal((await f.json(`${path}/read`, { lastReadSeq: 3 }, { headers: member })).status, 200)
  const afterRead = await sessionSummary(member)
  assert.equal(afterRead.totalUnreadNodes, 0)
  assert.deepEqual(afterRead.pending, pending.pending)
  assert.equal(detail.thread.latestNodeSummary?.preview, 'Acknowledged. Next line.')
  assert.deepEqual(detail.thread.liveState, live)
  assert.deepEqual(detail.nodes.map(item => item.seq), [1, 2, 3])
  assert.deepEqual(new Set(detail.files.map(item => item.id)), new Set([file.id, noteFile.id]))
  const updated = await f.json(path, { title: 'Completed relay', status: 'resolved' }, { method: 'PATCH', headers: dev() })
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
    f.request(path, { headers }), f.request(`${path}/nodes`, { headers }), f.request(`${path}/files`, { headers }),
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
  for (const actor of [dev(), headers]) {
    assert.deepEqual(threadDetailResponseSchema.parse(await (await f.request(path, { headers: actor })).json()).files, [])
    assert.deepEqual(threadFilesResponseSchema.parse(await (await f.request(path + '/files', { headers: actor })).json()).items, [])
    for (const method of ['GET', 'HEAD']) {
      assert.equal((await f.request(`${api}/files/${file.id}/download`, { headers: actor, method })).status, 404)
    }
  }
  const node = { kind: 'handoff', packet, fileIds: [file.id] }
  await failure(await f.json(path + '/nodes', node, { headers, key: 'steal' }), 409, 'file_claim_conflict')
  await failure(await f.json(path + '/nodes', { ...node, expectedMemberIds: [thread.createdBy] },
    { headers: dev(), key: 'stale' }), 409, 'audience_changed')
  assert.equal((await f.json(path + '/nodes', { ...node, expectedMemberIds: [user.id, thread.createdBy, user.id] },
    { headers: dev(), key: 'publish' })).status, 201)
  const allowed = await f.request(`${api}/files/${file.id}/download`, { headers })
  assert.equal(allowed.status, 200)
  assert.equal(await allowed.text(), 'private')
  const read = (lastReadSeq: number, key?: string) => f.json(`${path}/read`, { lastReadSeq }, { headers, key })
  assert.deepEqual(await (await read(300, 'read')).json(), { lastReadSeq: 2 })
  assert.deepEqual(await (await read(0)).json(), { lastReadSeq: 2 })
  assert.equal((await read(0, 'read')).status, 409)
  const summary = syncSummarySchema.parse(await (await f.request(`${api}/sync/summary?threadIds=unknown,${thread.id}`, { headers })).json())
  assert.equal(summary.totalUnreadNodes, 0)
  assert.equal(summary.threads[0].lastReadSeq, 2)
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
  assert.deepEqual(detail.files, [])
  assert.equal(f.db.prepare('SELECT node_id FROM node_files WHERE id = ?').pluck().get(file.id), null)
  assert.equal(detail.thread.latestSeq, 0)
  assert.deepEqual(detail.nodes, [])
  assert.equal((await f.json(`${path}/nodes`, { ...base, fileIds: [file.id] }, args)).status, 201)
  assert.equal((await f.json(`${path}/nodes`, { ...base, fileIds: [file.id] }, { ...args, key: 'cannot-reattach' })).status, 409)
  assert.equal((await f.request(`${path}/nodes?sinceSeq=9007199254740992`, { headers: dev() })).status, 400)
  assert.equal((await f.upload(`${path}/files`, 'x', '')).status, 400)
  assert.equal((await f.json(`${path}/nodes`, base, { headers: dev() })).status, 400)
})

async function failure(response: Response, status: number, code: string) {
  assert.equal(response.status, status)
  const { error } = errorResponseSchema.parse(await response.json())
  assert.equal(error.code, code)
  return error.details
}

async function vaultFixture(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const f = await fixture(t, env)
  const { user } = userResponseSchema.parse(await (await f.request(api + '/me', { headers: dev('member_b') })).json())
  const thread = await f.create('vault', { title: 'Review', memberIds: [user.id] })
  const path = api + '/threads/' + thread.id
  const files = path + '/files'
  const headers = dev()
  const stage = async (key: string, filename = 'report.pdf') =>
    fileResponseSchema.parse(await (await f.upload(files, key, key, { 'X-Filename': filename })).json()).file.id
  const append = (key: string, attachments: object[], extra = {}) =>
    f.json(path + '/nodes', { kind: 'handoff', packet, attachments, ...extra }, { headers, key })
  const list = async (query = '') => threadFilesResponseSchema.parse(await (await f.request(files + query, { headers })).json())
  const detail = async () => threadDetailResponseSchema.parse(await (await f.request(path, { headers })).json())
  return { ...f, path, files, headers, stage, append, list, detail, thread }
}

test('only owners end, archive and reopen, members can still read archived publications', async t => {
  const f = await vaultFixture(t)
  const member = dev('member_b')
  const patch = (status: string, headers = member) => f.json(f.path, { status }, { headers, method: 'PATCH' })
  const fileId = await f.stage('one')
  const publish = () => f.append('publish', [{ fileId }])
  const invite = () => f.json(f.path + '/members', { memberIds: [f.thread.createdBy] }, { headers: member, key: 'invite' })
  assert.equal((await publish()).status, 201)
  await failure(await invite(), 403, 'forbidden')
  await failure(await patch('resolved'), 403, 'forbidden')
  assert.equal((await patch('resolved', dev())).status, 200)
  await failure(await patch('archived'), 403, 'forbidden')
  assert.equal((await patch('archived', dev())).status, 200)
  await failure(await patch('open'), 403, 'forbidden')
  assert.equal((await publish()).status, 201)
  await failure(await invite(), 409, 'thread_archived')
  for (const res of [
    await f.json(f.path + '/members', { memberIds: [f.thread.createdBy] }, { headers: member }),
    await f.upload(f.files, 'x', 'blocked'), await f.append('blocked', [{ fileId }]),
  ]) await failure(res, 409, 'thread_archived')
  for (const path of [f.path, f.path + '/nodes', f.files, api + '/files/' + fileId + '/download']) {
    const res = await f.request(path, { headers: member })
    assert.equal(res.status, 200)
    await res.text()
  }
  assert.equal((await patch('open', dev())).status, 200)
  assert.equal((await f.append('unblocked', [])).status, 201)
})

test('vault uses explicit lineage, handoff projection skips note revisions, and conflicts preserve uploads', async t => {
  const f = await vaultFixture(t)
  const first = await f.stage('one')
  const other = await f.stage('other')
  const refs = [{ path: '/work/does-not-exist', host: 'external', label: 'data', note: 'not copied' }]
  assert.equal((await f.append('initial', [{ fileId: first }, { fileId: other }], { packet: { ...packet, refs } })).status, 201)
  const before = await f.detail()
  assert.deepEqual(before.nodes[0].packet?.refs, refs)
  assert.equal(before.thread.liveState.latestFiles.length, 2)
  assert.equal((await f.list()).items.length, 2)
  const second = await f.stage('two', 'renamed.pdf')
  const human = await f.json(f.path + '/nodes', { kind: 'note', bodyText: 'human only',
    attachments: [{ fileId: second, replacesFileId: first, note: 'proofread' }] }, { key: 'human', headers: dev() })
  assert.equal(human.status, 201)
  const tip = (await f.list()).items[0]
  assert.deepEqual([tip.artifactId, tip.fileId, tip.versionNo, tip.versionCount, tip.note, tip.meta, tip.agentEligible, tip.latestAgentFileId],
    [first, second, 2, 2, 'proofread', null, false, first])
  assert.deepEqual((await f.detail()).thread.liveState, before.thread.liveState)
  const third = await f.stage('three')
  const stale = await failure(await f.append('stale', [{ fileId: third, replacesFileId: first }]), 409, 'version_conflict')
  const currentTip = versionConflictTipSchema.parse((stale as { currentTip: unknown }).currentTip)
  assert.deepEqual(stale, { fileId: third, artifactId: first, expectedFileId: first, currentTip: {
    fileId: second, filename: 'renamed.pdf', versionNo: 2, nodeSeq: 2, nodeKind: 'note', uploadedBy: tip.uploadedBy,
    authorDisplayName: tip.author.displayName, createdAt: tip.createdAt,
  } })
  const replacement = { fileId: third, replacesFileId: currentTip.fileId }
  await failure(await f.append('duplicate', [replacement, replacement]), 400, 'invalid')
  await failure(await f.append('double', [replacement, { fileId: await f.stage('extra'), replacesFileId: second }]), 400, 'invalid')
  assert.equal((await f.append('recover', [replacement], { packet: { ...packet, refs: [] } })).status, 201)
  const after = await f.detail()
  assert.equal(after.thread.latestSeq, 3)
  assert.equal('refs' in after.nodes[2].packet!, false)
  assert.deepEqual(after.thread.liveState.latestFiles.map(item => item.fileId), [other, third])
  assert.deepEqual((await f.list('?artifactId=' + first)).items.map(item => item.fileId), [third, second, first])
})

test('vault pins the snapshot before ranking series, including tied sequences and paged history', async t => {
  const f = await vaultFixture(t)
  const first = await f.stage('one')
  const second = await f.stage('two')
  await f.append('first', [{ fileId: first }])
  await f.append('second', [{ fileId: second, replacesFileId: first }])
  const siblings = [await f.stage('a'), await f.stage('b')].sort().reverse()
  await f.append('siblings', siblings.map(fileId => ({ fileId })))
  const page = await f.list('?limit=1')
  assert.ok(page.nextCursor)
  await f.append('third', [{ fileId: await f.stage('three'), replacesFileId: second }])
  const rest = await f.list('?cursor=' + page.nextCursor)
  assert.equal(rest.snapshotSeq, 3)
  assert.deepEqual([...page.items, ...rest.items].map(item => item.fileId), [...siblings, second])
  assert.equal(rest.items[1].versionCount, 2)
  assert.equal(rest.items[1].latestAgentFileId, second)
  assert.equal(rest.nextCursor, null)
  const history = '?artifactId=' + first + '&snapshotSeq=3'
  const versions = await f.list(history + '&limit=1')
  assert.equal(versions.items[0].versionNo, 2)
  assert.equal((await f.list(history + '&cursor=' + versions.nextCursor)).items[0].versionNo, 1)
  assert.equal((await f.list('?view=all&snapshotSeq=3')).items.length, 4)
  for (const query of ['?cursor=bad', '?limit=201', '?view=all&cursor=' + page.nextCursor]) {
    assert.equal((await f.request(f.files + query, { headers: dev() })).status, 400)
  }
})

test('stage GC retries claims, preserves committed files and leaves scoped replay tombstones', async t => {
  const f = await vaultFixture(t)
  const kept = await f.stage('kept')
  await f.append('publish', [{ fileId: kept }])
  const fileId = await f.stage('expired')
  const retry = await f.stage('claimed')
  f.db.prepare('UPDATE node_files SET expires_at = ? WHERE id = ?').run(at, fileId)
  f.db.prepare('UPDATE node_files SET gc_claimed_at = ? WHERE id = ?').run(at, retry)
  await failure(await f.append('too-late', [{ fileId }]), 410, 'stage_expired')
  await failure(await f.append('claimed-file', [{ fileId: retry }]), 410, 'stage_expired')
  await failure(await f.upload(f.files, 'expired', 'expired', { 'X-Filename': 'report.pdf' }), 410, 'stage_expired')
  assert.deepEqual(await f.cleanupExpiredStages(), { reclaimed: 2, failed: 0 })
  assert.deepEqual(await readdir(f.storageRoot), [kept])
  assert.deepEqual(f.db.prepare('SELECT id FROM node_files').pluck().all(), [kept])
  await failure(await f.append('too-late', [{ fileId }]), 410, 'stage_expired')
  await failure(await f.upload(f.files, 'expired', 'expired', { 'X-Filename': 'report.pdf' }), 410, 'stage_expired')
  assert.equal((await f.upload(f.files, 'different', 'expired')).status, 409)
  assert.deepEqual(await f.cleanupExpiredStages(new Date('2100-01-01')), { reclaimed: 0, failed: 0 })
  assert.deepEqual(await readdir(f.storageRoot), [kept])
})

test('GC failures keep claims and tombstones while other rows are reclaimed', async t => {
  const f = await vaultFixture(t)
  const failed = await f.stage('blocked')
  await f.stage('ok')
  const dir = join(f.storageRoot, failed)
  await rm(dir)
  await mkdir(dir)
  assert.deepEqual(await f.cleanupExpiredStages(new Date('2100-01-01')), { reclaimed: 1, failed: 1 })
  assert.ok(f.db.prepare('SELECT gc_claimed_at FROM node_files WHERE id = ?').pluck().get(failed))
  await failure(await f.append('cannot-claim', [{ fileId: failed }]), 410, 'stage_expired')
  await failure(await f.upload(f.files, 'blocked', 'blocked', { 'X-Filename': 'report.pdf' }), 410, 'stage_expired')
  await rm(dir, { recursive: true })
  assert.deepEqual(await f.cleanupExpiredStages(), { reclaimed: 1, failed: 0 })
})

test('staged byte and count quotas cover concurrent uploads and release on publication', async t => {
  const f = await vaultFixture(t, { MAX_STAGED_FILES_PER_USER: '1', MAX_STAGED_BYTES_PER_USER: '4' })
  await failure(await f.upload(f.files, '12345', 'too-large', { 'Content-Length': '5' }), 413, 'staged_quota_exceeded')
  await failure(await f.upload(f.files, '12345', 'unknown-length'), 413, 'staged_quota_exceeded')
  const results = await Promise.all(['a', 'b'].map(key => f.upload(f.files, 'abc', key)))
  assert.deepEqual(results.map(res => res.status).sort(), [201, 413])
  const { file } = fileResponseSchema.parse(await results.find(res => res.status === 201)!.json())
  assert.deepEqual(await readdir(f.storageRoot), [file.id])
  assert.equal((await f.upload(f.files, 'abc', results[0].status === 201 ? 'a' : 'b')).status, 201)
  await f.append('commit', [{ fileId: file.id }])
  assert.equal((await f.upload(f.files, 'abcd', 'again')).status, 201)
})

test('legacy v0 and v1 databases preserve immutable files and grant old stages a grace period', async t => {
  for (const version of [0, 1]) {
    const f = await vaultFixture(t)
    const fileId = await f.stage('legacy')
    const pending = await f.stage('pending')
    await f.append('publish', [{ fileId }])
    const legacy = new Database(f.config.sqlitePath)
    legacy.exec(`
      DROP TABLE private_drafts;
      DROP TABLE request_targets;
      ALTER TABLE api_tokens DROP COLUMN scope;
      DROP TABLE expired_stages;
      DROP INDEX users_username_nocase;
      DROP TABLE audit_events;
      DROP TABLE thread_read_state;
      DROP TABLE thread_tasks;
      DROP TABLE task_members;
      DROP TABLE tasks;
      DROP TABLE user_contacts;
      ALTER TABLE users DROP COLUMN password_hash;
      ALTER TABLE users DROP COLUMN system_role;
      ALTER TABLE users DROP COLUMN disabled_at;
      ALTER TABLE threads DROP COLUMN discussion_mode;
      ALTER TABLE threads DROP COLUMN membership_revision;
      ALTER TABLE threads DROP COLUMN mount_revision;
      ALTER TABLE idempotency_keys RENAME TO newer_idempotency_keys;
      CREATE TABLE idempotency_keys (
        key TEXT PRIMARY KEY, scope TEXT NOT NULL, actor_id TEXT NOT NULL, request_hash TEXT NOT NULL,
        status TEXT NOT NULL, http_status INTEGER NOT NULL, response_json TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO idempotency_keys SELECT key, scope, actor_id, request_hash, status, http_status,
        response_json, created_at, updated_at FROM newer_idempotency_keys WHERE protocol = 'v1';
      DROP TABLE newer_idempotency_keys;
      ALTER TABLE node_files RENAME TO newer;
      CREATE TABLE node_files (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id), node_id TEXT,
        filename TEXT NOT NULL, storage_key TEXT NOT NULL UNIQUE, mime_type TEXT, sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0), uploaded_by TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL, FOREIGN KEY (thread_id, node_id) REFERENCES thread_nodes(thread_id, id)
      );
      INSERT INTO node_files SELECT id, thread_id, node_id, filename, storage_key, mime_type, sha256,
        size_bytes, uploaded_by, created_at FROM newer;
      DROP TABLE newer;
      PRAGMA user_version = ${version};
    `)
    legacy.close()
    const start = Date.now()
    for (let i = 0; i < 2; i++) {
      const db = openDatabase(f.config.sqlitePath)
      assert.equal(db.pragma('user_version', { simple: true }), 4)
      assert.deepEqual(db.prepare('SELECT artifact_id, version_no, storage_key, expires_at FROM node_files WHERE id = ?').get(fileId),
        { artifact_id: fileId, version_no: 1, storage_key: fileId, expires_at: null })
      const expiry = Date.parse(db.prepare('SELECT expires_at FROM node_files WHERE id = ?').pluck().get(pending) as string)
      assert.ok(expiry >= start + 86400000 - 1 && expiry <= Date.now() + 86400000)
      db.close()
    }
    assert.equal((await f.detail()).thread.liveState.latestFiles[0].fileId, fileId)
    assert.equal(await (await f.request(api + '/files/' + fileId + '/download', { headers: dev() })).text(), 'legacy')
  }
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
  const publish = await fetch(`${url}${api}/threads/${thread.id}/nodes`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'Idempotency-Key': 'publish' },
    body: JSON.stringify({ kind: 'handoff', packet, fileIds: [file.id] }),
  })
  assert.equal(publish.status, 201)
  const download = await fetch(`${url}${api}/files/${file.id}/download`, { headers: { Cookie: cookie } })
  assert.equal(download.headers.get('Content-Length'), '6')
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), content)
  assert.deepEqual(f.errors, [])
})
