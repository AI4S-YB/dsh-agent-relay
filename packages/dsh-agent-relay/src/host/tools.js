import { RelayError } from './api.js'
import { handoffDraft, limit, threadId } from './contracts.js'

const writeTool = 'relay_send_handoff'
const valueSchema = { type: 'object', properties: { result: { type: 'json', required: true } }, additionalProperties: false }
const text = value => [{ type: 'text', text: value }]
const description = (type, description, required = false) => ({ type, description, ...(required ? { required: true } : {}) })
const checked = (schema, input) => {
  const result = schema.safeParse(input)
  if (!result.success) throw new RelayError('invalid_input')
  return result.data
}

function parseToolDraft(draft) {
  // Some tool callers encode the nested draft object as a JSON string.
  if (typeof draft === 'string') {
    try { draft = JSON.parse(draft) }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      throw new RelayError('invalid_input')
    }
  }
  return checked(handoffDraft, draft)
}

export function registerBusinessTools(ctx, runtime, defineTool) {
  const approvals = new WeakMap()
  const session = exec => {
    if (!exec.agent || ctx.agents.get(exec.agent.id) !== exec.agent) throw new RelayError('session_not_accessible')
    return exec.agent.session.id
  }
  ctx.on('tools/pre-execute', async (exec, next) => {
    const downstream = await next()
    if (exec.name !== writeTool || ['deny', 'cancel'].includes(downstream.kind)) return downstream
    if (!exec.token) return { kind: 'deny', reason: '无法确认当前工具调用。' }
    try {
      session(exec)
      const plan = await runtime.prepare(exec.agent, parseToolDraft(exec.arguments.draft), exec.signal)
      approvals.set(exec.token, plan)
      const { title, discussionMode, tasks, hasHiddenTasks, recipients, viewers, willAutoJoin, taskScopeNotice,
        conclusion, excerptsCount, attachments, refs, privacyNotice } = plan.preview
      const packet = plan.draft.packet
      const names = ids => ids?.map(id => ([...recipients, ...viewers].find(user => user.id === id)?.displayName ?? '本人') + ' (' + id + ')').join('、') || '无'
      const targets = (packet.ask ?? []).flatMap(item => item.toUserIds ?? [])
      const modeLabel = discussionMode === 'open' ? '任务成员可参与' : '仅成员可发言'
      return { kind: 'ask', reason: [
        '即将发送交接到「' + title + '」' + (plan.draft.kind === 'append' ? '（' + plan.draft.threadId + ' · ' + modeLabel + '）' : '（新议题 · ' + modeLabel + '）'),
        '所属任务：' + (tasks.map(task => task.title).join('、') || '无') + (hasHiddenTasks ? '（含未展示任务）' : ''),
        '可见范围 · 直属成员（含发送者）：' + (recipients.map(user => user.displayName + ' @' + user.username).join('、') || '无'),
        '任务继承可见：' + (viewers.map(user => user.displayName + ' @' + user.username).join('、') || '无'),
        ...(taskScopeNotice ? [taskScopeNotice] : []),
        '通知对象 · @ 提及：' + names([...new Set([...(plan.draft.mentions ?? []), ...targets])]),
        '处理对象：' + names([...new Set(targets)]),
        ...(packet.ask ?? []).map(item => '请求 [' + names(item.toUserIds) + '] ' + item.text),
        ...(packet.locked ?? []).map(item => '已定边界：' + item),
        ...(packet.openAssumptions ?? []).map(item => '待核实假设：' + item),
        ...(packet.ruledOut ?? []).map(item => '已排除：' + item.option + ' · ' + item.rejectedBecause),
        ...(packet.supersedes ?? []).map(item => '取代 #' + item.targetSeq + ' · ' + item.whatChanged),
        ...(packet.excerpts ?? []).map(item => item.speaker + ' · ' + item.label + '：' +
          item.content.slice(0, 240) + (item.content.length > 240 ? '…' : '')),
        ...(willAutoJoin ? ['注意：您当前通过任务可见，批准后将自动加入本议题直属成员。'] : []),
        '结论：' + conclusion, '摘录：' + excerptsCount + ' 条',
        ...attachments.map((file, index) => ['附件 ' + plan.attachments[index].path, file.sizeBytes + ' B',
          file.replacesLabel ? '替换 ' + file.replacesLabel + ' (' + file.replacesFileId + ')' : '新文件', file.note,
          file.unchanged && '内容未变化', file.staleTip && '目标已过期'].filter(Boolean).join(' · ')),
        ...refs.map(ref => '未复制路径引用 ' + [ref.host, ref.path, ref.label, ref.note].filter(Boolean).join(' · ')), privacyNotice,
      ].join('\n') }
    } catch (error) {
      return exec.signal.aborted ? { kind: 'cancel' } : { kind: 'deny', reason: '无法准备交接（' + (error instanceof RelayError ? error.code : 'operation_failed') + '）。' }
    }
  })
  ctx.effect(() => ctx.tools.guard(exec => {
    if (exec.name === writeTool && approvals.get(exec.token)?.agent !== exec.agent) return '需要核对并确认交接。'
  }))
  ctx.on('tools/result', exec => { approvals.delete(exec.token) })

  const tools = [
    ['relay_read_recent_turns', '读取当前会话的近期原话、轮次序号和发言者。', {
      limit: description('integer', '最多读取的发言条数，1–40，默认 20。'),
    }, (args, exec, sessionId) => runtime.session.getSessionTurns({ sessionId, limit: checked(limit, args.limit) }, exec.signal)],
    ['relay_list_tasks', '列出当前账号可见的任务树（新建议题时必须指定 taskId）。', {}, async (_args, exec, sessionId) => {
      const { tasks, truncated } = await runtime.session.listTasks({ sessionId }, exec.signal)
      return { tasks: tasks.map(({ id, parentTaskId, title, effectiveRole, threadCount }) => ({ id, parentTaskId, title, effectiveRole, threadCount })), truncated }
    }],
    ['relay_list_threads', '列出当前账号可见的议题和同事，可按任务、子任务和状态筛选。', {
      taskId: description('string', '按任务 ID 筛选（可选）'),
      includeSubtree: description('boolean', '按任务筛选时是否包含可见子任务，默认 true'),
      status: { ...description('string', '按议题状态筛选，默认 open'), enum: ['open', 'resolved', 'archived', 'all'] },
    }, async (args, exec, sessionId) => {
      const status = args.status === 'all' ? undefined : args.status ?? 'open'
      if (status && !['open', 'resolved', 'archived'].includes(status)) throw new RelayError('invalid_input')
      const includeSubtree = args.includeSubtree
      if (includeSubtree !== undefined && typeof includeSubtree !== 'boolean') throw new RelayError('invalid_input')
      const { threads, users } = await runtime.session.listThreads({ sessionId,
        status, taskId: args.taskId === undefined ? undefined : checked(threadId, args.taskId), includeSubtree }, exec.signal)
      return { threads: threads.map(({ id, title, status, discussionMode, capabilities, tasks, hasHiddenTasks, members, viewers, latestSeq }) => ({
        id, title, status, discussionMode, canReply: capabilities.canReply, canAppendHandoff: capabilities.canAppendHandoff,
        tasks: tasks.map(({ taskId, title }) => ({ taskId, title })), hasHiddenTasks,
        memberIds: members.map(member => member.userId), viewerIds: (viewers ?? []).map(user => user.id), latestSeq,
      })), users: users.map(({ id, username, displayName }) => ({ id, username, displayName })) }
    }],
    [writeTool, '经用户审批后新建议题或追加交接。提供要分享的结论、摘录及明确允许上传的本机文件。', {
      draft: description('json', '草稿对象：kind 为 new（taskId、title、memberIds、discussionMode 可选）或 append（threadId、replyToSeq、mentions、受众版本保护可选）。新议题必须提供可见 taskId。packet 为 HandoffPacketV1。使用 attachments: [{ path, replacesFileId?, note? }] 或旧 attachmentPaths，二选一。packet.refs: [{ path, host?, label?, note? }] 仅引用路径。', true),
    }, async (_args, exec) => {
      const plan = approvals.get(exec.token)
      approvals.delete(exec.token)
      if (!plan || plan.agent !== exec.agent) throw new RelayError('confirmation_expired')
      const { thread, node, autoJoined } = await runtime.commit(plan, exec.signal)
      return { threadId: thread.id, title: thread.title, seq: node.seq, attachments: node.files.length, ...(autoJoined ? { autoJoined: true } : {}) }
    }],
    ['relay_pull_thread', '同步议题到当前会话，下载附件并返回交接 XML。', {
      threadId: description('string', '议题 ID，省略时使用会话已关联的议题。'),
      mode: { ...description('string', '完整或增量同步，默认 delta。'), enum: ['full', 'delta'] },
    }, async (args, exec, sessionId) => {
      const id = args.threadId ?? (await runtime.getLink(sessionId))?.threadId
      if (!id) throw new RelayError('thread_unlinked')
      const result = await runtime.session.syncToSession({ sessionId, threadId: checked(threadId, id),
        mode: args.mode ?? 'delta', deliver: 'draft' }, exec.signal)
      if (result.pendingAck) await runtime.session.ackSyncDelivery({ sessionId, ...result.pendingAck }, exec.signal, exec.agent)
      return { threadId: result.threadId, title: result.title, seq: result.toSeq, attachments: result.downloadedFiles.length,
        envelopeText: result.envelopeText }
    }],
  ]
  for (const [name, description, parameters, run] of tools) {
    ctx.effect(() => ctx.tools.register(defineTool({ name, description, parameters, timeoutMs: 180_000,
      output: { schema: valueSchema, render: (_args, { result }) => text(result.envelopeText ?? JSON.stringify(result, null, 2)),
        presentationMeta: (_args, { result }) => result.threadId ? {
          threadId: result.threadId, title: result.title, seq: result.seq, attachments: result.attachments,
          ...(result.autoJoined ? { autoJoined: true } : {}),
        } : null },
      async execute(args, exec) { return { result: await run(args, exec, session(exec)) } },
    })))
  }

  for (const command of [
    { name: 'relay-status', description: '显示消息中心连接和关联议题。', async run(invocation, sessionId) {
      const status = await runtime.session.status({ sessionId }, invocation.signal)
      return status.incompatibleServer ? '服务端版本过低 · 请先将 Agent Relay 服务端升级到 0.4.0+（支持 v2 协议）。' :
        (status.user ? '已连接 · ' + status.user.displayName : '未连接 · 请检查消息中心配置') +
        (status.linkedThread ? '\n「' + status.linkedThread.threadTitle + '」已同步至 #' + status.linkedThread.syncedSeq : '')
    } },
    { name: 'relay-sync', description: '同步已关联或指定议题，并在当前会话中排队对齐。', input: { hint: '[议题 ID]' },
      async run(invocation, sessionId) {
        const id = invocation.rawInput.trim() || (await runtime.getLink(sessionId))?.threadId
        if (!id) throw new RelayError('thread_unlinked')
        const result = await runtime.session.syncToSession({ sessionId, threadId: checked(threadId, id),
          mode: 'delta', deliver: 'prompt' }, invocation.signal)
        return '已同步「' + result.title + '」至 #' + result.toSeq + '，对齐请求已入队。'
      } },
  ]) {
    const { run, ...options } = command
    ctx.effect(() => ctx.commands.register({ ...options, recordInput: false, async handler(invocation) {
      try { return { kind: 'success', text: await run(invocation, session(invocation)) } }
      catch (error) { return { kind: 'error', text: '消息中心操作失败（' + (error instanceof RelayError ? error.code : 'operation_failed') + '）。' } }
    } }))
  }
}
