import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Plus, Send } from 'lucide-react'
import type { AppendNodeRequest, CreateThreadRequest, Thread, ThreadNode, ThreadResponse, User, UsersResponse } from '@local/agent-relay-shared'
import { ApiError, api, json, message, mutationKey, requestKey, sendNode, threadPath } from './api.js'
import type { Delivery } from './api.js'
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
    api<UsersResponse>('/api/v1/users', { signal: controller.signal })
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

export function AddMembers({ thread, onSaved }: { thread: Thread; onSaved: () => void }) {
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
    <button className="button member-trigger" type="button" popoverTarget={id} onClick={() => setOpened(true)}><Plus size={16} />添加成员</button>
    <div ref={popover} id={id} popover="auto" className="member-popover" aria-label="添加成员">
      <form onSubmit={submit}>
        <fieldset className="stack" disabled={busy}>
          <legend>添加成员</legend>
          {available ? <MemberPicker name="members" users={available} empty="所有同事都已加入。" /> : <UsersFeedback {...directory} />}
          <Feedback error={error} />
          <button className="button primary" disabled={!available?.length}>确认添加</button>
        </fieldset>
      </form>
    </div>
  </>
}

type NewAttempt = { body: CreateThreadRequest; node?: AppendNodeRequest; files: File[] }

export function NewThread({ user, onClose, onCreated }: { user: User; onClose: () => void; onCreated: (thread: Thread) => void }) {
  const directory = useUsers(true)
  const [selected, setSelected] = useState<string[]>([])
  const [initial, setInitial] = useState(false)
  const [files, setFiles] = useState<File[]>([])
  const [created, setCreated] = useState<Thread>()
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
        const node = initial ? { kind: 'handoff' as const, packet: packetFrom(data) } : undefined
        const attachments = node ? files : []
        attempt = {
          body: { title, memberIds: selected, initialNode: attachments.length ? undefined : node },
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
        const result = await api<ThreadResponse>('/api/v1/threads', json('POST', attempt.body, mutationKey(creation.current, attempt.body)))
        thread = result.thread
        setCreated(thread)
      }
      if (attempt.node) await sendNode(thread.id, attempt.node, attempt.files, delivery.current, setProgress)
      onCreated(thread)
    } catch (error) {
      const uncertain = mayBeCommitted(error) && (!thread || !!delivery.current.mutation)
      setRetry(uncertain)
      setError(uncertain ? '发送结果未确认。请沿用原内容重试。' : message(error))
    } finally {
      setProgress('')
    }
  }

  const available = directory.users?.filter(person => person.id !== user.id)
  const recipients = [user, ...(available?.filter(person => selected.includes(person.id)) ?? [])]
  const close = () => created ? onCreated(created) : onClose()
  return <Dialog title="新建议题" onClose={close} busy={!!progress}>
    <form className="stack" onSubmit={submit}>
      {created && <p className="notice">「{created.title}」已创建。可以继续发送首节点。</p>}
      <fieldset className="stack" disabled={!!progress || retry}>
        {!created && <>
          <label>议题标题<input name="title" required autoFocus /></label>
          <fieldset onChange={event => {
            const form = event.currentTarget.closest('form')
            if (form) setSelected(choices(new FormData(form), 'members'))
          }}><legend>邀请同事</legend>
            {available ? <MemberPicker users={available} name="members" /> : <UsersFeedback {...directory} />}
          </fieldset>
          <label className="choice"><input type="checkbox" checked={initial} onChange={event => setInitial(event.target.checked)} />同时发送首个交接节点</label>
        </>}
        <fieldset className="stack" disabled={!initial} hidden={!initial}>
          <PacketFields users={recipients} />
          <Attachments files={files} onChange={setFiles} />
        </fieldset>
      </fieldset>
      <Feedback error={error} />
      <footer className="form-actions">
        <button className="button" type="button" disabled={!!progress} onClick={close}>{created ? '前往议题' : '取消'}</button>
        <button className="button primary" disabled={!!progress}>{retry ? '重试发送' : created ? '发送首节点' : '创建议题'}</button>
      </footer>
      {progress && <p className="muted" role="status">{progress}…</p>}
    </form>
  </Dialog>
}

export function Composer({ thread, nodes, userId, onSent }: { thread: Thread; nodes: ThreadNode[]; userId: string; onSent: () => void }) {
  const [mode, setMode] = useState<'note' | 'handoff'>('note')
  const [files, setFiles] = useState<File[]>([])
  const [error, setError] = useState('')
  const [progress, setProgress] = useState('')
  const [retry, setRetry] = useState(false)
  const [version, setVersion] = useState(0)
  const pending = useRef<{ node: AppendNodeRequest; files: File[] }>(null)
  const delivery = useRef<Delivery>({ uploads: new WeakMap() })
  const members = thread.members.map(member => member.user)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    const data = new FormData(event.currentTarget)
    let attempt = retry ? pending.current : null
    if (!attempt) {
      try {
        const bodyText = field(data, 'note')
        if (mode === 'note' && !bodyText.trim()) throw new DraftError('请填写回复内容。')
        const node: AppendNodeRequest = mode === 'note'
          ? { kind: 'note', bodyText, mentions: choices(data, 'mentions') }
          : { kind: 'handoff', packet: packetFrom(data) }
        attempt = { node, files }
      } catch (error) {
        setError(error instanceof DraftError ? error.message : message(error))
        return
      }
    }
    pending.current = attempt
    setProgress('正在准备发送')
    try {
      await sendNode(thread.id, attempt.node, attempt.files, delivery.current, setProgress)
      delivery.current = { uploads: new WeakMap() }
      pending.current = null
      setVersion(value => value + 1)
      setFiles([])
      setRetry(false)
      setMode('note')
      onSent()
    } catch (error) {
      const uncertain = mayBeCommitted(error) && !!delivery.current.mutation
      setRetry(uncertain)
      setError(uncertain ? '发送结果未确认。请沿用原内容重试。' : message(error))
    } finally {
      setProgress('')
    }
  }

  return <form key={version} className="composer stack" aria-label="发送节点" onSubmit={submit}>
    <fieldset className="stack" disabled={!!progress || retry}>
      <div className="segmented" role="group" aria-label="发送方式">
        <button type="button" aria-pressed={mode === 'note'} onClick={() => setMode('note')}>轻回复</button>
        <button type="button" aria-pressed={mode === 'handoff'} onClick={() => setMode('handoff')}>发交接节点</button>
      </div>
      <fieldset className="stack" disabled={mode !== 'note'} hidden={mode !== 'note'}>
        <label className="sr-only" htmlFor="note-box">回复内容</label>
        <textarea id="note-box" name="note" rows={3} required placeholder="回复同事。轻回复不进入 Agent 上下文。" />
        <details className="field-section"><summary>@ 成员</summary><MemberPicker users={members.filter(member => member.id !== userId)} name="mentions" mention empty="议题暂无其他成员。" /></details>
      </fieldset>
      <fieldset disabled={mode !== 'handoff'} hidden={mode !== 'handoff'}><PacketFields users={members} nodes={nodes} /></fieldset>
      <Attachments files={files} onChange={setFiles} />
    </fieldset>
    <Feedback error={error} />
    <div className="form-actions">
      {progress && <span className="muted" role="status">{progress}…</span>}
      <button className="button primary" disabled={!!progress}><Send size={16} />{retry ? '重试发送' : mode === 'note' ? '发送回复' : '发送交接'}</button>
    </div>
  </form>
}
