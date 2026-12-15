const Client = {
  inject: ['connection', 'slots', 'sidebarRight', 'sidebarRightTabs', 'sessions', 'uiWorkspace'],
  apply(ctx) {
    const services = createClientServices(ctx)
    // Optional Cordis child lifetime keeps manual entry available without the menu service.
    ctx.inject(['contextMenus'], scope => {
      if (!scope.contextMenus?.register) return
      for (const [target, key, label] of [
        ['file', 'attachments', '加入消息中心待发附件'], ['directory', 'refs', '作为路径引用加入消息中心'],
      ]) scope.effect(() => scope.contextMenus.register({
        id: packageId + '/' + target, target, order: 250,
        resolve: ({ sessionId, path }) => sessionId && path ? [{
          id: key, label, failureLabel: '待发列表已满，请先移除部分项目。',
          run: () => services.enqueue(sessionId, key, path),
        }] : [],
      }))
    })
    function Footer({ wide }) {
      const sessionId = services.useActive()
      const { totalUnreadThreads } = services.usePoll(sessionId)
      const queued = trayCount(services.useDraft(sessionId))
      return h('button', { type: 'button', className: 'dsh-button dsh-button--ghost',
        title: '消息中心', 'aria-label': totalUnreadThreads ? '消息中心 · ' + totalUnreadThreads + ' 个未读议题' : '消息中心',
        onClick: () => services.open(), disabled: !sessionId }, tabStyles, wide ? '消息中心' : '消息', queued ? ' (' + queued + ')' : null,
        totalUnreadThreads > 0 ? h('span', { className: 'ar-tab-count ar-footer-count', 'aria-hidden': true }, totalUnreadThreads) : null)
    }
    function Title({ sessionId }) {
      const active = services.useActive()
      const { totalUnreadThreads } = services.usePoll(active === sessionId ? sessionId : undefined)
      const queued = trayCount(services.useDraft(sessionId))
      return h('span', { className: 'ar-tab-title' }, tabStyles, '消息中心', queued ? '待发 ' + queued : null,
        totalUnreadThreads > 0 ? h('span', { className: 'ar-tab-count', 'aria-label': totalUnreadThreads + ' 个未读议题' }, totalUnreadThreads) : null)
    }
    function Dock({ sessionId, inputActions }) {
      const active = services.useActive()
      const summary = services.usePoll(active === sessionId ? sessionId : undefined)
      return h(DeltaBanner, { services, sessionId, inputActions, summary, dock: true,
        onView: threadId => services.open(sessionId, threadId) })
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
