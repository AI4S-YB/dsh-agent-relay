import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDatabase } from '../src/database.js'
import {
  activeAudienceUserIds,
  authorizeThread,
  threadTaskViewers,
} from '../src/authz.js'
import {
  queryAuditEvents,
  redactThreadAuditMetadata,
} from '../src/audit.js'
import type { RelayDatabase } from '../src/database.js'

type UserSeed = { id: string; username?: string; displayName?: string; disabledAt?: string | null }

function seedUser(db: RelayDatabase, { id, username = id, displayName = username, disabledAt = null }: UserSeed): void {
  db.prepare(`
    INSERT INTO users (id, username, display_name, email, created_at, disabled_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, username, displayName, `${username}@example.test`, '2024-01-01T00:00:00.000Z', disabledAt)
}

function seedTask(db: RelayDatabase, id: string, parentTaskId: string | null, title = id, createdBy = 'owner'): void {
  db.prepare(`
    INSERT INTO tasks (id, parent_task_id, title, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, parentTaskId, title, createdBy, '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z')
}

function seedTaskMember(db: RelayDatabase, taskId: string, userId: string, role: 'admin' | 'member' = 'member'): void {
  db.prepare(`
    INSERT INTO task_members (task_id, user_id, role, joined_at)
    VALUES (?, ?, ?, ?)
  `).run(taskId, userId, role, '2024-01-01T00:00:00.000Z')
}

function seedThread(db: RelayDatabase, id: string, discussionMode: 'private' | 'open', status: 'open' | 'resolved' | 'archived' = 'open'): void {
  db.prepare(`
    INSERT INTO threads (id, title, created_by, status, discussion_mode, membership_revision, mount_revision, live_state_json, created_at, updated_at)
    VALUES (?, ?, 'owner', ?, ?, 1, 1, '{}', ?, ?)
  `).run(id, id, status, discussionMode, '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z')
}

function seedThreadMember(db: RelayDatabase, threadId: string, userId: string, role: 'owner' | 'member' = 'member'): void {
  db.prepare(`
    INSERT INTO thread_members (thread_id, user_id, role, last_read_seq, joined_at)
    VALUES (?, ?, ?, 0, ?)
  `).run(threadId, userId, role, '2024-01-01T00:00:00.000Z')
}

function seedThreadTask(db: RelayDatabase, threadId: string, taskId: string): void {
  db.prepare(`
    INSERT INTO thread_tasks (thread_id, task_id, attached_by, attached_at)
    VALUES (?, ?, 'owner', ?)
  `).run(threadId, taskId, '2024-01-01T00:00:00.000Z')
}

function seedTree(db: RelayDatabase): void {
  seedTask(db, 'A', null, 'Alpha')
  seedTask(db, 'B', 'A', 'Beta')
  seedTask(db, 'C', 'B', 'Gamma')
  seedTask(db, 'D', 'B', 'Delta')
}

function participation(authz: ReturnType<typeof authorizeThread>): boolean[] | null {
  if (!authz) return null
  return [
    authz.capabilities.canReply,
    authz.capabilities.canAppendHandoff,
    authz.capabilities.canUpload,
    authz.capabilities.canReplaceFile,
  ]
}

test('authorizeThread applies private, open, archived, owner, member, viewer, and task-admin matrix', () => {
  const db = openDatabase(':memory:')
  try {
    for (const id of ['owner', 'member', 'viewer', 'task-admin', 'outsider']) seedUser(db, { id })
    seedTree(db)
    seedTaskMember(db, 'B', 'viewer')
    seedTaskMember(db, 'C', 'task-admin', 'admin')

    for (const [id, mode, status] of [
      ['private-thread', 'private', 'open'],
      ['open-thread', 'open', 'open'],
      ['archived-thread', 'open', 'archived'],
    ] as const) {
      seedThread(db, id, mode, status)
      seedThreadMember(db, id, 'owner', 'owner')
      seedThreadMember(db, id, 'member')
      seedThreadTask(db, id, 'C')
    }

    assert.deepEqual(participation(authorizeThread(db, 'owner', 'private-thread')), [true, true, true, true])
    assert.deepEqual(participation(authorizeThread(db, 'member', 'private-thread')), [true, true, true, true])
    assert.deepEqual(participation(authorizeThread(db, 'viewer', 'private-thread')), [false, false, false, false])
    assert.deepEqual(participation(authorizeThread(db, 'task-admin', 'private-thread')), [false, false, false, false])
    assert.equal(authorizeThread(db, 'outsider', 'private-thread'), null)

    const openViewer = authorizeThread(db, 'viewer', 'open-thread')
    assert.equal(openViewer?.isDirectMember, false)
    assert.equal(openViewer?.hasVisibleMount, true)
    assert.equal(openViewer?.capabilities.canView, true)
    assert.deepEqual(participation(openViewer), [true, true, true, true])

    const openTaskAdmin = authorizeThread(db, 'task-admin', 'open-thread')
    assert.equal(openTaskAdmin?.isAllMountsAdmin, true)
    assert.deepEqual(participation(openTaskAdmin), [true, true, true, true])
    assert.equal(openTaskAdmin?.capabilities.canManageMembers, true)
    assert.equal(openTaskAdmin?.capabilities.canManageMounts, true)
    assert.equal(openTaskAdmin?.capabilities.canChangeMode, false)

    const openOwner = authorizeThread(db, 'owner', 'open-thread')
    assert.equal(openOwner?.capabilities.canChangeMode, true)
    assert.equal(authorizeThread(db, 'member', 'open-thread')?.capabilities.canChangeMode, false)

    for (const userId of ['owner', 'member', 'viewer', 'task-admin']) {
      const archived = authorizeThread(db, userId, 'archived-thread')
      assert.ok(archived)
      assert.deepEqual(participation(archived), [false, false, false, false])
      assert.equal(archived.capabilities.canChangeMode, false)
      assert.equal(archived.capabilities.canManageMembers, false)
      assert.equal(archived.capabilities.canManageMounts, false)
    }
    assert.equal(authorizeThread(db, 'outsider', 'archived-thread'), null)
  } finally {
    db.close()
  }
})

test('active audience unions mounts and ancestors, excludes disabled users, and isolates sibling mutations', () => {
  const db = openDatabase(':memory:')
  try {
    seedUser(db, { id: 'owner', username: 'owner' })
    seedUser(db, { id: 'direct-member', username: 'direct-member' })
    seedUser(db, { id: 'direct-disabled', username: 'direct-disabled', disabledAt: '2024-01-02T00:00:00.000Z' })
    seedUser(db, { id: 'a-viewer', username: 'a-viewer' })
    seedUser(db, { id: 'b-viewer', username: 'b-viewer' })
    seedUser(db, { id: 'c-viewer', username: 'c-viewer' })
    seedUser(db, { id: 'd-viewer', username: 'd-viewer' })
    seedUser(db, { id: 'disabled-task-viewer', username: 'disabled-task-viewer', disabledAt: '2024-01-02T00:00:00.000Z' })
    seedUser(db, { id: 'e-viewer', username: 'e-viewer' })
    seedTree(db)
    seedTaskMember(db, 'A', 'a-viewer')
    seedTaskMember(db, 'B', 'b-viewer')
    seedTaskMember(db, 'C', 'c-viewer')
    seedTaskMember(db, 'D', 'd-viewer')
    seedTaskMember(db, 'B', 'disabled-task-viewer')

    seedThread(db, 'thread-c', 'open')
    seedThreadMember(db, 'thread-c', 'owner', 'owner')
    seedThreadMember(db, 'thread-c', 'direct-member')
    seedThreadMember(db, 'thread-c', 'direct-disabled')
    seedThreadTask(db, 'thread-c', 'C')

    seedThread(db, 'thread-c-and-d', 'open')
    seedThreadMember(db, 'thread-c-and-d', 'owner', 'owner')
    seedThreadTask(db, 'thread-c-and-d', 'C')
    seedThreadTask(db, 'thread-c-and-d', 'D')

    const cAudience = activeAudienceUserIds(db, 'thread-c')
    assert.deepEqual([...cAudience].sort(), ['a-viewer', 'b-viewer', 'c-viewer', 'direct-member', 'owner'])
    const unionAudience = activeAudienceUserIds(db, 'thread-c-and-d')
    assert.deepEqual([...unionAudience].sort(), ['a-viewer', 'b-viewer', 'c-viewer', 'd-viewer', 'owner'])

    const cViewers = threadTaskViewers(db, 'thread-c')
    assert.deepEqual(cViewers.map(user => user.id), ['a-viewer', 'b-viewer', 'c-viewer'])
    for (const user of cViewers) {
      assert.deepEqual(Object.keys(user).sort(), ['createdAt', 'displayName', 'email', 'id', 'username'])
      assert.equal('phone' in user, false)
      assert.equal('systemRole' in user, false)
      assert.equal('taskId' in user, false)
      assert.equal('title' in user, false)
    }

    const beforeSiblingMutation = [...cAudience].sort()
    db.prepare(`INSERT INTO task_members (task_id, user_id, role, joined_at) VALUES ('D', 'e-viewer', 'member', ?)`)
      .run('2024-01-03T00:00:00.000Z')
    assert.deepEqual([...activeAudienceUserIds(db, 'thread-c')].sort(), beforeSiblingMutation)
    assert.deepEqual([...activeAudienceUserIds(db, 'thread-c-and-d')].sort(), ['a-viewer', 'b-viewer', 'c-viewer', 'd-viewer', 'e-viewer', 'owner'])
  } finally {
    db.close()
  }
})

function insertAudit(
  db: RelayDatabase,
  id: string,
  actorId: string,
  action: string,
  objectType: string,
  objectId: string,
  metadata: Record<string, unknown>,
  createdAt: string,
): void {
  db.prepare(`
    INSERT INTO audit_events (id, actor_id, action, object_type, object_id, metadata_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, actorId, action, objectType, objectId, JSON.stringify(metadata), createdAt)
}

test('queryAuditEvents paginates timestamp ties, filters, preserves disabled actors, and redacts task IDs', () => {
  const db = openDatabase(':memory:')
  try {
    seedUser(db, { id: 'actor', username: 'actor-name', displayName: 'Actor Name' })
    seedUser(db, { id: 'disabled-actor', username: 'disabled-name', displayName: 'Disabled Name', disabledAt: '2024-01-02T00:00:00.000Z' })
    seedUser(db, { id: 'viewer', username: 'viewer-name', displayName: 'Viewer Name' })
    seedTask(db, 'visible-task', null, 'visible-task', 'actor')
    seedTask(db, 'hidden-task', null, 'hidden-task', 'actor')
    seedTaskMember(db, 'visible-task', 'viewer')

    insertAudit(db, 'aud_new', 'actor', 'thread.created', 'thread', 'thread-1', { order: 'new' }, '2024-01-01T00:00:01.000Z')
    insertAudit(db, 'aud_z', 'actor', 'thread.mode_changed', 'thread', 'thread-1', { order: 'z' }, '2024-01-01T00:00:00.000Z')
    insertAudit(db, 'aud_y', 'actor', 'thread.member_auto_joined', 'thread', 'thread-1', { order: 'y' }, '2024-01-01T00:00:00.000Z')
    insertAudit(db, 'aud_a', 'actor', 'thread.updated', 'thread', 'thread-1', { order: 'old' }, '2023-12-31T23:59:59.000Z')
    insertAudit(db, 'aud_disabled', 'disabled-actor', 'thread.updated', 'thread', 'thread-disabled', {}, '2024-01-03T00:00:00.000Z')
    insertAudit(db, 'aud_filter', 'actor', 'thread.mode_changed', 'thread', 'thread-filter', {}, '2024-01-04T00:00:00.000Z')
    insertAudit(db, 'aud_filter-other', 'actor', 'thread.member_auto_joined', 'thread', 'thread-filter', {}, '2024-01-03T00:00:00.000Z')
    insertAudit(db, 'aud_redact', 'actor', 'thread.updated', 'thread', 'thread-redact', {
      taskId: 'visible-task', fromTaskId: 'hidden-task', toTaskId: 'missing-task', keep: 'value',
    }, '2024-01-05T00:00:00.000Z')

    const first = queryAuditEvents(db, { objectType: 'thread', objectId: 'thread-1', limit: 2 })
    assert.deepEqual(first.items.map(item => item.id), ['aud_new', 'aud_z'])
    assert.ok(first.nextCursor)
    const second = queryAuditEvents(db, { objectType: 'thread', objectId: 'thread-1', limit: 2, cursor: first.nextCursor! })
    assert.deepEqual(second.items.map(item => item.id), ['aud_y', 'aud_a'])
    assert.equal(second.nextCursor, null)

    const filtered = queryAuditEvents(db, { objectType: 'thread', objectId: 'thread-filter', action: 'thread.mode_changed' })
    assert.deepEqual(filtered.items.map(item => item.id), ['aud_filter'])
    assert.equal(queryAuditEvents(db, { objectType: 'thread', objectId: 'thread-filter', limit: 0 }).items.length, 1)

    const disabledActor = queryAuditEvents(db, { objectType: 'thread', objectId: 'thread-disabled' }).items[0]
    assert.deepEqual(disabledActor.actor, { id: 'disabled-actor', username: 'disabled-name', displayName: 'Disabled Name' })

    assert.throws(() => queryAuditEvents(db, { objectType: 'thread', cursor: 'not-a-cursor' }), error => {
      const candidate = error as { status?: number; code?: string; message?: string }
      return candidate.status === 400 && candidate.code === 'invalid_request' && candidate.message === 'Invalid audit cursor'
    })
    const malformedCursor = Buffer.from(JSON.stringify({ createdAt: 'bad' })).toString('base64url')
    assert.throws(() => queryAuditEvents(db, { objectType: 'thread', cursor: malformedCursor }), /Invalid audit cursor/)

    const original = { taskId: 'visible-task', fromTaskId: 'hidden-task', toTaskId: 'missing-task', keep: 'value' }
    const redacted = redactThreadAuditMetadata(db, 'viewer', original)
    assert.deepEqual(original, { taskId: 'visible-task', fromTaskId: 'hidden-task', toTaskId: 'missing-task', keep: 'value' })
    assert.deepEqual(redacted, { taskId: 'visible-task', fromTaskId: '[hidden]', toTaskId: '[hidden]', keep: 'value' })

    const redactedEvent = queryAuditEvents(db, {
      objectType: 'thread', objectId: 'thread-redact',
      redactMetadata: metadata => redactThreadAuditMetadata(db, 'viewer', metadata),
    }).items[0]
    assert.deepEqual(redactedEvent.metadata, redacted)
  } finally {
    db.close()
  }
})
