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
