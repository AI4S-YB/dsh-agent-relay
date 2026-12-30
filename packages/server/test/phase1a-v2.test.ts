import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  adminUserSchema, adminUsersResponseSchema, authModeSchema, errorResponseSchema, threadDetailResponseSchema,
  threadsResponseSchema, threadResponseSchema, tokenResponseSchema, v2MeResponseSchema, v2TaskDetailResponseSchema,
  v2TaskResponseSchema, v2ThreadDetailResponseSchema, v2ThreadResponseSchema, v2UsersResponseSchema,
} from '@local/agent-relay-shared'
import { createApp } from '../src/app.js'
import { readConfig } from '../src/config.js'

const root = fileURLToPath(new URL('../dist/', import.meta.url))

async function fixture(t: import('node:test').TestContext, env: NodeJS.ProcessEnv = {}) {
  const dir = await mkdtemp(join(root, 'phase1a-'))
  const config = readConfig({ GC_INTERVAL_MS: '0', DEV_AUTH_BYPASS: 'true', SQLITE_PATH: join(dir, 'relay.sqlite'), STORAGE_ROOT: join(dir, 'files'), ...env })
  const result = createApp(config)
  t.after(async () => { result.close(); await rm(dir, { recursive: true, force: true }) })
  const request = (path: string, init: RequestInit = {}) => result.app.request(`http://relay.test${path}`, init)
  const json = (path: string, body: unknown, headers: Record<string, string> = {}, method = 'POST') => request(path, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  })
  return { ...result, request, json, config }
}

function cookie(response: Response): string {
  const value = response.headers.get('Set-Cookie')?.split(';')[0]
  assert.ok(value?.startsWith('agent_relay_session=ars_'))
  return value!
}

function dev(username = 'leader_a'): Record<string, string> { return { 'X-Dev-User': username } }

async function error(response: Response, status: number, code: string) {
  assert.equal(response.status, status)
  assert.equal(errorResponseSchema.parse(await response.json()).error.code, code)
}

test('password bootstrap, strict account response, and fresh login sessions', async t => {
  const f = await fixture(t, {
    DEV_AUTH_BYPASS: 'false', AUTH_MODE: 'password',
    BOOTSTRAP_ADMIN_USERNAME: 'admin', BOOTSTRAP_ADMIN_DISPLAY_NAME: 'Admin',
    BOOTSTRAP_ADMIN_EMAIL: 'admin@example.com', BOOTSTRAP_ADMIN_PASSWORD: 'password123',
  })
  const mode = authModeSchema.parse(await (await f.request('/auth/mode')).json())
  assert.deepEqual(mode, { authMode: 'password', allowSelfRegister: false, passcodeRequired: false, devHeaderEnabled: false })
  const first = await f.json('/auth/password/login', { identifier: ' ADMIN@EXAMPLE.COM ', password: 'password123' })
  assert.equal(first.status, 200)
  const firstCookie = cookie(first)
  const me = v2MeResponseSchema.parse(await (await f.request('/api/v2/me', { headers: { Cookie: firstCookie } })).json())
  assert.equal(me.user.emailVerified, true)
  assert.equal('phone' in me.user, false)
  await error(await f.json('/api/v2/me', { displayName: 'X', email: 'bad@example.com' }, { Cookie: firstCookie }, 'PATCH'), 400, 'invalid_request')
  const second = await f.json('/auth/password/login', { identifier: 'admin', password: 'password123' })
  assert.equal(second.status, 200)
  assert.notEqual(cookie(second), firstCookie)
})

test('admin endpoints expose phone only to cookie system admins', async t => {
  const f = await fixture(t, {
    DEV_AUTH_BYPASS: 'false', AUTH_MODE: 'password',
    BOOTSTRAP_ADMIN_USERNAME: 'admin', BOOTSTRAP_ADMIN_DISPLAY_NAME: 'Admin',
    BOOTSTRAP_ADMIN_EMAIL: 'admin@example.com', BOOTSTRAP_ADMIN_PASSWORD: 'password123',
  })
  const login = await f.json('/auth/password/login', { identifier: 'admin', password: 'password123' })
  const session = cookie(login)
  const created = await f.json('/api/v2/admin/users', {
    username: 'alice', displayName: 'Alice', email: 'alice@example.com', phone: '+12345', password: 'password456',
  }, { Cookie: session, 'Idempotency-Key': 'admin-create' })
  const user = adminUserSchema.parse((await created.json()).user)
  assert.equal(created.status, 201)
  assert.equal(user.phone, '+12345')
  const replay = adminUserSchema.parse((await (await f.json('/api/v2/admin/users', {
    username: 'alice', displayName: 'Alice', email: 'alice@example.com', phone: '+12345', password: 'password456',
  }, { Cookie: session, 'Idempotency-Key': 'admin-create' })).json()).user)
  assert.equal(replay.id, user.id)
  const list = adminUsersResponseSchema.parse(await (await f.request('/api/v2/admin/users', { headers: { Cookie: session } })).json())
  assert.ok(list.users.some(item => item.phone === '+12345'))
  const token = tokenResponseSchema.parse(await (await f.json('/api/v2/me/tokens', { name: 'api' }, { Cookie: session, 'Idempotency-Key': 'token' })).json())
  await error(await f.request('/api/v2/admin/users', { headers: { Authorization: `Bearer ${token.plaintext}` } }), 403, 'forbidden')
  const directory = v2UsersResponseSchema.parse(await (await f.request('/api/v2/users', { headers: { Cookie: session } })).json())
  assert.equal('phone' in directory.users[0], false)
})

test('tasks and v2 threads enforce visibility and return strict v2 shapes', async t => {
  const f = await fixture(t)
  const users = v2UsersResponseSchema.parse(await (await f.request('/api/v2/users', { headers: dev() })).json()).users
  const member = users.find(user => user.username === 'member_b')!
  const root = v2TaskResponseSchema.parse(await (await f.json('/api/v2/tasks', { title: 'Root', description: null }, { ...dev(), 'Idempotency-Key': 'root' })).json()).task
  const child = v2TaskResponseSchema.parse(await (await f.json('/api/v2/tasks', { parentTaskId: root.id, title: 'Child' }, { ...dev(), 'Idempotency-Key': 'child' })).json()).task
  assert.equal(child.parentTaskId, root.id)
  const added = await f.json(`/api/v2/tasks/${root.id}/members`, { userId: member.id, role: 'member' }, { ...dev(), 'Idempotency-Key': 'task-member' })
  assert.equal(added.status, 200)
  const created = v2ThreadResponseSchema.parse(await (await f.json('/api/v2/threads', {
    taskId: root.id, title: 'Relay', memberIds: [member.id], initialNode: { kind: 'note', bodyText: 'hello' },
  }, { ...dev(), 'Idempotency-Key': 'thread' })).json())
  assert.equal(created.thread.discussionMode, 'private')
  assert.equal(created.thread.tasks[0].taskId, root.id)
  assert.equal('systemRole' in created.thread.members[0].user, false)
  const detail = v2ThreadDetailResponseSchema.parse(await (await f.request(`/api/v2/threads/${created.thread.id}`, { headers: dev('member_b') })).json())
  assert.equal(detail.nodes.length, 1)
  const taskDetail = v2TaskDetailResponseSchema.parse(await (await f.request(`/api/v2/tasks/${root.id}`, { headers: dev() })).json())
  assert.equal(taskDetail.threads.length, 1)
  assert.equal(taskDetail.threads[0].id, created.thread.id)
  await error(await f.request('/api/v2/tasks/unknown', { headers: dev() }), 404, 'not_found')
})

test('v1 stays strict and v2 idempotency does not collide with v1', async t => {
  const f = await fixture(t)
  const created = await f.json('/api/v1/threads', { title: 'Legacy' }, { ...dev(), 'Idempotency-Key': 'same-key' })
  assert.equal(created.status, 201)
  const legacy = threadResponseSchema.parse(await created.json()).thread
  assert.equal('discussionMode' in legacy, false)
  assert.equal('tasks' in legacy, false)
  const replayV2 = await f.json('/api/v2/tasks', { title: 'Task' }, { ...dev(), 'Idempotency-Key': 'same-key' })
  assert.equal(replayV2.status, 201)
  const legacyList = threadsResponseSchema.parse(await (await f.request('/api/v1/threads', { headers: dev() })).json())
  assert.equal(legacyList.threads.length, 1)
})


test('review fixes protect task admins, mounts, legacy members, and v1 member management', async t => {
  const f = await fixture(t)
  const users = v2UsersResponseSchema.parse(await (await f.request('/api/v2/users', { headers: dev() })).json()).users
  const leader = users.find(user => user.username === 'leader_a')!
  const member = users.find(user => user.username === 'member_b')!
  const third = users.find(user => user.username === 'member_c')!
  const root = v2TaskResponseSchema.parse(await (await f.json('/api/v2/tasks', { title: 'Root' }, { ...dev(), 'Idempotency-Key': 'review-root' })).json()).task
  await error(await f.json(`/api/v2/tasks/${root.id}/members`, { userId: leader.id, role: 'member' }, dev()), 409, 'last_task_admin')
  const created = await f.json('/api/v2/threads', { taskId: root.id, title: 'Self member', memberIds: [leader.id] }, { ...dev(), 'Idempotency-Key': 'review-thread' })
  assert.equal(created.status, 201)
  const threadId = (await created.json()).thread.id as string
  const target = v2TaskResponseSchema.parse(await (await f.json('/api/v2/tasks', { title: 'Target' }, { ...dev(), 'Idempotency-Key': 'review-target' })).json()).task
  const attached = await f.json(`/api/v2/threads/${threadId}/tasks`, { taskId: target.id }, dev())
  assert.equal(attached.status, 200)
  const firstRevision = (await attached.json()).thread.mountRevision as number
  const duplicate = await f.json(`/api/v2/threads/${threadId}/tasks`, { taskId: target.id }, dev())
  assert.equal((await duplicate.json()).thread.mountRevision, firstRevision)
  assert.equal((await f.json(`/api/v2/threads/${threadId}/read`, { lastReadSeq: 0 }, dev())).status, 200)

  const legacy = await f.json('/api/v1/threads', { title: 'Legacy', memberIds: [member.id] }, { ...dev(), 'Idempotency-Key': 'review-legacy' })
  assert.equal(legacy.status, 201)
  const legacyTaskId = `tsk_legacy_user_${leader.id}`
  await f.json(`/api/v2/tasks/${legacyTaskId}/members`, { userId: member.id, role: 'member' }, dev())
  assert.equal((await f.json('/api/v1/threads', { title: 'Legacy again' }, { ...dev(), 'Idempotency-Key': 'review-legacy-again' })).status, 201)
  assert.equal(f.db.prepare('SELECT role FROM task_members WHERE task_id = ? AND user_id = ?').pluck().get(legacyTaskId, member.id), 'member')

  const managed = await f.json('/api/v1/threads', { title: 'Managed', memberIds: [member.id] }, { ...dev(), 'Idempotency-Key': 'review-managed' })
  const managedId = (await managed.json()).thread.id as string
  await error(await f.json(`/api/v1/threads/${managedId}/members`, { memberIds: [third.id] }, dev('member_b')), 403, 'forbidden')

  const replayKey = 'review-upload-replay'
  const now = new Date().toISOString()
  f.db.prepare(`INSERT INTO idempotency_keys
    (protocol, key, scope, actor_id, request_hash, status, http_status, response_json, created_at, updated_at)
    VALUES ('v1', ?, ?, ?, 'hash', 'done', 201, '{"file":{"id":"fil_missing"}}', ?, ?)`).run(replayKey, 'upload:' + managedId, member.id, now, now)
  await f.json(`/api/v2/threads/${managedId}/members/${member.id}`, {}, dev(), 'DELETE')
  const upload = await f.request(`/api/v1/threads/${managedId}/files`, {
    method: 'POST', headers: { ...dev('member_b'), 'Content-Type': 'application/octet-stream', 'X-Filename': 'replay.txt', 'Idempotency-Key': replayKey }, body: 'replay',
  })
  assert.equal(upload.status, 403)
})

test('review fixes reject conflicting admin emails on create and patch', async t => {
  const f = await fixture(t, {
    DEV_AUTH_BYPASS: 'false', AUTH_MODE: 'password',
    BOOTSTRAP_ADMIN_USERNAME: 'admin', BOOTSTRAP_ADMIN_DISPLAY_NAME: 'Admin',
    BOOTSTRAP_ADMIN_EMAIL: 'admin@example.com', BOOTSTRAP_ADMIN_PASSWORD: 'password123',
  })
  const login = await f.json('/auth/password/login', { identifier: 'admin', password: 'password123' })
  const session = cookie(login)
  const first = await f.json('/api/v2/admin/users', { username: 'alice', displayName: 'Alice', email: 'alice@example.com', password: 'password456' }, { Cookie: session, 'Idempotency-Key': 'review-alice' })
  assert.equal(first.status, 201)
  await error(await f.json('/api/v2/admin/users', { username: 'bob', displayName: 'Bob', email: 'alice@example.com', password: 'password456' }, { Cookie: session, 'Idempotency-Key': 'review-conflict' }), 409, 'conflict')
  await error(await f.json('/api/v2/admin/users/' + (await first.clone().json()).user.id, { email: 'admin@example.com' }, { Cookie: session }, 'PATCH'), 409, 'conflict')
})

test('password change keeps current cookie and revokes other sessions', async t => {
  const f = await fixture(t, {
    DEV_AUTH_BYPASS: 'false', AUTH_MODE: 'password',
    BOOTSTRAP_ADMIN_USERNAME: 'admin', BOOTSTRAP_ADMIN_DISPLAY_NAME: 'Admin',
    BOOTSTRAP_ADMIN_EMAIL: 'admin@example.com', BOOTSTRAP_ADMIN_PASSWORD: 'password123',
  })
  const first = await f.json('/auth/password/login', { identifier: 'admin', password: 'password123' })
  const current = cookie(first)
  const other = await f.json('/auth/password/login', { identifier: 'admin', password: 'password123' })
  const otherCookie = cookie(other)
  const changed = await f.json('/api/v2/me/password', { currentPassword: 'password123', newPassword: 'password789' }, { Cookie: current })
  assert.equal(changed.status, 200)
  assert.equal((await f.request('/api/v2/me', { headers: { Cookie: current } })).status, 200)
  assert.equal((await f.request('/api/v2/me', { headers: { Cookie: otherCookie } })).status, 401)
  const login = await f.json('/auth/password/login', { identifier: 'admin', password: 'password789' })
  assert.equal(login.status, 200)
})

test('scoped CLI isolates notes, stages one private file and requires fresh cookie confirmation', async t => {
  const f = await fixture(t, { DEV_AUTH_BYPASS: 'false' })
  const login = async (username: string) => ({ Cookie: cookie(await f.json('/auth/local/login', { username })) })
  const owner = await login('leader_a')
  const other = await login('member_b')
  const post = async (path: string, body: unknown, headers: Record<string, string> = owner, key = crypto.randomUUID() as string) =>
    f.json('/api/v2/' + path, body, { ...headers, 'Idempotency-Key': key })
  const created = async (response: Response) => {
    const result = await response.json()
    assert.equal(response.status, 201, JSON.stringify(result))
    return result
  }
  const mint = async (scope: string) => {
    const result = await created(await post('me/tokens', { name: scope, scope }))
    if (scope === 'cli_draft') assert.ok(result.token.expiresAt)
    return { Authorization: 'Bearer ' + result.plaintext }
  }
  const cli = await mint('cli_draft')
  const full = await mint('full')
  const task = (await created(await post('tasks', { title: 'Root' }))).task
  const packet = { schemaVersion: 1, conclusion: 'private conclusion', openAssumptions: [] }
  const thread = (await created(await post('threads', { title: 'Review', taskId: task.id, memberIds: [],
    initialNode: { kind: 'handoff', packet: { ...packet, conclusion: 'start', openAssumptions: ['old'] } } }))).thread
  const path = 'threads/' + thread.id
  const get = (route: string, headers: Record<string, string> = cli) => f.request('/api/v2/' + route, { headers })
  const upload = async (headers: Record<string, string>, name: string) => (await created(await f.request('/api/v2/' + path + '/files', {
    method: 'POST', headers: { ...headers, 'Idempotency-Key': crypto.randomUUID(), 'Content-Type': 'application/octet-stream', 'X-Filename': name }, body: name,
  }))).file.id
  const noteFile = await upload(owner, 'note-only.txt')
  const note = { kind: 'note', bodyText: 'hidden text', fileIds: [noteFile] }
  await created(await post(path + '/nodes', note, owner, 'note-key'))
  await error(await post(path + '/nodes', note, cli, 'note-key'), 403, 'token_scope_denied')
  await error(await f.request('/api/v1/me', { headers: cli }), 403, 'token_scope_denied')
  await error(await get(path), 403, 'token_scope_denied')
  for (const route of ['me/tokens', 'threads', path + '/members', 'tasks']) await error(await post(route, {}, cli), 403, 'token_scope_denied')
  assert.equal((await get(path + '/files/' + noteFile)).status, 404)
  const context = await (await get(path + '/handoff-context')).json()
  assert.equal(context.handoffs.length, 1)
  assert.doesNotMatch(JSON.stringify(context), /hidden text|note-only|latestNodeSummary/)
  const fileId = await upload(cli, 'private.txt')
  const attachment = { fileId }
  const body = { threadId: thread.id, baseLatestHandoffSeq: 1, packet }
  const draft = await created(await post('drafts', { ...body, attachment }, cli))
  assert.equal((await post('drafts', { ...body, attachment }, cli)).status, 409)
  const route = 'drafts/' + draft.draftId
  for (const bearer of [cli, full]) assert.equal((await get(route, bearer)).status, 403)
  assert.equal((await get(route, other)).status, 404)
  f.db.prepare("UPDATE users SET system_role='system_admin' WHERE username='member_b'").run()
  assert.equal((await get(route, other)).status, 404)
  assert.equal((await get(path + '/files/' + fileId)).status, 404)
  assert.equal(await (await get(route + '?download=1', owner)).text(), 'private.txt')
  const review = await (await get(route, owner)).json()
  assert.equal(review.noteCount, 1)
  const node = { kind: 'handoff', packet, attachments: [attachment] }
  assert.equal((await post(path + '/nodes', node, full)).status, 403)
  const confirm = { ...node, consumeDraftId: draft.draftId, expectedDraftRevision: 1, expectedLatestHandoffSeq: 1,
    expectedRecipientIds: review.recipientIds, expectedMembershipRevision: review.membershipRevision, expectedMountRevision: review.mountRevision }
  assert.equal((await post(path + '/nodes', confirm, full)).status, 403)
  await created(await post(path + '/nodes', { kind: 'note', bodyText: 'later' }))
  const published = await created(await post(path + '/nodes', confirm, owner, 'publish-key'))
  assert.deepEqual(await created(await post(path + '/nodes', confirm, owner, 'publish-key')), published)
  assert.doesNotMatch(String(f.db.prepare("SELECT response_json FROM idempotency_keys WHERE key='publish-key'").pluck().get()), /private conclusion/)
  assert.deepEqual(f.db.prepare('SELECT node_id, draft_only, expires_at FROM node_files WHERE id=?').get(fileId),
    { node_id: published.node.id, draft_only: 0, expires_at: null })
  assert.ok(f.db.prepare("SELECT 1 FROM private_drafts WHERE consumed_at IS NOT NULL AND payload_json='{}'").get())
  assert.equal(await (await get(path + '/files/' + fileId)).text(), 'private.txt')
  assert.deepEqual((await (await get(path + '/handoff-context')).json()).thread.liveState.activeOpenAssumptions, [])
  await error(await post(path + '/nodes', confirm), 409, 'draft_already_consumed')
  const next = await created(await post('drafts', body, cli))
  const stale = { ...confirm, consumeDraftId: next.draftId, attachments: [] }
  await error(await post(path + '/nodes', stale), 409, 'handoff_stale')
  f.db.prepare("UPDATE private_drafts SET expires_at='2000' WHERE id=?").run(next.draftId)
  await error(await post(path + '/nodes', stale), 410, 'draft_expired')
  await error(await get('drafts/' + next.draftId, owner), 410, 'draft_expired')
  const abandoned = await upload(cli, 'abandoned.txt')
  const pending = await created(await post('drafts', { ...body, attachments: [{fileId: await upload(cli,'first.txt')},{ fileId: abandoned }] }, cli))
  f.db.prepare("UPDATE node_files SET expires_at='2000' WHERE id=?").run(abandoned)
  await error(await get('drafts/' + pending.draftId, owner), 410, 'draft_expired')
  assert.deepEqual(await f.cleanupExpiredStages(), { reclaimed: 1, failed: 0 })
  assert.equal(f.db.prepare('SELECT count(*) FROM private_drafts WHERE consumed_at IS NULL').pluck().get(), 0)
  assert.equal(f.db.prepare('SELECT count(*) FROM node_files WHERE id=?').pluck().get(fileId), 1)
})

test('Inbox across Web, real CLI pull/draft and cookie publish, with independent recipient lifecycle', async t => {
  const { serve } = await import('@hono/node-server')
  const { writeFile, readFile } = await import('node:fs/promises')
  const { promisify } = await import('node:util')
  const { execFile } = await import('node:child_process')
  const { v2InboxResponseSchema } = await import('@local/agent-relay-shared')
  const f = await fixture(t, { DEV_AUTH_BYPASS: 'false' })
  const login = async (username: string) => ({ Cookie: cookie(await f.json('/auth/local/login', { username })) })
  const a = await login('leader_a'), b = await login('member_b'), c = await login('member_c')
  const post = (route: string, body: unknown, headers = a, key: string = crypto.randomUUID()) =>
    f.json('/api/v2/' + route, body, { ...headers, 'Idempotency-Key': key })
  const ok = async (res: Response) => {
    const data = await res.json()
    assert.ok(res.ok, JSON.stringify(data))
    return data
  }
  const get = (route: string, headers: Record<string,string>) => f.request('/api/v2/' + route, { headers })
  const list = async (headers = b, tab = 'waiting') => v2InboxResponseSchema.parse(await ok(await get('inbox?tab=' + tab,headers)))
  const B = (await ok(await get('me',b))).user.id, C = (await ok(await get('me',c))).user.id
  const task = (await ok(await post('tasks',{ title:'Work' }))).task
  f.db.prepare("INSERT INTO task_members(task_id,user_id,role,joined_at) VALUES (?,?,'member',?)").run(task.id,C,new Date().toISOString())
  const packet = { schemaVersion:1, conclusion:'First', ask:[{ text:'Revise report',toUserIds:[B] }] }
  const legacy = { kind:'handoff',packet }
  const targeted = { ...legacy,requestTargets:[{ askIndex:0,userIds:[B,B,C] }] }
  const create = { taskId:task.id,title:'Report',discussionMode:'private',memberIds:[B] }
  assert.equal((await post('threads',{ ...create,initialNode:targeted })).status,403)
  assert.equal(f.db.prepare("SELECT count(*) FROM threads WHERE title='Report'").pluck().get(),0)
  const thread = (await ok(await post('threads',{ ...create,initialNode:legacy }))).thread
  const path = 'threads/' + thread.id, nodes = path + '/nodes'
  assert.equal((await list()).waitingCount,0)
  assert.equal((await post(nodes,targeted)).status,403)
  await ok(await post(path+'/members',{ memberIds:[C] }))
  const disable = (value: string|null) => f.db.prepare('UPDATE users SET disabled_at=? WHERE id=?').run(value,C)
  disable(new Date().toISOString())
  assert.equal((await post(nodes,targeted)).status,403)
  disable(null)
  const old = (await ok(await f.request('/api/v2/'+path+'/files',{ method:'POST',headers:{ ...a,
    'Idempotency-Key':crypto.randomUUID(),'Content-Type':'application/octet-stream','X-Filename':'report.txt' },body:'old' }))).file.id
  assert.equal((await ok(await post(nodes,{ ...targeted,fileIds:[old] }))).node.seq,2)
  await ok(await post(path+'/read',{ lastReadSeq:2 },b))
  await ok(await post(nodes,{ kind:'note',bodyText:'secret-note' },b))
  assert.equal((await list()).waitingCount,1)
  const token = (await ok(await post('me/tokens',{ name:'CLI',scope:'cli_draft' },b))).plaintext
  await error(await get('inbox?tab=sent',{ Authorization:'Bearer '+token }),403,'token_scope_denied')
  const server = serve({ fetch:f.app.fetch,hostname:'127.0.0.1',port:0 })
  t.after(() => { server.close() })
  await new Promise(resolve => server.once('listening',resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const dir = await mkdtemp(join(root,'inbox-'))
  t.after(() => rm(dir,{ recursive:true,force:true }))
  const cli = async (...args:string[]) => (await promisify(execFile)(process.execPath,
    [join(root,'../../cli/relay.js'),...args],{ env:{ ...process.env,RELAY_CONFIG_PATH:join(dir,'config') } })).stdout.trim()
  await cli('auth','login','--server','http://127.0.0.1:'+address.port,'--token',token)
  const pulled = await cli('pull',thread.id,'--since','2')
  assert.match(pulled,/待我处理 #2.*Revise report/)
  assert.doesNotMatch(pulled,/secret-note/)
  assert.equal((await list()).waitingCount,1)
  await writeFile(join(dir,'packet.json'),JSON.stringify({ baseLatestHandoffSeq:2,packet:{ schemaVersion:1,conclusion:'Revised' } }))
  await writeFile(join(dir,'report.txt'),'revised')
  const url = await cli('draft',thread.id,'--json',join(dir,'packet.json'),'--file',join(dir,'report.txt'),'--replaces',old,'--file',join(dir,'packet.json'))
  const draft = new URL(url).searchParams.get('draft')
  const review = await ok(await get('drafts/'+draft,b))
  const id = review.openRequestsForMe[0].targets[0].id
  const confirm = { kind:'handoff',packet:review.payload.packet,attachments:review.payload.attachments,consumeDraftId:draft,
    resolveTargetIds:[id,id],expectedDraftRevision:review.revision,expectedRecipientIds:review.recipientIds,
    expectedLatestHandoffSeq:2,expectedMountRevision:review.mountRevision,expectedMembershipRevision:review.membershipRevision }
  assert.equal(review.files.length,2)
  for (const file of review.files) assert.equal(await (await get('drafts/'+draft+'?download=1&fileId='+file.fileId,b)).text(),await readFile(join(dir,file.filename),'utf8'))
  assert.equal((await post(nodes,{...confirm,attachments:confirm.attachments.slice(0,1)},b)).status,409)
  assert.equal((await post(nodes,{...confirm,attachments:confirm.attachments.map(({fileId}: {fileId:string}) => ({fileId}))},b)).status,409)
  const result = await ok(await post(nodes,confirm,b,'publish-inbox'))
  assert.equal(f.db.prepare('SELECT count(*) FROM node_files WHERE node_id=? AND draft_only=0').pluck().get(result.node.id),2)
  assert.deepEqual(await ok(await post(nodes,confirm,b,'publish-inbox')),result)
  assert.equal((await post(nodes,confirm,b)).status,409)
  assert.deepEqual(f.db.prepare('SELECT node_id,version_no,draft_only FROM node_files WHERE id=?').get(review.payload.attachment.fileId),
    { node_id:result.node.id,version_no:2,draft_only:0 })
  const status = async (user:string) => (await list(a,'sent')).items[0].targets.find(r => r.userId === user)!
  assert.equal((await status(B)).replyNodeSeq,4)
  assert.equal((await status(B)).status,'responded')
  assert.equal((await status(C)).status,'open')
  f.db.prepare('DELETE FROM thread_members WHERE thread_id=? AND user_id=?').run(thread.id,C)
  assert.equal((await list(c)).waitingCount,0)
  assert.equal((await status(C)).status,'blocked')
  await ok(await post(path+'/members',{ memberIds:[C] }))
  assert.equal((await status(C)).status,'open')
  const withdraw = nodes+'/2/asks/0/withdraw'
  assert.equal((await post(withdraw,{},c)).status,403)
  assert.equal((await ok(await post(withdraw,{}))).withdrawnCount,1)
  assert.equal((await status(C)).status,'withdrawn')
  await ok(await post(nodes,targeted))
  const reply = { kind:'note',bodyText:'private-answer',replyToSeq:5,resolveTargetIds:[(await list()).items[0].targets[0].id] }
  await ok(await post(nodes,reply,b))
  await error(await post(nodes,reply,b),409,'request_already_settled')
  assert.equal((await list()).waitingCount,0)
  assert.doesNotMatch(JSON.stringify(await ok(await get(path+'/handoff-context',b))),/private-answer/)
})
