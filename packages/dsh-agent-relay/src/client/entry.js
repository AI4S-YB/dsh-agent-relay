const Client = {
  inject: ['connection', 'slots', 'sidebarRight', 'sidebarRightTabs', 'sessions', 'uiWorkspace'],
  apply(ctx) {
    const services = createClientServices(ctx)
    function Footer({ wide }) {
      const sessionId = services.useActive()
      const { totalUnreadThreads } = services.usePoll(sessionId)
      return h('button', { type: 'button', className: 'dsh-button dsh-button--ghost',
        title: '消息中心', 'aria-label': totalUnreadThreads ? '消息中心 · ' + totalUnreadThreads + ' 个未读议题' : '消息中心',
        onClick: () => services.open(), disabled: !sessionId }, wide ? '消息中心' : '消息',
        totalUnreadThreads > 0 ? badge(totalUnreadThreads) : null)
    }
    function Title({ sessionId }) {
      const active = services.useActive()
      const { totalUnreadThreads } = services.usePoll(active === sessionId ? sessionId : undefined)
      return h('span', null, '消息中心', totalUnreadThreads > 0 ? badge(totalUnreadThreads) : null)
    }
    function Dock({ sessionId, inputActions }) {
      const active = services.useActive()
      const { linked } = services.usePoll(active === sessionId ? sessionId : undefined)
      const job = useJob()
      if (!linked?.behindCount) return null
      const latest = linked.latestNode
      function sync(deliver) {
        const span = deliver === 'draft' ? inputActions?.captureInsertion?.() : undefined
        job.run(signal => services.call('syncToSession', { sessionId, threadId: linked.threadId, mode: 'delta', deliver }, signal), value => {
          if (deliver === 'draft') insertion(inputActions, value, span)
          services.refresh()
        })
      }
      return h('section', { className: 'ar-dock', 'aria-label': '议题新增进展' }, styles,
        group(h('span', null, '议题「' + linked.title + '」新增 ' + linked.behindCount + ' 条进展' +
          (latest ? '（#' + latest.seq + ' ' + latest.authorDisplayName + '：' + latest.preview + '）' : '')),
        button('一键同步增量（立即对齐）', () => sync('prompt'), { disabled: job.busy }),
        button('放入输入框', () => sync('draft'), { disabled: job.busy }), button('查看', () => services.open(sessionId, linked.threadId))),
        notice(job.error, true))
    }
    function toolView(label) {
      return ({ phase, block, sessionId }) => {
        const failed = phase === 'result' && block.isError
        let record = phase === 'result' && !failed ? block.meta : undefined
        if (!record?.threadId && phase === 'result' && !failed) {
          const text = block.content?.find?.(item => item.type === 'text')?.text
          try {
            if (text?.startsWith('<agent-relay-handoff')) {
              const envelope = new DOMParser().parseFromString(text, 'application/xml').documentElement
              if (envelope.tagName === 'agent-relay-handoff') record = {
                threadId: envelope.getAttribute('thread_id'), title: envelope.getAttribute('title'),
                seq: envelope.getAttribute('synced_range')?.split('..').at(-1),
              }
            } else if (text) record = JSON.parse(text)
          } catch { /* The tool has no structured summary. */ }
        }
        return h('article', { className: 'ar-card' }, styles, h('h3', null, label),
          notice(phase !== 'result' ? '处理中…' : failed ? '操作失败。请核对连接、权限或附件。' :
            record?.title ? '「' + record.title + '」 #' + record.seq + (record.attachments === undefined ? '' : ' · 附件 ' + record.attachments + ' 个') : '操作完成。', failed),
          record?.threadId ? button('在消息中心查看', () => services.open(sessionId, record.threadId)) : null)
      }
    }
    function add(name, key, component) {
      ctx.effect(() => ctx.slots.inject(name, () => ctx.slots.register({ name, key, id: packageId + '/' + name + (key ?? '') }, component)))
    }
    ctx.effect(() => ctx.sidebarRightTabs.register({ id: packageId, kind: panelKind, title: () => '消息中心' }))
    add('sidebar.footer.action', undefined, Footer)
    add('sidebar.right.pane.tab', packageId, props => props.sessionId ?
      h(Center, { key: props.sessionId, ...props, services, ctx }) : notice('请打开或新建会话。'))
    add('sidebar.right.pane.tab.title', packageId, Title)
    add('conversation.composer.dock', undefined, Dock)
    add('plugins.bundle.config', packageId, () => h(Settings, { services }))
    add('tool.call.toolview', 'relay_send_handoff', toolView('发送交接'))
    add('tool.call.toolview', 'relay_pull_thread', toolView('同步议题'))
  },
}
