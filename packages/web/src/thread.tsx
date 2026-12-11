import { ArrowDownToLine, ArrowLeft, GitCommitHorizontal, MessageSquare, ShieldCheck } from 'lucide-react'
import type { FileReference, NodeFile, ThreadDetailResponse, ThreadLiveState, ThreadNode, ThreadStatus } from '@local/agent-relay-shared'
import { downloadPath } from './api.js'
import { AddMembers, Composer } from './compose.js'
import { CopyButton, Feedback, Time, formatSize, speakerLabel, statusLabel } from './ui.js'

function FileLinks({ files }: { files: (FileReference | NodeFile)[] }) {
  return files.length ? <ul className="downloads">
    {files.map(file => {
      const id = 'fileId' in file ? file.fileId : file.id
      return <li key={id}><a href={downloadPath(id)} download>
        <ArrowDownToLine size={16} aria-hidden /><span>{file.filename}</span><small>{formatSize(file.sizeBytes)}</small>
      </a></li>
    })}
  </ul> : null
}

function Source({ seq, superseded }: { seq: number; superseded?: number }) {
  return <span className="source">#{seq}{superseded && <span className="tag corrected">已被 #{superseded} 修正</span>}</span>
}

function Boundary({ state }: { state: ThreadLiveState }) {
  return <section className="boundary" aria-labelledby="boundary-title">
    <div className="boundary-head"><ShieldCheck size={20} aria-hidden /><h2 id="boundary-title">当前有效边界卡</h2>
      {state.latestHandoffSeq > 0 && <span className="tag">更新自 #{state.latestHandoffSeq}</span>}
    </div>
    {state.latestConclusion === null ? <p className="muted">发送首个交接节点后，结论与边界会显示在这里。</p> : <>
      <h3>当前结论</h3><p className="conclusion">{state.latestConclusion}</p>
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
      {state.latestFiles.length > 0 && <section className="latest-files"><h3>最新附件</h3><FileLinks files={state.latestFiles} /></section>}
    </>}
  </section>
}

function TextItems({ title, items }: { title: string; items?: string[] }) {
  return items?.length ? <section><h4>{title}</h4><ul className="text-list">{items.map((item, index) => <li key={index}>{item}</li>)}</ul></section> : null
}

function NodeCard({ node, names }: { node: ThreadNode; names: Map<string, string> }) {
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
        {!!node.packet.excerpts?.length && <details className="excerpts">
          <summary>过程原话锚点（{node.packet.excerpts.length}）</summary>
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
      <FileLinks files={node.files} />
    </article>
  </li>
}

export function ThreadDetail({ detail, userId, error, pendingStatus, statusError, onStatus, onRefresh, onBack }: {
  detail: ThreadDetailResponse; userId: string; error: string; pendingStatus: ThreadStatus | null; statusError: string;
  onStatus: (status: ThreadStatus) => void; onRefresh: () => void; onBack: () => void
}) {
  const { thread, nodes } = detail
  const names = new Map(thread.members.map(member => [member.userId, member.user.displayName]))
  return <>
    <header className="detail-head">
      <button className="button mobile-back" type="button" onClick={onBack}><ArrowLeft size={17} />议题列表</button>
      <div className="detail-title-row">
        <h1>{thread.title}</h1>
        <label className="status-field"><span className="sr-only">议题状态</span>
          <select value={pendingStatus ?? thread.status} disabled={pendingStatus !== null} onChange={event => onStatus(event.target.value as ThreadStatus)}>
            {Object.entries(statusLabel).map(([status, label]) => <option key={status} value={status}>{label}</option>)}
          </select>
        </label>
      </div>
      <div className="detail-tools">
        <ul className="member-chips" aria-label="议题成员">
          {thread.members.map(member => <li key={member.userId} title={member.user.username}>{member.user.displayName}</li>)}
        </ul>
        <AddMembers thread={thread} onSaved={onRefresh} />
        <CopyButton label="复制议题 ID" value={thread.id} />
      </div>
      <Feedback error={statusError} />
    </header>
    <div className="detail-content">
      <Feedback error={error} />
      <Boundary state={thread.liveState} />
      <section className="sequence" aria-labelledby="timeline-title">
        <h2 id="timeline-title">议题演进流</h2>
        {nodes.length ? <ol className="timeline">{nodes.map(node => <NodeCard key={node.id} node={node} names={names} />)}</ol>
          : <p className="muted">暂无节点。可以先发一条轻回复或交接节点。</p>}
      </section>
      <Composer thread={thread} nodes={nodes} userId={userId} onSent={onRefresh} />
    </div>
  </>
}
