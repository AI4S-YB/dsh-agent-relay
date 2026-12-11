import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Check, Copy, GitPullRequestArrow, Paperclip, X } from 'lucide-react'
import type { User } from '@local/agent-relay-shared'

const clock = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

export const statusLabel = { open: '进行中', resolved: '已收口', archived: '已归档' }
export const speakerLabel = { human: '本人原话', agent: '外部 Agent 推导（未核实）', external: '外部摘录' }

export function Time({ value }: { value: string }) {
  return <time dateTime={value}>{clock.format(new Date(value))}</time>
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
}

export function Brand() {
  return <div className="brand"><span className="brand-mark"><GitPullRequestArrow size={20} aria-hidden /></span><span>Agent Relay</span></div>
}

export function Feedback({ error }: { error: string }) {
  return error ? <p className="error" role="alert">{error}</p> : null
}

export function Dialog({ title, children, onClose, busy = false }: {
  title: string; children: ReactNode; onClose: () => void; busy?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { ref.current?.showModal() }, [])
  return <dialog ref={ref} aria-label={title} onCancel={event => { event.preventDefault(); if (!busy) onClose() }}>
    <header className="dialog-head"><h2>{title}</h2>
      <button type="button" className="icon-button" aria-label="关闭" disabled={busy} onClick={onClose}><X size={19} /></button>
    </header>
    <div className="dialog-content">{children}</div>
  </dialog>
}

export function CopyButton({ value, label }: { value: string; label: string }) {
  const [state, setState] = useState<'copied' | 'manual' | null>(null)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (state === 'manual') { field.current?.focus(); field.current?.select() }
    if (state === 'copied') {
      const timer = window.setTimeout(() => setState(null), 2000)
      return () => window.clearTimeout(timer)
    }
  }, [state])
  async function copy() {
    try {
      await navigator.clipboard.writeText(value)
      setState('copied')
      return
    } catch { /* Clipboard API can be unavailable on HTTP LAN hosts. */ }
    const input = document.createElement('textarea')
    input.value = value
    input.className = 'clipboard-buffer'
    const active = document.activeElement
    const container = active?.closest('dialog') ?? document.body
    container.append(input)
    let copied = false
    try {
      input.focus()
      input.select()
      copied = document.execCommand('copy')
    } catch { /* Show a selectable fallback. */ }
    input.remove()
    if (active instanceof HTMLElement) active.focus()
    setState(copied ? 'copied' : 'manual')
  }
  return <div className="copy">
    <button className="button" type="button" onClick={copy}>
      {state === 'copied' ? <Check size={16} /> : <Copy size={16} />}
      <span aria-live="polite">{state === 'copied' ? '已复制' : label}</span>
    </button>
    {state === 'manual' && <label>请手动复制<input ref={field} readOnly value={value} /></label>}
  </div>
}

export function MemberPicker({ users, name, empty = '没有可选成员', mention = false }: {
  users: User[]; name: string; empty?: string; mention?: boolean
}) {
  return users.length ? <div className="choices">
    {users.map(user => <label className="choice" key={user.id}>
      <input type="checkbox" name={name} value={user.id} aria-label={`${user.displayName}（${user.username}）`} />
      <span>{mention && '@'}{user.displayName}</span>
    </label>)}
  </div> : <p className="muted">{empty}</p>
}

export function Attachments({ files, onChange }: { files: File[]; onChange: (files: File[]) => void }) {
  return <div className="attachments">
    <label className="file-picker"><Paperclip size={17} />添加附件
      <input type="file" multiple onChange={event => {
        onChange([...files, ...Array.from(event.currentTarget.files ?? [])])
        event.currentTarget.value = ''
      }} />
    </label>
    {files.length > 0 && <ul className="file-picks">
      {files.map((file, index) => <li key={index}>
        <span>{file.name} <small>{formatSize(file.size)}</small></span>
        <button type="button" className="icon-button" aria-label={`移除 ${file.name}`} onClick={() => onChange(files.filter((_, i) => i !== index))}><X size={16} /></button>
      </li>)}
    </ul>}
  </div>
}
