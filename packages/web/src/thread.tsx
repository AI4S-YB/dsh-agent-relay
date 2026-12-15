import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { ReplaceFile } from './compose.js'
import { ArrowDownToLine, ArrowLeft, GitCommitHorizontal, MessageSquare, ShieldCheck } from 'lucide-react'
import type { VaultFile, ThreadDetailResponse, ThreadLiveState, ThreadNode, ThreadStatus } from '@local/agent-relay-shared'
import { downloadPath, fetchThreadFiles, message } from './api.js'
import { AddMembers, Composer } from './compose.js'
import { CopyButton, Feedback, Time, formatSize, speakerLabel, statusLabel } from './ui.js'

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
    <button type="button" className="button" onClick={() => retry(value => value + 1)}>重试加载文件</button></> :
    !files ? <p role="status" className="muted">正在加载文件…</p> :
      !files.length ? <p className="muted">暂无已发布文件。</p> : null
  return { files, feedback }
}

function FileRow({ file, onReplace }: { file: VaultFile; onReplace?: ReplaceFile }) {
  return <div className="vault-row">
    <div className="file-info">
      <div className="node-head"><strong>{file.filename}</strong><span className="tag">v{file.versionNo}</span>
        <span className={file.agentEligible ? 'tag speaker-human' : 'tag speaker-agent'}>{file.agentEligible ? '交接文件' : '仅人看'}</span>
      </div>
      <small>#{file.nodeSeq} · {file.author.displayName} · <Time value={file.createdAt} /> · {formatSize(file.sizeBytes)}</small>
      {file.note && <p className="file-note" title={file.note}>{file.note}</p>}
      {!file.agentEligible && file.latestAgentFileId && <p className="muted">Agent 当前仍使用较早交接版</p>}
    </div>
    <div className="form-actions">
      <a className="button" download href={downloadPath(file.fileId)} aria-label={`下载 ${file.filename} v${file.versionNo}`}><ArrowDownToLine size={16} />下载</a>
      {onReplace && <button className="button" type="button" onClick={() => onReplace(file)}>上传新版</button>}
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
    <div className="boundary-head"><ShieldCheck size={20} aria-hidden /><h2 id="boundary-title">当前状态</h2>
    </div>
    <section className="vault"><h3>当前文件</h3>{children}</section>
    <div className="node-head"><h3>当前结论</h3>
      {state.latestHandoffSeq > 0 && <span className="tag">更新自 #{state.latestHandoffSeq}</span>}
    </div>
    {state.latestConclusion === null ? <p className="muted">暂无交接结论。</p> :
      <p className="conclusion">{state.latestConclusion}</p>}
    {count > 0 && <details className="limits"><summary>红线 / 待核实 / 已排除（{count}）</summary>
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
    <article className="node-card" aria-label={`节点 #${node.seq}`}>
      <header className="node-head">
        {handoff ? <GitCommitHorizontal size={18} aria-hidden /> : <MessageSquare size={16} aria-hidden />}
        <b className="node-seq">#{node.seq}</b><strong>{node.author.displayName}</strong><Time value={node.createdAt} />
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
              {excerpt.redacted && <span className="tag">已脱敏</span>}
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
          <ArrowDownToLine size={16} aria-hidden /><span>{file.filename}</span>
          {meta && <span className="tag">v{meta.versionNo}</span>}<small>{formatSize(file.sizeBytes)}</small>
        </a>{meta?.note && <p className="muted">{meta.note}</p>}</li>
      })}</ul>}
    </article>
  </li>
}

export function ThreadDetail({ detail, userId, error, pendingStatus, statusError, onStatus, onRefresh, onBack }: {
  detail: ThreadDetailResponse; userId: string; error: string; pendingStatus: ThreadStatus | null; statusError: string;
  onStatus: (status: ThreadStatus) => void; onRefresh: () => void; onBack: () => void
}) {
  const { thread, nodes } = detail
  const archived = thread.status === 'archived'
  const owner = thread.members.some(member => member.userId === userId && member.role === 'owner')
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
  const names = new Map(thread.members.map(member => [member.userId, member.user.displayName]))
  return <>
    <header className="detail-head">
      <button className="button mobile-back" type="button" onClick={onBack}><ArrowLeft size={17} />议题列表</button>
      <div className="detail-title-row">
        <h1>{thread.title}</h1>
        <label className="status-field"><span className="sr-only">议题状态</span>
          <select value={pendingStatus ?? thread.status} disabled={pendingStatus !== null || (archived && !owner)} onChange={event => onStatus(event.target.value as ThreadStatus)}>
            {Object.entries(statusLabel).map(([status, label]) => <option key={status} value={status} disabled={!owner && status === 'archived'}>{label}</option>)}
          </select>
        </label>
      </div>
      <div className="detail-tools">
        <ul className="member-chips" aria-label="议题成员">
          {thread.members.map(member => <li key={member.userId} title={member.user.username}>{member.user.displayName}</li>)}
        </ul>
        {!archived && <AddMembers thread={thread} onSaved={onRefresh} />}
        <CopyButton label="复制议题 ID" value={thread.id} />
      </div>
      <Feedback error={statusError} />
    </header>
    <div className="detail-content">
      <Feedback error={error} />
      {archived && <p role="status" className="notice">议题已归档，当前只读。议题所有者可重新开启。</p>}
      <Boundary state={thread.liveState}>
        {feedback}
        {files?.map(file => <Series key={file.artifactId} file={file} threadId={thread.id} snapshotSeq={thread.latestSeq}
          onLoaded={onLoaded} onReplace={archived ? undefined : target => replace.current?.(target)} />)}
      </Boundary>
      <section className="sequence" aria-labelledby="timeline-title">
        <h2 id="timeline-title">议题演进流</h2>
        {nodes.length ? <ol className="timeline">{nodes.map(node => <NodeCard key={node.id} node={node} names={names} files={metadata} />)}</ol>
          : <p className="muted">暂无节点。可以先发一条轻回复或交接节点。</p>}
      </section>
      {!archived && <Composer ref={replace} targets={files ?? []} thread={thread} nodes={nodes} userId={userId} onSent={onRefresh} />}
    </div>
  </>
}
