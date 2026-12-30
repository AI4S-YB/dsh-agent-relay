import { useEffect, useRef, useState } from 'react'
import type { V2InboxResponse } from '@local/agent-relay-shared'
import { api, json, message, requestKey, threadPath } from './api.js'

export function Inbox({ revision }: { revision: number }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [sent,setSent] = useState(false)
  const [data,setData] = useState<V2InboxResponse>()
  const [error,setError] = useState('')
  const [refresh,setRefresh] = useState(0)
  const reload = () => setRefresh(n => n+1)
  useEffect(() => {
    const controller = new AbortController()
    api<V2InboxResponse>('/api/v2/inbox?tab=' + (sent ? 'sent' : 'waiting'), { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) { setData(result); setError('') } })
      .catch(e => { if (!controller.signal.aborted) setError(message(e)) })
    return () => controller.abort()
  }, [sent,revision,refresh])
  async function post(path: string, body: unknown) {
    try { await api(path,json('POST',body,requestKey())); reload() }
    catch (e) { setError(message(e)) }
  }
  return <>
    <button className="button sm" onClick={() => { reload(); dialog.current?.showModal() }}>收件箱 {data?.waitingCount ?? ''}</button>
    <dialog ref={dialog} style={{ width:'min(620px,94vw)', border:0, borderRadius:12 }}>
      <button className="button sm" style={{ float:'right' }} onClick={() => dialog.current?.close()}>关闭</button>
      {['待我处理 (Waiting)','我发出的 (Sent)'].map((label,i) =>
        <button key={label} className={'button sm' + (sent === !!i ? ' primary' : '')}
          onClick={() => { if (sent !== !!i) { setData(undefined); setSent(!!i) } }}>{label}</button>)}
      {error && <p role="alert">{error}</p>}
      {data?.items.length === 0 && <p>暂无请求</p>}
      {data?.items.map(item => {
        const path = threadPath(item.threadId) + '/nodes'
        const url = '/threads/' + encodeURIComponent(item.threadId)
        const target = item.targets[0]
        const command = 'relay pull ' + item.threadId + ' --since ' + item.latestHandoffSeq
        return <article className="node-card stack" key={target.id}>
          <a href={url + '#node-' + item.nodeSeq}>{item.threadTitle} #{item.nodeSeq} · {item.requesterName}</a>
          <strong>{item.promptText}</strong>
          {sent ? <div>{item.targets.map(t => <span className="tag" key={t.id}>{t.displayName} · {{
            open:'待处理',blocked:'权限受限',withdrawn:'已撤回',responded:'已回复 #' + t.replyNodeSeq,
          }[t.status]}</span>)}
          {item.targets.some(t => ['open','blocked'].includes(t.status)) &&
            <button className="button sm" onClick={() => post(path + '/' + item.nodeSeq + '/asks/' + item.askIndex + '/withdraw',{})}>撤回</button>}</div>
          : <><form onSubmit={event => {
            event.preventDefault()
            void post(path,{ kind:'note',bodyText:new FormData(event.currentTarget).get('reply'),replyToSeq:item.nodeSeq,resolveTargetIds:[target.id] })
          }}><input name="reply" required aria-label="轻回复" /><button className="button sm">快速轻回复结单</button></form>
          <a href={url + '?resolve=' + encodeURIComponent(target.id) + '#composer'}>正式交接/交新版文件结单</a>
          <button className="button sm" onClick={async () => {
            try { await navigator.clipboard.writeText(command) } catch { window.prompt('复制命令',command) }
          }}>复制 CLI 拉取命令</button></>}
        </article>
      })}
    </dialog>
  </>
}
