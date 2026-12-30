import { DraftReview } from './draft.js'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { ReplaceFile } from './compose.js'
import { ArrowDownToLine, ArrowLeft, Eye, Folder, GitCommitHorizontal, Lock, MessageSquare, Pencil, ShieldCheck, SlidersHorizontal, Unlock } from 'lucide-react'
import type { V2TaskSummary, V2ThreadDetailResponse, VaultFile, ThreadLiveState, ThreadNode, ThreadStatus, V2Thread } from '@local/agent-relay-shared'
import { api, downloadPath, fetchThreadFiles, json, message, requestKey, threadPath } from './api.js'
import { AddMembers, Composer } from './compose.js'
import { AuditSection } from './audit.js'
import { Avatar, CopyButton, Feedback, Time, formatSize, speakerLabel, statusLabel } from './ui.js'

function MountControls({ thread, tasks, onChanged, onClose }: {
  thread: V2Thread; tasks: V2TaskSummary[]; onChanged: () => void; onClose: () => void
}) {
  const [addTaskId, setAddTaskId] = useState('')
  const [fromTaskId, setFromTaskId] = useState(thread.tasks[0]?.taskId ?? '')
  const [toTaskId, setToTaskId] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => setFromTaskId(current => thread.tasks.some(task => task.taskId === current) ? current : (thread.tasks[0]?.taskId ?? '')), [thread.tasks])
  const adminTasks = tasks.filter(task => task.effectiveRole === 'admin')
  const mounted = new Set(thread.tasks.map(task => task.taskId))
  const addTargets = adminTasks.filter(task => !mounted.has(task.id))
  const moveTargets = adminTasks.filter(task => task.id !== fromTaskId && !mounted.has(task.id))
  const selectedTarget = adminTasks.find(task => task.id === (addTaskId || toTaskId))

  function confirmMount(id: string) {
    const task = adminTasks.find(t => t.id === id)
    return task && window.confirm(`确认挂载到「${task.title}」（${task.memberCount} 名成员）？所有可见任务成员（含从上级任务继承权限的成员）都将可阅读全部历史交接并下载所有历史文件。`)
  }

  async function run(path: string, options: RequestInit, reset?: () => void) {
    setBusy(true); setError('')
    try { await api(path, options); onChanged(); reset?.() } catch (error) { setError(message(error)) } finally { setBusy(false) }
  }

  return <section className="mount-controls">
    <div className="mount-controls-head">
      <div>
        <h3>任务挂载管理</h3>
        <p className="muted">挂入其他平行任务会扩大可见范围（反链校验保护）。</p>
      </div>
      <button className="button ghost xs" type="button" onClick={onClose}>收起</button>
    </div>

    {selectedTarget && (
      <p className="mount-warning" role="status">
        将挂载到「{selectedTarget.title}」，该任务及其所有上级成员都将可见此议题。
      </p>
    )}

    <div className="mount-current-list">
      {thread.tasks.map(mount => (
        <div className="mount-item" key={mount.taskId}>
          <span className="mount-item-path"><Folder size={13} aria-hidden />{mount.path.map(item => item.title).join(' / ')}</span>
          <button
            className="button ghost-danger xs"
            type="button"
            disabled={busy || thread.tasks.length <= 1}
            title={thread.tasks.length <= 1 ? '至少保留一个挂载' : undefined}
            onClick={() => run(`${threadPath(thread.id)}/tasks/${encodeURIComponent(mount.taskId)}`, { method: 'DELETE' })}
          >
            移除
          </button>
        </div>
      ))}
    </div>

    <div className="mount-action-grid">
      <div className="mount-action-row">
        <select aria-label="添加到任务" value={addTaskId} onChange={event => setAddTaskId(event.target.value)} disabled={busy}>
          <option value="">新增挂载到目标任务…</option>
          {addTargets.map(task => <option key={task.id} value={task.id}>{task.title}</option>)}
        </select>
        <button className="button sm" type="button" disabled={busy || !addTaskId} onClick={() => confirmMount(addTaskId) && run(`${threadPath(thread.id)}/tasks`, json('POST', { taskId: addTaskId }, requestKey()), () => setAddTaskId(''))}>
          添加挂载
        </button>
      </div>
      <div className="mount-action-row mount-move-row">
        <select aria-label="移动来源" value={fromTaskId} onChange={event => setFromTaskId(event.target.value)} disabled={busy || thread.tasks.length <= 1}>
          {thread.tasks.map(task => <option key={task.taskId} value={task.taskId}>{task.path.map(item => item.title).join(' / ')}</option>)}
        </select>
        <select aria-label="移动到" value={toTaskId} onChange={event => setToTaskId(event.target.value)} disabled={busy}>
          <option value="">移动到目标任务…</option>
          {moveTargets.map(task => <option key={task.id} value={task.id}>{task.title}</option>)}
        </select>
        <button className="button sm" type="button" disabled={busy || !fromTaskId || !toTaskId} onClick={() => confirmMount(toTaskId) && run(`${threadPath(thread.id)}/tasks/move`, json('POST', { fromTaskId, toTaskId }, requestKey()), () => setToTaskId(''))}>
          移动挂载
        </button>
      </div>
    </div>
    <Feedback error={error} />
  </section>
}

function useVault(threadId: string, snapshotSeq: number, artifactId?: string) {
  const [files, setFiles] = useState<VaultFile[]>()
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setError('')
    setFiles(undefined)
    async function load() {
      const entries: VaultFile[] = []
      let cursor: string | undefined
      do {
        const page = await fetchThreadFiles(threadId, { snapshotSeq, artifactId, cursor, limit: 200 }, signal)
        entries.push(...page.items)
        cursor = page.nextCursor ?? undefined
      } while (cursor && !signal.aborted)
      if (!signal.aborted) setFiles(entries)
    }
    load().catch(error => { if (!signal.aborted) setError(message(error)) })
    return () => controller.abort()
  }, [threadId, snapshotSeq, artifactId, attempt])
  const feedback = error ? <><Feedback error={error} />
    <button type="button" className="button sm" onClick={() => retry(value => value + 1)}>重试加载文件</button></> :
    !files ? <p role="status" className="muted">正在加载文件…</p> :
      !files.length ? <p className="muted">暂无已发布文件。</p> : null
  return { files, feedback }
}

function FileRow({ file, onReplace }: { file: VaultFile; onReplace?: ReplaceFile }) {
  return <div className="vault-row">
    <div className="file-info">
      <div className="node-head">
        <strong>{file.filename}</strong>
        <span className="tag">v{file.versionNo}</span>
        <span className={file.agentEligible ? 'tag speaker-human' : 'tag speaker-agent'}>{file.agentEligible ? '交接文件' : '仅人看'}</span>
      </div>
      <small>#{file.nodeSeq} · {file.author.displayName} · <Time value={file.createdAt} /> · {formatSize(file.sizeBytes)}</small>
      {file.note && <p className="file-note" title={file.note}>{file.note}</p>}
      {!file.agentEligible && file.latestAgentFileId && <p className="muted">Agent 当前仍使用较早交接版</p>}
    </div>
    <div className="form-actions">
      <a className="button sm" download href={downloadPath(file.fileId)} aria-label={`下载 ${file.filename} v${file.versionNo}`}><ArrowDownToLine size={14} />下载</a>
      {onReplace && <button className="button sm" type="button" onClick={() => onReplace(file)}>上传新版</button>}
    </div>
  </div>
}

type HistoryProps = {
  threadId: string; snapshotSeq: number; artifactId: string; onLoaded: (files: VaultFile[]) => void
}

function History({ threadId, snapshotSeq, artifactId, onLoaded }: HistoryProps) {
  const { files, feedback } = useVault(threadId, snapshotSeq, artifactId)
  useEffect(() => { if (files) onLoaded(files) }, [files, onLoaded])
  return <div className="file-history">{feedback}{files?.map(file => <FileRow key={file.fileId} file={file} />)}</div>
}

function Series({ file, onReplace, ...history }: Omit<HistoryProps, 'artifactId'> & { file: VaultFile; onReplace?: ReplaceFile }) {
  const [loaded, setLoaded] = useState(false)
  return <div className="series">
    <FileRow file={file} onReplace={onReplace} />
    <details onToggle={event => { if (event.currentTarget.open) setLoaded(true) }}>
      <summary>历史（{file.versionCount} 版）</summary>
      {loaded && <History {...history} artifactId={file.artifactId} />}
    </details>
  </div>
}

function Source({ seq, superseded }: { seq: number; superseded?: number }) {
  return <span className="source">#{seq}{superseded && <span className="tag corrected">已被 #{superseded} 修正</span>}</span>
}

function Boundary({ state, children }: { state: ThreadLiveState; children: ReactNode }) {
  const count = state.activeLocked.length + state.activeOpenAssumptions.length + state.ruledOut.length
  return <section className="boundary" aria-labelledby="boundary-title">
    <div className="boundary-head">
      <ShieldCheck size={17} aria-hidden />
      <h2 id="boundary-title">当前状态</h2>
      {state.latestHandoffSeq > 0 && <span className="tag">更新自 #{state.latestHandoffSeq}</span>}
    </div>
    <section className="vault"><h3>当前文件</h3>{children}</section>
    <div className="boundary-conclusion">
      <h3>当前结论</h3>
      {state.latestConclusion === null
        ? <p className="muted">暂无交接结论。</p>
        : <p className="conclusion">{state.latestConclusion}</p>}
    </div>
    {count > 0 && <details className="limits">
      <summary>红线 / 待核实 / 已排除（{count}）</summary>
      {(state.activeLocked.length > 0 || state.activeOpenAssumptions.length > 0) && <div className="boundary-grid">
        {state.activeLocked.length > 0 && <section className="boundary-group locked"><h3>已定边界</h3><ul>
          {state.activeLocked.map((item, index) => <li key={index}>
            {item.supersededBySeq ? <s>{item.text}</s> : <span>{item.text}</span>}
            <Source seq={item.sourceSeq} superseded={item.supersededBySeq} />
          </li>)}
        </ul></section>}
        {state.activeOpenAssumptions.length > 0 && <section className="boundary-group assumptions"><h3>待核实 / 可推翻</h3><ul>
          {state.activeOpenAssumptions.map((item, index) => <li key={index}><span>{item.text}</span><Source seq={item.sourceSeq} /></li>)}
        </ul></section>}
      </div>}
      {state.ruledOut.length > 0 && <section className="boundary-group ruled"><h3>已排除方案</h3><ul>
        {state.ruledOut.map((item, index) => <li key={index}>
          {item.supersededBySeq ? <s>{item.option} · {item.rejectedBecause}</s> : <span><strong>{item.option}</strong> · {item.rejectedBecause}</span>}
          <Source seq={item.sourceSeq} superseded={item.supersededBySeq} />
        </li>)}
      </ul></section>}
    </details>}
  </section>
}

function TextItems({ title, items }: { title: string; items?: string[] }) {
  return items?.length ? <section><h4>{title}</h4><ul className="text-list">{items.map((item, index) => <li key={index}>{item}</li>)}</ul></section> : null
}

function NodeCard({ node, names, files }: { node: ThreadNode; names: Map<string, string>; files: Map<string, VaultFile> }) {
  const handoff = node.kind === 'handoff'
  return <li className={`timeline-item ${node.kind}`}>
    <article id={'node-' + node.seq} className="node-card" aria-label={`节点 #${node.seq}`}>
      <header className="node-head">
        {handoff ? <GitCommitHorizontal size={16} aria-hidden /> : <MessageSquare size={15} aria-hidden />}
        <b className="node-seq">#{node.seq}</b>
        <strong>{node.author.displayName}</strong>
        <Time value={node.createdAt} />
        <span className="tag node-kind">{handoff ? '交接节点' : '轻回复 · 不入 Agent 上下文'}</span>
      </header>
      {handoff ? <div className="node-body">
        <section><h4>结论</h4><p className="conclusion">{node.packet.conclusion}</p></section>
        {!!node.packet.ask?.length && <section><h4>请同事判断或推进</h4><ul className="text-list">
          {node.packet.ask.map((ask, index) => <li key={index}>
            {!!ask.toUserIds?.length && <strong>{ask.toUserIds.map(id => `@${names.get(id) ?? id}`).join('、')} · </strong>}{ask.text}
          </li>)}
        </ul></section>}
        <TextItems title="已定边界" items={node.packet.locked} />
        <TextItems title="待核实 / 可推翻" items={node.packet.openAssumptions} />
        <TextItems title="已排除方案" items={node.packet.ruledOut?.map(value => `${value.option} · ${value.rejectedBecause}`)} />
        <TextItems title="修正前序节点" items={node.packet.supersedes?.map(value => `修正 #${value.targetSeq}：${value.whatChanged}`)} />
        {!!node.packet.refs?.length && <section className="refs"><h4>外部路径引用（未复制）</h4>
          {node.packet.refs.map((ref, index) => <div className="vault-row" key={index}>
            <div>{ref.label && <strong>{ref.label} · </strong>}{ref.host && <span>{ref.host} · </span>}
              <code>{ref.path}</code>{ref.note && <p className="muted">{ref.note}</p>}</div>
            <CopyButton label="复制路径" value={ref.path} />
          </div>)}
        </section>}
        {!!node.packet.excerpts?.length && <details className="excerpts">
          <summary>过程原话摘录（{node.packet.excerpts.length}）</summary>
          {node.packet.excerpts.map((excerpt, index) => <div className="excerpt" key={index}>
            <div className="excerpt-head"><strong>{excerpt.label}</strong><span className={`tag speaker-${excerpt.speaker}`}>{speakerLabel[excerpt.speaker]}</span>
              {excerpt.sourceTurnSeq !== undefined && <span className="tag">turn #{excerpt.sourceTurnSeq}</span>}
              {excerpt.redacted && <span className="tag">已删节</span>}
            </div>
            <blockquote>{excerpt.content}</blockquote>
          </div>)}
        </details>}
      </div> : <div className="note-body">
        {!!node.mentions.length && <p className="mentions">{node.mentions.map(id => `@${names.get(id) ?? id}`).join(' ')}</p>}
        <p>{node.bodyText}</p>
      </div>}
      {!!node.files.length && <ul className="downloads">{node.files.map(file => {
        const meta = files.get(file.id)
        return <li key={file.id}><a href={downloadPath(file.id)} download>
          <ArrowDownToLine size={14} aria-hidden /><span>{file.filename}</span>
          {meta && <span className="tag">v{meta.versionNo}</span>}<small>{formatSize(file.sizeBytes)}</small>
        </a>{meta?.note && <p className="muted">{meta.note}</p>}</li>
      })}</ul>}
    </article>
  </li>
}

export function ThreadDetail({ detail, tasks, userId, error, pendingStatus, statusError, onStatus, onRefresh, onBack, onNewInTask }: {
  detail: V2ThreadDetailResponse; tasks: V2TaskSummary[]; userId: string; error: string; pendingStatus: ThreadStatus | null; statusError: string
  onStatus: (status: ThreadStatus) => void; onRefresh: () => void; onBack: () => void; onNewInTask?: (taskId: string) => void
}) {
  const thread = detail.thread
  const nodes = detail.nodes
  const archived = thread.status === 'archived'
  const replace = useRef<ReplaceFile>(null)
  const { files, feedback } = useVault(thread.id, thread.latestSeq)
  const [history, setHistory] = useState(new Map<string, VaultFile>())
  const onLoaded = useCallback((versions: VaultFile[]) => setHistory(prev => {
    const next = new Map(prev)
    for (const file of versions) next.set(file.fileId, file)
    return next
  }), [])
  const metadata = new Map(history)
  for (const file of files ?? []) metadata.set(file.fileId, file)
  const [memberError, setMemberError] = useState('')
  const [title, setTitle] = useState(thread.title)
  const [editingTitle, setEditingTitle] = useState(false)
  const [mountsOpen, setMountsOpen] = useState(false)
  useEffect(() => { document.getElementById(location.hash.slice(1))?.scrollIntoView?.() }, [thread.id])
  useEffect(() => setTitle(thread.title), [thread.title])

  async function saveTitle() {
    setMemberError('')
    try { await api(threadPath(thread.id), json('PATCH', { title })); setEditingTitle(false); onRefresh() } catch (error) { setMemberError(message(error)) }
  }
  async function removeMember(targetId: string) {
    const retained = thread.discussionMode === 'open' ? '仍可查看、下载并在发言后自动重新加入' : '仍可只读查看与下载'
    if (!window.confirm('确认移除该成员？若通过挂载任务或上级任务继承权限，该成员' + retained + '。')) return
    setMemberError('')
    try { await api(`${threadPath(thread.id)}/members/${encodeURIComponent(targetId)}`, { method: 'DELETE' }); onRefresh() } catch (error) { setMemberError(message(error)) }
  }
  async function transferOwner(targetId: string) {
    if (!window.confirm('确认转让议题 Owner？')) return
    setMemberError('')
    try { await api(`${threadPath(thread.id)}/owner`, json('POST', { newOwnerUserId: targetId })); onRefresh() } catch (error) { setMemberError(message(error)) }
  }
  async function changeMode() {
    const nextMode = thread.discussionMode === 'open' ? 'private' : 'open'
    const explanation = nextMode === 'open'
      ? '切换为任务成员可参与后，所有通过任务继承可见权限的成员都可轻回复和发布交接，首次回复会自动加入议题成员。'
      : '切换为仅成员可发言后，已加入议题的成员仍保留发言权，需手动移除。'
    if (!window.confirm(`${explanation}\n\n确认切换？`)) return
    setMemberError('')
    try { await api(threadPath(thread.id), json('PATCH', { discussionMode: nextMode })); onRefresh() } catch (error) { setMemberError(message(error)) }
  }

  const draftId = new URLSearchParams(location.search).get('draft')
  const isDirectMember = thread.members.some(member => member.userId === userId)
  const viewers = thread.viewers ?? []
  const names = new Map([
    ...thread.members.map(member => [member.userId, member.user.displayName] as const),
    ...viewers.map(viewer => [viewer.id, viewer.displayName] as const),
  ])

  return <>
    <header className="detail-head">
      <div className="detail-head-inner">
        <button className="button ghost sm mobile-back" type="button" onClick={onBack}><ArrowLeft size={15} />议题列表</button>

        <div className="detail-title-row">
          <div className="detail-title-main">
            {editingTitle ? (
              <div className="inline-title-edit">
                <input aria-label="议题标题" value={title} onChange={event => setTitle(event.target.value)} autoFocus />
                <button className="button primary sm" type="button" disabled={!title.trim()} onClick={saveTitle}>保存</button>
                <button className="button ghost sm" type="button" onClick={() => { setTitle(thread.title); setEditingTitle(false) }}>取消</button>
              </div>
            ) : (
              <>
                <h1>{thread.title}</h1>
                {thread.capabilities.canEditTitle && (
                  <button className="button ghost xs" type="button" onClick={() => setEditingTitle(true)}><Pencil size={13} />编辑标题</button>
                )}
              </>
            )}
          </div>

          <div className="detail-head-controls">
            <span className={`mode-badge ${thread.discussionMode}`}>
              {thread.discussionMode === 'open' ? <Unlock size={12} aria-hidden /> : <Lock size={12} aria-hidden />}
              {thread.discussionMode === 'open' ? '任务成员可参与' : '仅成员可发言'}
            </span>
            <span className="muted">{thread.discussionMode === 'open' ? '任务可见成员首次发言将自动加入直属成员' : '任务可见成员可只读查看与下载'}</span>
            {thread.capabilities.canChangeMode && (
              <button className="button ghost xs" type="button" onClick={changeMode}>
                {thread.discussionMode === 'open' ? '切换为仅成员可发言' : '切换为任务成员可参与'}
              </button>
            )}
            <label className="status-field">
              <span className="sr-only">议题状态</span>
              <select className="status-select" value={pendingStatus ?? thread.status} disabled={pendingStatus !== null || !thread.capabilities.canChangeStatus} onChange={event => onStatus(event.target.value as ThreadStatus)}>
                {Object.entries(statusLabel).map(([status, label]) => <option key={status} value={status}>{label}</option>)}
              </select>
            </label>
            <CopyButton subtle label="复制 CLI 拉取命令" value={`relay pull ${thread.id} --since ${thread.liveState.latestHandoffSeq}`} />
            <CopyButton subtle label="复制议题 ID" value={thread.id} />
          </div>
        </div>

        <div className="detail-meta-bar">
          <div className="meta-cluster">
            {thread.tasks.map(task => (
              <span className="mount-pill" key={task.taskId}>
                <Folder size={12} aria-hidden />
                {task.path.map(item => item.title).join(' / ')}
              </span>
            ))}
            {thread.hasHiddenTasks && <span className="mount-pill muted-pill"><Lock size={12} aria-hidden />含受保护任务路径</span>}
            {thread.capabilities.canManageMounts && (
              <button className={`button xs ${mountsOpen ? 'active-pill' : 'ghost'}`} type="button" aria-expanded={mountsOpen} onClick={() => setMountsOpen(open => !open)}>
                <SlidersHorizontal size={12} />管理挂载
              </button>
            )}
          </div>

          <div className="meta-cluster">
            <ul className="member-chips" aria-label="议题成员">
              {thread.members.map(member => (
                <li key={member.userId} className="member-pill">
                  <Avatar name={member.user.displayName} size="xs" />
                  <span title={`@${member.user.username}`}>{member.user.displayName}</span>
                  {member.role === 'owner' && <span className="owner-tag">Owner</span>}
                  {thread.capabilities.canManageMembers && member.userId !== userId && (
                    <button className="member-action danger-link" type="button" onClick={() => removeMember(member.userId)}>移除</button>
                  )}
                  {thread.capabilities.canTransferOwner && member.userId !== userId && (
                    <button className="member-action" type="button" onClick={() => transferOwner(member.userId)}>转让 Owner</button>
                  )}
                </li>
              ))}
            </ul>
            {thread.capabilities.canManageMembers && <AddMembers thread={thread} onSaved={onRefresh} />}
            {viewers.length > 0 && (
              <span className="viewer-summary" title={viewers.map(v => `${v.displayName} (@${v.username})`).join('、')}>
                <Eye size={12} aria-hidden />
                <span>任务继承可见（{viewers.length}）：</span>
                <span className="viewer-names">{viewers.map(viewer => viewer.displayName).join('、')}</span>
              </span>
            )}
          </div>
        </div>

        {mountsOpen && thread.capabilities.canManageMounts && (
          <MountControls thread={thread} tasks={tasks} onChanged={onRefresh} onClose={() => setMountsOpen(false)} />
        )}
        <Feedback error={statusError} />
        <Feedback error={memberError} />
      </div>
    </header>

    <div className="detail-content">
      <Feedback error={error} />
      {archived && <p role="status" className="notice">议题已归档，当前只读。议题所有者可重新开启。</p>}
      <Boundary state={thread.liveState}>
        {feedback}
        {files?.map(file => <Series key={file.artifactId} file={file} threadId={thread.id} snapshotSeq={thread.latestSeq}
          onLoaded={onLoaded} onReplace={archived || !thread.capabilities.canReplaceFile ? undefined : target => replace.current?.(target)} />)}
      </Boundary>
      <section className="sequence" aria-labelledby="timeline-title">
        <div className="section-head">
          <h2 id="timeline-title">议题演进流</h2>
          <span className="count-pill">{nodes.length}</span>
        </div>
        {nodes.length ? <ol className="timeline">{nodes.map(node => <NodeCard key={node.id} node={node} names={names} files={metadata} />)}</ol>
          : <p className="muted">暂无节点。可以先发一条轻回复或交接节点。</p>}
      </section>
      {!archived && !thread.capabilities.canReply && (
        <div className="notice read-only-callout">
          <p>你当前通过任务权限只读查看此议题，暂不可直接回复。</p>
          {thread.tasks[0] && onNewInTask && (
            <button className="button primary sm" type="button" onClick={() => onNewInTask(thread.tasks[0].taskId)}>在当前任务新建议题</button>
          )}
        </div>
      )}
      {!archived && thread.capabilities.canReply && !isDirectMember && (
        <p className="notice open-reply-callout">当前为任务成员可参与，你发送首条回复或交接后将自动加入议题成员。</p>
      )}
      {draftId && <DraftReview key={thread.id + draftId} thread={thread} id={draftId} />}
      {!draftId && !archived && thread.capabilities.canReply && <Composer ref={replace} targets={files ?? []} thread={thread} nodes={nodes} userId={userId} onSent={onRefresh} />}
      <AuditSection title="变更审计" endpoint={`${threadPath(thread.id)}/audit`} />
    </div>
  </>
}
