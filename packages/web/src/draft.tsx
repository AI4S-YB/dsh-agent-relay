import { useEffect, useState } from 'react'
import type { V2InboxResponse, HandoffPacketV1, NodeAttachmentInput, V2Thread } from '@local/agent-relay-shared'
import { ApiError, api, json, message, requestKey, threadPath } from './api.js'

function recovery(e: unknown) {
  if (e instanceof ApiError && (e.status === 410 || e.code === 'draft_file_unavailable')) return '草稿或文件已失效，请重新上传并运行 relay draft。'
  if (e instanceof ApiError && e.code === 'version_conflict') return '文件已有新版本，请运行 relay pull 后基于最新文件重新生成草稿。'
  if (e instanceof ApiError && e.status === 409) return message(e) + '。请刷新并重新核对最新交接和可见成员。'
  return message(e)
}

interface Review {
  eligibleIds: string[]
  openRequestsForMe: V2InboxResponse['items']
  payload: { requestTargets?: { askIndex: number; userIds: string[] }[]; threadId: string; baseLatestHandoffSeq: number; packet: HandoffPacketV1; mentions?: string[]; attachments: NodeAttachmentInput[] }
  recipientIds: string[]; revision: number; membershipRevision: number; mountRevision: number
  expiresAt: string; latestHandoffSeq: number; noteCount: number; isCurrentTip: boolean | null
  files: { fileId: string; replacesFileId?: string; isCurrentTip: boolean | null; filename: string; sizeBytes: number; mimeType: string | null; sha256: string }[]
}

function FileReview({ file, path }: { file: Review['files'][number]; path: string }) {
  const [preview,setPreview] = useState<string>()
  const url = path + '?download=1&fileId=' + encodeURIComponent(file.fileId)
  return <>
    <a href={url} download>下载检查 {file.filename}</a>
    <button type="button" className="button sm" onClick={async () => {
      if (preview !== undefined) return setPreview(undefined)
      try {
        const response = await fetch(url, { cache: 'no-store' })
        if (!response.ok) throw Error()
        const reader = response.body!.getReader()
        const { value } = await reader.read()
        await reader.cancel()
        const text = new TextDecoder().decode(value?.slice(0,4096))
        setPreview(text.includes('\0') ? '二进制文件，请下载检查。' : text || '空文件')
      } catch { setPreview('预览失败，请检查草稿是否过期。') }
    }}>{preview === undefined ? '预览开头' : '收起'}</button>
    {preview !== undefined && <span style={{ display:'block', whiteSpace:'pre-wrap' }}>{preview}</span>}
    <span className="tag">{!file.replacesFileId ? '新文件' : file.isCurrentTip ? '最新版本' : '已有新版本，请重新提交草稿'}</span>
  </>
}

export function DraftReview({ thread, id }: { thread: V2Thread; id: string }) {
  const [review, setReview] = useState<Review>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [key, setKey] = useState(requestKey)
  const path = '/api/v2/drafts/' + encodeURIComponent(id)
  useEffect(() => {
    const controller = new AbortController()
    api<Review>(path, { signal: controller.signal }).then(data => {
      if (data.payload.threadId === thread.id) setReview(data)
      else setError('草稿不属于本议题')
    }).catch(e => { if (!controller.signal.aborted) setError(recovery(e)) })
    return () => controller.abort()
  }, [path, thread.id])
  if (!review) return <p role="status">{error || '正在加载私密草稿…'}</p>
  const { payload, files } = review
  const names = new Map([...thread.members.map(m => m.user), ...(thread.viewers ?? [])].map(u => [u.id, u.displayName]))
  return <form className="field-section" onSubmit={async event => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setBusy(true)
    try {
      const packet = JSON.parse(String(data.get('packet')))
      await api(threadPath(thread.id) + '/nodes', json('POST', {
        kind: 'handoff', packet, resolveTargetIds: data.getAll('resolve'),
        requestTargets: (packet.ask ?? []).map((_: unknown, askIndex: number) => ({ askIndex, userIds: data.getAll('target-' + askIndex) }))
          .filter((target: { userIds: unknown[] }) => target.userIds.length), mentions: String(data.get('mentions')).split(',').map(s => s.trim()).filter(Boolean),
        attachments: payload.attachments, consumeDraftId: id,
        expectedDraftRevision: review.revision, expectedLatestHandoffSeq: review.latestHandoffSeq,
        expectedRecipientIds: review.recipientIds, expectedMembershipRevision: review.membershipRevision,
        expectedMountRevision: review.mountRevision,
      }, key))
      location.replace(location.pathname)
    } catch (e) { setError(e instanceof SyntaxError ? '请检查 JSON 格式' : recovery(e)); setBusy(false) }
  }} onChange={() => setKey(requestKey())}>
    <h3>确认发布私密草稿</h3>
    <p>草稿基于 #{payload.baseLatestHandoffSeq}，最新交接 #{review.latestHandoffSeq}，期间有 {review.noteCount} 条轻回复。到期时间 {new Date(review.expiresAt).toLocaleString()}</p>
    <p>可见范围 {review.recipientIds.map(id => names.get(id) ?? id).join('、')}</p>
    <label>交接内容（JSON，openAssumptions 设为 [] 可清空假设）
      <textarea style={{ width: '100%' }} rows={14} name="packet" defaultValue={JSON.stringify(payload.packet, null, 2)} required />
    </label>
    <label>提及用户 ID（逗号分隔）<input name="mentions" defaultValue={payload.mentions?.join(', ')} /></label>
    {payload.packet.ask?.map((ask,i) => <fieldset key={i}><legend>需要回复 · {ask.text}</legend>
      {review.eligibleIds.map(uid =>
        <label key={uid}><input type="checkbox" name={'target-' + i} value={uid}
          defaultChecked={payload.requestTargets?.some(t => t.askIndex === i && t.userIds.includes(uid))} />{names.get(uid) ?? uid}</label>)}
    </fieldset>)}
    {review.openRequestsForMe?.map(item => <label key={item.targets[0].id}>
      <input type="checkbox" name="resolve" value={item.targets[0].id} />同时结单 #{item.nodeSeq} · {item.promptText}</label>)}
    {files.map((file,i) => <p key={file.fileId} style={{ overflowWrap: 'anywhere' }}><FileReview file={file} path={path} /> · {file.sizeBytes} B{file.mimeType && ` · ${file.mimeType}`} · SHA256 {file.sha256} {payload.attachments[i]?.note}
      {file.replacesFileId && <> 替换 {file.replacesFileId}</>}</p>)}
    {error && <p role="alert">{error}</p>}
    <button className="button primary" disabled={busy || files.some(f => f.isCurrentTip === false)}>确认发布</button>
  </form>
}
