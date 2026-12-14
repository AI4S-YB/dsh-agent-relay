function Boundary({ state }) {
  const entries = [['有效红线', state.activeLocked.filter(item => item.supersededBySeq === undefined).map(item => item.text)],
    ['待核实前提', state.activeOpenAssumptions.map(item => item.text)],
    ['已排除方案', state.ruledOut.map(item => item.option + '：' + item.rejectedBecause +
      (item.supersededBySeq ? '（由 #' + item.supersededBySeq + ' 修订）' : ''))],
    ['最新附件', state.latestFiles.map(file => '#' + file.nodeSeq + ' · ' + file.filename)]]
  return h('section', { className: 'ar-card', style: { position: 'sticky', top: 0, background: 'var(--dsw-alias-bg-base, Canvas)' } },
    h('h3', null, '边界卡'), h('p', null, state.latestConclusion ?? '暂无交接。'),
    entries.map(([label, items]) => items.length ? h('details', { key: label, open: label === '有效红线' },
      h('summary', null, label), h('ul', null, items.map((item, index) => h('li', { key: index }, item)))) : null))
}

function NodeStream({ nodes }) {
  const provenance = { human: '本人原话', agent: '外部 Agent 推导', external: '外部摘录' }
  return h(React.Fragment, null, notice(!nodes.length && '议题暂无动态。'), nodes.map(node =>
    h('article', { className: 'ar-card', key: node.id },
      h('h3', null, '#' + node.seq + ' · ' + node.author.displayName + ' · ' + (node.kind === 'note' ? '留言' : '交接')),
      h('pre', null, node.packet?.conclusion ?? node.bodyText),
      node.packet?.excerpts?.map((item, index) => h('details', { key: index },
        h('summary', null, badge(provenance[item.speaker]), ' ', item.label, item.redacted ? ' · 已删节' : ''),
        h('pre', null, item.content))),
      node.files.length ? h('ul', null, node.files.map(file => h('li', { key: file.id }, file.filename))) : null)))
}

function ThreadDetail({ services, ctx, sessionId, inputActions, threadId, revision, onChanged }) {
  const result = useRequest(signal => services.call('getThreadDetail', { sessionId, threadId }, signal), threadId, revision)
  const [note, setNote] = React.useState('')
  const [target, setTarget] = React.useState('')
  const [delivery, setDelivery] = React.useState('')
  const job = useJob()
  const sessionList = services.useSessions()
  const items = (sessionList?.ids ?? []).map(id => sessionList.byId?.[id])
    .filter(item => item && item.id !== sessionId && !item.origin && !item.blank)
  const request = { sessionId, threadId }
  function sync(deliver, targetSessionId) {
    const span = !targetSessionId && deliver === 'draft' ? inputActions?.captureInsertion?.() : undefined
    job.run(signal => services.call('syncToSession', { ...request, targetSessionId, mode: 'full', deliver }, signal), value => {
      if (deliver === 'draft') insertion(inputActions, value, span)
      if (targetSessionId) ctx.uiWorkspace.openSession(targetSessionId)
      setDelivery(deliver === 'draft' ? '已放入输入框。' : '对齐请求已入队。')
      onChanged()
    })
  }
  function start() {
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
  if (!result.data) return notice(result.error ?? '正在读取议题…', !!result.error)
  const { thread, nodes } = result.data
  return h(React.Fragment, null,
    h('h2', null, thread.title), notice(statusLabels[thread.status] + ' · 已同步 #' + result.data.syncedSeq + ' / #' + thread.latestSeq),
    h(Boundary, { state: thread.liveState }),
    h('fieldset', null, h('legend', null, '带入会话'),
      group(button('放入当前输入框', () => sync('draft'), { disabled: job.busy }),
        button('立即让当前 Agent 对齐', () => sync('prompt'), { disabled: job.busy })),
      field('已有会话', h('select', { value: target, onChange: event => setTarget(event.target.value) },
        h('option', { value: '' }, sessionList?.phase === 'pending' ? '正在读取会话…' : '选择已有会话'),
        items.map(item => h('option', { key: item.id, value: item.id },
          (item.displayTitle || item.title || item.id) + ' · ' + new Date(item.updatedAt).toLocaleString())))),
      group(button('带入并切换到已有会话', () => sync('prompt', target), { disabled: job.busy || !target }),
        button('新开会话带入', start, { disabled: job.busy })), notice(delivery)),
    notice(job.error, true),
    h(NodeStream, { nodes }),
    thread.status !== 'archived' ? h('form', { onSubmit: event => {
      event.preventDefault()
      const idempotencyKey = randomKey()
      job.run(signal => services.call('postNote', { ...request, bodyText: note, idempotencyKey }, signal), () => { setNote(''); onChanged() })
    } }, field('留言', h('textarea', { value: note, onChange: e => setNote(e.target.value), required: true, maxLength: 60000 })),
    h('button', { disabled: job.busy || !note.trim() }, '发送留言')) : null)
}

function Center({ services, ctx, sessionId, inputActions }) {
  const [view, setView] = React.useState('center')
  const [threadId, setThread] = React.useState(null)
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
  return h('section', { className: 'ar-panel', 'aria-label': '消息中心' }, styles,
    group(button('消息中心', () => { setView('center'); setThread(null) }, { 'aria-pressed': view === 'center' }),
      button('从当前会话打包发出', () => setView('pack'), { 'aria-pressed': view === 'pack' }),
      base ? h('a', { href: base, target: '_blank', rel: 'noopener noreferrer' }, '打开完整 Web') : null),
    h(DeltaBanner, { services, sessionId, inputActions, summary, onView: viewThread }),
    notice(!configured && (summary.error || (configured === false ? '请先在插件配置中绑定令牌。' : '正在检查连接…')), !!summary.error),
    notice(results.error, true), results.error ? button('重试', () => services.refresh(true)) : null,
    configured && view === 'pack' ? h(Pack, { services, sessionId, currentUserId: summary.user?.id, data: results.data, onSent: id => {
      setView('center'); setThread(id); services.refresh()
    } }) : null,
    configured && view === 'center' && threadId ? h(ThreadDetail, { key: threadId, services, ctx, sessionId, inputActions, threadId,
      revision, onChanged: () => services.refresh() }) : null,
    configured && view === 'center' && !threadId ? h(React.Fragment, null,
      h('h2', null, '议题'), notice(results.loading && '正在读取议题…'), notice(results.data?.threads.length === 0 && '暂无议题。'),
      results.data?.threads.map(thread => h('div', { key: thread.id, className: 'ar-card' },
        button(thread.title, () => setThread(thread.id)), ' ', statusLabels[thread.status],
        thread.unreadCount > 0 ? badge('未读 ' + thread.unreadCount) : null,
        thread.hasUnreadMention ? badge('@我') : null))) : null)
}
