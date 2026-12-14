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
  const history = useRequest(signal => services.call('getSessionTurns', { sessionId }, signal), sessionId, 0)
  const [draft, setDraft] = React.useState({ kind: 'new', title: '', threadId: '', conclusion: '', members: [],
    locked: '', assumptions: '', ruledOut: '', supersedes: '', paths: '', ask: '' })
  const [pick, setPick] = React.useState({})
  const [preview, setPreview] = React.useState(null)
  const [sent, setSent] = React.useState('')
  const edit = (key, value) => setDraft(previous => ({ ...previous, [key]: value }))
  const threads = data?.threads.filter(item => item.status !== 'archived') ?? []
  const users = data?.users.filter(user => user.id !== currentUserId && (draft.kind === 'new' ||
    threads.find(thread => thread.id === draft.threadId)?.members.some(member => member.userId === user.id))) ?? []
  const editPick = (key, value) => setPick(previous => ({ ...previous, [key]: value }))
  function excerptPicker(key, text, label, viewLabel, editLabel) {
    if (!text.trim()) return h('div', { className: 'ar-row' }, label)
    const selected = pick[key] !== undefined
    return h(React.Fragment, null,
      h('label', { className: 'ar-row' }, h('input', { type: 'checkbox', checked: selected,
        onChange: e => editPick(key, e.target.checked ? text : undefined) }), label),
      selected ? field(editLabel, h('textarea', { rows: 4, value: pick[key], onChange: e => editPick(key, e.target.value) })) :
        h('details', null, h('summary', null, viewLabel), h('pre', null, text)))
  }
  function prepare(event) {
    event.preventDefault()
    setSent('')
    job.run(signal => {
      const excerpts = (history.data?.turns ?? []).flatMap((turn, index) => {
        const label = turnLabel(turn)
        const sourceTurnSeq = turn.turnSeq
        const content = pick[index]
        const selected = content?.trim() ? [{ speaker: turn.speaker, sourceTurnSeq, content, label,
          redacted: content !== turn.text }] : []
        for (const [toolIndex, tool] of (turn.toolResults ?? []).entries()) {
          const content = pick[index + ':' + toolIndex]
          if (!content?.trim()) continue
          selected.push({ speaker: 'external', sourceTurnSeq, content,
            label: label + ' · 工具 · ' + tool.toolName + (tool.isError ? '（失败）' : ''),
            redacted: content !== tool.text || tool.truncated })
        }
        return selected
      })
      const optional = { excerpts, locked: lines(draft.locked), openAssumptions: lines(draft.assumptions),
        ruledOut: splitRows(draft.ruledOut, '|', (option, rejectedBecause) => ({ option, rejectedBecause })),
        supersedes: splitRows(draft.supersedes, '|', (seq, whatChanged) => ({ targetSeq: Number(seq.replace(/^#/, '')), whatChanged })),
      }
      const packet = { schemaVersion: 1, conclusion: draft.conclusion,
        ...Object.fromEntries(Object.entries(optional).filter(([, entries]) => entries.length > 0)),
        ...(draft.ask.trim() ? { ask: [{ text: draft.ask, toUserIds: draft.members }] } : {}),
      }
      const destination = draft.kind === 'new' ? { kind: 'new', title: draft.title, memberIds: draft.members } :
        { kind: 'append', threadId: draft.threadId, mentions: draft.members }
      return services.call('prepareHandoff', { sessionId, draft: { ...destination, packet, attachmentPaths: lines(draft.paths) } }, signal)
    }, setPreview)
  }
  function commit() {
    const { confirmationCode } = preview
    job.run(signal => services.call('commitHandoff', { sessionId, confirmationCode }, signal), result => {
      setPreview(null)
      setSent('已发送到「' + result.thread.title + '」 #' + result.node.seq)
      setDraft({ kind: 'new', title: '', threadId: '', conclusion: '', members: [], locked: '', assumptions: '', ruledOut: '', supersedes: '', paths: '', ask: '' })
      setPick({})
      onSent(result.thread.id)
    }, () => setPreview(null))
  }
  const editText = (key, label, placeholder) => field(label,
    h('textarea', { rows: 2, value: draft[key], placeholder, onChange: e => edit(key, e.target.value), required: key === 'conclusion' }))
  return h(React.Fragment, null,
    h('h2', null, '从当前会话打包发出'), notice(sent), notice(job.error, true),
    preview ? h('section', { className: 'ar-card', 'aria-label': '交接确认' },
      h('h3', null, '确认交接到「' + preview.preview.title + '」'),
      h('p', null, '同事：' + (preview.preview.recipients.map(user => user.displayName).join('、') || '无')),
      h('pre', null, preview.preview.conclusion),
      h('p', null, '摘录 ' + preview.preview.excerptsCount + ' 条，附件 ' + preview.preview.attachments.length + ' 个。确认在 5 分钟内有效。'),
      preview.preview.attachments.length ? h('ul', null, preview.preview.attachments.map((file, index) =>
        h('li', { key: index }, file.filename + ' · ' + file.sizeBytes + ' B · SHA-256 ' + file.sha256.slice(0, 12)))) : null,
      notice(preview.preview.privacyNotice), group(button('确认发送', commit, { className: 'ar-btn-primary', disabled: job.busy }),
        button('返回编辑', () => setPreview(null), { className: 'ar-btn-ghost', disabled: job.busy }))) :
      h('form', { onSubmit: prepare },
        h('p', null, '议题成员可查看结论、摘录和附件。发送前请删除凭据、私聊及无关资料。'),
        field('发送到', h('select', { value: draft.kind, onChange: e => setDraft({ ...draft, kind: e.target.value, members: [] }) },
          h('option', { value: 'new' }, '新建议题'), h('option', { value: 'append' }, '追加到议题'))),
        draft.kind === 'new' ? field('议题标题', h('input', { required: true, value: draft.title, maxLength: 500,
          onChange: e => edit('title', e.target.value) })) :
          field('议题', h('select', { required: true, value: draft.threadId,
            onChange: e => setDraft({ ...draft, threadId: e.target.value, members: [] }) },
          h('option', { value: '' }, '选择议题'), threads.map(thread => h('option', { key: thread.id, value: thread.id }, thread.title)))),
        editText('conclusion', '结论'),
        users.length ? h('fieldset', null, h('legend', null, draft.kind === 'new' ? '邀请同事' : '提及同事'),
          users.map(user => h('label', { key: user.id, className: 'ar-row' },
            h('input', { type: 'checkbox', checked: draft.members.includes(user.id), onChange: e => edit('members',
              e.target.checked ? [...draft.members, user.id] : draft.members.filter(id => id !== user.id)) }),
            user.displayName + ' @' + user.username))) : null,
        editText('ask', '请同事处理（可选）'),
        h('fieldset', null, h('legend', null, '摘录原话'), notice(history.loading && '正在读取原话…'), notice(history.error, true),
          history.data?.turns.length === 0 ? notice('当前会话暂无原话。') : null,
          history.data?.turns.map((turn, index) => h('section', { key: index },
            excerptPicker(index, turn.text, turnLabel(turn) + ' · ' + (turn.speaker === 'human' ? '本人原话' : 'Agent 回答') +
              (turn.hasAttachments ? ' · 有附件' : ''), '查看原文', '编辑摘录以删节私密内容'),
            turn.toolResults?.length ? h('details', { className: 'ar-tools-box' },
              h('summary', null, '工具反馈 (' + turn.toolResults.length + ')'),
              turn.toolResults.map((tool, toolIndex) => h('div', { key: tool.callId, className: 'ar-tool-result' },
                excerptPicker(index + ':' + toolIndex, tool.text,
                  h(React.Fragment, null, pill(tool.toolName, 'external'), tool.isError ? pill('失败', 'corrected') : null,
                    tool.summary ? h('span', null, tool.summary) : null), '查看输出', '编辑工具反馈以删节敏感内容')))) : null))),
        h('details', null, h('summary', null, '边界和修订（可选）'),
          editText('locked', '已锁定红线', '每行一条'), editText('assumptions', '待核实前提', '每行一条'),
          editText('ruledOut', '已排除方案', '每行：方案 | 否决原因'), editText('supersedes', '修订', '每行：旧序号 | 修订内容')),
        editText('paths', '主机附件路径（可选）', '每行一个路径，也可使用相对于会话工作目录的路径'),
        h('button', { className: 'ar-btn-primary', disabled: job.busy || !data }, '预览交接')))
}
