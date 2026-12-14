const ruledOutText = item => item.option + '：' + item.rejectedBecause
const time = (iso, props = {}) => h('time', { dateTime: iso, ...props }, shortTime(iso))

function detailList(label, entries, render) {
  return entries.length ? h('details', null, h('summary', null, label + ' (' + entries.length + ')'),
    h('ul', null, entries.map((entry, index) => h('li', { key: index }, render(entry))))) : null
}

function Boundary({ state }) {
  const active = state.activeLocked.filter(item => item.supersededBySeq === undefined)
  const corrected = state.activeLocked.filter(item => item.supersededBySeq !== undefined)
  function entry(text, supersededBySeq) {
    return supersededBySeq === undefined ? text : h(React.Fragment, null, h('s', { className: 'ar-muted' }, text),
      pill('已由 #' + supersededBySeq + ' 修正', 'corrected ar-correction'))
  }
  return h('section', { className: 'ar-card ar-boundary' },
    h('div', { className: 'ar-toolbar' }, h('h3', null, '边界卡'),
      state.latestHandoffSeq > 0 ? h('span', { className: 'ar-meta' }, '更新自 #' + state.latestHandoffSeq) : null),
    h('p', { className: 'ar-copy' }, state.latestConclusion ?? '暂无交接。'),
    active.length ? h('div', { className: 'ar-redline' }, h('strong', null, '有效红线'),
      h('ul', null, active.map((item, index) => h('li', { key: index }, item.text)))) : null,
    detailList('待核实前提', state.activeOpenAssumptions, item => item.text),
    detailList('已排除方案', state.ruledOut, item => entry(ruledOutText(item), item.supersededBySeq)),
    detailList('已修正红线', corrected, item => entry(item.text, item.supersededBySeq)),
    detailList('最新附件', state.latestFiles, file => '#' + file.nodeSeq + ' · ' + file.filename))
}

const provenance = { human: '本人原话', agent: '外部 Agent 推导 · 未核实', external: '外部摘录' }

function nodeSection(label, entries) {
  return entries?.length ? h('section', { className: 'ar-section' }, h('h4', null, label),
    h('ul', null, entries.map((entry, index) => h('li', { key: index }, entry)))) : null
}

function NodeStream({ nodes, members }) {
  const names = ids => ids.map(id => '@' + (members.get(id) ?? id)).join('、')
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
      node.files.length ? group(...node.files.map(file => pill('📎 ' + file.filename, 'file', { key: file.id }))) : null)
  }))
}

function ThreadDetail({ services, ctx, sessionId, inputActions, threadId, revision, onChanged, onBack }) {
  const result = useRequest(signal => services.call('getThreadDetail', { sessionId, threadId }, signal), threadId, revision)
  const [note, setNote] = React.useState('')
  const [target, setTarget] = React.useState('')
  const [delivery, setDelivery] = React.useState('')
  const job = useJob()
  const noteJob = useJob()
  const busy = job.busy || noteJob.busy
  const sessionList = services.useSessions()
  const items = (sessionList?.ids ?? []).map(id => sessionList.byId?.[id])
    .filter(item => item && item.id !== sessionId && !item.origin && !item.blank)
  const request = { sessionId, threadId }
  function sync(deliver, targetSessionId) {
    setDelivery('')
    const span = !targetSessionId && deliver === 'draft' ? inputActions?.captureInsertion?.() : undefined
    job.run(signal => services.call('syncToSession', { ...request, targetSessionId, mode: 'full', deliver }, signal), value => {
      if (deliver === 'draft') insertion(inputActions, value, span)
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
      await services.call('syncToSession', { ...request, targetSessionId, mode: 'full', deliver: 'prompt' }, signal)
      return targetSessionId
    }, targetSessionId => {
      ctx.uiWorkspace.openSession(targetSessionId)
      onChanged()
    })
  }
  const back = button('← 返回列表', onBack, { className: 'ar-btn-ghost' })
  if (!result.data) return h(React.Fragment, null, back, notice(result.error ?? '正在读取议题…', !!result.error))
  const { thread, nodes, syncedSeq } = result.data
  const members = new Map(thread.members.map(member => [member.userId, member.user.displayName]))
  return h(React.Fragment, null,
    h('header', { className: 'ar-thread-head' },
      h('div', { className: 'ar-toolbar' }, back,
        h('div', { className: 'ar-meta' }, pill(statusLabels[thread.status], 'status'),
          h('span', null, '已同步 #' + syncedSeq + ' / #' + thread.latestSeq))),
      h('h2', null, thread.title),
      group(...thread.members.map(member => pill(member.user.displayName, 'member', { key: member.userId })))),
    h(Boundary, { state: thread.liveState }),
    h('section', { className: 'ar-sync', 'aria-label': '带入会话' },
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
    h(NodeStream, { nodes, members }),
    thread.status !== 'archived' ? h('form', { className: 'ar-note-form', onSubmit: event => {
      event.preventDefault()
      if (busy || !note.trim()) return
      const idempotencyKey = randomKey()
      noteJob.run(signal => services.call('postNote', { ...request, bodyText: note, idempotencyKey }, signal),
        () => { setNote(''); onChanged() })
    } }, h('textarea', { rows: 2, value: note, onChange: event => setNote(event.target.value), required: true, maxLength: 60000,
      'aria-label': '轻回复', placeholder: '发一句轻回复（不入 Agent 上下文）…' }),
    h('button', { className: 'ar-btn-primary', disabled: busy || !note.trim() }, '发送留言'), notice(noteJob.error, true)) : null)
}

function ThreadCard({ thread, onOpen }) {
  const latest = thread.latestNodeSummary
  return h('button', { type: 'button', className: 'ar-thread-card', onClick: onOpen },
    h('span', { className: 'ar-row' }, h('strong', { className: 'ar-thread-title' }, thread.title),
      thread.hasUnreadMention ? pill('@我', 'mention') : null,
      thread.unreadCount > 0 ? pill(thread.unreadCount, 'unread', { 'aria-label': '未读 ' + thread.unreadCount + ' 条' }) : null),
    h('span', { className: 'ar-preview ar-muted' }, latest ? '#' + latest.seq + ' ' + latest.authorDisplayName + '：' + latest.preview : '暂无节点'),
    h('span', { className: 'ar-meta' }, h('span', null, thread.members.map(member => member.user.displayName).join('、')),
      pill(statusLabels[thread.status], 'status'), time(thread.updatedAt)))
}

function Center({ services, ctx, sessionId, inputActions }) {
  const [view, setView] = React.useState('center')
  const [threadId, setThread] = React.useState(null)
  const panelRef = React.useRef(null)
  React.useLayoutEffect(() => { panelRef.current.scrollTop = 0 }, [view, threadId])
  const revision = services.useVersion()
  const summary = services.usePoll(sessionId)
  const configured = summary.configured
  const results = useRequest(signal => services.call('listThreads', { sessionId }, signal), configured ? sessionId : null, revision)
  function viewThread(id) {
    setView('center')
    setThread(id)
  }
  React.useEffect(() => {
    const route = services.navigation.get(sessionId)
    if (!route) return
    services.navigation.delete(sessionId)
    viewThread(route.threadId)
  }, [revision, sessionId])
  const base = summary.serverUrl
  return h('section', { ref: panelRef, className: 'ar-panel', 'aria-label': '消息中心' }, styles,
    h('nav', { className: 'ar-topbar', 'aria-label': '消息中心导航' },
      h('div', { className: 'ar-segments' }, button('消息中心', () => viewThread(null), { 'aria-pressed': view === 'center' }),
        button('打包发出', () => setView('pack'), { 'aria-pressed': view === 'pack' })),
      base ? h('a', { href: base, target: '_blank', rel: 'noopener noreferrer', 'aria-label': '打开完整 Web' }, 'Web ↗') : null),
    h(DeltaBanner, { services, sessionId, inputActions, summary, onView: viewThread }),
    notice(!configured && (summary.error || (configured === false ? '请先在插件配置中绑定令牌。' : '正在检查连接…')), !!summary.error),
    notice(results.error, true), results.error ? button('重试', () => services.refresh(true)) : null,
    configured && view === 'pack' ? h(Pack, { services, sessionId, currentUserId: summary.user?.id, data: results.data, onSent: id => {
      viewThread(id)
      services.refresh()
    } }) : null,
    configured && view === 'center' && threadId ? h(ThreadDetail, { key: threadId, services, ctx, sessionId, inputActions, threadId,
      revision, onChanged: () => services.refresh(), onBack: () => viewThread(null) }) : null,
    configured && view === 'center' && !threadId ? h('div', { className: 'ar-list', 'aria-label': '议题列表' },
      notice(results.loading && '正在读取议题…'), notice(results.data?.threads.length === 0 && '暂无议题。'),
      results.data?.threads.map(thread => h(ThreadCard, { key: thread.id, thread, onOpen: () => viewThread(thread.id) }))) : null)
}
