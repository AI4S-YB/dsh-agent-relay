import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import {
  errorResponseSchema, nodeResponseSchema, threadResponseSchema, v2AuditEventsResponseSchema,
  v2TaskResponseSchema, v2ThreadDetailResponseSchema, v2ThreadResponseSchema, v2UsersResponseSchema,
} from '@local/agent-relay-shared'
import { createApp } from '../src/app.js'
import { readConfig } from '../src/config.js'

async function fixture(t: import('node:test').TestContext, env: NodeJS.ProcessEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-relay-phase1b-'))
  const config = readConfig({
    GC_INTERVAL_MS: '0', DEV_AUTH_BYPASS: 'true',
    SQLITE_PATH: join(dir, 'relay.sqlite'), STORAGE_ROOT: join(dir, 'files'),
    ...env,
  })
  const result = createApp(config)
  t.after(async () => { result.close(); await rm(dir, { recursive: true, force: true }) })
  const request = (path: string, init: RequestInit = {}) => result.app.request(`http://relay.test${path}`, init)
  const json = (path: string, body: unknown, headers: Record<string, string> = {}, method = 'POST') => request(path, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  })
  return { ...result, request, json }
}

const dev = (username = 'leader_a'): Record<string, string> => ({ 'X-Dev-User': username })

async function expectError(response: Response, status: number, code: string, message?: string) {
  assert.equal(response.status, status)
  const error = errorResponseSchema.parse(await response.json()).error
  assert.equal(error.code, code)
  if (message !== undefined) assert.equal(error.message, message)
  return error
}

async function users(f: Awaited<ReturnType<typeof fixture>>) {
  return v2UsersResponseSchema.parse(await (await f.request('/api/v2/users', { headers: dev() })).json()).users
}

async function createTask(f: Awaited<ReturnType<typeof fixture>>, title: string, key: string, actor = 'leader_a', parentTaskId?: string) {
  const body = parentTaskId === undefined ? { title } : { title, parentTaskId }
  const response = await f.json('/api/v2/tasks', body, { ...dev(actor), 'Idempotency-Key': key })
  assert.equal(response.status, 201)
  return v2TaskResponseSchema.parse(await response.json()).task
}

async function createThread(
  f: Awaited<ReturnType<typeof fixture>>, taskId: string, title: string, key: string,
  actor = 'leader_a', discussionMode: 'open' | 'private' = 'private', memberIds?: string[], initialNode?: unknown,
) {
  const response = await f.json('/api/v2/threads', {
    taskId, title, discussionMode, ...(memberIds === undefined ? {} : { memberIds }), ...(initialNode === undefined ? {} : { initialNode }),
  }, { ...dev(actor), 'Idempotency-Key': key })
  assert.equal(response.status, 201)
  return v2ThreadResponseSchema.parse(await response.json()).thread
}

async function detail(f: Awaited<ReturnType<typeof fixture>>, threadId: string, actor = 'leader_a') {
  return v2ThreadDetailResponseSchema.parse(await (await f.request(`/api/v2/threads/${threadId}`, { headers: dev(actor) })).json()).thread
}

async function append(
  f: Awaited<ReturnType<typeof fixture>>, threadId: string, actor: string, key: string, body: Record<string, unknown>, protocol: 'v1' | 'v2' = 'v2',
) {
  const response = await f.json(`/api/${protocol}/threads/${threadId}/nodes`, body, { ...dev(actor), 'Idempotency-Key': key })
  return { response, body: await response.clone().json() as Record<string, unknown> }
}

async function upload(f: Awaited<ReturnType<typeof fixture>>, threadId: string, actor: string, key: string, filename = 'note.txt') {
  return f.request(`/api/v2/threads/${threadId}/files`, {
    method: 'POST',
    headers: { ...dev(actor), 'Content-Type': 'application/octet-stream', 'Idempotency-Key': key, 'X-Filename': filename },
    body: 'phase1b attachment',
  })
}

const note = (bodyText: string, extra: Record<string, unknown> = {}) => ({ kind: 'note', bodyText, ...extra })

function handoffBody(conclusion: string, extra: Record<string, unknown> = {}) {
  const { packet, ...fields } = extra
  return { kind: 'handoff', ...fields, packet: { schemaVersion: 1, conclusion, ...(packet as Record<string, unknown> | undefined) } }
}

test('AC-13 open mode auto-joins first replies atomically, preserves cursors, and closes after removal', async t => {
  const f = await fixture(t)
  const allUsers = await users(f)
  const leader = allUsers.find(user => user.username === 'leader_a')!
  const viewerB = allUsers.find(user => user.username === 'member_b')!
  const viewerC = allUsers.find(user => user.username === 'member_c')!
  const task = await createTask(f, 'Open task', 'ac13-task')
  for (const [user, key] of [[viewerB, 'ac13-task-b'], [viewerC, 'ac13-task-c']] as const) {
    const response = await f.json(`/api/v2/tasks/${task.id}/members`, { userId: user.id, role: 'member' }, { ...dev(), 'Idempotency-Key': key })
    assert.equal(response.status, 200)
  }
  const thread = await createThread(f, task.id, 'Open discussion', 'ac13-thread', 'leader_a', 'open', undefined, note('seed'))
  await expectError(await f.json(`/api/v2/threads/${thread.id}`, { discussionMode: 'private' }, dev('member_b'), 'PATCH'), 403, 'forbidden')
  const openedAudit = await f.json(`/api/v2/threads/${thread.id}`, { discussionMode: 'private' }, { ...dev(), 'Idempotency-Key': 'ac13-mode-private' }, 'PATCH')
  assert.equal(openedAudit.status, 200)
  const privateThread = v2ThreadResponseSchema.parse(await openedAudit.json()).thread
  assert.equal(privateThread.discussionMode, 'private')
  const reopened = await f.json(`/api/v2/threads/${thread.id}`, { discussionMode: 'open' }, { ...dev(), 'Idempotency-Key': 'ac13-mode-open' }, 'PATCH')
  assert.equal(reopened.status, 200)
  const openThread = v2ThreadResponseSchema.parse(await reopened.json()).thread
  assert.equal(openThread.discussionMode, 'open')
  assert.ok(openThread.viewers?.some(user => user.id === viewerB.id))
  assert.ok(openThread.viewers?.some(user => user.id === viewerC.id))
  assert.equal(openThread.members.some(member => member.userId === viewerB.id), false)
  assert.equal('phone' in (openThread.viewers?.[0] ?? {}), false)

  await f.json(`/api/v2/threads/${thread.id}/read`, { lastReadSeq: 1 }, dev('member_b'))
  const staged = await upload(f, thread.id, 'member_b', 'ac13-stage-b')
  assert.equal(staged.status, 201)
  const stagedFile = (await staged.json()).file
  assert.equal((await detail(f, thread.id)).members.some(member => member.userId === viewerB.id), false)
  const firstBody = note('first open reply', { mentions: [leader.id], expectedRecipientIds: [leader.id, viewerB.id, viewerC.id], expectedMembershipRevision: 1, expectedMountRevision: 1, attachments: [{ fileId: stagedFile.id }] })
  const first = await append(f, thread.id, 'member_b', 'ac13-first-b', firstBody)
  assert.equal(first.response.status, 201)
  assert.equal(first.body.autoJoined, true)
  const afterBDetail = v2ThreadDetailResponseSchema.parse(await (await f.request(`/api/v2/threads/${thread.id}`, { headers: dev('member_b') })).json())
  const afterB = afterBDetail.thread
  assert.equal(afterB.members.find(member => member.userId === viewerB.id)?.lastReadSeq, 1)
  assert.equal(afterB.membershipRevision, 2)
  assert.deepEqual(afterBDetail.nodes.at(-1)?.mentions, [leader.id])

  const replay = await append(f, thread.id, 'member_b', 'ac13-first-b', firstBody)
  assert.equal(replay.response.status, 201)
  assert.equal(replay.body.autoJoined, true)
  assert.equal((await detail(f, thread.id)).members.filter(member => member.userId === viewerB.id).length, 1)

  const stagedC = await upload(f, thread.id, 'member_c', 'ac13-stage-c')
  assert.equal(stagedC.status, 201)
  const fileC = (await stagedC.json()).file
  const concurrentBody = handoffBody('viewer C handoff', {
    attachments: [{ fileId: fileC.id }], expectedRecipientIds: [leader.id, viewerB.id, viewerC.id], expectedMembershipRevision: 2, expectedMountRevision: 1,
  })
  const concurrent = await append(f, thread.id, 'member_c', 'ac13-first-c', concurrentBody)
  assert.equal(concurrent.response.status, 201)
  assert.equal(concurrent.body.autoJoined, true)
  assert.equal((await detail(f, thread.id)).members.some(member => member.userId === viewerC.id), true)
  const audit = v2AuditEventsResponseSchema.parse(await (await f.request(`/api/v2/threads/${thread.id}/audit`, { headers: dev() })).json())
  assert.ok(audit.items.some(item => item.action === 'thread.mode_changed' && item.metadata.from === 'private' && item.metadata.to === 'open'))
  assert.ok(audit.items.some(item => item.action === 'thread.member_auto_joined' && item.metadata.userId === viewerB.id))
  assert.ok(audit.items.some(item => item.action === 'thread.member_auto_joined' && item.metadata.userId === viewerC.id))

  const switched = await f.json(`/api/v2/threads/${thread.id}`, { discussionMode: 'private' }, { ...dev(), 'Idempotency-Key': 'ac13-close' }, 'PATCH')
  assert.equal(switched.status, 200)
  const closed = v2ThreadResponseSchema.parse(await switched.json()).thread
  assert.equal(closed.members.some(member => member.userId === viewerB.id), true)
  const stillMember = await append(f, thread.id, 'member_b', 'ac13-private-member', note('still member'))
  assert.equal(stillMember.response.status, 201)
  assert.equal(stillMember.body.autoJoined, false)
  const removed = await f.json(`/api/v2/threads/${thread.id}/members/${viewerB.id}`, {}, { ...dev(), 'Idempotency-Key': 'ac13-remove-b' }, 'DELETE')
  assert.equal(removed.status, 200)
  await expectError(await f.json(`/api/v2/threads/${thread.id}/nodes`, note('removed member'), { ...dev('member_b'), 'Idempotency-Key': 'ac13-private-removed' }), 403, 'forbidden')
})

test('AC-13 rejects staged open viewers after private switch and validates mention audience', async t => {
  const f = await fixture(t)
  const allUsers = await users(f)
  const viewerB = allUsers.find(user => user.username === 'member_b')!
  const viewerC = allUsers.find(user => user.username === 'member_c')!
  const task = await createTask(f, 'Mention task', 'ac13-mention-task')
  for (const [user, key] of [[viewerB, 'ac13-mention-b'], [viewerC, 'ac13-mention-c']] as const) {
    await f.json(`/api/v2/tasks/${task.id}/members`, { userId: user.id, role: 'member' }, { ...dev(), 'Idempotency-Key': key })
  }
  const open = await createThread(f, task.id, 'Mention open', 'ac13-mention-open', 'leader_a', 'open')
  const openMention = await append(f, open.id, 'member_b', 'ac13-open-mention', note('mention viewer', { mentions: [viewerC.id] }))
  assert.equal(openMention.response.status, 201)
  assert.equal(openMention.body.autoJoined, true)

  const privateThread = await createThread(f, task.id, 'Mention private', 'ac13-mention-private')
  await expectError(await f.json(`/api/v2/threads/${privateThread.id}/nodes`, note('invalid private mention', { mentions: [viewerB.id] }), { ...dev(), 'Idempotency-Key': 'ac13-private-mention' }), 400, 'invalid_request')
  const stagedThread = await createThread(f, task.id, 'Staged closure', 'ac13-staged-closure', 'leader_a', 'open')
  const staged = await upload(f, stagedThread.id, 'member_c', 'ac13-stage-close')
  assert.equal(staged.status, 201)
  const file = (await staged.json()).file
  await f.json(`/api/v2/threads/${stagedThread.id}`, { discussionMode: 'private' }, { ...dev(), 'Idempotency-Key': 'ac13-stage-close-mode' }, 'PATCH')
  await expectError(await f.json(`/api/v2/threads/${stagedThread.id}/nodes`, note('must fail', { attachments: [{ fileId: file.id }] }), { ...dev('member_c'), 'Idempotency-Key': 'ac13-stage-close-submit' }), 403, 'forbidden')
  assert.equal((await detail(f, stagedThread.id)).members.some(member => member.userId === viewerC.id), false)
})

test('AC-13 concurrent first replies serialize and stale revision fails without duplicate membership', async t => {
  const f = await fixture(t)
  const allUsers = await users(f)
  const viewerB = allUsers.find(user => user.username === 'member_b')!
  const viewerC = allUsers.find(user => user.username === 'member_c')!
  const task = await createTask(f, 'Concurrent task', 'ac13-concurrent-task')
  for (const [user, key] of [[viewerB, 'ac13-concurrent-b'], [viewerC, 'ac13-concurrent-c']] as const) {
    await f.json(`/api/v2/tasks/${task.id}/members`, { userId: user.id, role: 'member' }, { ...dev(), 'Idempotency-Key': key })
  }
  const thread = await createThread(f, task.id, 'Concurrent open', 'ac13-concurrent-thread', 'leader_a', 'open')
  const body = (text: string) => note(text, { expectedRecipientIds: [allUsers.find(user => user.username === 'leader_a')!.id, viewerB.id, viewerC.id], expectedMembershipRevision: 1, expectedMountRevision: 1 })
  const replies = await Promise.all([
    append(f, thread.id, 'member_b', 'ac13-concurrent-reply-b', body('B')),
    append(f, thread.id, 'member_c', 'ac13-concurrent-reply-c', body('C')),
  ])
  assert.deepEqual(replies.map(reply => reply.response.status).sort(), [201, 409])
  const joined = await detail(f, thread.id)
  assert.equal(joined.members.filter(member => [viewerB.id, viewerC.id].includes(member.userId)).length, 1)
  const stale = replies.find(reply => reply.response.status === 409)!
  const staleError = errorResponseSchema.parse(stale.body).error
  assert.equal(staleError.code, 'audience_changed')
  assert.equal((staleError.details as { reason: string }).reason, 'membership')
})

test('AC-14 viewers, revision guards, task audience changes, branch isolation, and v1 strictness', async t => {
  const f = await fixture(t, { LOCAL_USERS: 'leader_a:Leader A,member_b:Member B,member_c:Member C,outsider:Outsider' })
  const allUsers = await users(f)
  const leader = allUsers.find(user => user.username === 'leader_a')!
  const viewerB = allUsers.find(user => user.username === 'member_b')!
  const viewerC = allUsers.find(user => user.username === 'member_c')!
  const outsider = allUsers.find(user => user.username === 'outsider')!
  const root = await createTask(f, 'Root', 'ac14-root')
  const mounted = await createTask(f, 'Mounted', 'ac14-mounted', 'leader_a', root.id)
  const sibling = await createTask(f, 'Sibling', 'ac14-sibling', 'leader_a', root.id)
  await f.json(`/api/v2/tasks/${mounted.id}/members`, { userId: viewerB.id, role: 'member' }, { ...dev(), 'Idempotency-Key': 'ac14-mounted-b' })
  const thread = await createThread(f, mounted.id, 'Snapshot thread', 'ac14-thread', 'leader_a', 'open', [outsider.id])
  const initial = await detail(f, thread.id)
  assert.deepEqual(initial.viewers?.map(user => user.id), [viewerB.id])
  assert.equal(initial.viewers?.some(user => user.id === outsider.id), false)
  assert.equal('phone' in (initial.viewers?.[0] ?? {}), false)
  const expected = { expectedRecipientIds: [leader.id, viewerB.id, outsider.id], expectedMembershipRevision: initial.membershipRevision, expectedMountRevision: initial.mountRevision }
  await f.json(`/api/v2/threads/${thread.id}/members`, { memberIds: [viewerC.id] }, { ...dev(), 'Idempotency-Key': 'ac14-thread-add' })
  const membershipConflict = await append(f, thread.id, 'leader_a', 'ac14-membership-conflict', note('stale', expected))
  assert.equal(membershipConflict.response.status, 409)
  assert.equal((errorResponseSchema.parse(membershipConflict.body).error.details as { reason: string }).reason, 'membership')
  const fresh = await detail(f, thread.id)
  await f.json(`/api/v2/threads/${thread.id}/members/${viewerC.id}`, {}, { ...dev(), 'Idempotency-Key': 'ac14-thread-remove' }, 'DELETE')
  const recipientConflict = await append(f, thread.id, 'leader_a', 'ac14-recipient-conflict', note('stale recipients', {
    expectedRecipientIds: fresh.viewers?.map(user => user.id).concat(fresh.members.map(member => member.userId)),
    expectedMembershipRevision: fresh.membershipRevision,
    expectedMountRevision: fresh.mountRevision,
  }))
  assert.equal(recipientConflict.response.status, 409)
  assert.equal((errorResponseSchema.parse(recipientConflict.body).error.details as { reason: string }).reason, 'membership')

  const mountBaseline = await detail(f, thread.id)
  const extraTask = await createTask(f, 'Extra mount', 'ac14-extra')
  const attached = await f.json(`/api/v2/threads/${thread.id}/tasks`, { taskId: extraTask.id }, { ...dev(), 'Idempotency-Key': 'ac14-mount-add' })
  assert.equal(attached.status, 200)
  const mountConflict = await append(f, thread.id, 'leader_a', 'ac14-mount-conflict', note('stale mounts', {
    expectedRecipientIds: (await detail(f, thread.id)).members.map(member => member.userId), expectedMembershipRevision: (await detail(f, thread.id)).membershipRevision, expectedMountRevision: mountBaseline.mountRevision,
  }))
  assert.equal(mountConflict.response.status, 409)
  assert.equal((errorResponseSchema.parse(mountConflict.body).error.details as { reason: string }).reason, 'mounts')

  const taskSnapshot = await detail(f, thread.id)
  await f.json(`/api/v2/tasks/${mounted.id}/members`, { userId: viewerC.id, role: 'member' }, { ...dev(), 'Idempotency-Key': 'ac14-mounted-c' })
  const taskAudienceConflict = await append(f, thread.id, 'leader_a', 'ac14-task-audience-conflict', note('stale task audience', {
    expectedRecipientIds: taskSnapshot.members.map(member => member.userId).concat(taskSnapshot.viewers?.map(user => user.id) ?? []), expectedMembershipRevision: taskSnapshot.membershipRevision, expectedMountRevision: taskSnapshot.mountRevision,
  }))
  assert.equal(taskAudienceConflict.response.status, 409)
  assert.equal((errorResponseSchema.parse(taskAudienceConflict.body).error.details as { reason: string }).reason, 'recipients')

  const unrelatedSnapshot = await detail(f, thread.id)
  await f.json(`/api/v2/tasks/${sibling.id}/members`, { userId: viewerC.id, role: 'member' }, { ...dev(), 'Idempotency-Key': 'ac14-sibling-c' })
  const isolated = await append(f, thread.id, 'leader_a', 'ac14-isolated', note('unrelated task mutation', {
    expectedRecipientIds: unrelatedSnapshot.members.map(member => member.userId).concat(unrelatedSnapshot.viewers?.map(user => user.id) ?? []), expectedMembershipRevision: unrelatedSnapshot.membershipRevision, expectedMountRevision: unrelatedSnapshot.mountRevision,
  }))
  assert.equal(isolated.response.status, 201)

  const legacy = await f.json('/api/v1/threads', { title: 'Legacy strict' }, { ...dev(), 'Idempotency-Key': 'ac14-v1-thread' })
  const legacyThread = threadResponseSchema.parse(await legacy.json()).thread
  assert.equal('viewers' in legacyThread, false)
  const legacyNode = await append(f, legacyThread.id, 'leader_a', 'ac14-v1-node', note('legacy node'), 'v1')
  assert.equal(legacyNode.response.status, 201)
  assert.deepEqual(Object.keys(nodeResponseSchema.parse(legacyNode.body)), ['node'])
  await expectError(await f.json(`/api/v1/threads/${legacyThread.id}`, { discussionMode: 'open' }, { ...dev(), 'Idempotency-Key': 'ac14-v1-mode' }, 'PATCH'), 400, 'invalid_request')
})

test('AC-14 disabled direct members stay in recipient snapshots while task viewers refresh', async t => {
  const f = await fixture(t, { LOCAL_USERS: 'leader_a:Leader A,member_b:Member B,member_c:Member C' })
  const allUsers = await users(f)
  const direct = allUsers.find(user => user.username === 'member_b')!
  const viewer = allUsers.find(user => user.username === 'member_c')!
  const task = await createTask(f, 'Disabled audience task', 'ac14-disabled-task')
  await f.json(`/api/v2/tasks/${task.id}/members`, { userId: viewer.id, role: 'member' }, { ...dev(), 'Idempotency-Key': 'ac14-disabled-viewer' })
  const thread = await createThread(f, task.id, 'Disabled audience thread', 'ac14-disabled-thread', 'leader_a', 'private', [direct.id])
  const beforeDisable = await detail(f, thread.id)
  const expectedRecipientIds = [...new Set([...beforeDisable.members.map(member => member.userId), ...(beforeDisable.viewers ?? []).map(user => user.id)])].sort()

  f.db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(new Date().toISOString(), direct.id)
  const afterDirectDisable = await detail(f, thread.id)
  const directSnapshot = {
    expectedRecipientIds,
    expectedMembershipRevision: afterDirectDisable.membershipRevision,
    expectedMountRevision: afterDirectDisable.mountRevision,
  }
  const directPost = await append(f, thread.id, 'leader_a', 'ac14-disabled-direct-post', note('owner can still post', directSnapshot))
  assert.equal(directPost.response.status, 201)

  f.db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(new Date().toISOString(), viewer.id)
  const staleViewerPost = await append(f, thread.id, 'leader_a', 'ac14-disabled-viewer-stale', note('viewer changed', directSnapshot))
  assert.equal(staleViewerPost.response.status, 409)
  assert.equal((errorResponseSchema.parse(staleViewerPost.body).error.details as { reason: string }).reason, 'recipients')
  const refreshed = await detail(f, thread.id)
  assert.equal(refreshed.viewers?.some(user => user.id === viewer.id), false)
  const refreshedPost = await append(f, thread.id, 'leader_a', 'ac14-disabled-viewer-fresh', note('viewer refreshed', {
    expectedRecipientIds: [...new Set([...refreshed.members.map(member => member.userId), ...(refreshed.viewers ?? []).map(user => user.id)])].sort(),
    expectedMembershipRevision: refreshed.membershipRevision,
    expectedMountRevision: refreshed.mountRevision,
  }))
  assert.equal(refreshedPost.response.status, 201)
})
test('AC-15 audit endpoints paginate, enforce roles, redact hidden tasks, and require admin cookies', async t => {
  const f = await fixture(t, { LOCAL_USERS: 'leader_a:Leader A,member_b:Member B,member_c:Member C,outsider:Outsider' })
  const allUsers = await users(f)
  const viewerB = allUsers.find(user => user.username === 'member_b')!
  const outsider = allUsers.find(user => user.username === 'outsider')!
  const task = await createTask(f, 'Audited task', 'ac15-task')
  await f.json(`/api/v2/tasks/${task.id}/members`, { userId: viewerB.id, role: 'member' }, { ...dev(), 'Idempotency-Key': 'ac15-task-member' })
  const thread = await createThread(f, task.id, 'Audited thread', 'ac15-thread', 'leader_a', 'private', [outsider.id])
  const updated = await f.json(`/api/v2/threads/${thread.id}`, { title: 'Audited thread renamed' }, { ...dev(), 'Idempotency-Key': 'ac15-title' }, 'PATCH')
  assert.equal(updated.status, 200)
  const first = v2AuditEventsResponseSchema.parse(await (await f.request(`/api/v2/threads/${thread.id}/audit?limit=1`, { headers: dev() })).json())
  assert.equal(first.items.length, 1)
  assert.ok(first.nextCursor)
  const second = v2AuditEventsResponseSchema.parse(await (await f.request(`/api/v2/threads/${thread.id}/audit?limit=1&cursor=${encodeURIComponent(first.nextCursor!)}`, { headers: dev() })).json())
  assert.equal(second.items.length, 1)
  const hidden = v2AuditEventsResponseSchema.parse(await (await f.request(`/api/v2/threads/${thread.id}/audit`, { headers: dev('outsider') })).json())
  const created = hidden.items.find(item => item.action === 'thread.created')!
  assert.equal(created.metadata.taskId, '[hidden]')
  await expectError(await f.request(`/api/v2/threads/${thread.id}/audit`, { headers: dev('member_c') }), 404, 'not_found')

  const taskAudit = v2AuditEventsResponseSchema.parse(await (await f.request(`/api/v2/tasks/${task.id}/audit`, { headers: dev() })).json())
  assert.ok(taskAudit.items.every(item => item.objectType === 'task' && item.objectId === task.id))
  await expectError(await f.request(`/api/v2/tasks/${task.id}/audit`, { headers: dev('member_b') }), 403, 'forbidden')
  await expectError(await f.request(`/api/v2/tasks/${task.id}/audit`, { headers: dev('outsider') }), 404, 'not_found')

  const adminFixture = await fixture(t, {
    DEV_AUTH_BYPASS: 'false', AUTH_MODE: 'password',
    BOOTSTRAP_ADMIN_USERNAME: 'admin', BOOTSTRAP_ADMIN_DISPLAY_NAME: 'Admin',
    BOOTSTRAP_ADMIN_EMAIL: 'admin@example.com', BOOTSTRAP_ADMIN_PASSWORD: 'password123',
  })
  const login = await adminFixture.json('/auth/password/login', { identifier: 'admin', password: 'password123' })
  const cookie = login.headers.get('Set-Cookie')!.split(';')[0]
  const createdUser = await adminFixture.json('/api/v2/admin/users', {
    username: 'audit-user', displayName: 'Audit User', email: 'audit-user@example.com', password: 'password456', phone: '+12345',
  }, { Cookie: cookie, 'Idempotency-Key': 'ac15-admin-user' })
  assert.equal(createdUser.status, 201)
  const adminTask = await adminFixture.json('/api/v2/tasks', { title: 'Admin task' }, { Cookie: cookie, 'Idempotency-Key': 'ac15-admin-task' })
  assert.equal(adminTask.status, 201)
  const adminAudit = v2AuditEventsResponseSchema.parse(await (await adminFixture.request('/api/v2/admin/audit', { headers: { Cookie: cookie } })).json())
  assert.ok(adminAudit.items.length > 0)
  assert.ok(adminAudit.items.every(item => item.objectType === 'user'))
  assert.equal(adminAudit.items.some(item => item.metadata.phone === '+12345'), false)
  const tokenResponse = await adminFixture.json('/api/v2/me/tokens', { name: 'audit-token' }, { Cookie: cookie, 'Idempotency-Key': 'ac15-admin-token' })
  const token = (await tokenResponse.json()).plaintext as string
  await expectError(await adminFixture.request('/api/v2/admin/audit', { headers: { Authorization: `Bearer ${token}` } }), 403, 'forbidden')
  const regularLogin = await adminFixture.json('/auth/password/login', { identifier: 'audit-user', password: 'password456' })
  const regularCookie = regularLogin.headers.get('Set-Cookie')!.split(';')[0]
  await expectError(await adminFixture.request('/api/v2/admin/audit', { headers: { Cookie: regularCookie } }), 403, 'forbidden')
})

test('creation checks hidden ancestor viewers before publishing the initial node', async t => {
  const f = await fixture(t)
  const root = await createTask(f, 'Secret ancestor', 'guard-root')
  const child = await createTask(f, 'Visible child', 'guard-child', 'leader_a', root.id)
  const ids = Object.fromEntries((await users(f)).map(user => [user.username, user.id]))
  for (const [task, name] of [[root, 'member_c'], [child, 'member_b']] as const) {
    const response = await f.json(`/api/v2/tasks/${task.id}/members`, { userId: ids[name], role: 'member' },
      { ...dev(), 'Idempotency-Key': 'guard-' + name })
    assert.equal(response.status, 200)
  }
  const create = (expectedRecipientIds: string[], key: string) => f.json('/api/v2/threads', {
    taskId: child.id, title: 'Guarded', expectedRecipientIds, initialNode: { kind: 'note', bodyText: 'First' },
  }, { ...dev('member_b'), 'Idempotency-Key': key })
  const stale = await expectError(await create([ids.member_b!, ids.leader_a!], 'guard-stale'), 409, 'audience_changed')
  assert.doesNotMatch(JSON.stringify(stale), new RegExp(root.id + '|' + root.title))
  assert.deepEqual(stale.details, { reason: 'recipients', currentMembershipRevision: 1, currentMountRevision: 1,
    currentMemberIds: [ids.member_b], currentRecipientIds: Object.values(ids).sort() })
  const response = await create([...Object.values(ids), ids.member_b!], 'guard-confirmed')
  assert.equal(response.status, 201)
  assert.equal(v2ThreadResponseSchema.parse(await response.json()).thread.latestSeq, 1)
})

test('visible child task redacts hidden parent IDs in task and thread responses', async t => {
  const f = await fixture(t)
  const root = await createTask(f, 'Hidden parent', 'redact-root')
  const child = await createTask(f, 'Visible child', 'redact-child', 'leader_a', root.id)
  const member = (await users(f)).find(user => user.username === 'member_b')!
  await f.json(`/api/v2/tasks/${child.id}/members`, { userId: member.id, role: 'member' }, { ...dev(), 'Idempotency-Key': 'redact-member' })
  const thread = await createThread(f, child.id, 'Child thread', 'redact-thread')
  const tasks = await f.request('/api/v2/tasks', { headers: dev('member_b') })
  const taskList = await tasks.json() as { tasks: Array<{ id: string; parentTaskId: string | null; title: string }> }
  const listedChild = taskList.tasks.find(task => task.id === child.id)!
  assert.equal(listedChild.parentTaskId, null)
  assert.doesNotMatch(JSON.stringify(taskList), new RegExp(root.id + '|' + root.title))
  const list = await f.request('/api/v2/threads', { headers: dev('member_b') })
  const listedThread = (await list.json() as { threads: Array<{ id: string; tasks: Array<{ path: Array<{ id: string; parentTaskId: string | null; title: string }> }> }> }).threads
    .find(item => item.id === thread.id)!
  assert.deepEqual(listedThread.tasks[0].path.map(item => item.id), [child.id])
  assert.equal(listedThread.tasks[0].path[0].parentTaskId, null)
  assert.doesNotMatch(JSON.stringify(listedThread), new RegExp(root.id + '|' + root.title))
  const detailResponse = await f.request(`/api/v2/threads/${thread.id}`, { headers: dev('member_b') })
  const detailBody = await detailResponse.json() as { thread: { tasks: Array<{ path: Array<{ id: string; parentTaskId: string | null }> }> } }
  assert.deepEqual(detailBody.thread.tasks[0].path.map(item => item.id), [child.id])
  assert.equal(detailBody.thread.tasks[0].path[0].parentTaskId, null)
  const taskDetail = await f.request(`/api/v2/tasks/${child.id}`, { headers: dev('member_b') })
  const taskDetailBody = await taskDetail.json() as { task: { parentTaskId: string | null }; ancestors: unknown[] }
  assert.equal(taskDetailBody.task.parentTaskId, null)
  assert.deepEqual(taskDetailBody.ancestors, [])
})

test('v2 upload replay bypasses full quota without crossing v1 idempotency scope', async t => {
  const f = await fixture(t, { MAX_STAGED_FILES_PER_USER: '1' })
  const task = await createTask(f, 'Upload task', 'upload-task')
  const thread = await createThread(f, task.id, 'Upload thread', 'upload-thread')
  const first = await upload(f, thread.id, 'leader_a', 'same-upload-key')
  assert.equal(first.status, 201)
  const firstFile = (await first.json()).file
  const replay = await upload(f, thread.id, 'leader_a', 'same-upload-key')
  assert.equal(replay.status, 201)
  assert.equal((await replay.json()).file.id, firstFile.id)
  const legacy = await f.json('/api/v1/threads', { title: 'Legacy upload' }, { ...dev(), 'Idempotency-Key': 'legacy-upload-thread' })
  assert.equal(legacy.status, 201)
  const legacyThread = (await legacy.json()).thread
  const crossProtocol = await f.request(`/api/v1/threads/${legacyThread.id}/files`, {
    method: 'POST', headers: { ...dev(), 'Content-Type': 'application/octet-stream', 'Idempotency-Key': 'same-upload-key', 'X-Filename': 'legacy.txt' }, body: 'legacy',
  })
  await expectError(crossProtocol, 413, 'staged_quota_exceeded')
})
