import { useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Plus, X } from 'lucide-react'
import type { HandoffPacketV1, ThreadNode, User } from '@local/agent-relay-shared'
import { MemberPicker, speakerLabel } from './ui.js'

function Rows({ name, label, children }: { name: string; label: string; children: (id: number) => ReactNode }) {
  const next = useRef(1)
  const [rows, setRows] = useState([0])
  return <details className="field-section">
    <summary>{label}</summary>
    <div className="row-fields">
      {rows.map(id => <div className="field-row" key={id}>
        <input type="hidden" name={`${name}-rows`} value={id} />
        <div className="stack">{children(id)}</div>
        <button className="icon-button" type="button" aria-label={`移除${label}第 ${rows.indexOf(id) + 1} 项`} onClick={() => setRows(rows.filter(row => row !== id))}><X size={16} /></button>
      </div>)}
      <button className="button" type="button" onClick={() => setRows([...rows, next.current++])}><Plus size={16} />添加一项</button>
    </div>
  </details>
}

export function PacketFields({ users, nodes = [], conclusion, onConclusion }: {
  users: User[]; nodes?: ThreadNode[]; conclusion: string; onConclusion: (value: string) => void
}) {
  const [picked, setPicked] = useState<number[]>([])
  const earlier = nodes.filter(node => node.kind === 'handoff')
  const latest = earlier.reduce((n,item) => Math.max(n,item.seq),0)
  const notes = nodes.filter(node => node.kind === 'note' && node.seq > latest)
  return <div className="stack">
    {!!notes.length && <details><summary>自上次交接以来有 {notes.length} 条轻回复，勾选可带入本次交接摘录</summary>
      {notes.map(note => note.kind === 'note' && <div key={note.id}>
        <label><input type="checkbox" name="note-pick" value={note.seq} checked={picked.includes(note.seq)}
          onChange={e => setPicked(e.target.checked ? [...picked,note.seq] : picked.filter(n => n !== note.seq))} />
          同事轻回复 #{note.seq} ({note.author.displayName}) · {note.bodyText}</label>
        {picked.includes(note.seq) && <textarea required name={'note-edit-' + note.seq} defaultValue={note.bodyText} />}
      </div>)}
    </details>}
    <label>当前结论<textarea name="conclusion" value={conclusion} onChange={event => onConclusion(event.target.value)} rows={3} required placeholder="交接给同事的阶段性结论" /></label>
    <Rows name="refs" label="外部路径引用（/work/... 等大数据目录，不上传）">{id => <>
      <label>路径<input name={`ref-path-${id}`} placeholder="/work/..." /></label>
      <label>主机（可选）<input name={`ref-host-${id}`} /></label>
      <label>标签（可选）<input name={`ref-label-${id}`} /></label>
      <label>说明（可选）<input name={`ref-note-${id}`} /></label>
    </>}</Rows>
    <p className="muted">通知对象 · 请求中指派的同事会收到 @ 提及。</p>
    <Rows name="ask" label="处理对象 · 请同事判断或推进">{id => <>
      <label>请求<textarea name={`ask-text-${id}`} rows={2} /></label>
      <fieldset><legend>接收人（可选）</legend><MemberPicker users={users} name={`ask-to-${id}`} /></fieldset>
      <label><input type="checkbox" name={`track-${id}`} />请接收人回复结单</label>
    </>}</Rows>
    <details className="field-section"><summary>已定边界</summary><label>每行一条<textarea name="locked" rows={3} /></label></details>
    <details className="field-section"><summary>待核实 / 可推翻假设</summary><label>每行一条<textarea name="assumptions" rows={3} /></label><label><input type="checkbox" name="clearAssumptions" />留空时清除已有假设</label></details>
    <Rows name="ruled" label="已排除方案">{id => <>
      <label>方案<input name={`ruled-option-${id}`} /></label>
      <label>排除理由<textarea name={`ruled-reason-${id}`} rows={2} /></label>
    </>}</Rows>
    {earlier.length > 0 && <Rows name="supersedes" label="修正前序节点">{id => <>
      <label>交接节点<select name={`supersedes-target-${id}`} defaultValue="">
        <option value="">选择前序交接节点</option>
        {earlier.map(node => <option key={node.id} value={node.seq}>#{node.seq} · {node.packet.conclusion.slice(0, 80)}</option>)}
      </select></label>
      <label>修改了什么<textarea name={`supersedes-change-${id}`} rows={2} /></label>
    </>}</Rows>}
    <Rows name="excerpts" label="过程原话摘录">{id => <>
      <label>来源<select name={`excerpt-speaker-${id}`} defaultValue="human">
        {Object.entries(speakerLabel).map(([speaker, label]) => <option key={speaker} value={speaker}>{label}</option>)}
      </select></label>
      <label>标签<input name={`excerpt-label-${id}`} /></label>
      <label>原话内容<textarea name={`excerpt-content-${id}`} rows={3} /></label>
      <label>轮次（可选）<input name={`excerpt-turn-${id}`} type="number" min="0" max={Number.MAX_SAFE_INTEGER} step="1" /></label>
      <label className="choice"><input name={`excerpt-redacted-${id}`} type="checkbox" />已删节</label>
    </>}</Rows>
  </div>
}

export class DraftError extends Error {}

export function field(data: FormData, name: string): string {
  const value = data.get(name)
  return typeof value === 'string' ? value : ''
}

export function choices(data: FormData, name: string): string[] {
  return data.getAll(name).filter(value => typeof value === 'string')
}

export function packetFrom(data: FormData, nodes: ThreadNode[] = []): HandoffPacketV1 {
  const text = (name: string) => field(data, name).trim()
  const lines = (name: string) => text(name).split('\n').map(line => line.trim()).filter(Boolean)
  const conclusion = text('conclusion')
  if (!conclusion) throw new DraftError('请填写当前结论。')
  const refs: NonNullable<HandoffPacketV1['refs']> = []
  for (const id of choices(data, 'refs-rows')) {
    const path = text(`ref-path-${id}`)
    const host = text(`ref-host-${id}`) || undefined
    const label = text(`ref-label-${id}`) || undefined
    const note = text(`ref-note-${id}`) || undefined
    if (path) refs.push({ path, host, label, note })
    else if (host || label || note) throw new DraftError('请填写外部路径。')
  }
  if (refs.length > 50) throw new DraftError('最多可引用 50 个外部路径。')
  const ask: NonNullable<HandoffPacketV1['ask']> = []
  for (const id of choices(data, 'ask-rows')) {
    const request = text(`ask-text-${id}`)
    const toUserIds = choices(data, `ask-to-${id}`)
    if (request) ask.push({ text: request, toUserIds })
    else if (toUserIds.length) throw new DraftError('请为定向请求填写内容。')
  }
  const ruledOut: NonNullable<HandoffPacketV1['ruledOut']> = []
  for (const id of choices(data, 'ruled-rows')) {
    const option = text(`ruled-option-${id}`)
    const rejectedBecause = text(`ruled-reason-${id}`)
    if (option && rejectedBecause) ruledOut.push({ option, rejectedBecause })
    else if (option || rejectedBecause) throw new DraftError('已排除方案需要填写方案和理由。')
  }
  const supersedes: NonNullable<HandoffPacketV1['supersedes']> = []
  for (const id of choices(data, 'supersedes-rows')) {
    const targetSeq = Number(text(`supersedes-target-${id}`))
    const whatChanged = text(`supersedes-change-${id}`)
    if (targetSeq && whatChanged) supersedes.push({ targetSeq, whatChanged })
    else if (targetSeq || whatChanged) throw new DraftError('请为修正选择前序节点并填写修改内容。')
  }
  const excerpts: NonNullable<HandoffPacketV1['excerpts']> = []
  for (const seq of choices(data, 'note-pick')) {
    const note = nodes.find(n => n.seq === Number(seq))
    if (note?.kind !== 'note') continue
    const content = field(data, 'note-edit-' + seq)
    excerpts.push({ speaker: 'external', label: `同事轻回复 #${seq} (${note.author.displayName})`, content, redacted: content !== note.bodyText })
  }
  for (const id of choices(data, 'excerpts-rows')) {
    const label = text(`excerpt-label-${id}`)
    const content = field(data, `excerpt-content-${id}`)
    const turn = text(`excerpt-turn-${id}`)
    const redacted = data.has(`excerpt-redacted-${id}`)
    const speaker = text(`excerpt-speaker-${id}`)
    if (!label && !content.trim() && !turn && !redacted && speaker === 'human') continue
    if (!label || !content.trim()) throw new DraftError('过程原话锚点需要标签和原话内容。')
    if (speaker !== 'human' && speaker !== 'agent' && speaker !== 'external') throw new DraftError('请选择原话来源。')
    const sourceTurnSeq = turn ? Number(turn) : undefined
    if (sourceTurnSeq !== undefined && (!Number.isSafeInteger(sourceTurnSeq) || sourceTurnSeq < 0)) throw new DraftError('轮次须为非负整数。')
    excerpts.push({ speaker, label, content, sourceTurnSeq, ...(redacted && { redacted }) })
  }
  const openAssumptions = lines('assumptions')
  return {
    schemaVersion: 1, conclusion, ask, locked: lines('locked'), ruledOut, supersedes, excerpts,
    ...(refs.length && { refs }),
    ...((openAssumptions.length > 0 || data.has('clearAssumptions')) && { openAssumptions }),
  }
}
