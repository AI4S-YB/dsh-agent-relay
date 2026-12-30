import { useEffect, useId, useImperativeHandle, useRef, useState } from 'react'
import type { FormEvent, Ref } from 'react'
import { flushSync } from 'react-dom'
import { type V2TaskDetailResponse, versionConflictTipSchema } from '@local/agent-relay-shared'
import { Plus, Send } from 'lucide-react'
import type { AppendNodeV2, CreateThreadV2, ThreadNode, User, V2MeUser, V2TaskSummary, V2Thread, V2ThreadResponse, V2UsersResponse, VaultFile, VersionConflictTip } from '@local/agent-relay-shared'
import { ApiError, api, json, message, mutationKey, requestKey, sendNode, threadPath } from './api.js'
import type { Attachment, Delivery } from './api.js'
import { DraftError, PacketFields, choices, field, packetFrom } from './packet.js'
import { Attachments, Dialog, Feedback, MemberPicker } from './ui.js'

function useUsers(enabled: boolean) {
  const [users, setUsers] = useState<User[]>()
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    setError('')
    api<V2UsersResponse>('/api/v2/users', { signal: controller.signal })
      .then(result => setUsers(result.users))
      .catch(error => { if (!controller.signal.aborted) setError(message(error)) })
    return () => controller.abort()
  }, [enabled, attempt])
  return { users, error, retry: () => retry(value => value + 1) }
}

function UsersFeedback({ error, retry }: { error: string; retry: () => void }) {
  return error ? <><Feedback error={error} /><button className="button" type="button" onClick={retry}>重试加载成员</button></>
    : <p className="muted" role="status">正在加载成员…</p>
}

function mayBeCommitted(error: unknown): boolean {
  return !(error instanceof ApiError) || error.status >= 500
}

export function AddMembers({ thread, onSaved }: { thread: V2Thread; onSaved: () => void }) {
  const id = useId()
  const popover = useRef<HTMLDivElement>(null)
  const [opened, setOpened] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const directory = useUsers(opened)
  const available = directory.users?.filter(user => !thread.members.some(member => member.userId === user.id))

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const memberIds = choices(new FormData(event.currentTarget), 'members')
    if (!memberIds.length) { setError('请选择至少一位成员。'); return }
    setBusy(true)
    setError('')
    try {
      await api(`${threadPath(thread.id)}/members`, json('POST', { memberIds }, requestKey()))
      popover.current?.hidePopover()
      onSaved()
    } catch (error) {
      setError(message(error))
    } finally {
      setBusy(false)
    }
  }

  return <>
    <button className="button ghost xs member-trigger" type="button" popoverTarget={id} onClick={() => setOpened(true)}><Plus size={13} />添加成员</button>
    <div ref={popover} id={id} popover="auto" className="member-popover" aria-label="添加成员">
      <form onSubmit={submit}>
        <fieldset className="stack-sm" disabled={busy}>
          <legend>添加成员</legend>
          {available ? <MemberPicker name="members" users={available} empty="所有同事都已加入。" /> : <UsersFeedback {...directory} />}
          <Feedback error={error} />
          <div className="dialog-footer">
            <button className="button primary sm" disabled={!available?.length}>确认添加</button>
          </div>
        </fieldset>
      </form>
    </div>
  </>
}

function fileSummary(files: Attachment[]) {
  return files.map(({ file, note }) => file.name + (note?.trim() ? ' · ' + note.trim() : '')).join('、')
}

function useTray() {
  const [files, setFiles] = useState<Attachment[]>([])
  const [conclusion, onConclusion] = useState('')
  function update(next: Attachment[]) {
    if (!conclusion.trim() || conclusion === fileSummary(files)) onConclusion(fileSummary(next))
    setFiles(next)
  }
  return { files, update, packet: { conclusion, onConclusion } }
}

type NewAttempt = { body: CreateThreadV2; node?: AppendNodeV2; files: Attachment[] }

function requestTargets(data: FormData) {
  return choices(data, 'ask-rows').filter(id => field(data, 'ask-text-' + id).trim()).flatMap((id, askIndex) => {
    if (!data.has('track-' + id)) return []
    const userIds = choices(data, 'ask-to-' + id)
    if (!userIds.length) throw new DraftError('请选择需要回复的接收人。')
    return [{ askIndex, userIds }]
  })
}

export function NewThread({ user, tasks, defaultTaskId, onClose, onCreated, onCreateTask }: {
  user: V2MeUser; tasks: V2TaskSummary[]; defaultTaskId?: string; onClose: () => void; onCreated: (thread: V2Thread) => void; onCreateTask: () => void
}) {
  const directory = useUsers(true)
  const [selected, setSelected] = useState<string[]>([])
  const [initial, setInitial] = useState(false)
  const [taskId, setTaskId] = useState(defaultTaskId ?? tasks[0]?.id ?? '')
  const [taskMembers, setTaskMembers] = useState<string[]>()
  useEffect(() => {
    const controller = new AbortController()
    if (taskId) void api<V2TaskDetailResponse>('/api/v2/tasks/' + encodeURIComponent(taskId), { signal: controller.signal })
      .then(({ members }) => {
        if (!controller.signal.aborted) setTaskMembers(members.map(member => member.userId))
      }).catch(() => {
        if (!controller.signal.aborted) {
          setTaskMembers([])
          setError('无法加载任务成员，提交时将核对可见范围。')
        }
      })
    return () => controller.abort()
  }, [taskId])
  const direct = [user.id, ...selected]
  const inherited = (taskMembers ?? []).filter(id => !direct.includes(id))
  const names = (ids: string[]) => ids.map(id => directory.users?.find(person => person.id === id)?.displayName ?? id).join('、') || '无'
  const [discussionMode, setDiscussionMode] = useState<'private' | 'open'>('private')
  const tray = useTray()
  const [created, setCreated] = useState<V2Thread>()
  const [progress, setProgress] = useState('')
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(false)
  const pending = useRef<NewAttempt>(null)
  const creation = useRef<Delivery>({ uploads: new WeakMap() })
  const delivery = useRef<Delivery>({ uploads: new WeakMap() })

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    const data = new FormData(event.currentTarget)
    let attempt = retry ? pending.current : null
    if (!attempt) {
      try {
        const title = field(data, 'title').trim()
        if (!created && !title) throw new DraftError('请填写议题标题。')
        if (!created && !taskId) throw new DraftError('请先选择一个任务。')
        const node = initial ? { kind: 'handoff' as const, packet: packetFrom(data), requestTargets: requestTargets(data) } : undefined
        const attachments = node ? tray.files : []
        attempt = {
          body: { taskId, title, expectedRecipientIds: [...direct, ...inherited], memberIds: selected, discussionMode, initialNode: attachments.length ? undefined : node },
          node: attachments.length || created ? node : undefined, files: attachments,
        }
      } catch (error) {
        setError(error instanceof DraftError ? error.message : message(error))
        return
      }
    }
    pending.current = attempt
    setProgress(created ? '正在准备首节点' : '正在创建议题')
    let thread = created
    try {
      if (!thread) {
        const result = await api<V2ThreadResponse>('/api/v2/threads', json('POST', attempt.body, mutationKey(creation.current, attempt.body)))
        thread = result.thread
        setCreated(thread)
      }
      if (attempt.node) await sendNode(thread.id, {
        ...attempt.node,
        expectedRecipientIds: [...new Set([...thread.members.map(m => m.userId), ...(thread.viewers ?? []).map(viewer => viewer.id)])].sort(),
        expectedMembershipRevision: thread.membershipRevision,
        expectedMountRevision: thread.mountRevision,
      }, attempt.files, delivery.current, setProgress)
      onCreated(thread)
    } catch (error) {
      if (!thread && error instanceof ApiError && error.code === 'audience_changed') {
        const ids = (error.details as { currentRecipientIds?: string[] } | undefined)?.currentRecipientIds
        if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) {
          setTaskMembers(ids.filter(id => !direct.includes(id)))
          setRetry(false)
          setError('可见范围已更新，请核对下方名单后再次确认创建。')
          return
        }
      }
      const uncertain = mayBeCommitted(error) && (!thread || !!delivery.current.mutation)
      setRetry(uncertain)
      setError(uncertain ? '发送结果未确认。请沿用原内容重试。' : message(error))
    } finally {
      setProgress('')
    }
  }

  const available = directory.users?.filter(person => person.id !== user.id)
  const recipients = [user, ...(available?.filter(person => selected.includes(person.id) || (discussionMode === 'open' && inherited.includes(person.id))) ?? [])]
  const close = () => created ? onCreated(created) : onClose()
  return <Dialog title="新建议题" onClose={close} busy={!!progress}>
    <form className="stack" onSubmit={submit}>
      {created && <p className="notice">「{created.title}」已创建。可以继续发送首节点。</p>}
      <fieldset className="stack" disabled={!!progress || retry}>
        {!created && <>
          <label>议题标题<input name="title" placeholder="简洁概括协作议题" required autoFocus /></label>
          <div className="form-grid-2">
            {tasks.length ? <label>所属任务<select value={taskId} onChange={event => { setTaskMembers(undefined); setTaskId(event.target.value) }} required>{tasks.map(task => <option key={task.id} value={task.id}>{task.title}</option>)}</select></label>
              : <p className="notice">暂无可见任务。<button className="button sm" type="button" onClick={onCreateTask}>新建任务</button></p>}
            <label>讨论模式<select name="discussionMode" value={discussionMode} onChange={event => setDiscussionMode(event.target.value as 'private' | 'open')}><option value="private">仅成员可发言（默认）</option><option value="open">任务成员可参与（自动加入）</option></select></label>
          </div>
          <p className="muted">{discussionMode === 'open' ? '任务可见成员首次发言将自动加入直属成员' : '任务可见成员可只读查看与下载'}</p>
          <p>可见范围 · 直属成员：我{selected.length ? '、' + names(selected) : ''} · 任务继承可见：{taskMembers ? names(inherited) : '加载中…'}</p>
          <fieldset onChange={event => {
            const form = event.currentTarget.closest('form')
            if (form) setSelected(choices(new FormData(form), 'members'))
          }}><legend>邀请同事</legend>
            {available ? <MemberPicker users={available} name="members" /> : <UsersFeedback {...directory} />}
          </fieldset>
          <label className="choice inline-check"><input type="checkbox" checked={initial} onChange={event => setInitial(event.target.checked)} />同时发送首个交接节点</label>
        </>}
        <fieldset className="stack" disabled={!initial} hidden={!initial}>
          <Attachments files={tray.files} onChange={tray.update} />
          <p className="notice">文件交接 · 下游 Agent 可同步</p>
          <PacketFields users={recipients} {...tray.packet} />
        </fieldset>
      </fieldset>
      <Feedback error={error} />
      <footer className="dialog-footer">
        <button className="button ghost sm" type="button" disabled={!!progress} onClick={close}>{created ? '前往议题' : '取消'}</button>
        <button className="button primary sm" disabled={!!progress || !taskMembers}>{retry ? '重试发送' : created ? '发送首节点' : '创建议题'}</button>
      </footer>
      {progress && <p className="muted" role="status">{progress}…</p>}
    </form>
  </Dialog>
}

export type ReplaceFile = (target: VaultFile) => void

export function Composer({ thread, nodes, userId, onSent, targets, ref }: {
  thread: V2Thread; nodes: ThreadNode[]; userId: string; onSent: () => void; targets: VaultFile[]; ref: Ref<ReplaceFile>
}) {
  const [resolve, setResolve] = useState(() => new URLSearchParams(location.search).get('resolve'))
  const [mode, setMode] = useState<'note' | 'handoff'>(resolve ? 'handoff' : 'note')
  const tray = useTray()
  const { files } = tray
  const [target, setTarget] = useState<VaultFile>()
  const [conflict, setConflict] = useState<{ file: File; tip: VersionConflictTip }>()
  const form = useRef<HTMLFormElement>(null)
  const explicitNote = useRef(false)
  const audience = useRef<{ recipientIds: string[]; membershipRevision: number; mountRevision: number } | undefined>(undefined)
  const [error, setError] = useState('')
  const [progress, setProgress] = useState('')
  const [retry, setRetry] = useState(false)
  const [version, setVersion] = useState(0)
  const pending = useRef<{ node: AppendNodeV2; files: Attachment[] }>(null)
  const delivery = useRef<Delivery>({ uploads: new WeakMap() })
  const members = thread.members.map(member => member.user)
  const recipients = [...new Map([...members, ...(thread.viewers ?? [])].map(member => [member.id, member])).values()]
  const directory = useUsers(true)
  const mentionable = (thread.discussionMode === 'open' ? recipients : members)
    .filter(person => directory.users?.some(active => active.id === person.id))
  function snapshotAudience() {
    audience.current ??= {
      recipientIds: recipients.map(member => member.id).sort(),
      membershipRevision: thread.membershipRevision,
      mountRevision: thread.mountRevision,
    }
    return audience.current
  }

  useImperativeHandle(ref, () => file => {
    if (progress || retry) return
    setTarget(file)
    const picker = form.current?.querySelector<HTMLInputElement>('input[type=file]')
    picker?.focus()
    picker?.scrollIntoView({ block: 'center' })
  })

  function changeFiles(next: Attachment[]) {
    if (next.length > files.length) {
      if (!explicitNote.current) setMode('handoff')
      if (target && !files.some(entry => entry.replacesFileId === target.fileId)) {
        next[files.length].replacesFileId = target.fileId
      }
      setTarget(undefined)
      audience.current ??= snapshotAudience()
    }
    if (!next.length) {
      explicitNote.current = false
      audience.current = undefined
    }
    setConflict(undefined)
    tray.update(next)
  }

  function recover(replacesFileId?: string) {
    if (!conflict) return
    const next = files.map(item => item.file === conflict.file ? { ...item, replacesFileId } : item)
    delivery.current.mutation = undefined
    // Submit the current form, including edits made after the conflict.
    flushSync(() => changeFiles(next))
    form.current?.requestSubmit()
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    const data = new FormData(event.currentTarget)
    let attempt = retry ? pending.current : null
    if (!attempt) {
      try {
        const bodyText = field(data, 'note') || fileSummary(files)
        if (mode === 'note' && !bodyText.trim()) throw new DraftError('请填写回复内容。')
        const snapshot = snapshotAudience()
        const node: AppendNodeV2 = mode === 'note'
          ? { kind: 'note', bodyText, mentions: choices(data, 'mentions'), expectedRecipientIds: snapshot.recipientIds, expectedMembershipRevision: snapshot.membershipRevision, expectedMountRevision: snapshot.mountRevision }
          : { kind: 'handoff', resolveTargetIds: resolve ? [resolve] : undefined, mentions: choices(data, 'mentions'), packet: packetFrom(data, nodes), requestTargets: requestTargets(data), expectedRecipientIds: snapshot.recipientIds, expectedMembershipRevision: snapshot.membershipRevision, expectedMountRevision: snapshot.mountRevision }
        attempt = { node, files }
      } catch (error) {
        setError(error instanceof DraftError ? error.message : message(error))
        return
      }
    }
    pending.current = attempt
    setConflict(undefined)
    setError('')
    setProgress('正在准备发送')
    try {
      await sendNode(thread.id, attempt.node, attempt.files, delivery.current, setProgress)
      if (resolve && attempt.node.kind === 'handoff') { setResolve(null); history.replaceState(null, '', location.pathname) }
      delivery.current = { uploads: new WeakMap() }
      pending.current = null
      setVersion(value => value + 1)
      changeFiles([])
      tray.packet.onConclusion('')
      setTarget(undefined)
      setRetry(false)
      setMode('note')
      onSent()
    } catch (error) {
      if (error instanceof ApiError && error.code === 'version_conflict') {
        const details = error.details as { fileId?: string; currentTip?: unknown } | undefined
        const tip = versionConflictTipSchema.safeParse(details?.currentTip)
        const item = attempt.files.find(entry => delivery.current.uploads.get(entry.file)?.id === details?.fileId)
        if (tip.success && item && details?.fileId) {
          setRetry(false)
          setConflict({ file: item.file, tip: tip.data })
          onSent()
          return
        }
      }
      if (error instanceof ApiError && error.code === 'audience_changed') {
        audience.current = undefined
        onSent()
        setRetry(false)
        const reason = (error.details as { reason?: string } | undefined)?.reason
        setError(reason === 'mounts' ? '议题任务挂载已变更，请核对可见范围后重新发送。'
          : reason === 'recipients' ? '议题任务可见成员已变更，请核对可见范围后重新发送。'
            : '议题成员已变更，请核对成员列表后重新发送。')
        return
      }
      const uncertain = mayBeCommitted(error) && !!delivery.current.mutation
      setRetry(uncertain)
      setError(uncertain ? '发送结果未确认。请沿用原内容重试。' : message(error))
    } finally {
      setProgress('')
    }
  }

  return <form id="composer" ref={form} key={version} className="composer stack" aria-label="发送节点" onSubmit={submit}>
    <fieldset className="stack" disabled={!!progress || retry}>
      {resolve && mode === 'handoff' && <p>发布后将同时结单 <button type="button" onClick={() => setResolve(null)}>取消关联</button></p>}
      {target && <div className="notice">下一个附件将替换 {target.filename} (v{target.versionNo})
        <button className="button" type="button" onClick={() => setTarget(undefined)}>取消替换</button></div>}
      <Attachments files={files} onChange={changeFiles} targets={targets} />
      <div className="segmented" role="group" aria-label="发送方式">
        <button type="button" aria-pressed={mode === 'note'} onClick={() => {
          explicitNote.current = files.length > 0
          setMode('note')
        }}>轻回复（仅人看）</button>
        <button type="button" aria-pressed={mode === 'handoff'} onClick={() => {
          explicitNote.current = false
          setMode('handoff')
        }}>文件交接</button>
      </div>
      <p role="status" className={mode === 'handoff' ? 'notice' : 'notice human'}>
        {mode === 'handoff' ? '文件交接 · 下游 Agent 可同步' : '仅人看 · 不入 Agent 上下文'}
      </p>
      <p className="muted">可见范围 · 直属成员：{members.map(user => user.displayName).join('、')} · 任务继承可见：{thread.viewers?.map(user => user.displayName).join('、') || '无'}</p>
      <fieldset className="stack" disabled={mode !== 'note'} hidden={mode !== 'note'}>
        <label className="sr-only" htmlFor="note-box">回复内容</label>
        <textarea id="note-box" name="note" rows={3} required={!files.length} placeholder="回复同事。轻回复不进入 Agent 上下文。" />
        <details className="field-section"><summary>通知对象 · @ 成员</summary><MemberPicker users={mentionable.filter(member => member.id !== userId)} name="mentions" mention empty="议题暂无其他成员。" /></details>
      </fieldset>
      <fieldset disabled={mode !== 'handoff'} hidden={mode !== 'handoff'}><PacketFields users={mentionable} nodes={nodes} {...tray.packet} /></fieldset>
    </fieldset>
    {conflict && <div role="alert" className="notice human stack">
      <p>{conflict.tip.authorDisplayName} 已发布 {conflict.tip.filename} v{conflict.tip.versionNo} (#{conflict.tip.nodeSeq})。请选择如何发送 {conflict.file.name}。</p>
      <div className="form-actions">
        <button type="button" className="button" onClick={() => recover(conflict.tip.fileId)}>基于最新 v{conflict.tip.versionNo} 提交为 v{conflict.tip.versionNo + 1}</button>
        <button type="button" className="button" onClick={() => recover()}>改为独立新文件发送</button>
      </div>
    </div>}
    <Feedback error={error} />
    <div className="form-actions">
      {progress && <span className="muted" role="status">{progress}…</span>}
      <button className="button primary" disabled={!!progress}><Send size={16} />{retry ? '重试发送' : mode === 'note' ? '发送回复' : '发送交接'}</button>
    </div>
  </form>
}
