const audienceReasonLabels = {
  membership: '议题直属成员已变更',
  mounts: '议题所属任务已变更',
  recipients: '任务可见范围已变更',
  members: '议题成员已变更',
}

function splitRows(source, divider, map) {
  return lines(source).map(line => {
    const offset = line.indexOf(divider)
    if (offset <= 0 || !line.slice(offset + divider.length).trim()) throw new Error('invalid_input')
    return map(line.slice(0, offset).trim(), line.slice(offset + divider.length).trim())
  })
}

function turnLabel(turn) {
  return '第 ' + turn.displayTurn + ' 轮'
}

function WorkspaceRows({ tree, result, depth = 0 }) {
  if (result.loading) return notice('正在读取工作区…')
  if (result.error) return notice(result.error, true)
  if (!result.data?.available) return notice('当前会话无本地工作区，请用「选择电脑文件」或手动路径')
  const { entries, truncated } = result.data
  const { draft, services, sessionId, expanded, toggle, remove, query } = tree
  return h(React.Fragment, null,
    !entries.length ? notice(query && !depth ? '未找到匹配项' : '此目录为空') : null,
    entries.map(({ path, name, relPath, sizeBytes, kind }) => {
      const label = query && !depth ? relPath : name
      const title = h('span', { className: 'ar-filename', title: path }, label)
      const style = { paddingInlineStart: Math.min(depth, 5) * 12 + 4 }
      if (kind === 'directory') {
        const open = expanded.has(relPath)
        return h(React.Fragment, { key: path },
          h('div', { className: 'ar-tree-row', style },
            button(h(React.Fragment, null, h('span', { 'aria-hidden': true }, open ? '▼' : '▶'), title),
              () => toggle(relPath), { className: 'ar-folder ar-btn-ghost', 'aria-expanded': open }),
            draft.refs.some(ref => ref.path === path) ? pill('已引用', 'human') :
              button('+ 引用', () => services.enqueue(sessionId, 'refs', path), { className: 'ar-btn-ghost',
                'aria-label': '引用目录 ' + label, disabled: draft.refs.length >= 50 })),
          open ? h(WorkspaceBranch, { tree, relPath, depth: depth + 1 }) : null)
      }
      const index = draft.attachments.findIndex(item => item.path === path)
      return h('label', { className: 'ar-tree-row', key: path, style },
        h('input', { type: 'checkbox', checked: index >= 0, 'aria-label': label,
          disabled: index < 0 && draft.attachments.length >= 10,
          onChange: () => index < 0 ? services.enqueue(sessionId, 'attachments', path) : remove('attachments', index) }),
        title, h('span', { className: 'ar-meta' }, formatBytes(sizeBytes)))
    }),
    truncated ? notice(query && !depth ? '搜索范围有限，请细化关键词或展开目录。' : '仅显示前 200 项，请用搜索定位文件。') : null)
}

function WorkspaceBranch({ tree, relPath, depth }) {
  const { services, sessionId, showHidden, revision } = tree
  const result = useRequest(signal => services.call('listWorkspaceDir', { sessionId, relPath, showHidden }, signal),
    JSON.stringify([sessionId, relPath, showHidden]), revision)
  return h(WorkspaceRows, { tree, result, depth })
}

function FilePicker({ services, sessionId, draft, remove, importing, onFiles }) {
  const input = React.useRef(null)
  const [open, setOpen] = React.useState(true)
  const [expanded, setExpanded] = React.useState(new Set())
  const [showHidden, setHidden] = React.useState(false)
  const [filter, setFilter] = React.useState('')
  const [query, search] = React.useState('')
  const [revision, refresh] = React.useState(0)
  React.useEffect(() => {
    const timer = setTimeout(() => search(filter.trim()), 180)
    return () => clearTimeout(timer)
  }, [filter])
  const result = useRequest(signal => services.call('listWorkspaceDir', { sessionId, query, showHidden }, signal),
    open ? JSON.stringify([sessionId, query, showHidden]) : null, revision)
  const toggle = path => {
    const next = new Set(expanded)
    if (!next.delete(path)) next.add(path)
    setExpanded(next)
  }
  const tree = { services, sessionId, draft, query, showHidden, expanded, toggle, remove, revision }
  return h(React.Fragment, null,
    h('div', { className: 'ar-drop' },
      h('input', { type: 'file', multiple: true, ref: input, hidden: true, 'aria-label': '选择电脑文件',
        onChange: e => { onFiles(Array.from(e.target.files)); e.target.value = '' } }),
      button('选择电脑文件', () => input.current.click(), { disabled: importing || draft.attachments.length >= 10 }),
      button('工作区文件', () => setOpen(!open), { 'aria-expanded': open }),
      h('span', { className: 'ar-meta', role: 'status' }, importing ? '导入中…' : '也可拖入文件')),
    open ? h('section', { className: 'ar-workspace', 'aria-label': '工作区文件' },
      result.data?.available ? h('strong', { className: 'ar-filename', title: result.data.rootPath },
        '工作区：' + result.data.rootLabel) : null,
      h('div', { className: 'ar-tree-tools' },
        h('input', { type: 'search', placeholder: '筛选工作区文件…', 'aria-label': '筛选工作区文件',
          value: filter, maxLength: 200, onChange: e => setFilter(e.target.value) }),
        button('刷新', () => refresh(revision + 1), { className: 'ar-btn-ghost' }),
        h('label', null, h('input', { type: 'checkbox', checked: showHidden,
          onChange: e => setHidden(e.target.checked) }), '隐藏文件')),
      h('div', { className: 'ar-tree' }, h(WorkspaceRows, { tree, result }))) : null)
}

function pickedExcerpt(source,text,content) {
  return { ...source, content, redacted: !!source.redacted || content !== text }
}
function noteKey(threadId,note) { return 'note:' + threadId + ':' + note.seq }
function noteSource(note) {
  return { speaker: 'external', label: '同事轻回复 #' + note.seq + ' (' + note.author.displayName + ')' }
}

function Pack({ services, sessionId, currentUserId, selectedTaskId = '', data, onSent }) {
  const job = useJob()
  const importer = useJob()
  const [dragging, setDragging] = React.useState(false)
  const draft = services.useDraft(sessionId)
  const [expanded, setExpanded] = React.useState(false)
  const history = useRequest(signal => services.call('getSessionTurns', { sessionId }, signal), expanded ? sessionId : null, 0)
  const [confirmation, setPreview] = React.useState(null)
  const [conflict, setConflict] = React.useState(null)
  const [audienceConflict, setAudienceConflict] = React.useState(null)
  const [path, setPath] = React.useState('')
  const [reference, setReference] = React.useState('')
  const patch = changes => services.editDraft(sessionId, changes)
  const edit = (key, value) => patch({ [key]: value })
  const { pick, attachments, refs } = draft
  const threadId = draft.kind === 'append' ? draft.threadId || undefined : undefined
  const revision = services.useVersion()
  const paths = attachments.map(item => item.path)
  const tray = useRequest(signal => services.call('inspectTrayFiles', { sessionId, paths, threadId }, signal),
    paths.length ? JSON.stringify([threadId, paths]) : null, revision)
  const detail = useRequest(signal => services.call('getThreadDetail', { sessionId, threadId }, signal), threadId ?? null, revision)
  const notes = detail.data?.nodes?.filter(n => n.kind === 'note' && n.seq > detail.data.thread.liveState.latestHandoffSeq) ?? []
  const vault = useRequest(signal => services.files({ sessionId, threadId }, signal), threadId ?? null, revision)
  const total = tray.data?.files.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0) ?? 0
  const invalid = total > 104857600 || tray.data?.files.some(file => !file.readable)
  const targetFor = (item, index) => {
    if (!threadId) return ''
    const suggestion = tray.data?.files[index]?.suggestedReplace
    return item.replacesFileId ?? (suggestion?.threadId === threadId ? suggestion.fileId : '')
  }
  const generated = attachments.map(item => [item.path.split(/[\\/]/).pop(), item.note].filter(Boolean).join('：')).join('、')
  React.useEffect(() => {
    if (generated !== draft.auto && (!draft.conclusion.trim() || draft.conclusion === draft.auto)) patch({ conclusion: generated, auto: generated })
  }, [generated, draft.auto, draft.conclusion])
  const preview = confirmation?.draft === draft ? confirmation.preview : undefined
  const validation = conflict?.draft === draft ? conflict : undefined
  const audience = audienceConflict

  const changeDestination = changes => {
    patch({ ...changes, members: [], nextReplacement: undefined, preview: undefined,
      attachments: attachments.map(({ replacesFileId, ...item }) => item) })
    setPreview(null)
    setConflict(null)
    setAudienceConflict(null)
  }
  const update = (key, index, changes) => edit(key, draft[key].map((item, i) => i === index ? { ...item, ...changes } : item))
  const remove = (key, index) => {
    if (key === 'attachments') services.discard(sessionId, attachments[index].stageId)
    edit(key, draft[key].filter((_, i) => i !== index))
  }
  const allThreads = data?.threads.filter(item => item.status !== 'archived') ?? []
  const writableThreads = allThreads.filter(thread => thread.capabilities.canAppendHandoff)
  const readOnlyThreads = allThreads.filter(thread => !thread.capabilities.canAppendHandoff)
  const orderedTasks = orderTasksDfs(data?.tasks ?? [])
  const selectedThread = writableThreads.find(thread => thread.id === draft.threadId) ?? allThreads.find(thread => thread.id === draft.threadId)
  const directMemberIds = new Set((selectedThread?.members ?? []).map(member => member.userId))
  const validUsers = draft.kind === 'new' ? (data?.users ?? []).filter(user => user.id !== currentUserId) :
    (selectedThread?.members ?? []).map(member => data?.users?.find(user => user.id === member.userId) ?? member.user)
      .concat(selectedThread?.discussionMode === 'open' ? (selectedThread.viewers ?? []) : [])
      .filter(user => user && user.id !== currentUserId)
  const users = [...new Map(validUsers.map(user => [user.id, user])).values()]
  const appendAutoJoin = draft.kind === 'append' && selectedThread?.discussionMode === 'open' && !directMemberIds.has(currentUserId)
  React.useEffect(() => {
    if (!data) return
    const visibleTasks = data.tasks ?? []
    const validTask = visibleTasks.some(task => task.id === draft.taskId)
    if (draft.taskId && !validTask) patch({ taskId: '' })
    else if (draft.kind === 'new' && !draft.taskId) {
      const fallback = visibleTasks.length === 1 ? visibleTasks[0].id : visibleTasks.some(task => task.id === selectedTaskId) ? selectedTaskId : ''
      if (fallback) patch({ taskId: fallback })
    }
    if (draft.kind === 'append' && draft.threadId && !writableThreads.some(thread => thread.id === draft.threadId)) patch({ threadId: '' })
    const allowed = new Set(users.map(user => user.id))
    const members = draft.members.filter(id => allowed.has(id))
    if (members.length !== draft.members.length) patch({ members })
  }, [data, draft.kind, draft.taskId, draft.threadId, selectedTaskId, writableThreads.length, users.map(user => user.id).join(',')])
  function excerptPicker(key, text, label, viewLabel, editLabel, source) {
    if (!text.trim()) return h('div', { className: 'ar-row' }, label)
    const selected = pick[key] !== undefined
    const select = content => {
      const next = { ...pick }
      if (content === undefined) delete next[key]
      else next[key] = pickedExcerpt(source,text,content)
      edit('pick', next)
    }
    return h(React.Fragment, null,
      h('label', { className: 'ar-row' }, h('input', { type: 'checkbox', checked: selected,
        onChange: e => select(e.target.checked ? text : undefined) }), label),
      selected ? field(editLabel, h('textarea', { rows: 4, value: pick[key].content, onChange: e => select(e.target.value) })) :
        h('details', null, h('summary', null, viewLabel), h('pre', null, text)))
  }
  function prepare(current = draft) {
    setConflict(null)
    setAudienceConflict(null)
    setPreview(null)
    job.run(signal => {
      const excerpts = Object.entries(current.pick).filter(([key]) => !key.startsWith('note:') ||
        (current.kind === 'append' && current.threadId === threadId && notes.some(n => key === noteKey(threadId,n))))
        .map(([,item]) => item).filter(item => item.content.trim())
      const cleanRefs = current.refs.map(item => Object.fromEntries(Object.entries(item).filter(([, value]) => value.trim())))
      const optional = { excerpts, refs: cleanRefs, locked: lines(current.locked), openAssumptions: lines(current.assumptions),
        ruledOut: splitRows(current.ruledOut, '|', (option, rejectedBecause) => ({ option, rejectedBecause })),
        supersedes: splitRows(current.supersedes, '|', (seq, whatChanged) => ({ targetSeq: Number(seq.replace(/^#/, '')), whatChanged })),
      }
      const targetThread = current.kind === 'append' ? writableThreads.find(thread => thread.id === current.threadId) : undefined
      const allowedSet = current.kind === 'new' ? new Set((data?.users ?? []).map(user => user.id)) :
        targetThread ? new Set(effectiveRecipientIds(targetThread)) : new Set()
      const validMembers = current.members.filter(id => id !== currentUserId && allowedSet.has(id))
      const packet = { schemaVersion: 1, conclusion: current.conclusion,
        ...Object.fromEntries(Object.entries(optional).filter(([, entries]) => entries.length > 0)),
        ...(current.ask.trim() ? { ask: [{ text: current.ask, toUserIds: validMembers }] } : {}),
      }
      const destination = current.kind === 'new' ? { kind: 'new', taskId: current.taskId, title: current.title, memberIds: validMembers,
        ...(audience ? { expectedRecipientIds: audience.currentRecipientIds } : {}),
        discussionMode: current.discussionMode ?? 'private' } :
        { kind: 'append', threadId: current.threadId, mentions: validMembers,
          ...(targetThread ? { expectedRecipientIds: effectiveRecipientIds(targetThread),
            expectedMembershipRevision: targetThread.membershipRevision, expectedMountRevision: targetThread.mountRevision } : {}) }
      const files = current.attachments.map((item, index) => ({ path: item.path,
        replacesFileId: targetFor(item, index) || undefined, note: item.note?.trim() || undefined }))
      return services.call('prepareHandoff', { sessionId, draft: { ...destination, packet, attachments: files } }, signal)
    }, result => {
      setPreview({ ...result, draft: current })
      const attachmentIndex = result.preview.attachments.findIndex(file => file.staleTip)
      if (attachmentIndex >= 0) setConflict({ draft: current, attachmentIndex, currentTip: result.preview.attachments[attachmentIndex].staleTip })
    })
  }
  function retry(replacesFileId) {
    update('attachments', validation.attachmentIndex, { replacesFileId })
    prepare(services.draftFor(sessionId))
  }
  function commit() {
    const { confirmationCode } = confirmation
    job.run(signal => services.call('commitHandoff', { sessionId, confirmationCode }, signal), result => {
      if (result.outcome === 'conflict') {
        if (result.code === 'audience_changed') {
          setAudienceConflict({ ...result.audienceConflict, createdThreadId: result.createdThreadId })
          if (result.createdThreadId) {
            patch({ kind: 'append', threadId: result.createdThreadId, members: [] })
            setPreview(prev => prev ? { ...prev, draft: services.draftFor(sessionId) } : prev)
          }
        } else setConflict({ ...result.conflict, draft })
        services.refresh()
        return
      }
      if (services.draftFor(sessionId) === draft) services.editDraft(sessionId, null)
      onSent(result.thread.id)
    }, () => setPreview(null))
  }
  const namesFor = ids => ids.map(id => data?.users.find(user => user.id === id)?.displayName ?? id).join('、') || '无'
  const selectedNames = namesFor(draft.members)
  const back = () => { setPreview(null); setConflict(null); setAudienceConflict(null) }
  if (preview) return h('section', { className: 'ar-card ar-preview-card', 'aria-label': '交接确认' },
    h('div', { className: 'ar-preview-head' },
      h('h3', null, '确认交接到「' + preview.title + '」'),
      pill(preview.discussionMode === 'open' ? '任务成员可参与' : '仅成员可发言', preview.discussionMode === 'open' ? 'open' : 'private')),
    h('div', { className: 'ar-preview-meta' },
      h('div', { className: 'ar-preview-row' }, h('span', null, '所属任务'),
        h('span', null, (preview.tasks.map(task => task.title).join('、') || '无') + (preview.hasHiddenTasks ? ' · 另有未展示任务' : ''))),
      h('div', { className: 'ar-preview-row' }, h('span', null, '可见范围 · 直属成员（含本人）'),
        h('span', null, preview.recipients.map(user => user.displayName + ' @' + user.username).join('、') || '无')),
      h('div', { className: 'ar-preview-row' }, h('span', null, '任务继承可见'),
        h('span', null, preview.viewers?.length ? preview.viewers.map(user => user.displayName).join('、') : preview.taskScopeNotice || '无'))),
    h('p', null, '通知对象 · @ 提及：' + (draft.kind === 'append' || draft.ask.trim() ? selectedNames : '无')),
    h('p', null, '处理对象：' + (draft.ask.trim() ? selectedNames + ' · ' + draft.ask : '无')),
    preview.willAutoJoin ? h('p', { className: 'ar-autojoin-hint' }, '确认发送后将自动加入本议题直属成员') : null,
    h('pre', null, preview.conclusion),
    h('p', { className: 'ar-meta' }, '摘录 ' + preview.excerptsCount + ' 条 · 附件 ' + preview.attachments.length + ' 个（' +
      formatBytes(preview.totalAttachmentBytes) + '）· 确认 5 分钟内有效'),
    preview.attachments.map((file, index) => h('div', { key: index, className: 'ar-file' },
      h('strong', null, file.filename), ' · ' + formatBytes(file.sizeBytes) + ' · SHA-256 ' + file.sha256.slice(0, 12),
      h('p', null, file.replacesLabel ? '替换 ' + file.replacesLabel : '新文件', file.note && ' · ' + file.note),
      file.unchanged ? pill('内容未变化', 'mention') : null,
      file.staleTip ? pill('目标已过期，最新为 v' + file.staleTip.versionNo, 'corrected') : null)),
    nodeSection('本次摘录', Object.values(pick).filter(item => item.content.trim()).map(item =>
      h('details', null, h('summary', null, item.label + ' · ' + provenance[item.speaker]), h('pre', null, item.content)))),
    nodeSection('未复制路径引用', preview.refs.map(refText)), notice(preview.privacyNotice), notice(job.error, true),
    audience ? h('div', { className: 'ar-alert-box', role: 'alert' },
      h('p', null, (audienceReasonLabels[audience.reason] ?? '议题成员或任务范围已变更') + '，请重新核对接收范围。'),
      h('p', null, '当前可见范围（' + audience.currentRecipientIds.length + ' 人）：' + namesFor(audience.currentRecipientIds)),
      button('重新预览核对', () => prepare(services.draftFor(sessionId)), { disabled: job.busy })) : null,
    validation ? h('div', { className: 'ar-alert-box', role: 'alert' },
      h('p', null, preview.attachments[validation.attachmentIndex].filename + ' 已有更新，请核对后重新预览。'),
      button('基于最新 v' + validation.currentTip.versionNo + ' 重新预览为 v' + (validation.currentTip.versionNo + 1),
        () => retry(validation.currentTip.fileId), { disabled: job.busy }),
      button('改为独立新文件重新预览', () => retry(''), { disabled: job.busy })) : null,
    group(!validation && !audience ? button('确认发送', commit, { className: 'ar-btn-primary', disabled: job.busy }) : null,
      button('返回编辑', back, { className: 'ar-btn-ghost', disabled: job.busy })))
  const editText = (key, label, placeholder) => field(label,
    h('textarea', { rows: 2, value: draft[key], placeholder, onChange: e => edit(key, e.target.value), required: key === 'conclusion' }))
  const add = (key, value, reset) => {
    services.enqueue(sessionId, key, value.trim())
    reset('')
  }
  const pending = path.trim() ? '请先添加或清除手动输入的主机路径。' : reference.trim() ? '请先添加或清除引用路径。' : ''
  const duplicate = attachments.some((item, index) => {
    const target = targetFor(item, index)
    return target && attachments.some((other, i) => i < index && targetFor(other, i) === target)
  })
  const disabled = job.busy || importer.busy || !data || (draft.kind === 'new' && orderedTasks.length === 0) || invalid || duplicate || tray.loading || !!tray.error ||
    vault.loading || !!vault.error || !!draft.nextReplacement || !!pending
  const onFiles = files => {
    if (files.length && !job.busy) importer.run(signal => services.importFiles(sessionId, files, signal))
  }
  const filled = [draft.locked, draft.assumptions, draft.ruledOut, draft.supersedes].some(value => value.trim())
  return h('form', { className: 'ar-pack', onSubmit: event => { event.preventDefault(); if (!disabled) prepare() },
    onDragOver: e => {
      if (e.dataTransfer.types.includes('Files')) {
        e.preventDefault()
        e.dataTransfer.dropEffect = importer.busy ? 'none' : 'copy'
        setDragging(true)
      }
    },
    onDragLeave: e => { if (!e.currentTarget.contains(e.relatedTarget)) setDragging(false) },
    onDrop: e => { e.preventDefault(); setDragging(false); onFiles(Array.from(e.dataTransfer.files)) } },
    h('div', { className: 'ar-destination' },
      h('div', { className: 'ar-segments', role: 'group', 'aria-label': '发送到' },
        [['append', '追加到议题'], ['new', '新建议题']].map(([kind, label]) =>
          button(label, () => { if (draft.kind !== kind) changeDestination({ kind }) }, { key: kind, 'aria-pressed': draft.kind === kind }))),
      draft.kind === 'new' && data && orderedTasks.length === 0 ? notice('当前账号尚未加入任何任务，请先在 Web 端创建或加入任务后再新建议题。', true) : null,
      draft.kind === 'new' ? h(React.Fragment, null,
        h('select', { required: true, value: draft.taskId, 'aria-label': '所属任务', onChange: e => edit('taskId', e.target.value) },
          h('option', { value: '' }, '选择所属任务'), orderedTasks.map(({ task, label }) => h('option', { key: task.id, value: task.id }, label))),
        h('input', { required: true, value: draft.title, maxLength: 500, 'aria-label': '议题标题',
          placeholder: '输入新议题标题…', onChange: e => edit('title', e.target.value) }),
        h('div', { className: 'ar-mode-row' }, h('span', null, '讨论模式'), h('div', { className: 'ar-segments', role: 'group', 'aria-label': '讨论模式' },
          button('仅成员可发言', () => edit('discussionMode', 'private'), { 'aria-pressed': draft.discussionMode !== 'open' }),
          button('任务成员可参与', () => edit('discussionMode', 'open'), { 'aria-pressed': draft.discussionMode === 'open' }))),
        h('p', { className: 'ar-mode-help' }, draft.discussionMode === 'open' ? '任务可见成员首次发言将自动加入直属成员。' : '任务可见成员可只读查看与下载。')) :
        h(React.Fragment, null,
          h('select', { required: true, value: draft.threadId, 'aria-label': '议题', onChange: e => changeDestination({ threadId: e.target.value }) },
            h('option', { value: '' }, '选择议题'), writableThreads.map(thread => h('option', { key: thread.id, value: thread.id }, thread.title)),
            readOnlyThreads.length ? h('optgroup', { label: '仅任务只读（不可交接）' }, readOnlyThreads.map(thread => h('option', { key: thread.id, value: thread.id, disabled: true }, thread.title))) : null),
          appendAutoJoin ? h('p', { className: 'ar-autojoin-hint' }, '任务成员可参与 · 确认发送后将自动加入本议题直属成员') : null)),
    h('section', { className: 'ar-attachments' + (dragging ? ' ar-dragging' : ''), 'aria-label': '待发附件' },
      h('div', { className: 'ar-toolbar' }, h('h3', null, '待发附件'),
        pill('已选 ' + attachments.length + ' 件 · ' + (tray.loading ? '校验中' : formatBytes(total)) + ' / 100 MiB', 'size')),
      h(FilePicker, { services, sessionId, draft, remove, importing: importer.busy, onFiles }),
      notice(importer.error, true),
      draft.nextReplacement ? h('div', { className: 'ar-ask ar-toolbar' },
        '待选新版文件：将替换 ' + draft.nextReplacement.filename + ' v' + draft.nextReplacement.versionNo,
        button('取消', () => edit('nextReplacement', undefined), { className: 'ar-btn-ghost' })) : null,
      attachments.map((item, index) => {
        const info = tray.data?.files[index]
        const target = targetFor(item, index)
        const suggested = info?.suggestedReplace
        const current = vault.data?.find(file => file.fileId === target)
        const replacement = current ?? (suggested?.fileId === target ? suggested : undefined)
        const targetLabel = replacement ? '替换 ' + replacement.filename + ' v' + replacement.versionNo : '替换 ' + target
        const name = info?.filename ?? item.path.split(/[\\/]/).pop()
        const local = item.source === 'browser'
        return h('div', { key: item.path, className: 'ar-queued' },
          h('div', { className: 'ar-file-head' },
            h('strong', { className: 'ar-filename', title: local ? name : item.path }, name),
            info?.readable ? h('span', { className: 'ar-meta' }, formatBytes(info.sizeBytes)) : null,
            info?.errorCode ? pill('不可读', 'corrected') : local ? pill('本地选取', 'human') :
              suggested ? pill(suggested.modified ? '已在本地修改' : '内容未变化', 'mention') : null,
            button('×', () => remove('attachments', index), { className: 'ar-btn-ghost', 'aria-label': '移除附件 ' + name })),
          notice(info?.errorCode && message(new Error(info.errorCode)), true),
          h('div', { className: 'ar-version' },
            h('select', { value: target, disabled: !threadId, 'aria-label': '版本 ' + name, title: target ? targetLabel : '新文件',
              onChange: e => update('attachments', index, { replacesFileId: e.target.value }) },
              h('option', { value: '' }, '新文件'),
              target && !current ? h('option', { value: target }, targetLabel) : null,
              vault.data?.map(file => h('option', { key: file.fileId, value: file.fileId,
                disabled: attachments.some((other, i) => i !== index && targetFor(other, i) === file.fileId) },
              file.fileId === target ? '替换 v' + file.versionNo + ' · ' + file.filename :
                '替换 ' + file.filename + ' v' + file.versionNo + ' · #' + file.nodeSeq))),
            h('input', { value: item.note ?? '', 'aria-label': '改动说明 ' + name, placeholder: '改动说明（可选）',
              onChange: e => update('attachments', index, { note: e.target.value }) })))
      }),
      notice(tray.error || vault.error, true), notice(duplicate && '请为每个附件选择不同的替换目标。', true),
      notice(total > 104857600 && errors.attachment_too_large, true),
      h('details', { className: 'ar-manual' }, h('summary', null, '+ 手动输入主机路径'),
        h('div', { className: 'ar-inline' },
          h('input', { value: path, maxLength: 4096, 'aria-label': '本机文件路径', placeholder: '工作区相对路径或绝对路径', onChange: e => setPath(e.target.value) }),
          button('按路径添加', () => add('attachments', path, setPath), { disabled: !path.trim() || attachments.length >= 10 })))),
    editText('conclusion', '结论', '简述本次交接结论或文件改动要点…'),
    users.length ? h('div', { className: 'ar-row ar-people', role: 'group', 'aria-label': draft.kind === 'new' ? '邀请同事' : '提及同事' },
      h('strong', null, draft.kind === 'new' ? '邀请同事' : '提及同事'),
      users.map(user => {
        const active = draft.members.includes(user.id)
        const isViewer = draft.kind === 'append' && !directMemberIds.has(user.id)
        return button(user.displayName + (isViewer ? ' · 任务' : ''), () => edit('members', active ? draft.members.filter(id => id !== user.id) : [...draft.members, user.id]),
          { key: user.id, title: '@' + user.username + (isViewer ? '（任务可见）' : ''), 'aria-pressed': active, className: 'ar-chip' })
      })) : null,
    h('details', { open: !!draft.ask.trim() }, h('summary', null, '处理对象 · 请同事处理（可选）' + (draft.ask.trim() ? ' · 已填写' : '')),
      h('textarea', { rows: 2, value: draft.ask, 'aria-label': '请同事处理', onChange: e => edit('ask', e.target.value) })),
    h('details', { className: 'ar-refs', open: refs.length > 0 },
      h('summary', null, '外部路径引用（' + refs.length + '）'),
      refs.map((ref, index) => h('div', { key: ref.path, className: 'ar-queued' },
        h('div', { className: 'ar-file-head' }, h('code', { className: 'ar-filename', title: ref.path }, ref.path),
          button('×', () => remove('refs', index), { className: 'ar-btn-ghost', 'aria-label': '移除引用 ' + ref.path })),
        h('div', { className: 'ar-inline' }, [['host', '主机'], ['label', '标签'], ['note', '备注']].map(([key, label]) =>
          h('input', { key, value: ref[key] ?? '', placeholder: label, 'aria-label': label, onChange: e => update('refs', index, { [key]: e.target.value }) }))))),
      h('div', { className: 'ar-inline' },
        h('input', { value: reference, 'aria-label': '引用路径', placeholder: '引用路径（不复制内容）', onChange: e => setReference(e.target.value) }),
        button('+ 添加路径引用', () => add('refs', reference, setReference), { disabled: !reference.trim() || refs.length >= 50 }))),
    notes.length ? h('details', null, h('summary', null, '自上次交接以来有 ' + notes.length + ' 条轻回复，勾选可带入本次交接摘录'),
      notes.map(note => {
        const source = noteSource(note)
        return h('div', { key: note.id }, excerptPicker(noteKey(threadId,note), note.bodyText, source.label,
          '查看轻回复', '编辑摘录', source))
      })) : null,
    h('details', { className: 'ar-excerpts', onToggle: e => setExpanded(e.currentTarget.open) }, h('summary', null, '原话摘录（' + Object.keys(pick).length + '）'), notice(history.loading && '正在读取原话…'), notice(history.error, true),
      history.data?.turns.length === 0 ? notice('当前会话暂无原话。') : null,
      history.data?.turns.map((turn, index) => h('section', { key: index },
        excerptPicker(turn.turnSeq + turn.speaker, turn.text, turnLabel(turn) + ' · ' + (turn.speaker === 'human' ? '本人原话' : 'Agent 回答') +
          (turn.hasAttachments ? ' · 有附件' : ''), '查看原文', '编辑摘录以删节私密内容',
          { sourceTurnSeq: turn.turnSeq, speaker: turn.speaker, label: turnLabel(turn) }),
        turn.toolResults?.length ? h('details', { className: 'ar-tools-box' },
          h('summary', null, '工具反馈 (' + turn.toolResults.length + ')'),
          turn.toolResults.map(tool => h('div', { key: tool.callId, className: 'ar-tool-result' },
            excerptPicker(turn.turnSeq + ':' + tool.callId, tool.text,
              h(React.Fragment, null, pill(tool.toolName, 'external'), tool.isError ? pill('失败', 'corrected') : null,
                tool.summary ? h('span', null, tool.summary) : null), '查看输出', '编辑工具反馈以删节敏感内容',
              { sourceTurnSeq: turn.turnSeq, speaker: 'external', redacted: tool.truncated,
                label: turnLabel(turn) + ' · 工具 · ' + tool.toolName + (tool.isError ? '（失败）' : '') })))) : null))),
    h('details', null, h('summary', null, '边界和修订（可选）' + (filled ? ' · 已填写' : '')),
      editText('locked', '已锁定红线', '每行一条'), editText('assumptions', '待核实前提', '每行一条'),
      editText('ruledOut', '已排除方案', '每行：方案 | 否决原因'), editText('supersedes', '修订', '每行：旧序号 | 修订内容')),
    h('div', { className: 'ar-send' }, notice(job.error, true), notice(pending),
      group(h('button', { className: 'ar-btn-primary', disabled, title: pending || undefined }, '预览交接'),
        button('清空草稿', () => {
          for (const item of attachments) services.discard(sessionId, item.stageId)
          services.editDraft(sessionId, null)
          setPath('')
          setReference('')
          back()
        }, { className: 'ar-btn-ghost', disabled: job.busy || importer.busy }))))
}
