const ruledOutText = item => item.option + '：' + item.rejectedBecause
const time = (iso, props = {}) => h('time', { dateTime: iso, ...props }, shortTime(iso))

function detailList(label, entries, render) {
  return entries.length ? h('details', null, h('summary', null, label + ' (' + entries.length + ')'),
    h('ul', null, entries.map((entry, index) => h('li', { key: index }, render(entry))))) : null
}

function CopyPath({ path }) {
  const job = useJob()
  const [copied, setCopied] = React.useState(false)
  return group(button(copied ? '已复制' : '复制路径', () => job.run(() => navigator.clipboard.writeText(path), () => setCopied(true))),
    notice(job.error && '无法访问剪贴板，请选中路径复制。', true))
}

function SavedFiles({ files, services }) {
  const job = useJob()
  return files?.length ? h('div', { role: 'status' }, files.map(file => h('div', { key: file.fileId, className: 'ar-file' },
    file.conflictSavedAs ? h('strong', null, '已保留本地修改，新版另存为 ') :
      h('span', null, file.location === 'workspace' ? '已保存到工作区 ' : '已保存到私有缓存 '),
    h('code', null, file.localPath),
    group(file.location === 'workspace' ? button('在 Files 中打开', () => job.run(() => services.reveal(file.localPath))) : null,
      h(CopyPath, { path: file.localPath })))), notice(job.error, true)) : null
}

function FileActions({ file, services, request, onReplace, compact = false }) {
  const [saved, setSaved] = React.useState()
  const [progress, setProgress] = React.useState(null)
  const job = useJob()
  function download() {
    setProgress(0)
    return job.run(signal => services.downloadFile(request.sessionId, request.threadId, file.fileId, setProgress, signal))
  }
  function save() {
    setProgress(null)
    return job.run(signal => services.call('saveThreadFiles', { ...request, fileIds: [file.fileId] }, signal),
      value => setSaved(value.savedFiles))
  }
  return h(React.Fragment, null,
    group(button(job.busy && progress !== null ? '下载中… ' + progress + '%' : '下载', download, { disabled: job.busy }),
      button(job.busy && progress === null ? '保存中…' : compact ? '保存' : '保存到工作区', save, { disabled: job.busy }),
      onReplace ? button('发新版', () => onReplace(file, saved?.[0])) : null),
    notice(job.error, true), h(SavedFiles, { files: saved, services }))
}

function FileRow({ file, services, request, onReplace, history }) {
  const [open, setOpen] = React.useState(false)
  return h('article', { className: 'ar-file' },
    group(h('strong', null, file.filename), pill('v' + file.versionNo, 'file'),
      pill(file.agentEligible ? '交接文件' : '仅人看', file.agentEligible ? 'human' : 'mention')),
    !file.agentEligible && file.latestAgentFileId ? h('small', null, '带入会话时使用上一个可交接版本。') : null,
    h('div', { className: 'ar-meta' }, '#' + file.nodeSeq, file.author.displayName, time(file.createdAt), formatBytes(file.sizeBytes)),
    file.note ? h('p', null, file.note) : null,
    h(FileActions, { file, services, request, onReplace }),
    history ? h('details', { onToggle: event => setOpen(event.currentTarget.open) },
      h('summary', null, '历史（' + history.length + ' 版）'),
      open ? history.map(row => h(FileRow, { key: row.fileId, file: row, services, request })) : null) : null)
}

// The vault returns committed versions newest first, including human-only notes.
function fileSeries(files) {
  const series = new Map()
  for (const file of files) {
    if (!series.has(file.artifactId)) series.set(file.artifactId, [])
    series.get(file.artifactId).push(file)
  }
  return Array.from(series.values(), history => ({
    file: { ...history[0], latestAgentFileId: history.find(file => file.agentEligible)?.fileId }, history,
  }))
}

function CurrentState({ state, files, services, request, onReplace }) {
  const active = state.activeLocked.filter(item => item.supersededBySeq === undefined)
  const corrected = state.activeLocked.filter(item => item.supersededBySeq !== undefined)
  function entry(text, supersededBySeq) {
    return supersededBySeq === undefined ? text : h(React.Fragment, null, h('s', { className: 'ar-muted' }, text),
      pill('已由 #' + supersededBySeq + ' 修正', 'corrected ar-correction'))
  }
  return h('section', { className: 'ar-card ar-boundary' },
    h('div', { className: 'ar-toolbar' }, h('h3', null, '当前状态'),
      state.latestHandoffSeq > 0 ? h('span', { className: 'ar-meta' }, '更新自 #' + state.latestHandoffSeq) : null),
    h('h3', null, '当前文件'), notice(files.loading && '正在读取文件…'), notice(files.error, true),
    files.data?.length === 0 ? notice('暂无文件。') : null,
    files.data && fileSeries(files.data).map(({ file, history }) => h(FileRow, { key: file.fileId, file, history, services, request, onReplace })),
    h('h3', null, '当前结论'),
    h('p', { className: 'ar-copy' }, state.latestConclusion ?? '暂无交接。'),
    detailList('有效红线', active, item => item.text),
    detailList('待核实前提', state.activeOpenAssumptions, item => item.text),
    detailList('已排除方案', state.ruledOut, item => entry(ruledOutText(item), item.supersededBySeq)),
    detailList('已修正红线', corrected, item => entry(item.text, item.supersededBySeq)))
}

const provenance = { human: '本人原话', agent: '外部 Agent 推导 · 未核实', external: '外部摘录' }

function nodeSection(label, entries) {
  return entries?.length ? h('section', { className: 'ar-section' }, h('h4', null, label),
    h('ul', null, entries.map((entry, index) => h('li', { key: index }, entry)))) : null
}

function NodeStream({ nodes, members, users = [], viewers = [], files, services, request }) {
  const metadata = new Map(files?.map(file => [file.fileId, file]))
  const memberUsers = Array.isArray(members) ? members : []
  const namesById = new Map([...(users ?? []), ...(viewers ?? []), ...memberUsers.map(member => member.user)].filter(Boolean).map(user => [user.id, user.displayName]))
  if (!Array.isArray(members)) members?.forEach?.((name, id) => namesById.set(id, name))
  const names = ids => ids.map(id => '@' + (namesById.get(id) ?? id)).join('、')
  if (!nodes.length) return notice('议题暂无动态。')
  return h('div', { className: 'ar-list', 'aria-label': '议题动态' }, nodes.map(node => {
    const { packet } = node
    const isNote = node.kind === 'note'
    return h('article', { className: isNote ? 'ar-card ar-note' : 'ar-card ar-node', key: node.id },
      h('div', { className: 'ar-meta' }, pill('#' + node.seq, 'sequence'),
        h('strong', null, node.author.displayName), time(node.createdAt),
        pill(isNote ? '轻回复 · 不入 Agent 上下文' : '交接', 'kind ar-node-kind')),
      isNote && node.mentions.length ? h('p', { className: 'ar-muted' }, names(node.mentions)) : null,
      h('p', { className: 'ar-copy' }, packet?.conclusion ?? node.bodyText),
      packet?.ask?.map((ask, index) => h('div', { className: 'ar-ask ar-copy', key: index },
        h('strong', null, (ask.toUserIds?.length ? names(ask.toUserIds) : '请成员处理') + '：'), ask.text)),
      packet?.supersedes?.map((change, index) => h('div', { className: 'ar-supersede ar-copy', key: index },
        h('strong', null, '修正 #' + change.targetSeq + '：'), change.whatChanged)),
      nodeSection('已定红线', packet?.locked),
      nodeSection('待核实前提', packet?.openAssumptions),
      nodeSection('已排除方案', packet?.ruledOut?.map(ruledOutText)),
      packet?.excerpts?.length ? h('details', null, h('summary', null, '过程原话锚点 (' + packet.excerpts.length + ')'),
        packet.excerpts.map((item, index) => h('div', { key: index },
          group(pill(provenance[item.speaker], item.speaker), h('span', null, item.label), item.redacted ? pill('已删节', 'status') : null),
          h('blockquote', { className: 'ar-copy' }, item.content)))) : null,
      nodeSection('外部路径引用（未复制）', packet?.refs?.map(ref => group(refText(ref), h(CopyPath, { path: ref.path })))),
      node.files.map(file => {
        const meta = metadata.get(file.id)
        return h('div', { className: 'ar-file ar-node-file', key: file.id },
          group(h('strong', null, file.filename), meta ? pill('v' + meta.versionNo, 'file') : null,
            h('span', { className: 'ar-size' }, formatBytes(file.sizeBytes))),
          meta?.note ? h('p', null, meta.note) : null,
          h(FileActions, { file: meta ?? { fileId: file.id }, services, request, compact: true }))
      }))
  }))
}

const identityChanged = error => ['authorization_required', 'credential_missing'].includes(error.message)

function ThreadDetail({ services, ctx, sessionId, inputActions, threadId, accountId, users = [], revision, visible, onRead, onChanged, onBack, onReplace }) {
  const result = useRequest(async signal => {
    try { return await services.call('getThreadDetail', { sessionId, threadId, expectedReaderId: accountId }, signal) }
    catch (error) {
      if (!signal.aborted && (identityChanged(error) || error.message === 'not_found')) services.refresh(true)
      throw error
    }
  }, threadId, revision, { enabled: visible, retain: true })
  const [note, setNote] = React.useState('')
  const [noteStatus, setNoteStatus] = React.useState('')
  const [target, setTarget] = React.useState('')
  const [delivery, setDelivery] = React.useState('')
  const [readError, setReadError] = React.useState('')
  const [confirmArchive, setConfirmArchive] = React.useState(false)
  const job = useJob()
  const noteJob = useJob()
  const statusJob = useJob()
  const busy = job.busy || noteJob.busy || statusJob.busy
  const sessionList = services.useSessions()
  const items = (sessionList?.ids ?? []).map(id => sessionList.byId?.[id])
    .filter(item => item && item.id !== sessionId && !item.origin && !item.blank)
  const request = { sessionId, threadId }
  const snapshot = result.data?.thread.latestSeq
  const readerId = result.data?.readerId
  React.useEffect(() => {
    if (!visible || document.hidden || result.loading || !readerId || readerId !== accountId) return
    const abort = new AbortController()
    setReadError('')
    services.call('markThreadRead', { sessionId, threadId, lastReadSeq: snapshot, readerId }, abort.signal)
      .then(() => { if (!abort.signal.aborted) onRead() }, error => {
        if (abort.signal.aborted) return
        if (identityChanged(error)) services.refresh(true)
        else setReadError('暂时无法标记议题已读。')
      })
    return () => abort.abort()
  }, [services, visible, sessionId, threadId, snapshot, readerId, accountId, result.loading, onRead])
  const files = useRequest(signal => services.files({ ...request, view: 'all', snapshotSeq: snapshot }, signal),
    result.data?.files.length ? threadId : null, snapshot)
  function sync(deliver, targetSessionId) {
    setDelivery('')
    const span = !targetSessionId && deliver === 'draft' ? inputActions?.captureInsertion?.() : undefined
    job.run(async signal => {
      const value = await services.call('syncToSession', { ...request, targetSessionId, mode: 'full', deliver }, signal)
      if (deliver === 'draft') await services.insertDraft(sessionId, inputActions, value, span, signal)
      return value
    }, value => {
      services.showSaved(targetSessionId ?? sessionId, value.downloadedFiles)
      if (targetSessionId) ctx.uiWorkspace.openSession(targetSessionId)
      setDelivery(deliver === 'draft' ? '已放入输入框。' : '对齐请求已入队。')
      onChanged()
    })
  }
  function start() {
    setDelivery('')
    job.run(async signal => {
      const targetSessionId = await ctx.sessions.create()
      signal.throwIfAborted()
      const value = await services.call('syncToSession', { ...request, targetSessionId, mode: 'full', deliver: 'prompt' }, signal)
      services.showSaved(targetSessionId, value.downloadedFiles)
      return targetSessionId
    }, targetSessionId => {
      ctx.uiWorkspace.openSession(targetSessionId)
      onChanged()
    })
  }
  const back = button('← 返回列表', onBack, { className: 'ar-btn-ghost' })
  if (!result.data) return h(React.Fragment, null, back, notice(result.error ?? '正在读取议题…', !!result.error))
  const { thread, nodes, syncedSeq } = result.data
  const members = thread.members
  const viewers = thread.viewers ?? []
  const archived = thread.status === 'archived'
  function setMode(discussionMode) {
    if (discussionMode === thread.discussionMode) return
    statusJob.run(signal => services.call('setThreadMode', { ...request, accountId, discussionMode }, signal), onChanged,
      error => { if (identityChanged(error)) services.refresh(true) })
  }
  const mode = thread.discussionMode === 'open' ? '任务成员可参与' : '仅成员可发言'
  function setStatus(status) {
    statusJob.run(signal => services.call('setThreadStatus', { ...request, accountId, status }, signal), () => {
      setConfirmArchive(false)
      onChanged()
    }, error => { if (identityChanged(error)) services.refresh(true) })
  }
  const hasTasks = thread.tasks.length > 0 || thread.hasHiddenTasks
  return h(React.Fragment, null,
    h('header', { className: 'ar-thread-head' },
      h('div', { className: 'ar-toolbar' }, back,
        h('div', { className: 'ar-meta' }, pill(mode, thread.discussionMode === 'open' ? 'open' : 'private'),
          pill(statusLabels[thread.status], 'status'),
          h('span', null, '已同步 #' + syncedSeq + ' / #' + thread.latestSeq))),
      h('h2', null, thread.title),
      h('p', { className: 'ar-muted' }, thread.discussionMode === 'open' ? '任务可见成员首次发言将自动加入直属成员' : '任务可见成员可只读查看与下载'),
      hasTasks ? h('div', { className: 'ar-task-mounts' },
        thread.tasks.map(mount => pill(mount.path?.map(item => item.title).join(' / ') || mount.title, 'task', { key: mount.taskId })),
        thread.hasHiddenTasks ? pill('+ 其他任务', 'task') : null) : null,
      h('div', { className: 'ar-audience-strip' },
        ...thread.members.map(member => pill(member.user.displayName, 'member', { key: member.userId, title: member.role === 'owner' ? '发起人' : undefined })),
        viewers.length > 0 && viewers.length <= 4 ? h(React.Fragment, null,
          h('span', { className: 'ar-audience-label' }, '任务继承可见'),
          ...viewers.map(viewer => pill(viewer.displayName, 'viewer', { key: viewer.id }))) :
          viewers.length > 4 ? h('details', { className: 'ar-viewers-disclosure' },
            h('summary', null, '任务继承可见 (' + viewers.length + ')'),
            h('div', { className: 'ar-viewers-list' }, viewers.map(viewer => pill(viewer.displayName, 'viewer', { key: viewer.id })))) : null)),
    thread.capabilities.canChangeStatus || thread.capabilities.canChangeMode ? h('details', { className: 'ar-card ar-manage-card' }, h('summary', null, '管理议题'),
      h('div', { className: 'ar-manage-body' },
        thread.capabilities.canChangeMode ? h('div', { className: 'ar-mode-row' }, h('span', null, '讨论模式'),
          h('div', { className: 'ar-segments', role: 'group', 'aria-label': '讨论模式' },
            button('仅成员可发言', () => setMode('private'), { 'aria-pressed': thread.discussionMode === 'private', disabled: busy }),
            button('任务成员可参与', () => setMode('open'), { 'aria-pressed': thread.discussionMode === 'open', disabled: busy }))) : null,
        thread.capabilities.canChangeStatus ? group(thread.status === 'open' ? button('结束议题', () => setStatus('resolved'), { disabled: busy || result.loading }) :
          button('重新开启', () => setStatus('open'), { disabled: busy || result.loading }),
        archived || confirmArchive ? null : button('归档议题', () => setConfirmArchive(true), { disabled: busy || result.loading })) : null,
        confirmArchive && !archived ? h(React.Fragment, null,
          h('p', { className: 'ar-muted' }, '归档后议题只读。成员仍可查看历史，发起人或任务管理员可重新开启。'),
          group(button('确认归档', () => setStatus('archived'), { disabled: busy || result.loading }),
            button('取消', () => setConfirmArchive(false), { disabled: statusJob.busy }))) : null,
        notice(statusJob.error, true))) : null,
    archived ? h('p', { className: 'ar-readonly-notice', role: 'status' }, '议题已归档，当前只读。') : null,
    readerId && readError ? group(notice(readError, true), button('重试标为已读', onChanged, { disabled: result.loading })) : null,
    h(CurrentState, { state: thread.liveState, files: result.data.files.length ? files : { data: [] }, services, request,
      onReplace: thread.capabilities.canReplaceFile && thread.status !== 'archived' ? onReplace : null }),
    h('section', { className: 'ar-sync', 'aria-label': '带入会话' },
      h('div', { className: 'ar-meta' }, syncPreview(result.data)),
      h('div', { className: 'ar-row ar-sync-bar' },
        button('带入当前会话并对齐', () => sync('prompt'), { className: 'ar-btn-primary', disabled: busy }),
        button('放入输入框', () => sync('draft'), { disabled: busy || !inputActions })),
      h('details', { className: 'ar-more-sessions' }, h('summary', null, '其他会话（切换 / 新开）'),
        field('已有会话', h('select', { value: target, onChange: event => setTarget(event.target.value) },
          h('option', { value: '' }, sessionList?.phase === 'pending' ? '正在读取会话…' : '选择已有会话'),
          items.map(item => h('option', { key: item.id, value: item.id },
            (item.displayTitle || item.title || item.id) + ' · ' + shortTime(item.updatedAt))))),
        group(button('带入并切换到已有会话', () => sync('prompt', target), { disabled: busy || !items.some(item => item.id === target) }),
          button('新开会话带入', start, { className: 'ar-btn-ghost', disabled: busy }))),
      notice(delivery), notice(job.error, true)),
    h(SavedFiles, { services, files: services.saved.get(sessionId)?.filter(file => result.data.files.some(row => row.id === file.fileId)) }),
    h(NodeStream, { nodes, members, users, viewers, files: files.data, services, request }),
    archived ? null : !thread.capabilities.canReply ? h('p', { className: 'ar-readonly-notice', role: 'status' },
      '当前通过任务只读可见，暂不可回复；如需参与请联系发起人邀请或开启任务成员可参与。') : h('div', { className: 'ar-reply-box' },
      thread.discussionMode === 'open' && !thread.members.some(member => member.userId === accountId) ?
        h('p', { className: 'ar-autojoin-hint' }, '任务成员可参与 · 发送留言后将自动加入本议题直属成员') : null,
      h('form', { className: 'ar-note-form', onSubmit: event => {
        event.preventDefault()
        if (busy || !note.trim()) return
        setNoteStatus('')
        const idempotencyKey = randomKey()
        noteJob.run(signal => services.call('postNote', { ...request, bodyText: note, idempotencyKey,
          expectedRecipientIds: effectiveRecipientIds(thread), expectedMembershipRevision: thread.membershipRevision,
          expectedMountRevision: thread.mountRevision }, signal), result => {
          setNote('')
          setNoteStatus(result.autoJoined ? '已发送留言，并自动加入本议题成员。' : '已发送留言。')
          onChanged()
        }, error => {
          if (error.message === 'audience_changed') {
            onChanged()
            setNoteStatus('成员或任务范围已变更，已刷新最新可见范围，请核对后重发。')
          }
        })
      } }, h('textarea', { rows: 2, value: note, onChange: event => setNote(event.target.value), required: true, maxLength: 60000,
        'aria-label': '轻回复', placeholder: '发一句轻回复（不入 Agent 上下文）…' }),
      h('button', { className: 'ar-btn-primary', disabled: busy || !note.trim() }, '发送留言')),
      notice(noteStatus), notice(noteJob.error, true)))
}

function ThreadCard({ thread, showStatus = false, onOpen }) {
  const latest = thread.latestNodeSummary
  const taskLabel = thread.tasks?.length ? thread.tasks[0].title + (thread.tasks.length > 1 ? ' +' + (thread.tasks.length - 1) : '') :
    thread.hasHiddenTasks ? '任务可见' : ''
  return h('button', { type: 'button', className: 'ar-thread-card', onClick: onOpen },
    h('span', { className: 'ar-row' }, h('strong', { className: 'ar-thread-title' }, thread.title),
      thread.hasUnreadMention ? pill('@我', 'mention') : null,
      thread.unreadCount > 0 ? pill(thread.unreadCount, 'unread', { 'aria-label': '未读 ' + thread.unreadCount + ' 条' }) : null),
    h('span', { className: 'ar-preview ar-muted' }, latest ? '#' + latest.seq + ' ' + latest.authorDisplayName + '：' + latest.preview : '暂无节点'),
    h('span', { className: 'ar-meta' },
      taskLabel ? pill(taskLabel, 'task') : null,
      thread.discussionMode === 'open' ? pill('任务成员可参与', 'open') : null,
      !thread.capabilities.canReply && thread.status !== 'archived' ? pill('仅只读', 'readonly') : null,
      (showStatus || thread.status !== 'open') ? pill(statusLabels[thread.status], 'status') : null,
      h('span', null, thread.members.map(member => member.user.displayName).join('、')), time(thread.updatedAt)))
}

const threadPageSize = 30

function ThreadList({ result, status, setStatus, query, setQuery, limit, setLimit, taskId, setTaskId, onOpen }) {
  const search = query.trim().toLocaleLowerCase()
  const tasks = result.data?.tasks ?? []
  const subtree = taskId ? visibleSubtreeIds(tasks, taskId) : null
  const matches = result.data?.threads.filter(thread => (status === 'all' || thread.status === status) &&
    (!subtree || thread.tasks.some(mount => subtree.has(mount.taskId))) &&
    thread.title.toLocaleLowerCase().includes(search)) ?? []
  return h(React.Fragment, null,
    h('div', { className: 'ar-thread-filters' },
      h('input', { type: 'search', value: query, placeholder: '搜索议题标题…', 'aria-label': '搜索议题标题',
        onChange: event => setQuery(event.target.value) }),
      h('select', { value: taskId, 'aria-label': '按任务筛选', onChange: event => setTaskId(event.target.value) },
        h('option', { value: '' }, '全部任务'), orderTasksDfs(tasks).map(({ task, label }) => h('option', { key: task.id, value: task.id }, label))),
      h('select', { value: status, 'aria-label': '议题状态', onChange: event => setStatus(event.target.value) },
        Object.entries({ ...statusLabels, all: '全部状态' }).map(([value, label]) => h('option', { key: value, value }, label)))),
    result.data?.tasksTruncated ? notice('部分任务未完全展示，完整管理请打开 Web ↗') : null,
    h('div', { className: 'ar-list', 'aria-label': '议题列表' },
      notice(result.loading && !result.data && '正在读取议题…'),
      notice(result.data && !matches.length && (search ? '没有匹配的议题。' : '当前状态暂无议题。')),
      matches.slice(0, limit).map(thread => h(ThreadCard, { key: thread.id, thread, showStatus: status === 'all', onOpen: () => onOpen(thread.id) }))),
    matches.length ? h('div', { className: 'ar-toolbar ar-thread-list-footer' },
      h('span', { className: 'ar-meta', role: 'status' }, '显示 ' + Math.min(limit, matches.length) + ' / ' + matches.length + ' 个议题'),
      matches.length > limit ? button('显示更多议题', () => setLimit(limit + threadPageSize)) : null) : null)
}

function subscribePageVisibility(listener) {
  document.addEventListener('visibilitychange', listener)
  return () => document.removeEventListener('visibilitychange', listener)
}

function Center({ services, sessionId, ...props }) {
  const summary = services.usePoll(sessionId)
  return h(CenterAccount, { key: summary.user?.id ?? '', services, sessionId, summary, ...props })
}

function showPluginUpdateNotice(text) {
  // The page stays open when DSH unloads Relay and destroys its message center.
  const toast = document.createElement('div')
  toast.id = 'agent-relay-update-notice'
  toast.style.cssText = `
    position:fixed;inset-block-start:16px;inset-inline-end:16px;z-index:10000;
    box-sizing:border-box;width:max-content;max-width:min(420px,calc(100vw - 32px));
    display:flex;align-items:start;gap:12px;padding:12px 14px;border-radius:10px;
    border:1px solid var(--dsw-alias-border-l2,GrayText);
    background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);
    box-shadow:0 4px 16px #0003;font:inherit;font-size:14px;line-height:1.5;
  `
  const message = document.createElement('span')
  message.setAttribute('role', 'status')
  const dismiss = document.createElement('button')
  dismiss.type = 'button'
  dismiss.textContent = '关闭'
  dismiss.style.cssText = 'flex:none;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;padding:0'
  dismiss.addEventListener('click', () => toast.remove())
  document.getElementById(toast.id)?.remove()
  toast.append(message, dismiss)
  document.body.append(toast)
  message.textContent = text
  return value => { message.textContent = value }
}

function pluginUpdateFeedback(version, { result, restore }) {
  const approval = '如消息中心未恢复，请到「设置 → 插件」点击 Agent Relay 的「批准」。'
  if (result.application === 'applied') {
    return { success: true, text: '已安装 Agent Relay ' + version + '。' + approval }
  }
  if (result.application === 'restart-required') {
    return { success: true, text: '已安装 Agent Relay ' + version + '，请重启 DSH。' + approval }
  }
  const code = result.error?.code
  const failure = result.application === 'cancelled' ? '更新已取消' : '更新失败' + (code ? '（' + code + '）' : '')
  const rollback = { applied: '已自动回滚到原版本。', 'restart-required': '已重新安装原版本，请重启 DSH 生效。',
    failed: '自动回滚失败。', cancelled: '自动回滚已取消。' }
  return { text: failure + '。' + (rollback[restore?.application] ?? '') }
}

async function updateWithNotice(services, update) {
  const report = showPluginUpdateNotice('正在更新 Agent Relay 到 ' + update.version +
    '。安装后如消息中心消失，请到「设置 → 插件」点击「批准」。')
  let feedback
  try {
    feedback = pluginUpdateFeedback(update.version, await services.updatePlugin(update.version, update.gitSpec, update.gitFallbackSpec))
  } catch {
    feedback = { text: '未收到 Agent Relay 的更新结果，请到「设置 → 插件」查看安装和批准状态。' }
  }
  report(feedback.text)
  return feedback
}

function PluginUpdateBanner({ services, update, installedVersion }) {
  const job = useJob()
  const [feedback, setFeedback] = React.useState(null)
  function start() {
    setFeedback(null)
    return job.run(() => updateWithNotice(services, update), setFeedback)
  }
  return h('div', null,
    group(update.gitSpec ? button(job.busy ? '更新中…' : '立即更新', start, {
      className: 'ar-btn-primary', disabled: job.busy || feedback?.success,
    }) : null,
    h('span', null, '插件有新版 ' + update.version + '（当前 ' + installedVersion + '）'),
    h('a', { href: update.releaseUrl, target: '_blank', rel: 'noopener noreferrer' }, '发布说明'),
    h('a', { href: update.downloadUrl, target: '_blank', rel: 'noopener noreferrer' }, '下载安装包')),
    !update.gitSpec && update.installSpec ? h('details', null, h('summary', null, '切换为 Git 安装以启用一键更新'),
      h('pre', null, "dsh plugin --profile web remove " + packageId + " && dsh plugin --profile web add '" +
        update.installSpec + "' --ignore-scripts")) : null,
    notice(feedback?.text, !feedback?.success))
}

function CenterAccount({ services, ctx, sessionId, inputActions, useTabInfo, summary }) {
  const [view, setView] = React.useState('center')
  const [threadId, setThread] = React.useState(null)
  const [listStatus, setListStatus] = React.useState('open')
  const [listTaskId, setListTaskId] = React.useState('')
  const [listQuery, setListQuery] = React.useState('')
  const [listLimit, setListLimit] = React.useState(threadPageSize)
  const [readRevision, setReadRevision] = React.useState(0)
  const [releaseRevision, setReleaseRevision] = React.useState(0)
  const panelRef = React.useRef(null)
  React.useLayoutEffect(() => { panelRef.current.scrollTop = 0 }, [view, threadId])
  const revision = services.useVersion()
  const tabVisible = useTabInfo().tab.visible
  const pageVisible = React.useSyncExternalStore(subscribePageVisibility, () => !document.hidden)
  const visible = tabVisible && pageVisible
  const draft = services.useDraft(sessionId)
  const count = trayCount(draft)
  const accountId = summary.user?.id
  const incompatible = summary.incompatibleServer === true
  const configured = !incompatible && (summary.configured === false ? false : !!accountId || undefined)
  const release = useRequest(signal => services.call('checkPluginUpdate', { sessionId }, signal),
    configured ? sessionId : null, releaseRevision, { enabled: visible, retain: true })
  const update = release.data?.update
  function replace(file, saved) {
    const path = saved?.location === 'workspace' ? saved.localPath : undefined
    const attachments = draft.attachments.map(item => ({ ...item, replacesFileId: draft.threadId === threadId ? item.replacesFileId : undefined }))
    const selected = attachments.find(item => item.path === path) ?? (attachments.length === 1 ? attachments[0] : undefined)
    if (selected) selected.replacesFileId = file.fileId
    else if (path && attachments.length < 10) attachments.push({ path, replacesFileId: file.fileId })
    services.editDraft(sessionId, { kind: 'append', threadId, members: [], attachments,
      nextReplacement: attachments.some(item => item.replacesFileId === file.fileId) ? undefined : file })
    setView('pack')
  }
  const [tab,setTab] = React.useState('waiting')
  const inbox = useRequest(signal => services.call('getInbox', { sessionId, tab }, signal),
    configured ? JSON.stringify([sessionId, accountId, tab]) : null, revision + readRevision, { retain: true })
  const results = useRequest(signal => services.call('listThreads', { sessionId }, signal), configured && !incompatible ? sessionId : null,
    revision + readRevision, { retain: true })
  const onRead = React.useCallback(() => {
    setReadRevision(value => value + 1)
    services.refreshPolls({ restart: true })
  }, [services])
  React.useEffect(() => {
    if (listTaskId && results.data?.tasks && !results.data.tasks.some(task => task.id === listTaskId)) setListTaskId('')
  }, [results.data?.tasks, listTaskId])
  function viewThread(id) {
    setView('center')
    setThread(id)
  }
  React.useEffect(() => {
    if (!accountId) return
    const route = services.navigation.get(sessionId)
    if (!route) return
    services.navigation.delete(sessionId)
    viewThread(route.threadId)
  }, [revision, sessionId, accountId])
  const base = summary.serverUrl
  return h('section', { ref: panelRef, className: 'ar-panel', 'aria-label': '消息中心' }, styles,
    h('nav', { className: 'ar-topbar', 'aria-label': '消息中心导航' },
      h('div', { className: 'ar-segments' }, button('消息中心', () => viewThread(null), { 'aria-pressed': view === 'center' }),
        button('收件箱 ' + (inbox.data?.waitingCount ?? ''), () => { setView('inbox'); setReadRevision(n => n+1) }, { 'aria-pressed': view === 'inbox' }),
        button('打包发出' + (count ? ' (' + count + ')' : ''), () => setView('pack'), { 'aria-pressed': view === 'pack' })),
      base ? h('a', { href: base, target: '_blank', rel: 'noopener noreferrer', 'aria-label': '打开完整 Web' }, 'Web ↗') : null),
    update ? h(PluginUpdateBanner, { key: update.version, services, update, installedVersion: release.data.installedVersion }) : null,
    release.error ? group(notice('暂时无法检查插件更新。'),
      button('重试检查更新', () => setReleaseRevision(value => value + 1))) : null,
    h(DeltaBanner, { services, sessionId, inputActions, summary, onView: viewThread }),
    notice(incompatible ? errors.server_upgrade_required : !configured && (summary.error || (configured === false ? '请先在插件配置中绑定令牌。' : '正在检查连接…')), !!summary.error),
    notice(results.error, true), results.error ? button('重试', () => services.refresh(true)) : null,
    configured && view === 'inbox' ? h(Inbox, { services, sessionId, inbox, tab, setTab, viewThread, reload: onRead }) : null,
    configured && view === 'pack' ? h(Pack, { key: sessionId, services, sessionId, currentUserId: summary.user?.id, selectedTaskId: listTaskId, data: results.data, onSent: id => {
      viewThread(id)
      services.refresh()
    } }) : null,
    configured && view === 'center' && threadId ? h(ThreadDetail, { key: threadId, services, ctx, sessionId, inputActions, threadId,
      accountId, users: results.data?.users ?? [], revision, visible, onReplace: replace, onRead, onChanged: () => services.refresh(), onBack: () => viewThread(null) }) : null,
    configured && view === 'center' && !threadId ? h(ThreadList, { result: results, status: listStatus, query: listQuery, taskId: listTaskId, setTaskId: value => { setListTaskId(value); setListLimit(threadPageSize) },
      limit: listLimit, setLimit: setListLimit, onOpen: viewThread,
      setStatus: value => { setListStatus(value); setListLimit(threadPageSize) },
      setQuery: value => { setListQuery(value); setListLimit(threadPageSize) } }) : null)
}

function Inbox({ services, sessionId, inbox, tab, setTab, viewThread, reload }) {
  const job = useJob()
  const [feedback,setFeedback] = React.useState('')
  const sent = tab === 'sent'
  function act(method, threadId, args) {
    setFeedback('')
    job.run(signal => services.call(method, { sessionId, threadId, ...args }, signal), value => {
      if (method === 'syncToSession') {
        services.showSaved(sessionId, value.downloadedFiles)
        setFeedback('已带入当前会话，请求仍待处理。')
      } else reload()
    })
  }
  return h('section', { className: 'ar-list' },
    group(...['待我处理 (Waiting)','我发出的 (Sent)'].map((label,i) =>
      button(label, () => setTab(i ? 'sent' : 'waiting'), { key: label, 'aria-pressed': sent === !!i, disabled: job.busy }))),
    notice(job.error || inbox.error, true), notice(feedback), notice(inbox.data?.items.length === 0 && '暂无请求'),
    inbox.data?.items.map(({ threadId, threadTitle, requesterName, nodeSeq, askIndex, promptText, targets }) =>
      h('article', { key: targets[0].id, className: 'ar-card' },
        h('strong', null, threadTitle + ' #' + nodeSeq + ' · ' + requesterName), h('p', null, promptText),
        button('打开议题', () => viewThread(threadId)),
        sent ? group(...targets.map(t => h('span', { key: t.id, className: 'ar-tag' }, t.displayName + ' · ' +
          ({ open:'待处理', responded:'已回复 #' + t.replyNodeSeq, blocked:'权限受限', withdrawn:'已撤回' })[t.status])),
          targets.some(t => ['open','blocked'].includes(t.status)) ? button('撤回', () =>
            act('withdraw',threadId,{ nodeSeq,askIndex }), { disabled: job.busy }) : null)
        : group(button('带入当前会话', () => act('syncToSession',threadId,{ mode:'full',deliver:'prompt' }), { disabled: job.busy }),
          h('form', { onSubmit: e => {
            e.preventDefault()
            act('postNote',threadId,{ bodyText:e.currentTarget.elements.reply.value, replyToSeq:nodeSeq, resolveTargetIds:[targets[0].id] })
          } }, h('input', { name:'reply', required:true, 'aria-label':'轻回复' }),
          h('button', { type:'submit', disabled:job.busy }, '快速轻回复结单'))))))
}
