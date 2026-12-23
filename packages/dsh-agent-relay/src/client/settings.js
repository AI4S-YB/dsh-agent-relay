function Settings({ services }) {
  const [revision, refresh] = React.useReducer(value => value + 1, 0)
  const query = useRequest(signal => services.call('getConfig', {}, signal), 'config', revision)
  return h('section', { className: 'ar-panel' }, styles,
    notice(query.loading && '正在读取配置…'), notice(query.error, true),
    query.error ? button('重新读取', refresh) : null,
    query.data ? h(SettingsForm, { key: revision, initial: query.data, services, refresh }) : null)
}

function SettingsForm({ initial, services, refresh }) {
  const [config, setConfig] = React.useState(initial.config)
  const [token, setToken] = React.useState('')
  const [probe, setProbe] = React.useState(initial)
  const job = useJob()
  const changed = JSON.stringify(initial.config) !== JSON.stringify(config)
  const connection = probe.user ? '已连接 · ' + probe.user.displayName + ' @' + probe.user.username :
    probe.identity === 'server_upgrade_required' ? '服务可达，但服务端版本过低（不支持 v2 协议），请先升级服务端。' :
      probe.identity === 'skipped_unsaved_origin' ? (probe.health === 'ok' ? '新地址可达。保存后可验证身份。' : '新地址不可达。') :
      probe.health === 'ok' ? (probe.identity === 'unauthorized' ? '服务可达。令牌无效。' : '服务可达。尚未验证账号。') : '服务不可达。'
  const edit = (key, value) => setConfig(previous => ({ ...previous, [key]: value }))
  return h(React.Fragment, null,
    h('form', { onSubmit: event => { event.preventDefault(); job.run(signal => services.call('saveConfig',
      { config, expectedFingerprint: initial.fingerprint }, signal), () => { services.refresh(true); refresh() }) } },
    field('服务地址', h('input', { type: 'url', required: true, value: config.serverUrl, onChange: e => edit('serverUrl', e.target.value) })),
    field('主机文件目录', h('input', { required: true, value: config.filesRoot, onChange: e => edit('filesRoot', e.target.value) })),
    field('轮询间隔（秒）', h('input', { type: 'number', required: true, min: 5, max: 120, value: config.pollIntervalSeconds,
      onChange: e => edit('pollIntervalSeconds', e.target.value === '' ? '' : Number(e.target.value)) })),
    group(h('button', { className: 'ar-btn-primary', disabled: job.busy || !initial.editable || !changed }, '保存配置'), button('测试连接', () =>
      job.run(signal => services.call('testConnection', { serverUrl: config.serverUrl }, signal), setProbe), { disabled: job.busy }))),
    notice(connection),
    h('form', { onSubmit: event => { event.preventDefault(); job.run(signal => services.call('saveCredential', { token }, signal),
      () => { setToken(''); services.refresh(true); refresh() }) } },
    field('AGENT_RELAY_TOKEN', h('input', { value: token, type: 'password', autoComplete: 'new-password',
      onChange: e => setToken(e.target.value), placeholder: initial.credential.bound ? '已绑定 · 输入新令牌可替换' : '输入个人令牌' })),
    h('button', { className: 'ar-btn-primary', disabled: job.busy || !token.trim() || !initial.credential.writable || changed }, '验证并绑定令牌')),
    notice(job.error, true))
}
