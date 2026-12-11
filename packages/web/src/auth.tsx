import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ArrowRight, KeyRound, Plus } from 'lucide-react'
import type { ApiToken, AuthMode, LocalLoginRequest, TokenResponse, TokensResponse, User, UserResponse } from '@local/agent-relay-shared'
import { api, json, message, mutationKey, requestKey } from './api.js'
import type { Delivery } from './api.js'
import { field } from './packet.js'
import { Brand, CopyButton, Dialog, Feedback, Time } from './ui.js'

export function SignIn({ mode, onLogin }: { mode: AuthMode; onLogin: (user: User) => void }) {
  const [username, setUsername] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const displayName = field(form, 'displayName').trim()
    const body: LocalLoginRequest = { username: username.trim(), ...(displayName && { displayName }) }
    if (mode.passcodeRequired) body.passcode = field(form, 'passcode')
    setBusy(true)
    setError('')
    try {
      const result = await api<UserResponse>('/auth/local/login', json('POST', body, requestKey()))
      onLogin(result.user)
    } catch (error) {
      setError(message(error))
    } finally {
      setBusy(false)
    }
  }
  return <main className="auth-shell">
    <div className="auth-card">
      <Brand />
      <h1>登录消息中心</h1>
      <p className="muted">接收同事的交接节点、边界和附件。</p>
      {mode.authMode === 'local' ? <form onSubmit={submit}>
        <fieldset className="stack auth-fields" disabled={busy}>
          <label>用户名<input name="username" autoComplete="username" required value={username}
            onChange={event => setUsername(event.target.value)} maxLength={64} pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]{0,63}" /></label>
          <div className="quick-users" aria-label="试用账号">
            {['leader_a', 'member_b', 'member_c'].map(name => <button type="button" key={name} className="button" onClick={() => setUsername(name)}>{name}</button>)}
          </div>
          <label>显示名称（可选）<input name="displayName" autoComplete="nickname" /></label>
          {mode.allowSelfRegister && <p className="muted field-hint">自定义用户名首次登录时会创建账号。</p>}
          {mode.passcodeRequired && <label>团队口令<input name="passcode" type="password" autoComplete="current-password" required /></label>}
          <button className="button primary auth-submit">{busy ? '正在登录…' : '登录'}<ArrowRight size={17} /></button>
        </fieldset>
        <Feedback error={error} />
      </form> : <p className="error" role="alert">当前服务需要通过团队身份服务登录。</p>}
    </div>
  </main>
}

const tokenPath = '/api/v1/me/tokens'

export function TokenDialog({ onClose }: { onClose: () => void }) {
  const [tokens, setTokens] = useState<ApiToken[]>()
  const [fresh, setFresh] = useState<TokenResponse>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [requested, setRequested] = useState<string>()
  const [reload, setReload] = useState(0)
  const delivery = useRef<Delivery>({ uploads: new WeakMap() })

  useEffect(() => {
    const controller = new AbortController()
    setError('')
    api<TokensResponse>(tokenPath, { signal: controller.signal })
      .then(result => setTokens(result.tokens))
      .catch(error => { if (!controller.signal.aborted) setError(message(error)) })
    return () => controller.abort()
  }, [reload])

  async function mint(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const name = field(new FormData(form), 'name').trim()
    if (!name) { setError('请填写 Token 名称。'); return }
    setError('')
    setBusy(true)
    try {
      const body = { name }
      const result = await api<TokenResponse>(tokenPath, json('POST', body, mutationKey(delivery.current, body)))
      setFresh(result)
      setTokens(current => [...(current ?? []).filter(token => token.id !== result.token.id), result.token])
      delivery.current.mutation = undefined
      form.reset()
    } catch (error) {
      setError(message(error))
    } finally {
      setBusy(false)
    }
  }

  async function revoke(id: string) {
    setError('')
    setBusy(true)
    try {
      await api(`${tokenPath}/${encodeURIComponent(id)}`, { method: 'DELETE' })
      setTokens(current => current?.map(token => token.id === id ? { ...token, revokedAt: new Date().toISOString() } : token))
      setFresh(current => current?.token.id === id ? undefined : current)
      setRequested(undefined)
    } catch (error) {
      setError(message(error))
    } finally {
      setBusy(false)
    }
  }

  return <Dialog title="插件 Token" busy={busy} onClose={onClose}>
    {fresh && <section className="token-secret">
      <h3><KeyRound size={17} aria-hidden />{fresh.token.name}</h3>
      {fresh.plaintext ? <>
        <p>仅展示一次，复制到 DSH 插件配置页即可连接。</p>
        <code>{fresh.plaintext}</code>
        <CopyButton key={fresh.token.id} label="复制 Token" value={fresh.plaintext} />
      </> : <p>该 Token 已创建，首次响应的明文无法恢复。请撤销后重新创建。</p>}
    </section>}
    <Feedback error={error} />
    <section className="token-list" aria-labelledby="token-list-title">
      <h3 id="token-list-title">现有 Token</h3>
      {!tokens ? error ? <button className="button" type="button" onClick={() => setReload(value => value + 1)}>重试加载</button>
        : <p className="muted" role="status">正在加载 Token…</p> : tokens.length === 0 ? <p className="muted">暂无 Token。</p> : <ul>
        {[...tokens].reverse().map(token => {
          const expired = token.expiresAt !== null && Date.parse(token.expiresAt) <= Date.now()
          return <li key={token.id}>
            <div><strong>{token.name}</strong> <span className="tag">{token.revokedAt ? '已撤销' : expired ? '已过期' : '有效'}</span>
              <p className="muted">{token.lastUsedAt ? <>上次使用 <Time value={token.lastUsedAt} /></> : <>创建于 <Time value={token.createdAt} /></>}</p>
            </div>
            {!token.revokedAt && (requested === token.id ? <div className="form-actions">
              <button className="button" type="button" disabled={busy} onClick={() => setRequested(undefined)}>取消</button>
              <button className="button danger" type="button" disabled={busy} onClick={() => revoke(token.id)}>确认撤销</button>
            </div> : <button className="button" type="button" disabled={busy} onClick={() => setRequested(token.id)}>撤销</button>)}
          </li>
        })}
      </ul>}
    </section>
    <form className="token-mint" onSubmit={mint}>
      <label>新 Token 名称<input name="name" placeholder="如 DSH 办公电脑" required disabled={busy} /></label>
      <button className="button primary" disabled={busy || !tokens}><Plus size={17} />生成 Token</button>
    </form>
    {busy && <p className="muted" role="status">正在保存…</p>}
  </Dialog>
}
