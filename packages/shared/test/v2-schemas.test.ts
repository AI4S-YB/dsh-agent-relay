import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  adminCreateUserSchema, adminResetPasswordSchema, adminUpdateUserSchema, adminUserResponseSchema,
  adminUserSchema, adminUsersResponseSchema, appendNodeSchema, appendNodeV2Schema, attachThreadTaskSchema, auditActionSchema,
  authModeSchema,
  changePasswordSchema, createTaskSchema, createThreadSchema, createThreadV2Schema, discussionModeSchema,
  emailSchema, listAuditQuerySchema, listThreadsV2QuerySchema, moveThreadTaskSchema, passwordLoginSchema, passwordSchema,
  phoneSchema, systemRoleSchema, taskDescriptionSchema, taskRoleSchema, taskTitleSchema, threadSchema,
  transferOwnerSchema, updateMeV2Schema, updateTaskSchema, updateThreadSchema, updateThreadV2Schema, upsertTaskMemberSchema, userSchema,
  v2AuditActorSchema, v2AuditEventSchema, v2AuditEventsResponseSchema, v2DirectoryUserSchema, v2MeResponseSchema, v2MeUserSchema,
  v2NodeResponseSchema, v2TaskCapabilitiesSchema, v2TaskDetailResponseSchema,
  v2TaskMembersResponseSchema, v2TaskMemberSchema, v2TaskRefSchema, v2TaskResponseSchema, v2TaskSummarySchema,
  v2TasksListResponseSchema, v2ThreadCapabilitiesSchema, v2ThreadDetailResponseSchema, v2ThreadMountsResponseSchema,
  v2ThreadResponseSchema, v2ThreadSchema, v2ThreadTaskMountSchema, v2ThreadsResponseSchema, v2UsersResponseSchema,
} from '../src/index.js'

const at = '2026-01-01T00:00:00.000Z'
const user = { id: 'user_1', username: 'user_1', displayName: 'User One', email: 'user@example.com', createdAt: at }
const member = { threadId: 'thread_1', userId: user.id, role: 'owner' as const, lastReadSeq: 0, joinedAt: at, user }
const summary = {
  seq: 1, kind: 'note' as const, authorId: user.id, authorDisplayName: user.displayName,
  preview: 'hello', createdAt: at,
}
const liveState = {
  latestHandoffSeq: 0, latestConclusion: null, activeLocked: [], activeOpenAssumptions: [], ruledOut: [], latestFiles: [],
}
const ref = { id: 'task_1', parentTaskId: null, title: 'Task one' }
const task = {
  id: ref.id, parentTaskId: null, title: ref.title, description: null, effectiveRole: 'admin' as const,
  localRole: 'admin' as const, memberCount: 1, threadCount: 1, createdBy: user.id, createdAt: at, updatedAt: at,
}
const taskMember = { taskId: ref.id, userId: user.id, role: 'admin' as const, joinedAt: at, user }
const taskCapabilities = { canCreateChild: true, canEdit: true, canManageMembers: true, canCreateThread: true }
const threadCapabilities = {
  canView: true, canReply: true, canAppendHandoff: true, canUpload: true, canReplaceFile: true,
  canManageMembers: true, canManageMounts: true, canEditTitle: true, canChangeStatus: true,
  canTransferOwner: true, canChangeMode: false,
}
const mount = { taskId: ref.id, title: ref.title, path: [ref], attachedAt: at }
const thread = {
  id: 'thread_1', title: 'Thread one', createdBy: user.id, status: 'open' as const, discussionMode: 'private' as const,
  membershipRevision: 1, mountRevision: 1, latestSeq: 1, lastReadSeq: 0, unreadCount: 1, hasUnreadMention: false,
  latestNodeSummary: summary, members: [member], tasks: [mount], hasHiddenTasks: false,
  capabilities: threadCapabilities, liveState, createdAt: at, updatedAt: at,
}
const node = {
  id: 'node_1', threadId: thread.id, seq: 1, authorId: user.id, author: user, replyToSeq: null,
  mentions: [], createdAt: at, files: [], kind: 'note' as const, bodyText: 'hello', packet: null,
}
const adminUser = {
  id: user.id, username: user.username, displayName: user.displayName, email: user.email,
  emailVerified: true, phone: null, systemRole: 'user' as const, disabledAt: null, createdAt: at,
}

test('v2 primitive and account schemas enforce exact constraints', () => {
  assert.deepEqual(systemRoleSchema.parse('system_admin'), 'system_admin')
  assert.deepEqual(discussionModeSchema.parse('private'), 'private')
  assert.deepEqual(taskRoleSchema.parse('member'), 'member')
  assert.equal(passwordSchema.parse('  eight   '), '  eight   ')
  assert.equal(emailSchema.parse(' user@example.com '), 'user@example.com')
  assert.equal(phoneSchema.parse(' +1 555-0100 '), '+1 555-0100')
  assert.deepEqual(passwordLoginSchema.parse({ identifier: ' user ', password: 'secret' }), { identifier: 'user', password: 'secret' })
  assert.deepEqual(v2MeUserSchema.parse({ ...user, emailVerified: true, systemRole: 'user' }), {
    ...user, emailVerified: true, systemRole: 'user',
  })
  assert.deepEqual(v2MeResponseSchema.parse({ user: { ...user, emailVerified: true, systemRole: 'user' } }).user.id, user.id)
  assert.deepEqual(updateMeV2Schema.parse({ displayName: ' Updated ' }), { displayName: 'Updated' })
  assert.deepEqual(changePasswordSchema.parse({ currentPassword: 'old', newPassword: 'newpass8' }).newPassword, 'newpass8')
  assert.deepEqual(v2DirectoryUserSchema.parse(user), user)
  assert.deepEqual(v2UsersResponseSchema.parse({ users: [user] }).users, [user])
  assert.equal(v2MeUserSchema.safeParse({ ...user, phone: null }).success, false)
  assert.equal(updateMeV2Schema.safeParse({ displayName: 'User', email: 'user@example.com' }).success, false)
})

test('v2 admin user schemas parse valid data and reject empty updates', () => {
  assert.deepEqual(adminUserSchema.parse(adminUser), adminUser)
  assert.deepEqual(adminUserResponseSchema.parse({ user: adminUser }).user, adminUser)
  assert.deepEqual(adminUsersResponseSchema.parse({ users: [adminUser] }).users, [adminUser])
  assert.deepEqual(adminCreateUserSchema.parse({
    username: 'new_user', displayName: 'New User', email: 'new@example.com', password: 'password8',
  }).username, 'new_user')
  assert.deepEqual(adminUpdateUserSchema.parse({ phone: null }), { phone: null })
  assert.deepEqual(adminResetPasswordSchema.parse({ newPassword: 'password8' }).newPassword, 'password8')
  assert.equal(adminUpdateUserSchema.safeParse({}).success, false)
  assert.equal(adminUserSchema.safeParse({ ...adminUser, phone: '+1 555-0100' }).success, true)
})

test('v2 task schemas cover refs, summaries, members, requests, and responses', () => {
  assert.deepEqual(v2TaskRefSchema.parse(ref), ref)
  assert.deepEqual(v2TaskSummarySchema.parse(task), task)
  assert.deepEqual(v2TaskMemberSchema.parse(taskMember), taskMember)
  assert.deepEqual(v2TaskCapabilitiesSchema.parse(taskCapabilities), taskCapabilities)
  assert.deepEqual(v2TasksListResponseSchema.parse({ tasks: [task], truncated: false }).tasks, [task])
  assert.deepEqual(v2TaskResponseSchema.parse({ task }).task, task)
  assert.deepEqual(v2TaskMembersResponseSchema.parse({ members: [taskMember] }).members, [taskMember])
  assert.equal(taskTitleSchema.parse(' Task title '), 'Task title')
  assert.equal(taskDescriptionSchema.parse(' Description '), 'Description')
  assert.deepEqual(createTaskSchema.parse({ title: 'Task title' }), { title: 'Task title' })
  assert.deepEqual(createTaskSchema.parse({ parentTaskId: null, title: 'Task title', description: null }), {
    parentTaskId: null, title: 'Task title', description: null,
  })
  assert.deepEqual(updateTaskSchema.parse({ description: null }), { description: null })
  assert.deepEqual(upsertTaskMemberSchema.parse({ userId: user.id, role: 'member' }), { userId: user.id, role: 'member' })
  assert.equal(updateTaskSchema.safeParse({}).success, false)
})

test('v2 thread schemas cover capabilities, mounts, details, queries, and mutations', () => {
  assert.deepEqual(v2ThreadCapabilitiesSchema.parse(threadCapabilities), threadCapabilities)
  assert.deepEqual(v2ThreadTaskMountSchema.parse(mount), mount)
  assert.deepEqual(v2ThreadSchema.parse(thread), thread)
  assert.deepEqual(v2ThreadSchema.parse({ ...thread, viewers: [user] }).viewers, [user])
  assert.deepEqual(v2ThreadResponseSchema.parse({ thread }).thread, thread)
  assert.deepEqual(v2ThreadsResponseSchema.parse({ threads: [thread] }).threads, [thread])
  assert.deepEqual(v2ThreadDetailResponseSchema.parse({ thread, nodes: [node], files: [] }).nodes, [node])
  assert.deepEqual(v2TaskDetailResponseSchema.parse({
    task, ancestors: [ref], children: [task], members: [taskMember], threads: [thread],
    threadsTruncated: false, capabilities: taskCapabilities,
  }).task, task)
  const guarded = { taskId: ref.id, title: 'Thread one', expectedRecipientIds: ['user_1'] }
  assert.deepEqual(createThreadV2Schema.parse(guarded), guarded)
  assert.equal(createThreadV2Schema.safeParse({ ...guarded, audienceHash: 'unknown' }).success, false)
  assert.deepEqual(createThreadV2Schema.parse({ taskId: ref.id, title: 'Thread one' }), {
    taskId: ref.id, title: 'Thread one',
  })
  assert.deepEqual(createThreadV2Schema.parse({ taskId: ref.id, title: 'Thread one', discussionMode: 'open' }).discussionMode, 'open')
  assert.deepEqual(updateThreadV2Schema.parse({ discussionMode: 'open' }), { discussionMode: 'open' })
  assert.equal(updateThreadV2Schema.safeParse({}).success, false)
  assert.equal(updateThreadV2Schema.safeParse({ unknown: true }).success, false)
  assert.deepEqual(appendNodeV2Schema.parse({
    kind: 'note', bodyText: 'note', expectedRecipientIds: ['user_1'], expectedMembershipRevision: 2,
    expectedMountRevision: 3,
  }), {
    kind: 'note', bodyText: 'note', expectedRecipientIds: ['user_1'], expectedMembershipRevision: 2,
    expectedMountRevision: 3,
  })
  const handoffPacket = { schemaVersion: 1 as const, conclusion: 'done' }
  const parsedHandoff = appendNodeV2Schema.parse({
    kind: 'handoff', packet: handoffPacket, expectedMemberIds: ['user_1'], mentions: ['user_1'],
  })
  assert.equal(parsedHandoff.kind, 'handoff')
  if (parsedHandoff.kind === 'handoff') assert.deepEqual(parsedHandoff.packet, handoffPacket)
  assert.equal(appendNodeV2Schema.safeParse({ kind: 'note', bodyText: 'note', fileIds: ['file_1'], attachments: [] }).success, false)
  assert.equal(appendNodeV2Schema.safeParse({
    kind: 'note', bodyText: 'note', attachments: [{ fileId: 'file_1' }, { fileId: 'file_1' }],
  }).success, false)
  assert.equal(appendNodeV2Schema.safeParse({ kind: 'note', bodyText: 'note', viewers: [] }).success, false)
  assert.deepEqual(v2NodeResponseSchema.parse({ node, autoJoined: true }), { node, autoJoined: true })
  assert.deepEqual(listAuditQuerySchema.parse({}), { limit: 50 })
  assert.deepEqual(listAuditQuerySchema.parse({ limit: '200', action: 'thread.mode_changed', objectId: 'thread_1' }), {
    limit: 200, action: 'thread.mode_changed', objectId: 'thread_1',
  })
  assert.equal(listAuditQuerySchema.safeParse({ limit: '201' }).success, false)

  const auditActions = [
    'user.created', 'user.updated', 'user.disabled', 'user.enabled', 'user.role_changed',
    'user.password_changed', 'user.password_reset', 'task.created', 'task.updated',
    'task.member_upserted', 'task.member_removed', 'thread.created', 'thread.updated',
    'thread.mode_changed', 'thread.member_added', 'thread.member_auto_joined',
    'thread.member_removed', 'thread.owner_transferred', 'thread.task_attached',
    'thread.task_detached', 'thread.task_moved',
  ] as const
  for (const action of auditActions) assert.equal(auditActionSchema.safeParse(action).success, true)
  assert.equal(auditActionSchema.safeParse('thread.unknown').success, false)
  const auditActor = { id: user.id, username: user.username, displayName: user.displayName }
  const auditEvent = {
    id: 'audit_1', actorId: user.id, actor: auditActor, action: 'thread.mode_changed' as const,
    objectType: 'thread' as const, objectId: thread.id, metadata: { from: 'private', to: 'open' }, createdAt: at,
  }
  assert.deepEqual(v2AuditActorSchema.parse(auditActor), auditActor)
  assert.deepEqual(v2AuditEventSchema.parse(auditEvent), auditEvent)
  assert.deepEqual(v2AuditEventsResponseSchema.parse({ items: [auditEvent], nextCursor: null }), {
    items: [auditEvent], nextCursor: null,
  })
  assert.equal(v2AuditEventSchema.safeParse({ ...auditEvent, actor: { ...auditActor, email: user.email } }).success, false)

  assert.deepEqual(listThreadsV2QuerySchema.parse({ status: 'open', taskId: ref.id, includeSubtree: 'true' }), {
    status: 'open', taskId: ref.id, includeSubtree: true,
  })
  assert.deepEqual(transferOwnerSchema.parse({ newOwnerUserId: user.id }), { newOwnerUserId: user.id })
  assert.deepEqual(attachThreadTaskSchema.parse({ taskId: ref.id }), { taskId: ref.id })
  assert.deepEqual(moveThreadTaskSchema.parse({ fromTaskId: 'task_1', toTaskId: 'task_2' }), {
    fromTaskId: 'task_1', toTaskId: 'task_2',
  })
  assert.deepEqual(v2ThreadMountsResponseSchema.parse({ tasks: [mount], hasHiddenTasks: false, mountRevision: 1 }), {
    tasks: [mount], hasHiddenTasks: false, mountRevision: 1,
  })
})

test('v1 schemas remain strict while only requested compatibility fields change', () => {
  assert.equal(userSchema.safeParse({ ...user, phone: null }).success, false)
  assert.equal(authModeSchema.safeParse({
    authMode: 'password', allowSelfRegister: false, passcodeRequired: false, devHeaderEnabled: false,
  }).success, true)
  assert.equal(createThreadSchema.safeParse({ title: 'Thread one', unknown: true }).success, false)
  assert.equal(createThreadSchema.safeParse({ title: 'Thread one', taskId: 'task_1' }).success, true)
  assert.equal(appendNodeSchema.safeParse({ kind: 'note', bodyText: 'note', expectedRecipientIds: ['user_1'] }).success, false)
  assert.equal(appendNodeSchema.safeParse({ kind: 'note', bodyText: 'note', expectedMembershipRevision: 2 }).success, false)
  assert.equal(updateThreadSchema.safeParse({ title: 'Thread one', discussionMode: 'open' }).success, false)
  assert.equal(threadSchema.safeParse({ ...thread, discussionMode: 'private' }).success, false)
  assert.equal(threadSchema.safeParse({ ...thread, viewers: [] }).success, false)
})
