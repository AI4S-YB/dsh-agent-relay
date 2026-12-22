import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ArrowRight, KeyRound, Plus } from 'lucide-react'
import type {
  AdminUser, ApiToken, AuthMode, LocalLoginRequest, TokenResponse, TokensResponse, V2MeResponse, V2MeUser,
} from '@local/agent-relay-shared'
import { api, json, message, mutationKey, requestKey } from './api.js'
import type { Delivery } from './api.js'
import { field } from './packet.js'
import { Brand, CopyButton, Dialog, Feedback, Time } from './ui.js'

export function SignIn({ mode, onLogin }: { mode: AuthMode; onLogin: (user: V2MeUser) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function completeLogin(result?: V2MeResponse) {
    const current = result ?? await api<V2MeResponse>('/api/v2/me')
    onLogin(current.user)
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setBusy(true)
    setError('')
    try {
      if (mode.authMode === 'password') {
        await api('/auth/password/login', json('POST', {
          identifier: field(form, 'identifier').trim(), password: field(form, 'password'),
        }))
        await completeLogin()
      } else {
        const username = field(form, 'username').trim()
        const displayName = field(form, 'displayName').trim()
        const body: LocalLoginRequest = { username, ...(displayName && { displayName }) }
        if (mode.passcodeRequired) body.passcode = field(form, 'passcode')
        await api('/auth/local/login', json('POST', body, requestKey()))
        await completeLogin()
      }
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
      <form onSubmit={submit}>
        <fieldset className="stack auth-fields" disabled={busy}>
          {mode.authMode === 'password' ? <>
            <label>用户名或邮箱<input name="identifier" autoComplete="username" required maxLength={254} autoFocus /></label>
            <label>密码<input name="password" type="password" autoComplete="current-password" required /></label>
          </> : <>
            <label>用户名<input name="username" autoComplete="username" required maxLength={64} pattern="[a-zA-Z0-9][a-zA-Z0-9._\\-]{0,63}" autoFocus /></label>
            <label>显示名称（可选）<input name="displayName" autoComplete="nickname" /></label>
            {mode.passcodeRequired && <label>团队口令<input name="passcode" type="password" autoComplete="current-password" required /></label>}
          </>}
          <button className="button primary auth-submit">{busy ? '正在登录…' : '登录'}<ArrowRight size={17} /></button>
        </fieldset>
        <Feedback error={error} />
      </form>
    </div>
  </main>
}

const tokenPath = '/api/v2/me/tokens'

function TokenList() {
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
    api<TokensResponse>(tokenPath, { signal: controller.signal }).then(result => setTokens(result.tokens))
      .catch(error => { if (!controller.signal.aborted) setError(message(error)) })
    return () => controller.abort()
  }, [reload])
  async function mint(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const name = field(new FormData(event.currentTarget), 'name').trim()
    if (!name) { setError('请填写 Token 名称。'); return }
    setBusy(true); setError('')
    try {
      const body = { name }
      const result = await api<TokenResponse>(tokenPath, json('POST', body, mutationKey(delivery.current, body)))
      setFresh(result); setTokens(current => [...(current ?? []).filter(token => token.id !== result.token.id), result.token])
      delivery.current.mutation = undefined; event.currentTarget.reset()
    } catch (error) { setError(message(error)) } finally { setBusy(false) }
  }
  async function revoke(id: string) {
    setBusy(true); setError('')
    try {
      await api(`${tokenPath}/${encodeURIComponent(id)}`, { method: 'DELETE' })
      setTokens(current => current?.map(token => token.id === id ? { ...token, revokedAt: new Date().toISOString() } : token))
      setFresh(current => current?.token.id === id ? undefined : current); setRequested(undefined)
    } catch (error) { setError(message(error)) } finally { setBusy(false) }
  }
  return <>
    {fresh && <section className="token-secret"><h3><KeyRound size={17} aria-hidden />{fresh.token.name}</h3>
      {fresh.plaintext ? <><p>仅展示一次，复制到 DSH 插件配置页即可连接。</p><code>{fresh.plaintext}</code><CopyButton label="复制 Token" value={fresh.plaintext} /></>
        : <p>该 Token 已创建，首次响应的明文无法恢复。请撤销后重新创建。</p>}</section>}
    <Feedback error={error} />
    <section className="token-list" aria-labelledby="token-list-title"><h3 id="token-list-title">插件 Token</h3>
      {!tokens ? error ? <button className="button" type="button" onClick={() => setReload(value => value + 1)}>重试加载</button> : <p className="muted" role="status">正在加载 Token…</p>
        : tokens.length === 0 ? <p className="muted">暂无 Token。</p> : <ul>{[...tokens].reverse().map(token => {
          const expired = token.expiresAt !== null && Date.parse(token.expiresAt) <= Date.now()
          return <li key={token.id}><div><strong>{token.name}</strong> <span className="tag">{token.revokedAt ? '已撤销' : expired ? '已过期' : '有效'}</span>
            <p className="muted">{token.lastUsedAt ? <>上次使用 <Time value={token.lastUsedAt} /></> : <>创建于 <Time value={token.createdAt} /></>}</p></div>
            {!token.revokedAt && (requested === token.id ? <div className="form-actions"><button className="button" type="button" disabled={busy} onClick={() => setRequested(undefined)}>取消</button><button className="button danger" type="button" disabled={busy} onClick={() => revoke(token.id)}>确认撤销</button></div>
              : <button className="button" type="button" disabled={busy} onClick={() => setRequested(token.id)}>撤销</button>)}</li>
        })}</ul>}
    </section>
    <form className="token-mint" onSubmit={mint}><label>新 Token 名称<input name="name" placeholder="如 DSH 办公电脑" required disabled={busy} /></label><button className="button primary" disabled={busy || !tokens}><Plus size={17} />生成 Token</button></form>
    {busy && <p className="muted" role="status">正在保存…</p>}
  </>
}

export function AccountDialog({ mode, user, onClose, onUpdated }: {
  mode: AuthMode; user: V2MeUser; onClose: () => void; onUpdated: (user: V2MeUser) => void
}) {
  const [displayName, setDisplayName] = useState(user.displayName)
  const [passwordError, setPasswordError] = useState('')
  const [passwordNotice, setPasswordNotice] = useState('')
  const [profileError, setProfileError] = useState('')
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setProfileError(''); setSaved(false)
    try {
      const result = await api<V2MeResponse>('/api/v2/me', json('PATCH', { displayName: displayName.trim() }))
      onUpdated(result.user); setDisplayName(result.user.displayName); setSaved(true)
    } catch (error) { setProfileError(message(error)) } finally { setBusy(false) }
  }
  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = new FormData(event.currentTarget)
    const next = field(form, 'newPassword'); if (next !== field(form, 'confirmPassword')) { setPasswordError('两次输入的新密码不一致。'); setPasswordNotice(''); return }
    setBusy(true); setPasswordError(''); setPasswordNotice('')
    try { await api('/api/v2/me/password', json('POST', { currentPassword: field(form, 'currentPassword'), newPassword: next })); event.currentTarget.reset(); setPasswordNotice('密码已修改，其他会话已退出。') }
    catch (error) { setPasswordError(message(error)) } finally { setBusy(false) }
  }
  return <Dialog title="账号与安全" onClose={onClose} busy={busy}>
    <section className="account-section"><h3>个人资料</h3><form className="stack" onSubmit={saveProfile}>
      <p><strong>用户名</strong><br />{user.username}</p><p><strong>邮箱</strong><br />{user.email ?? '未设置'} <span className="tag">{user.email ? (user.emailVerified ? '已验证' : '未验证') : '未设置'}</span></p>
      <label>显示名称<input value={displayName} onChange={event => setDisplayName(event.target.value)} maxLength={80} required /></label><Feedback error={profileError} />
      {saved && <p className="notice">个人资料已保存。</p>}<button className="button primary" disabled={busy || displayName.trim() === user.displayName}>保存资料</button>
    </form></section>
    {mode.authMode === 'password' && <section className="account-section"><h3>修改密码</h3><form className="stack" onSubmit={changePassword}>
      <label>当前密码<input name="currentPassword" type="password" autoComplete="current-password" required /></label><label>新密码<input name="newPassword" type="password" minLength={8} autoComplete="new-password" required /></label><label>确认新密码<input name="confirmPassword" type="password" minLength={8} autoComplete="new-password" required /></label>
      <Feedback error={passwordError} />{passwordNotice && <p className="notice">{passwordNotice}</p>}<button className="button primary" disabled={busy}>修改密码</button>
    </form></section>}
    <section className="account-section"><TokenList /></section>
  </Dialog>
}

export const TokenDialog = ({ onClose }: { onClose: () => void }) => <Dialog title="账号与安全" onClose={onClose}><TokenList /></Dialog>
export type AdminUserForAccount = AdminUser
