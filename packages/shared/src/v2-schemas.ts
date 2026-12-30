import { z } from 'zod'
import {
  handoffPacketV1Schema,
  nodeAttachmentInputSchema,
  nodeFileSchema,
  nodeSummarySchema,
  threadLiveStateSchema,
  threadMemberSchema,
  threadNodeSchema,
  threadStatusSchema,
  userSchema,
  usernameSchema,
} from './schemas.js'

const id = z.string().min(1)
const text = z.string().trim().min(1)
const seq = z.number().int().positive()
const cursor = z.number().int().nonnegative()
const timestamp = z.iso.datetime()

export const systemRoleSchema = z.enum(['user', 'system_admin'])
export type SystemRole = z.infer<typeof systemRoleSchema>

export const discussionModeSchema = z.enum(['open', 'private'])
export type DiscussionMode = z.infer<typeof discussionModeSchema>

export const taskRoleSchema = z.enum(['admin', 'member'])
export type TaskRole = z.infer<typeof taskRoleSchema>

export const passwordSchema = z.string().min(8).max(128)
export type Password = z.infer<typeof passwordSchema>

export const emailSchema = z.string().trim().email().max(254)
export type Email = z.infer<typeof emailSchema>

export const phoneSchema = z.string().trim().regex(/^[+0-9][0-9 -]{4,31}$/)
export type Phone = z.infer<typeof phoneSchema>

export const passwordLoginSchema = z.strictObject({
  identifier: z.string().trim().min(1).max(254),
  password: z.string().min(1).max(128),
})
export type PasswordLogin = z.infer<typeof passwordLoginSchema>

export const v2MeUserSchema = z.strictObject({
  id,
  username: usernameSchema,
  displayName: text,
  email: z.email().nullable(),
  emailVerified: z.boolean(),
  systemRole: systemRoleSchema,
  createdAt: timestamp,
})
export type V2MeUser = z.infer<typeof v2MeUserSchema>

export const v2MeResponseSchema = z.strictObject({ user: v2MeUserSchema })
export type V2MeResponse = z.infer<typeof v2MeResponseSchema>

export const updateMeV2Schema = z.strictObject({ displayName: text.max(80) })
export type UpdateMeV2 = z.infer<typeof updateMeV2Schema>

export const changePasswordSchema = z.strictObject({
  currentPassword: z.string().min(1).max(128),
  newPassword: passwordSchema,
})
export type ChangePassword = z.infer<typeof changePasswordSchema>

export const v2DirectoryUserSchema = userSchema
export type V2DirectoryUser = z.infer<typeof v2DirectoryUserSchema>

export const v2UsersResponseSchema = z.strictObject({ users: z.array(v2DirectoryUserSchema) })
export type V2UsersResponse = z.infer<typeof v2UsersResponseSchema>

export const adminUserSchema = z.strictObject({
  id,
  username: usernameSchema,
  displayName: text,
  email: z.email().nullable(),
  emailVerified: z.boolean(),
  phone: z.string().nullable(),
  systemRole: systemRoleSchema,
  disabledAt: timestamp.nullable(),
  createdAt: timestamp,
})
export type AdminUser = z.infer<typeof adminUserSchema>

export const adminUserResponseSchema = z.strictObject({ user: adminUserSchema })
export type AdminUserResponse = z.infer<typeof adminUserResponseSchema>

export const adminUsersResponseSchema = z.strictObject({ users: z.array(adminUserSchema) })
export type AdminUsersResponse = z.infer<typeof adminUsersResponseSchema>

export const adminCreateUserSchema = z.strictObject({
  username: usernameSchema,
  displayName: text.max(80),
  email: emailSchema,
  phone: phoneSchema.nullable().optional(),
  password: passwordSchema,
  systemRole: systemRoleSchema.optional(),
})
export type AdminCreateUser = z.infer<typeof adminCreateUserSchema>

export const adminUpdateUserSchema = z.strictObject({
  displayName: text.max(80).optional(),
  email: emailSchema.optional(),
  phone: phoneSchema.nullable().optional(),
  disabled: z.boolean().optional(),
  systemRole: systemRoleSchema.optional(),
}).refine(
  value => value.displayName !== undefined || value.email !== undefined || value.phone !== undefined ||
    value.disabled !== undefined || value.systemRole !== undefined,
  'Provide at least one field to update',
)
export type AdminUpdateUser = z.infer<typeof adminUpdateUserSchema>

export const adminResetPasswordSchema = z.strictObject({ newPassword: passwordSchema })
export type AdminResetPassword = z.infer<typeof adminResetPasswordSchema>

export const taskTitleSchema = z.string().trim().min(1).max(120)
export type TaskTitle = z.infer<typeof taskTitleSchema>

export const taskDescriptionSchema = z.string().trim().max(2000)
export type TaskDescription = z.infer<typeof taskDescriptionSchema>

export const v2TaskRefSchema = z.strictObject({
  id,
  parentTaskId: id.nullable(),
  title: taskTitleSchema,
})
export type V2TaskRef = z.infer<typeof v2TaskRefSchema>

export const v2TaskSummarySchema = z.strictObject({
  id,
  parentTaskId: id.nullable(),
  title: taskTitleSchema,
  description: z.string().nullable(),
  effectiveRole: taskRoleSchema,
  localRole: taskRoleSchema.nullable(),
  memberCount: cursor,
  threadCount: cursor,
  createdBy: id,
  createdAt: timestamp,
  updatedAt: timestamp,
})
export type V2TaskSummary = z.infer<typeof v2TaskSummarySchema>

export const v2TaskMemberSchema = z.strictObject({
  taskId: id,
  userId: id,
  role: taskRoleSchema,
  joinedAt: timestamp,
  user: v2DirectoryUserSchema,
})
export type V2TaskMember = z.infer<typeof v2TaskMemberSchema>

export const v2TaskCapabilitiesSchema = z.strictObject({
  canCreateChild: z.boolean(),
  canEdit: z.boolean(),
  canManageMembers: z.boolean(),
  canCreateThread: z.boolean(),
})
export type V2TaskCapabilities = z.infer<typeof v2TaskCapabilitiesSchema>

export const v2TasksListResponseSchema = z.strictObject({
  tasks: z.array(v2TaskSummarySchema),
  truncated: z.boolean(),
})
export type V2TasksListResponse = z.infer<typeof v2TasksListResponseSchema>

export const v2TaskResponseSchema = z.strictObject({ task: v2TaskSummarySchema })
export type V2TaskResponse = z.infer<typeof v2TaskResponseSchema>

export const v2TaskMembersResponseSchema = z.strictObject({ members: z.array(v2TaskMemberSchema) })
export type V2TaskMembersResponse = z.infer<typeof v2TaskMembersResponseSchema>

export const createTaskSchema = z.strictObject({
  parentTaskId: id.nullable().optional(),
  title: taskTitleSchema,
  description: taskDescriptionSchema.nullable().optional(),
})
export type CreateTask = z.infer<typeof createTaskSchema>

export const updateTaskSchema = z.strictObject({
  title: taskTitleSchema.optional(),
  description: taskDescriptionSchema.nullable().optional(),
}).refine(value => value.title !== undefined || value.description !== undefined, 'Provide title or description')
export type UpdateTask = z.infer<typeof updateTaskSchema>

export const upsertTaskMemberSchema = z.strictObject({ userId: id, role: taskRoleSchema })
export type UpsertTaskMember = z.infer<typeof upsertTaskMemberSchema>

export const v2ThreadCapabilitiesSchema = z.strictObject({
  canView: z.boolean(),
  canReply: z.boolean(),
  canAppendHandoff: z.boolean(),
  canUpload: z.boolean(),
  canReplaceFile: z.boolean(),
  canManageMembers: z.boolean(),
  canManageMounts: z.boolean(),
  canEditTitle: z.boolean(),
  canChangeStatus: z.boolean(),
  canTransferOwner: z.boolean(),
  canChangeMode: z.boolean(),
})
export type V2ThreadCapabilities = z.infer<typeof v2ThreadCapabilitiesSchema>

export const v2ThreadTaskMountSchema = z.strictObject({
  taskId: id,
  title: taskTitleSchema,
  path: z.array(v2TaskRefSchema),
  attachedAt: timestamp,
})
export type V2ThreadTaskMount = z.infer<typeof v2ThreadTaskMountSchema>

export const v2ThreadSchema = z.strictObject({
  id,
  title: text,
  createdBy: id,
  status: threadStatusSchema,
  discussionMode: discussionModeSchema,
  membershipRevision: seq,
  mountRevision: seq,
  latestSeq: cursor,
  lastReadSeq: cursor,
  unreadCount: cursor,
  hasUnreadMention: z.boolean(),
  latestNodeSummary: nodeSummarySchema.nullable(),
  members: z.array(threadMemberSchema),
  viewers: z.array(v2DirectoryUserSchema).optional(),
  tasks: z.array(v2ThreadTaskMountSchema),
  hasHiddenTasks: z.boolean(),
  capabilities: v2ThreadCapabilitiesSchema,
  liveState: threadLiveStateSchema,
  createdAt: timestamp,
  updatedAt: timestamp,
})
export type V2Thread = z.infer<typeof v2ThreadSchema>

export const v2ThreadResponseSchema = z.strictObject({ thread: v2ThreadSchema })
export type V2ThreadResponse = z.infer<typeof v2ThreadResponseSchema>

export const v2ThreadsResponseSchema = z.strictObject({
  threads: z.array(v2ThreadSchema),
  truncated: z.boolean().optional(),
})
export type V2ThreadsResponse = z.infer<typeof v2ThreadsResponseSchema>

export const v2ThreadDetailResponseSchema = v2ThreadResponseSchema.extend({
  nodes: z.array(threadNodeSchema),
  files: z.array(nodeFileSchema),
})
export type V2ThreadDetailResponse = z.infer<typeof v2ThreadDetailResponseSchema>

export const v2TaskDetailResponseSchema = z.strictObject({
  task: v2TaskSummarySchema,
  ancestors: z.array(v2TaskRefSchema),
  children: z.array(v2TaskSummarySchema),
  members: z.array(v2TaskMemberSchema),
  threads: z.array(v2ThreadSchema),
  threadsTruncated: z.boolean(),
  capabilities: v2TaskCapabilitiesSchema,
})
export type V2TaskDetailResponse = z.infer<typeof v2TaskDetailResponseSchema>

export const updateThreadV2Schema = z.strictObject({
  title: text.optional(),
  status: threadStatusSchema.optional(),
  discussionMode: discussionModeSchema.optional(),
}).refine(
  value => value.title !== undefined || value.status !== undefined || value.discussionMode !== undefined,
  'Provide title, status, or discussionMode',
)
export type UpdateThreadV2 = z.infer<typeof updateThreadV2Schema>

export const requestTargetsSchema = z.array(z.strictObject({ askIndex: z.number().int().nonnegative(), userIds: z.array(id) }))
const v2AppendNodeFields = {
  resolveTargetIds: z.array(id).optional(),
  attachments: z.array(nodeAttachmentInputSchema).optional(),
  expectedMemberIds: z.array(id).optional(),
  expectedRecipientIds: z.array(id).optional(),
  expectedMembershipRevision: seq.optional(),
  expectedMountRevision: seq.optional(),
  replyToSeq: seq.optional(),
  mentions: z.array(id).optional(),
  fileIds: z.array(id).optional(),
}

export const appendNodeV2Schema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...v2AppendNodeFields,
    requestTargets: requestTargetsSchema.optional(),
    consumeDraftId: id.optional(),
    expectedDraftRevision: z.number().int().positive().optional(),
    expectedLatestHandoffSeq: z.number().int().nonnegative().optional(),
    kind: z.literal('handoff'),
    bodyText: z.string().optional(),
    packet: handoffPacketV1Schema,
  }),
  z.strictObject({
    ...v2AppendNodeFields,
    kind: z.literal('note'),
    bodyText: z.string().refine(value => value.trim().length > 0, 'Must contain text'),
  }),
]).refine(input => !input.fileIds || !input.attachments, {
  path: ['attachments'],
  message: 'Use fileIds or attachments, not both',
}).refine(input => {
  const ids = input.fileIds ?? input.attachments?.map(item => item.fileId) ?? []
  return new Set(ids).size === ids.length
}, {
  path: ['attachments'],
  message: 'Duplicate attachment',
})
export type AppendNodeV2 = z.infer<typeof appendNodeV2Schema>

export const v2NodeResponseSchema = z.strictObject({
  node: threadNodeSchema,
  autoJoined: z.boolean().optional(),
})
export type V2NodeResponse = z.infer<typeof v2NodeResponseSchema>

export const auditActionSchema = z.enum([
  'user.created',
  'user.updated',
  'user.disabled',
  'user.enabled',
  'user.role_changed',
  'user.password_changed',
  'user.password_reset',
  'task.created',
  'task.updated',
  'task.member_upserted',
  'task.member_removed',
  'thread.created',
  'thread.updated',
  'thread.mode_changed',
  'thread.member_added',
  'thread.member_auto_joined',
  'thread.member_removed',
  'thread.owner_transferred',
  'thread.task_attached',
  'thread.task_detached',
  'thread.task_moved',
  'request.responded',
  'request.withdrawn',
])
export type AuditActionV2 = z.infer<typeof auditActionSchema>

export const v2AuditActorSchema = z.strictObject({
  id,
  username: usernameSchema,
  displayName: text,
})
export type V2AuditActor = z.infer<typeof v2AuditActorSchema>

export const v2AuditEventSchema = z.strictObject({
  id,
  actorId: id,
  actor: v2AuditActorSchema,
  action: auditActionSchema,
  objectType: z.enum(['user', 'task', 'thread']),
  objectId: id,
  metadata: z.record(z.string(), z.unknown()),
  createdAt: timestamp,
})
export type V2AuditEvent = z.infer<typeof v2AuditEventSchema>

export const v2AuditEventsResponseSchema = z.strictObject({
  items: z.array(v2AuditEventSchema),
  nextCursor: z.string().nullable(),
})
export type V2AuditEventsResponse = z.infer<typeof v2AuditEventsResponseSchema>

export const listAuditQuerySchema = z.strictObject({
  limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(200)).default(50),
  cursor: text.optional(),
  action: auditActionSchema.optional(),
  objectId: id.optional(),
})
export type ListAuditQuery = z.infer<typeof listAuditQuerySchema>

export const listThreadsV2QuerySchema = z.strictObject({
  status: threadStatusSchema.optional(),
  taskId: id.optional(),
  includeSubtree: z.enum(['true', 'false']).transform(value => value === 'true').optional(),
})
export type ListThreadsV2Query = z.infer<typeof listThreadsV2QuerySchema>

export const transferOwnerSchema = z.strictObject({ newOwnerUserId: id })
export type TransferOwner = z.infer<typeof transferOwnerSchema>

export const attachThreadTaskSchema = z.strictObject({ taskId: id })
export type AttachThreadTask = z.infer<typeof attachThreadTaskSchema>

export const moveThreadTaskSchema = z.strictObject({ fromTaskId: id, toTaskId: id })
export type MoveThreadTask = z.infer<typeof moveThreadTaskSchema>

export const v2ThreadMountsResponseSchema = z.strictObject({
  tasks: z.array(v2ThreadTaskMountSchema),
  hasHiddenTasks: z.boolean(),
  mountRevision: seq,
})
export type V2ThreadMountsResponse = z.infer<typeof v2ThreadMountsResponseSchema>

export const createThreadV2Schema = z.strictObject({
  taskId: id,
  title: text,
  memberIds: z.array(id).optional(),
  discussionMode: discussionModeSchema.optional(),
  expectedRecipientIds: z.array(id).optional(),
  initialNode: appendNodeV2Schema.optional(),
})
export type CreateThreadV2 = z.infer<typeof createThreadV2Schema>


export const inboxQuerySchema = z.object({ tab: z.enum(['waiting','sent']).default('waiting'), limit: z.coerce.number().int().min(1).max(100).default(50) })
export const inboxItemSchema = z.strictObject({
  threadId: id, threadTitle: text, nodeSeq: seq, askIndex: z.number().int().nonnegative(),
  latestHandoffSeq: seq, requesterName: text, promptText: text,
  targets: z.array(z.strictObject({
    id, userId: id, displayName: text, status: z.enum(['open','blocked','responded','withdrawn']),
    replyNodeSeq: seq.nullable(), resolvedAt: z.string().nullable(),
  })),
})
export const v2InboxResponseSchema = z.strictObject({
  waitingCount: z.number().int().nonnegative(), sentOpenCount: z.number().int().nonnegative(), items: z.array(inboxItemSchema),
})
export type V2InboxResponse = z.infer<typeof v2InboxResponseSchema>
