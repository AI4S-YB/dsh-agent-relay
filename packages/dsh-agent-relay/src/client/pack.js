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

function Pack({ services, sessionId, currentUserId, data, onSent }) {
  const job = useJob()
  const draft = services.useDraft(sessionId)
  const [expanded, setExpanded] = React.useState(false)
  const history = useRequest(signal => services.call('getSessionTurns', { sessionId }, signal), expanded ? sessionId : null, 0)
  const [confirmation, setPreview] = React.useState(null)
  const [conflict, setConflict] = React.useState(null)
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
  const changeDestination = changes => patch({ ...changes, members: [], nextReplacement: undefined,
    attachments: attachments.map(({ path, note }) => ({ path, note })) })
  const update = (key, index, changes) => edit(key, draft[key].map((item, i) => i === index ? { ...item, ...changes } : item))
  const remove = (key, index) => edit(key, draft[key].filter((_, i) => i !== index))
  const threads = data?.threads.filter(item => item.status !== 'archived') ?? []
  const users = data?.users.filter(user => user.id !== currentUserId && (draft.kind === 'new' ||
    threads.find(thread => thread.id === draft.threadId)?.members.some(member => member.userId === user.id))) ?? []
  function excerptPicker(key, text, label, viewLabel, editLabel, source) {
    if (!text.trim()) return h('div', { className: 'ar-row' }, label)
    const selected = pick[key] !== undefined
    const select = content => {
      const next = { ...pick }
      if (content === undefined) delete next[key]
      else next[key] = { ...source, content, redacted: !!source.redacted || content !== text }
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
    setPreview(null)
    job.run(signal => {
      const excerpts = Object.values(pick).filter(item => item.content.trim())
      const cleanRefs = refs.map(item => Object.fromEntries(Object.entries(item).filter(([, value]) => value.trim())))
      const optional = { excerpts, refs: cleanRefs, locked: lines(draft.locked), openAssumptions: lines(draft.assumptions),
        ruledOut: splitRows(draft.ruledOut, '|', (option, rejectedBecause) => ({ option, rejectedBecause })),
        supersedes: splitRows(draft.supersedes, '|', (seq, whatChanged) => ({ targetSeq: Number(seq.replace(/^#/, '')), whatChanged })),
      }
      const packet = { schemaVersion: 1, conclusion: draft.conclusion,
        ...Object.fromEntries(Object.entries(optional).filter(([, entries]) => entries.length > 0)),
        ...(draft.ask.trim() ? { ask: [{ text: draft.ask, toUserIds: draft.members }] } : {}),
      }
      const destination = draft.kind === 'new' ? { kind: 'new', title: draft.title, memberIds: draft.members } :
        { kind: 'append', threadId: draft.threadId, mentions: draft.members }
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
        setConflict({ ...result.conflict, draft })
        services.refresh()
        return
      }
      if (services.draftFor(sessionId) === draft) services.editDraft(sessionId, null)
      onSent(result.thread.id)
    }, () => setPreview(null))
  }
  const back = () => { setPreview(null); setConflict(null) }
  if (preview) return h('section', { className: 'ar-card', 'aria-label': '交接确认' },
    h('h3', null, '确认交接到「' + preview.title + '」'),
    h('p', null, '同事：' + (preview.recipients.map(user => user.displayName + ' @' + user.username).join('、') || '无')),
    h('pre', null, preview.conclusion),
    h('p', null, '摘录 ' + preview.excerptsCount + ' 条，附件 ' + preview.attachments.length + ' 个 · ' +
      formatBytes(preview.totalAttachmentBytes) + '。确认在 5 分钟内有效。'),
    preview.attachments.map((file, index) => h('div', { key: index, className: 'ar-file' },
      h('strong', null, file.filename), ' · ' + formatBytes(file.sizeBytes) + ' · SHA-256 ' + file.sha256.slice(0, 12),
      h('p', null, file.replacesLabel ? '替换 ' + file.replacesLabel : '新文件', file.note && ' · ' + file.note),
      file.unchanged ? pill('内容未变化', 'mention') : null,
      file.staleTip ? pill('目标已过期，最新为 v' + file.staleTip.versionNo, 'corrected') : null)),
    nodeSection('本次摘录', Object.values(pick).filter(item => item.content.trim()).map(item =>
      h('details', null, h('summary', null, item.label + ' · ' + provenance[item.speaker]), h('pre', null, item.content)))),
    nodeSection('未复制路径引用', preview.refs.map(refText)), notice(preview.privacyNotice), notice(job.error, true),
    validation ? h('div', { role: 'alert' },
      h('p', null, preview.attachments[validation.attachmentIndex].filename + ' 已有更新，请核对后重新预览。'),
      button('基于最新 v' + validation.currentTip.versionNo + ' 重新预览为 v' + (validation.currentTip.versionNo + 1),
        () => retry(validation.currentTip.fileId), { disabled: job.busy }),
      button('改为独立新文件重新预览', () => retry(''), { disabled: job.busy })) : null,
    group(!validation ? button('确认发送', commit, { className: 'ar-btn-primary', disabled: job.busy }) : null,
      button('返回编辑', back, { className: 'ar-btn-ghost', disabled: job.busy })))
  const editText = (key, label, placeholder) => field(label,
    h('textarea', { rows: 2, value: draft[key], placeholder, onChange: e => edit(key, e.target.value), required: key === 'conclusion' }))
  const add = (key, value, reset) => {
    services.enqueue(sessionId, key, value.trim())
    reset('')
  }
  return h('form', { onSubmit: event => { event.preventDefault(); prepare() } },
        field('发送到', h('select', { value: draft.kind, onChange: e => changeDestination({ kind: e.target.value }) },
          h('option', { value: 'new' }, '新建议题'), h('option', { value: 'append' }, '追加到议题'))),
        draft.kind === 'new' ? field('议题标题', h('input', { required: true, value: draft.title, maxLength: 500,
          onChange: e => edit('title', e.target.value) })) :
          field('议题', h('select', { required: true, value: draft.threadId,
            onChange: e => changeDestination({ threadId: e.target.value }) },
          h('option', { value: '' }, '选择议题'), threads.map(thread => h('option', { key: thread.id, value: thread.id }, thread.title)))),
        h('fieldset', null, h('legend', null, '待发附件 · ' + formatBytes(total) + ' / 100 MiB'),
          draft.nextReplacement ? group('下一份附件将替换 ' + draft.nextReplacement.filename + ' v' + draft.nextReplacement.versionNo,
            button('取消替换', () => edit('nextReplacement', undefined))) : null,
          attachments.map((item, index) => {
            const info = tray.data?.files[index]
            const target = targetFor(item, index)
            const suggested = info?.suggestedReplace
            const older = target && !vault.data?.some(file => file.fileId === target)
            return h('div', { key: item.path, className: 'ar-file' },
              h('strong', null, info?.filename ?? item.path), info?.readable ? ' · ' + formatBytes(info.sizeBytes) : null,
              h('div', { className: 'ar-meta' }, item.path), notice(info?.errorCode && message(new Error(info.errorCode)), true),
              suggested ? pill(suggested.modified ? '已在本地修改' : '内容未变化', 'mention') : null,
              field('版本', h('select', { value: target, disabled: !threadId, onChange: e => update('attachments', index, { replacesFileId: e.target.value }) },
                h('option', { value: '' }, '新文件'),
                older ? h('option', { value: target }, '替换 ' + (suggested?.fileId === target ? suggested.filename + ' v' + suggested.versionNo : target)) : null,
                vault.data?.map(file => h('option', { key: file.fileId, value: file.fileId,
                  disabled: attachments.some((other, i) => i !== index && targetFor(other, i) === file.fileId) },
                '替换 ' + file.filename + ' v' + file.versionNo + ' · #' + file.nodeSeq)))),
              field('改动说明', h('input', { value: item.note ?? '', onChange: e => update('attachments', index, { note: e.target.value }) })),
              button('移除附件', () => remove('attachments', index)))
          }),
          notice(tray.loading && '正在校验附件…'), notice(tray.error || vault.error, true),
          notice(total > 104857600 && errors.attachment_too_large, true),
          field('本机文件路径', h('input', { value: path, maxLength: 4096, placeholder: '工作区相对路径或绝对路径', onChange: e => setPath(e.target.value) })),
          button('按路径添加', () => add('attachments', path, setPath), { disabled: !path.trim() || attachments.length >= 10 })),
        h('fieldset', null, h('legend', null, '外部路径引用（未复制）'),
          refs.map((ref, index) => h('div', { key: ref.path, className: 'ar-file' }, h('code', null, ref.path),
            ...[['host', '主机'], ['label', '标签'], ['note', '备注']].map(([key, label]) =>
              field(label, h('input', { value: ref[key] ?? '', onChange: e => update('refs', index, { [key]: e.target.value }) }))),
            button('移除引用', () => remove('refs', index)))),
          field('引用路径', h('input', { value: reference, onChange: e => setReference(e.target.value) })),
          button('添加路径引用', () => add('refs', reference, setReference), { disabled: !reference.trim() || refs.length >= 50 })),
        editText('conclusion', '结论'),
        users.length ? h('fieldset', null, h('legend', null, draft.kind === 'new' ? '邀请同事' : '提及同事'),
          users.map(user => h('label', { key: user.id, className: 'ar-row' },
            h('input', { type: 'checkbox', checked: draft.members.includes(user.id), onChange: e => edit('members',
              e.target.checked ? [...draft.members, user.id] : draft.members.filter(id => id !== user.id)) }),
            user.displayName + ' @' + user.username))) : null,
        editText('ask', '请同事处理（可选）'),
        h('details', { onToggle: e => setExpanded(e.currentTarget.open) }, h('summary', null, '原话摘录 (' + Object.keys(pick).length + ')'), notice(history.loading && '正在读取原话…'), notice(history.error, true),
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
        h('details', null, h('summary', null, '边界和修订（可选）'),
          editText('locked', '已锁定红线', '每行一条'), editText('assumptions', '待核实前提', '每行一条'),
          editText('ruledOut', '已排除方案', '每行：方案 | 否决原因'), editText('supersedes', '修订', '每行：旧序号 | 修订内容')),
        notice(job.error, true),
        group(h('button', { className: 'ar-btn-primary', disabled: job.busy || !data || invalid || tray.loading || !!tray.error ||
          vault.loading || !!vault.error || !!draft.nextReplacement || !!path.trim() || !!reference.trim() }, '预览交接'),
          button('清空草稿', () => { services.editDraft(sessionId, null); setPath(''); setReference(''); back() }, { disabled: job.busy })))
}
