import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type { AdminUser, AdminUsersResponse, V2MeUser } from '@local/agent-relay-shared'
import { api, json, message, requestKey } from './api.js'
import { field } from './packet.js'
import { Dialog, Feedback } from './ui.js'
import { AuditSection } from './audit.js'

export function AdminDialog({ user, onClose }: { user: V2MeUser; onClose: () => void }) {
  const [users, setUsers] = useState<AdminUser[]>()
  const [error, setError] = useState('')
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
    event.preventDefault(); const data = new FormData(event.currentTarget); setBusy(true); setError('')
    try { await api('/api/v2/admin/users', json('POST', {
      username: field(data, 'username').trim(), displayName: field(data, 'displayName').trim(), email: field(data, 'email').trim(),
      phone: field(data, 'phone').trim() || undefined, password: field(data, 'password'), systemRole: field(data, 'systemRole'),
    }, requestKey())); setCreating(false); setReload(value => value + 1)
    } catch (error) { setError(message(error)) } finally { setBusy(false) }
  }
  async function submitEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!editing) return; const data = new FormData(event.currentTarget); setBusy(true); setError('')
    try { await api(`/api/v2/admin/users/${encodeURIComponent(editing.id)}`, json('PATCH', {
      displayName: field(data, 'displayName').trim(), email: field(data, 'email').trim(), phone: field(data, 'phone').trim() || null,
      ...(editing.id === user.id ? {} : { disabled: data.get('disabled') === 'on', systemRole: field(data, 'systemRole') }),
    })); setEditing(undefined); setReload(value => value + 1)
    } catch (error) { setError(message(error)) } finally { setBusy(false) }
  }
  async function resetPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!resetting) return; const password = field(new FormData(event.currentTarget), 'password'); setBusy(true); setError('')
    try { await api(`/api/v2/admin/users/${encodeURIComponent(resetting.id)}/reset-password`, json('POST', { newPassword: password })); setResetting(undefined) }
    catch (error) { setError(message(error)) } finally { setBusy(false) }
  }
  async function toggle(target: AdminUser) {
    if (target.id === user.id) return
    setBusy(true); setError('')
    try { await api(`/api/v2/admin/users/${encodeURIComponent(target.id)}`, json('PATCH', { disabled: !target.disabledAt })); setReload(value => value + 1) }
    catch (error) { setError(message(error)) } finally { setBusy(false) }
  }
  const form = (title: string, onSubmit: (event: FormEvent<HTMLFormElement>) => void, children: React.ReactNode) => <section className="admin-form"><h3>{title}</h3><form className="stack" onSubmit={onSubmit}>{children}</form></section>
  return <Dialog title="人员管理" onClose={onClose} busy={busy}>
    <Feedback error={error} />
    {!users ? <p className="muted" role="status">正在加载用户…</p> : <div className="admin-users"><table><caption className="sr-only">系统用户</caption><thead><tr><th>显示名称</th><th>用户名</th><th>邮箱</th><th>电话</th><th>角色</th><th>状态</th><th>操作</th></tr></thead><tbody>{users.map(item => <tr key={item.id}><td>{item.displayName}</td><td>{item.username}</td><td>{item.email ?? '未设置'}</td><td>{item.phone ?? '未设置'}</td><td>{item.systemRole === 'system_admin' ? '系统管理员' : '用户'}</td><td>{item.disabledAt ? '已停用' : '正常'}</td><td><div className="form-actions"><button className="button" type="button" onClick={() => setEditing(item)}>编辑</button><button className="button" type="button" onClick={() => setResetting(item)}>重置密码</button><button className="button" type="button" disabled={item.id === user.id} title={item.id === user.id ? '不能停用自己' : undefined} onClick={() => toggle(item)}>{item.disabledAt ? '启用' : '停用'}</button></div></td></tr>)}</tbody></table></div>}
    {!creating && !editing && !resetting && <button className="button primary" type="button" onClick={() => setCreating(true)}>新建用户</button>}
    {creating && form('新建用户', submitCreate, <><label>用户名<input name="username" required /></label><label>显示名称<input name="displayName" required /></label><label>邮箱<input name="email" type="email" required /></label><label>电话（可选）<input name="phone" /></label><label>密码<input name="password" type="password" minLength={8} required /></label><label>角色<select name="systemRole" defaultValue="user"><option value="user">用户</option><option value="system_admin">系统管理员</option></select></label><button className="button" type="button" onClick={() => setCreating(false)}>取消</button><button className="button primary">创建</button></>)}
    {editing && form('编辑用户', submitEdit, <><label>显示名称<input name="displayName" defaultValue={editing.displayName} required /></label><label>邮箱<input name="email" type="email" defaultValue={editing.email ?? ''} required /></label><label>电话（可选）<input name="phone" defaultValue={editing.phone ?? ''} /></label><label>角色<select name="systemRole" defaultValue={editing.systemRole} disabled={editing.id === user.id}><option value="user">用户</option><option value="system_admin">系统管理员</option></select></label><label className="choice"><input name="disabled" type="checkbox" defaultChecked={!!editing.disabledAt} disabled={editing.id === user.id} />停用</label><button className="button" type="button" onClick={() => setEditing(undefined)}>取消</button><button className="button primary">保存</button></>)}
    {resetting && form('重置密码', resetPassword, <><p className="muted">用户：{resetting.displayName}</p><label>新密码<input name="password" type="password" minLength={8} required /></label><button className="button" type="button" onClick={() => setResetting(undefined)}>取消</button><button className="button primary">重置</button></>)}
    <AuditSection title="账号审计记录" endpoint="/api/v2/admin/audit" />
  </Dialog>
}
