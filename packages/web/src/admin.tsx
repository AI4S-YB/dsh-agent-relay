import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type { AdminUser, AdminUsersResponse, V2MeUser } from '@local/agent-relay-shared'
import { Plus } from 'lucide-react'
import { api, json, message, requestKey } from './api.js'
import { field } from './packet.js'
import { Avatar, Dialog, Feedback } from './ui.js'
import { AuditSection } from './audit.js'

export function AdminDialog({ user, onClose }: { user: V2MeUser; onClose: () => void }) {
  const [users, setUsers] = useState<AdminUser[]>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<AdminUser>()
  const [creating, setCreating] = useState(false)
  const [resetting, setResetting] = useState<AdminUser>()
  const [reload, setReload] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    api<AdminUsersResponse>('/api/v2/admin/users', { signal: controller.signal }).then(result => setUsers(result.users))
      .catch(error => { if (!controller.signal.aborted) setError(message(error)) })
    return () => controller.abort()
  }, [reload])

  async function submitCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setBusy(true); setError(''); setNotice('')
    try {
      await api('/api/v2/admin/users', json('POST', {
        username: field(data, 'username').trim(),
        displayName: field(data, 'displayName').trim(),
        email: field(data, 'email').trim(),
        phone: field(data, 'phone').trim() || undefined,
        password: field(data, 'password'),
        systemRole: field(data, 'systemRole'),
      }, requestKey()))
      setCreating(false); setReload(value => value + 1); setNotice('账号已创建。')
    } catch (error) { setError(message(error)) } finally { setBusy(false) }
  }

  async function submitEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!editing) return
    const data = new FormData(event.currentTarget)
    setBusy(true); setError(''); setNotice('')
    try {
      await api(`/api/v2/admin/users/${encodeURIComponent(editing.id)}`, json('PATCH', {
        displayName: field(data, 'displayName').trim(),
        email: field(data, 'email').trim(),
        phone: field(data, 'phone').trim() || null,
        ...(editing.id === user.id ? {} : { disabled: data.get('disabled') === 'on', systemRole: field(data, 'systemRole') }),
      }))
      setEditing(undefined); setReload(value => value + 1); setNotice('用户信息已更新。')
    } catch (error) { setError(message(error)) } finally { setBusy(false) }
  }

  async function resetPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!resetting) return
    const password = field(new FormData(event.currentTarget), 'password')
    setBusy(true); setError(''); setNotice('')
    try {
      await api(`/api/v2/admin/users/${encodeURIComponent(resetting.id)}/reset-password`, json('POST', { newPassword: password }))
      setResetting(undefined); setNotice('密码已重置，对方旧会话已失效。')
    } catch (error) { setError(message(error)) } finally { setBusy(false) }
  }

  async function toggle(target: AdminUser) {
    if (target.id === user.id) return
    setBusy(true); setError(''); setNotice('')
    try {
      await api(`/api/v2/admin/users/${encodeURIComponent(target.id)}`, json('PATCH', { disabled: !target.disabledAt }))
      setReload(value => value + 1)
    } catch (error) { setError(message(error)) } finally { setBusy(false) }
  }

  return <Dialog title="人员管理" subtitle="系统管理员专属 · 仅在此界面展示用户联系电话" size="lg" onClose={onClose} busy={busy}>
    <Feedback error={error} />
    {notice && <p className="notice">{notice}</p>}

    <div className="admin-toolbar">
      <span className="muted">{users ? `共 ${users.length} 个账号` : '正在加载用户…'}</span>
      {!creating && !editing && !resetting && (
        <button className="button primary sm" type="button" onClick={() => setCreating(true)}><Plus size={14} />新建用户</button>
      )}
    </div>

    {creating && (
      <section className="admin-form-card">
        <h3>新建用户</h3>
        <form className="stack-sm" onSubmit={submitCreate}>
          <div className="form-grid-2">
            <label>用户名<input name="username" required autoFocus /></label>
            <label>显示名称<input name="displayName" required /></label>
            <label>邮箱<input name="email" type="email" required /></label>
            <label>电话（可选）<input name="phone" placeholder="+86 138-0000-0000" /></label>
            <label>初始密码<input name="password" type="password" minLength={8} required /></label>
            <label>角色<select name="systemRole" defaultValue="user"><option value="user">用户</option><option value="system_admin">系统管理员</option></select></label>
          </div>
          <div className="dialog-footer">
            <button className="button ghost sm" type="button" onClick={() => setCreating(false)}>取消</button>
            <button className="button primary sm" disabled={busy}>创建</button>
          </div>
        </form>
      </section>
    )}

    {editing && (
      <section className="admin-form-card">
        <h3>编辑用户 · @{editing.username}</h3>
        <form className="stack-sm" onSubmit={submitEdit}>
          <div className="form-grid-2">
            <label>显示名称<input name="displayName" defaultValue={editing.displayName} required /></label>
            <label>邮箱<input name="email" type="email" defaultValue={editing.email ?? ''} required /></label>
            <label>电话（可选）<input name="phone" defaultValue={editing.phone ?? ''} /></label>
            <label>角色
              <select name="systemRole" defaultValue={editing.systemRole} disabled={editing.id === user.id}>
                <option value="user">用户</option>
                <option value="system_admin">系统管理员</option>
              </select>
            </label>
          </div>
          <label className="choice inline-check">
            <input name="disabled" type="checkbox" defaultChecked={!!editing.disabledAt} disabled={editing.id === user.id} />
            停用该账号（立即吊销其会话与 API Token）
          </label>
          <div className="dialog-footer">
            <button className="button ghost sm" type="button" onClick={() => setEditing(undefined)}>取消</button>
            <button className="button primary sm" disabled={busy}>保存</button>
          </div>
        </form>
      </section>
    )}

    {resetting && (
      <section className="admin-form-card">
        <h3>重置密码 · {resetting.displayName}</h3>
        <form className="stack-sm" onSubmit={resetPassword}>
          <label>新密码<input name="password" type="password" minLength={8} required autoFocus /></label>
          <div className="dialog-footer">
            <button className="button ghost sm" type="button" onClick={() => setResetting(undefined)}>取消</button>
            <button className="button primary sm" disabled={busy}>重置</button>
          </div>
        </form>
      </section>
    )}

    {users && (
      <div className="admin-users">
        <table>
          <caption className="sr-only">系统用户</caption>
          <thead>
            <tr>
              <th>成员</th>
              <th>邮箱</th>
              <th>电话</th>
              <th>角色</th>
              <th>状态</th>
              <th className="col-actions">操作</th>
            </tr>
          </thead>
          <tbody>
            {users.map(item => (
              <tr key={item.id} className={item.disabledAt ? 'is-disabled' : undefined}>
                <td>
                  <div className="table-user">
                    <Avatar name={item.displayName} size="xs" />
                    <div>
                      <strong>{item.displayName}</strong>
                      <span className="table-sub">@{item.username}</span>
                    </div>
                  </div>
                </td>
                <td className="mono-cell">{item.email ?? '—'}</td>
                <td className="mono-cell">{item.phone ?? '—'}</td>
                <td><span className={`pill ${item.systemRole === 'system_admin' ? 'emerald' : 'neutral'}`}>{item.systemRole === 'system_admin' ? '系统管理员' : '用户'}</span></td>
                <td>
                  <span className={`status-dot ${item.disabledAt ? 'off' : 'on'}`}>{item.disabledAt ? '已停用' : '正常'}</span>
                </td>
                <td className="col-actions">
                  <div className="row-actions">
                    <button className="button ghost xs" type="button" onClick={() => { setCreating(false); setResetting(undefined); setEditing(item) }}>编辑</button>
                    <button className="button ghost xs" type="button" onClick={() => { setCreating(false); setEditing(undefined); setResetting(item) }}>重置密码</button>
                    <button className={`button xs ${item.disabledAt ? 'ghost' : 'ghost-danger'}`} type="button" disabled={item.id === user.id} title={item.id === user.id ? '不能停用自己' : undefined} onClick={() => toggle(item)}>
                      {item.disabledAt ? '启用' : '停用'}
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )}

    <AuditSection title="账号审计记录" endpoint="/api/v2/admin/audit" />
  </Dialog>
}
