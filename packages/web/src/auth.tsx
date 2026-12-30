import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ArrowRight, KeyRound, Plus } from 'lucide-react'
import type {
  AdminUser, ApiToken, AuthMode, LocalLoginRequest, TokenResponse, TokensResponse, V2MeResponse, V2MeUser,
} from '@local/agent-relay-shared'
import { api, json, message, mutationKey, requestKey } from './api.js'
import type { Delivery } from './api.js'
import { field } from './packet.js'
import { Avatar, Brand, CopyButton, Dialog, Feedback, Time } from './ui.js'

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
      <p className="muted">人际与私有 Agent 异步协作交接台。</p>
      <form onSubmit={submit}>
        <fieldset className="stack auth-fields" disabled={busy}>
          {mode.authMode === 'password' ? <>
            <label>用户名或邮箱<input name="identifier" autoComplete="username" placeholder="username 或 email" required maxLength={254} autoFocus /></label>
            <label>密码<input name="password" type="password" autoComplete="current-password" required /></label>
          </> : <>
            <label>用户名<input name="username" autoComplete="username" required maxLength={64} pattern="[a-zA-Z0-9][a-zA-Z0-9._\\-]{0,63}" autoFocus /></label>
            <label>显示名称（可选）<input name="displayName" autoComplete="nickname" /></label>
            {mode.passcodeRequired && <label>团队口令<input name="passcode" type="password" autoComplete="current-password" required /></label>}
          </>}
          <button className="button primary auth-submit">{busy ? '正在登录…' : '登录'}<ArrowRight size={16} /></button>
        </fieldset>
        <Feedback error={error} />
      </form>
    </div>
  </main>
}

const tokenPath = '/api/v2/me/tokens'

function TokenList() {
  const [scope, setScope] = useState('full')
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
    const form = event.currentTarget
    const name = field(new FormData(form), 'name').trim()
    if (!name) { setError('请填写 Token 名称。'); return }
    setBusy(true); setError('')
    try {
      const body = { name, ...(scope === 'cli_draft' && { scope }) }
      const result = await api<TokenResponse>(tokenPath, json('POST', body, mutationKey(delivery.current, body)))
      setFresh(result); setTokens(current => [...(current ?? []).filter(token => token.id !== result.token.id), result.token])
      delivery.current.mutation = undefined; form.reset()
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
    {fresh && <section className="token-secret">
      <h3><KeyRound size={15} aria-hidden />{fresh.token.name}</h3>
      {fresh.plaintext ? <>
        <p>{fresh.token.scope === 'cli_draft' ? '仅展示一次，请在本机使用 relay auth login 登录。' : '仅展示一次，复制到 DSH 插件配置页即可连接。'}</p>
        <code>{fresh.plaintext}</code>
        <CopyButton label="复制 Token" value={fresh.plaintext} />
      </> : <p>该 Token 已创建，首次响应的明文无法恢复。请撤销后重新创建。</p>}
    </section>}
    <Feedback error={error} />
    <section className="token-list" aria-labelledby="token-list-title">
      <div className="section-head"><h3 id="token-list-title">插件 Token</h3>{tokens && <span className="count-pill">{tokens.length}</span>}</div>
      {!tokens ? error ? <button className="button sm" type="button" onClick={() => setReload(value => value + 1)}>重试加载</button>
        : <p className="muted" role="status">正在加载 Token…</p>
        : tokens.length === 0 ? <p className="muted">暂无 Token，生成后可用于连接 DSH 插件。</p>
          : <ul className="entity-list">{[...tokens].reverse().map(token => {
            const expired = token.expiresAt !== null && Date.parse(token.expiresAt) <= Date.now()
            return <li key={token.id} className="entity-row">
              <div className="entity-main-col">
                <div className="entity-main">
                  <strong className="entity-name">{token.name}</strong> <small>{token.scope}</small>
                  <span className={`pill ${token.revokedAt || expired ? 'neutral' : 'emerald'}`}>
                    {token.revokedAt ? '已撤销' : expired ? '已过期' : '有效'}
                  </span>
                </div>
                <small>{token.lastUsedAt ? <>上次使用 <Time value={token.lastUsedAt} /></> : <>创建于 <Time value={token.createdAt} /></>}</small>
              </div>
              {!token.revokedAt && (requested === token.id ? (
                <div className="row-actions">
                  <button className="button ghost xs" type="button" disabled={busy} onClick={() => setRequested(undefined)}>取消</button>
                  <button className="button ghost-danger xs" type="button" disabled={busy} onClick={() => revoke(token.id)}>确认撤销</button>
                </div>
              ) : (
                <button className="button ghost xs" type="button" disabled={busy} onClick={() => setRequested(token.id)}>撤销</button>
              ))}
            </li>
          })}</ul>}
    </section>
    {scope === 'cli_draft' && <p>使用该凭据的 Agent 可将未发布草稿（正文与最多 10 个附件）暂存至本团队服务器供你在网页确认；未发布草稿仅本人可见并于 24 小时后自动清理，但服务器运维/备份处于可信边界内。</p>}
    <form className="inline-add-bar token-mint" onSubmit={mint}>
      <select aria-label="Token 权限" value={scope} onChange={e => setScope(e.target.value)} disabled={busy}>
        <option value="full">完整权限</option><option value="cli_draft">CLI 草稿（30 天）</option>
      </select>
      <input name="name" aria-label="新 Token 名称" placeholder="新 Token 名称，如 DSH 办公电脑" required disabled={busy} />
      <button className="button primary sm" disabled={busy || !tokens}><Plus size={14} />生成 Token</button>
    </form>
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
    const next = field(form, 'newPassword')
    if (next !== field(form, 'confirmPassword')) { setPasswordError('两次输入的新密码不一致。'); setPasswordNotice(''); return }
    setBusy(true); setPasswordError(''); setPasswordNotice('')
    try {
      await api('/api/v2/me/password', json('POST', { currentPassword: field(form, 'currentPassword'), newPassword: next }))
      event.currentTarget.reset()
      setPasswordNotice('密码已修改，其他会话已退出。')
    } catch (error) { setPasswordError(message(error)) } finally { setBusy(false) }
  }
  return <Dialog title="账号与安全" onClose={onClose} busy={busy}>
    <div className="modal-sections">
      <section className="modal-section">
        <div className="identity-banner">
          <Avatar name={user.displayName} size="md" />
          <div className="identity-info">
            <strong>{user.displayName}</strong>
            <span className="muted">@{user.username} · {user.email ?? '未设置邮箱'}</span>
          </div>
          <span className={`pill ${user.email && user.emailVerified ? 'emerald' : 'neutral'}`}>
            {user.email ? (user.emailVerified ? '已验证' : '未验证') : '未设置'}
          </span>
        </div>
        <form className="stack-sm" onSubmit={saveProfile}>
          <label>显示名称<input value={displayName} onChange={event => setDisplayName(event.target.value)} maxLength={80} required /></label>
          <Feedback error={profileError} />
          {saved && <p className="notice">个人资料已保存。</p>}
          <div className="dialog-footer">
            <button className="button primary sm" disabled={busy || displayName.trim() === user.displayName}>保存资料</button>
          </div>
        </form>
      </section>

      {mode.authMode === 'password' && (
        <section className="modal-section">
          <h3>修改密码</h3>
          <form className="stack-sm" onSubmit={changePassword}>
            <label>当前密码<input name="currentPassword" type="password" autoComplete="current-password" required /></label>
            <div className="form-grid-2">
              <label>新密码<input name="newPassword" type="password" minLength={8} autoComplete="new-password" required /></label>
              <label>确认新密码<input name="confirmPassword" type="password" minLength={8} autoComplete="new-password" required /></label>
            </div>
            <Feedback error={passwordError} />
            {passwordNotice && <p className="notice">{passwordNotice}</p>}
            <div className="dialog-footer">
              <button className="button primary sm" disabled={busy}>修改密码</button>
            </div>
          </form>
        </section>
      )}

      <section className="modal-section">
        <TokenList />
      </section>
    </div>
  </Dialog>
}

export const TokenDialog = ({ onClose }: { onClose: () => void }) => <Dialog title="账号与安全" onClose={onClose}><TokenList /></Dialog>
export type AdminUserForAccount = AdminUser
