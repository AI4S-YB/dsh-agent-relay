const packageId = '@local/dsh-agent-relay'
const panelKind = 'agent-relay'
const errors = {
  invalid_session_links: '本地会话关联或附件索引读取失败，请备份后检查文件内容。',
  unsafe_session_links: '本地会话关联或附件索引的文件类型或权限不安全，请检查链接和访问权限。',
  session_links_access_denied: '无法访问本地会话关联或附件索引，请检查文件目录权限。',
  stage_expired: 'stage_expired · 暂存附件已过期，请重新预览并上传。', audience_changed: '议题成员已变更，请核对收件人并重新预览。',
  private_root_in_workspace: '请将插件的私有文件目录设置在当前工作区外。',
  invalid_attachment: '目标版本不可用，请检查议题和文件。', version_conflict: '已有新版本，请重新预览。',
  credential_missing: '请在插件配置中绑定个人令牌。', authorization_required: '令牌已失效或没有权限。',
  forbidden: '当前账号没有执行该操作的权限。', server_upgrade_required: '服务端版本过低，请先将 Agent Relay 服务端升级到 0.4.0+（支持 v2 协议）。',
  read_only_thread: '当前议题仅只读可见，暂不可执行该操作。', invalid_task: '所属任务不可见或已失效。', not_found: '议题或任务不存在，或当前账号已失去访问权限。',
  last_thread_mount: '议题至少需要保留一个任务范围。', task_mount_antichain_conflict: '任务范围存在包含关系冲突。', thread_archived: '议题已归档。请由发起人重新开启后再发送。',
  owner_required: '需要本机所有者权限。', session_not_accessible: '请打开可访问的会话。',
  server_unavailable: '消息中心暂不可达。', confirmation_expired: '确认已过期。请重新预览。',
  configuration_conflict: '配置已更新。请刷新后重试。', attachment_unreadable: '附件路径不可读或文件已变化。',
  attachment_too_large: '附件总量超过 100 MiB。', attachment_changed: '附件已变化。请重新预览。',
  browser_stage_expired: '本地选取的附件已过期，请移除后重新选择。', too_many_stages: '暂存文件已满，请先清理草稿。',
  too_many_attachments: '每次最多发送 10 个附件。',
  too_many_downloads: '下载任务过多，请稍后重试。', download_expired: '下载已过期，请重新下载。',
  attachment_checksum_mismatch: '附件校验失败。', invalid_input: '请检查输入。',
  composer_busy: '输入框暂时无法插入内容。', invalid_recipient: '请检查收件人是否都属于议题。',
}
const formatBytes = bytes => bytes < 1024 ? bytes + ' B' : bytes < 1048576 ?
  (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1048576).toFixed(2) + ' MiB'
const refText = ref => [ref.label, ref.host, ref.path, ref.note].filter(Boolean).join(' · ')
const trayCount = draft => draft.attachments.length + draft.refs.length
const statusLabels = { open: '进行中', resolved: '已结束', archived: '已归档' }
const emptySnapshot = Object.freeze({})
const noop = () => {}
const message = error => errors[error?.message] ?? '消息中心操作失败（' + (error?.message?.match(/^[a-z_/.-]+$/) ? error.message : '请重试') + '）。'
const button = (label, onClick, props = {}) => h('button', { type: 'button', onClick, ...props }, label)
const field = (label, element) => h('label', { className: 'ar-field' }, h('span', null, label), element)
const notice = (text, error = false) => text ? h('p', { role: error ? 'alert' : 'status' }, text) : null
const pill = (text, kind, props = {}) => h('span', { className: 'ar-pill ar-pill-' + kind, ...props }, text)
const group = (...children) => h('div', { className: 'ar-row' }, ...children)
const lines = text => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
function shortTime(iso) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = number => String(number).padStart(2, '0')
  return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
}

const tabStyles = h('style', null, `
  .ar-tab-title{display:inline-flex;align-items:center;gap:5px;padding-right:4px;white-space:nowrap}
  /* Dockkit fades the last 30px of an active title to clear its overlaid close button. */
  [data-dockkit-tab]:has([data-dockkit-tab-close]) .ar-tab-title{margin-inline-end:30px}
  .ar-tab-count,.ar-pill.ar-pill-unread{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;min-width:18px;height:17px;padding:0 5px;
    border:0;border-radius:999px;font-size:11px;font-weight:600;line-height:1;font-variant-numeric:tabular-nums;color:#fff;background:light-dark(#1f5c43,#2b7a5b)}
  .ar-inbox-entry{
    position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none;
    box-sizing:border-box;width:36px;height:36px;padding:0;border:0;
    border-radius:var(--dsw-radius-md,8px);background:transparent;
    color:var(--dsw-alias-label-primary,currentColor);font:inherit;cursor:pointer
  }
  .ar-inbox-entry:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,color-mix(in srgb,currentColor 9%,transparent))}
  .ar-inbox-entry:focus-visible{
    outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,currentColor);outline-offset:-2px
  }
  .ar-inbox-entry:disabled{opacity:.45;cursor:default}
  .ar-inbox-entry svg{flex:none}
  .ar-inbox-count{
    box-sizing:border-box;min-width:16px;padding:0 4px;border-radius:999px;
    background:light-dark(#1f5c43,#2b7a5b);color:#fff;font-size:10px;font-weight:650;line-height:16px;
    font-variant-numeric:tabular-nums;white-space:nowrap;text-align:center
  }
  .ar-inbox-entry:not(.ar-inbox-sidebar-wide) .ar-inbox-count{
    position:absolute;inset-block-start:0;inset-inline-end:0;
    box-shadow:0 0 0 1px var(--dsw-alias-bg-layer-1,Canvas)
  }
  .ar-sidebar-session-actions{display:flex;flex:1;min-width:0;flex-direction:column;gap:4px}
  .ar-inbox-sidebar-wide{justify-content:flex-start;gap:8px;width:100%;height:32px;padding-inline:10px;font-size:13px}
  .ar-inbox-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ar-inbox-sidebar-wide .ar-inbox-count{margin-inline-start:auto}
`)

const styles = h('style', null, `
  .ar-panel,.ar-dock,.ar-card{
    --ar-brand:light-dark(#1f5c43,#2b7a5b);
    --ar-brand-hover:light-dark(#174a35,#358f6c);
    --ar-accent-ink:light-dark(#17573e,#9ce6c2);
    --ar-accent-soft:light-dark(#e6f3ec,color-mix(in srgb,#6ee7b7 13%,transparent));
    --ar-muted:var(--dsw-alias-label-secondary,color-mix(in srgb,currentColor 58%,transparent));
    --ar-border:var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 12%,transparent));
    --ar-border-soft:color-mix(in srgb,currentColor 8.5%,transparent);
    --ar-fill:var(--dsw-alias-bg-layer-1,color-mix(in srgb,currentColor 3%,transparent));
    --ar-surface-subtle:color-mix(in srgb,currentColor 3.2%,transparent);
    --ar-hover:color-mix(in srgb,currentColor 6.5%,transparent);
    --ar-danger:light-dark(#9f2d44,#ffb4c2);
    --ar-danger-soft:light-dark(#fdf2f4,color-mix(in srgb,#fb7185 13%,transparent));
    color:var(--dsw-alias-label-primary,currentColor);font-size:13px;line-height:1.5;overflow-wrap:anywhere
  }
  .ar-panel{box-sizing:border-box;height:100%;min-width:0;overflow:auto;padding:0 11px 14px}
  .ar-panel h2,.ar-panel h3,.ar-card h3{margin:0;font-weight:650;letter-spacing:-0.01em}
  .ar-panel h2{font-size:15px;line-height:1.38}
  .ar-panel h3,.ar-card h3{font-size:13px;line-height:1.4}
  .ar-panel p,.ar-card p,.ar-dock p{margin:4px 0}
  .ar-panel :is(button,input:not([type=checkbox]),textarea,select),.ar-dock button,.ar-card button{
    box-sizing:border-box;max-width:100%;min-height:30px;padding:5px 10px;
    border:1px solid var(--ar-border);border-radius:8px;background:var(--ar-fill);font:inherit;font-size:12.5px;color:inherit;
    transition:border-color 120ms ease,background 120ms ease,color 120ms ease
  }
  .ar-panel :is(textarea,select,input:not([type=checkbox])){width:100%;min-width:0}
  .ar-panel :is(textarea,select,input:not([type=checkbox])):focus{border-color:color-mix(in srgb,var(--ar-accent-ink) 55%,var(--ar-border))}
  .ar-panel textarea{resize:vertical;line-height:1.5}
  .ar-panel button,.ar-dock button,.ar-card button,.ar-panel summary{cursor:pointer}
  .ar-panel button:disabled,.ar-dock button:disabled{opacity:.55;cursor:default}
  .ar-panel button.ar-btn-primary,.ar-dock button.ar-btn-primary{background:var(--ar-brand);color:#fff;border-color:transparent;font-weight:560}
  .ar-panel button.ar-btn-primary:hover:enabled,.ar-dock button.ar-btn-primary:hover:enabled{background:var(--ar-brand-hover)}
  .ar-panel button.ar-btn-ghost{background:transparent;border-color:transparent;color:var(--ar-muted)}
  .ar-panel button.ar-btn-ghost:hover:enabled{color:var(--dsw-alias-label-primary,currentColor)}
  .ar-panel button:not(.ar-btn-primary):hover:enabled,.ar-dock button:not(.ar-btn-primary):hover:enabled,.ar-card button:hover:enabled{background:var(--ar-hover)}
  .ar-panel :focus-visible,.ar-dock :focus-visible,.ar-card :focus-visible{outline:2px solid var(--ar-accent-ink);outline-offset:1px}
  .ar-panel a{color:var(--ar-accent-ink);text-decoration:none}
  .ar-panel a:hover{text-decoration:underline}
  .ar-row,.ar-toolbar,.ar-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
  .ar-toolbar{justify-content:space-between}
  .ar-muted,.ar-meta{color:var(--ar-muted)}
  .ar-meta{font-size:11.5px;font-variant-numeric:tabular-nums}
  .ar-meta time,.ar-toolbar time{white-space:nowrap}
  .ar-card,.ar-dock{border:1px solid var(--ar-border-soft);border-radius:10px;background:var(--ar-fill);padding:10px 12px;margin:8px 0}
  .ar-field{display:grid;gap:4px;margin:8px 0;min-width:0}
  .ar-panel pre,.ar-copy{white-space:pre-wrap;overflow-wrap:anywhere}
  .ar-panel pre{font:inherit;margin:6px 0}
  .ar-panel ul{margin:4px 0;padding-inline-start:1.3em}
  .ar-panel li{margin-block:2px}
  .ar-panel fieldset{min-width:0;margin:8px 0;padding:8px;border:1px solid var(--ar-border-soft);border-radius:10px}
  .ar-panel summary{padding-block:4px;color:var(--ar-muted);font-size:12.5px}
  .ar-panel summary:hover{color:var(--dsw-alias-label-primary,currentColor)}
  .ar-panel details + details{border-top:1px solid var(--ar-border-soft)}
  .ar-tools-box{margin:4px 0 8px;padding-inline-start:8px;border-inline-start:2px solid var(--ar-border-soft)}
  .ar-tool-result{padding-block:4px}
  .ar-tool-result + .ar-tool-result{border-top:1px solid var(--ar-border-soft)}
  @media (pointer:coarse){.ar-tool-result > label.ar-row{min-height:44px}}
  .ar-pill{display:inline-flex;align-items:center;border-radius:999px;padding:1px 7px;font-size:11px;font-weight:520;line-height:1.55;
    color:var(--ar-muted);background:color-mix(in srgb,currentColor 7.5%,transparent)}
  .ar-pill-human,.ar-pill-agent,.ar-pill-external,.ar-pill-mention,.ar-pill-corrected{
    background:color-mix(in srgb,var(--ar-tint) 13%,transparent);color:var(--ar-readable)
  }
  .ar-pill-human{--ar-tint:#0f766e;--ar-readable:light-dark(#0c5c55,#91e3d7)}
  .ar-pill-agent,.ar-pill-mention{--ar-tint:#b45309;--ar-readable:light-dark(#854709,#ffce8b)}
  .ar-pill-external{--ar-tint:#64748b;--ar-readable:light-dark(#39475b,#cbd5e1)}
  .ar-pill-corrected{--ar-tint:#be5266;--ar-readable:light-dark(#8c3547,#ffc1cd)}
  .ar-pill-task{color:var(--ar-accent-ink);background:var(--ar-accent-soft);border:1px solid color-mix(in srgb,var(--ar-accent-ink) 20%,transparent);
    max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ar-pill-open{color:light-dark(#0f766e,#7ee7d8);background:color-mix(in srgb,currentColor 12%,transparent)}
  .ar-pill-private{color:var(--ar-muted);background:color-mix(in srgb,currentColor 7%,transparent)}
  .ar-pill-readonly{color:light-dark(#5b6570,#c2cbd4);background:color-mix(in srgb,currentColor 10%,transparent)}
  .ar-pill-member{color:var(--dsw-alias-label-primary,currentColor);background:color-mix(in srgb,currentColor 7%,transparent);padding:1px 8px}
  .ar-pill-viewer{border:1px dashed var(--ar-border);background:transparent;color:var(--ar-muted);padding:0 7px}
  .ar-topbar{position:sticky;top:0;z-index:3;display:flex;align-items:center;justify-content:space-between;gap:6px;padding:8px 0 7px;
    background:var(--dsw-alias-bg-base,Canvas);border-bottom:1px solid var(--ar-border-soft);margin-bottom:10px}
  .ar-segments{display:inline-flex;flex-wrap:wrap;gap:2px;padding:2px;border-radius:9px;background:var(--ar-surface-subtle);border:1px solid var(--ar-border-soft)}
  .ar-panel .ar-segments button{padding:3px 9px;min-height:26px;border-radius:7px;border:1px solid transparent;background:transparent;color:var(--ar-muted);font-size:12px}
  .ar-panel .ar-segments button[aria-pressed=true]{background:var(--ar-fill);border-color:var(--ar-border-soft);color:var(--dsw-alias-label-primary,currentColor);font-weight:600;
    box-shadow:0 1px 2px light-dark(#0001,#0004)}
  .ar-topbar a{white-space:nowrap;font-size:12px;padding:4px 6px;border-radius:6px;color:var(--ar-muted)}
  .ar-topbar a:hover{background:var(--ar-hover);color:var(--dsw-alias-label-primary,currentColor);text-decoration:none}
  .ar-list{display:grid;gap:7px}
  .ar-thread-filters{display:grid;grid-template-columns:minmax(0,1.45fr) minmax(0,1fr);gap:6px;margin:4px 0 10px}
  .ar-thread-filters > input[type=search]{grid-column:1 / -1}
  .ar-thread-list-footer{margin-block:10px 4px}
  .ar-panel button.ar-thread-card{display:grid;gap:5px;width:100%;padding:10px 12px;border-radius:10px;border:1px solid var(--ar-border-soft);background:var(--ar-fill);text-align:start}
  .ar-panel button.ar-thread-card:hover:enabled{border-color:color-mix(in srgb,var(--ar-accent-ink) 32%,var(--ar-border));
    background:color-mix(in srgb,var(--ar-accent-ink) 3%,var(--ar-fill))}
  .ar-thread-title{flex:1 1 8em;min-width:0;font-size:13px;font-weight:650;line-height:1.4;letter-spacing:-0.01em}
  .ar-preview{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;font-size:12px;line-height:1.48}
  .ar-thread-card .ar-meta{gap:5px}
  .ar-thread-card .ar-pill-task{max-width:140px}
  .ar-thread-card .ar-meta time,.ar-node-kind{margin-inline-start:auto}
  .ar-thread-head{display:grid;gap:6px;margin-block:2px 10px;padding-bottom:10px;border-bottom:1px solid var(--ar-border-soft)}
  .ar-thread-head .ar-btn-ghost{padding:3px 6px;min-height:26px;font-size:12px}
  .ar-task-mounts{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
  .ar-audience-strip{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:2px}
  .ar-audience-label{font-size:11px;color:var(--ar-muted);margin-inline-start:2px}
  .ar-viewers-disclosure{display:inline-block;margin-inline-start:2px}
  .ar-viewers-disclosure summary{font-size:11.5px;padding-block:1px}
  .ar-viewers-list{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}
  .ar-manage-card > summary{font-weight:560;color:var(--dsw-alias-label-primary,currentColor)}
  .ar-manage-body{display:grid;gap:8px;margin-top:8px;padding-top:8px;border-top:1px solid var(--ar-border-soft)}
  .ar-mode-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
  .ar-mode-row > span:first-child{font-size:12px;color:var(--ar-muted);font-weight:560}
  .ar-mode-help{font-size:11.5px;color:var(--ar-muted);margin:0}
  .ar-boundary{border-inline-start:3px solid var(--ar-brand)}
  .ar-boundary > h3{margin-top:8px}
  .ar-boundary p{margin:4px 0 8px}
  .ar-redline,.ar-ask,.ar-supersede{margin:6px 0;padding:6px 9px;border-inline-start:2px solid var(--ar-tint);
    border-radius:6px;background:color-mix(in srgb,var(--ar-tint) 9%,transparent)}
  .ar-redline{--ar-tint:#be5266}.ar-ask{--ar-tint:#478b6b}.ar-supersede{--ar-tint:#387a9a}
  .ar-correction{margin-inline-start:6px}
  .ar-sync{margin-block:8px 10px}
  .ar-sync-bar{align-items:stretch}
  .ar-sync-bar > .ar-btn-primary{flex:1}
  .ar-more-sessions{margin-top:4px}
  .ar-node,.ar-note{margin:0}
  .ar-node strong,.ar-note strong{color:var(--dsw-alias-label-primary,CanvasText)}
  .ar-note{margin-inline-start:12px;padding:7px 10px;background:var(--ar-surface-subtle);border-color:var(--ar-border-soft)}
  /* Keep each file's actions beside its version and separate adjacent series. */
  .ar-file{padding-block:8px;border-bottom:1px solid var(--ar-border-soft)}
  .ar-file:last-child{border-bottom:0;padding-bottom:2px}
  .ar-file .ar-meta{margin-block:4px}
  .ar-file .ar-pill-file,.ar-file .ar-size{color:inherit;font-size:11.5px}
  .ar-panel .ar-file button{min-height:28px;min-width:auto;padding:3px 9px;font-size:12px;border-radius:6px}
  @media (pointer:coarse){.ar-panel .ar-file button{min-width:44px;min-height:44px}}
  .ar-node-file{padding-block:6px;border-top:1px solid var(--ar-border-soft);border-bottom:0}
  .ar-node-file > .ar-row{margin-block-end:3px}
  .ar-section{margin-block:6px}
  .ar-section h4{margin:0;font:inherit;font-size:12px;font-weight:600;color:var(--ar-muted)}
  .ar-section ul,.ar-redline ul{margin-block:2px 0}
  .ar-node blockquote{margin:3px 0 8px;padding-inline-start:8px;border-inline-start:2px solid var(--ar-border)}
  .ar-autojoin-hint,.ar-readonly-notice{margin:6px 0;padding:7px 10px;border-radius:8px;font-size:12px;line-height:1.48}
  .ar-autojoin-hint{border-inline-start:2.5px solid var(--ar-brand);background:var(--ar-accent-soft);color:var(--ar-accent-ink)}
  .ar-readonly-notice{border-inline-start:2.5px solid var(--ar-border);background:var(--ar-surface-subtle);color:var(--ar-muted)}
  .ar-alert-box{margin:8px 0;padding:8px 10px;border-radius:8px;border:1px solid color-mix(in srgb,var(--ar-danger) 28%,transparent);
    background:var(--ar-danger-soft);color:var(--ar-danger);display:grid;gap:6px}
  .ar-alert-box p{margin:0;color:inherit;font-size:12.5px}
  .ar-reply-box{display:grid;gap:6px;margin-top:10px;width:100%}
  .ar-note-form{display:grid;justify-items:end;gap:6px;width:100%}
  .ar-note-form textarea{width:100%}
  .ar-preview-card{display:grid;gap:8px}
  .ar-preview-head{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap}
  .ar-preview-meta{display:grid;gap:5px;padding-block:8px;border-block:1px solid var(--ar-border-soft);font-size:12px}
  .ar-preview-row{display:flex;gap:8px;align-items:baseline}
  .ar-preview-row > span:first-child{flex:none;color:var(--ar-muted);min-width:74px}
  /* Keep the destination, picker and file metadata usable in a narrow sidebar. */
  .ar-pack{--ar-accent:var(--ar-accent-ink);--ar-selected:var(--ar-accent-soft);padding-bottom:1px}
  .ar-pack :is(input,textarea)::placeholder{color:var(--ar-muted);opacity:1}
  .ar-destination{display:grid;gap:7px;padding-bottom:10px;border-bottom:1px solid var(--ar-border-soft)}
  .ar-pack .ar-segments{display:flex;width:100%}
  .ar-pack .ar-segments button{flex:1}
  .ar-pack .ar-mode-row .ar-segments{width:auto;flex:none}
  .ar-pack .ar-attachments{margin:10px 0 8px;padding:10px;border:1px solid var(--ar-border-soft);border-radius:10px;background:var(--ar-surface-subtle)}
  .ar-pack .ar-attachments.ar-dragging{outline:2px solid var(--ar-accent);background:var(--ar-selected)}
  .ar-pack .ar-drop,.ar-tree-tools,.ar-inline,.ar-tree-row,.ar-file-head,.ar-pack button.ar-folder{
    display:flex;align-items:center;gap:6px;min-width:0}
  .ar-pack .ar-drop{margin-block:8px;flex-wrap:wrap;padding:6px;border:1px dashed var(--ar-border);border-radius:8px;background:transparent}
  .ar-drop button{flex:auto}
  .ar-drop .ar-meta{margin-inline:auto}
  .ar-pack .ar-drop input[hidden]{display:none}
  .ar-pack button[aria-expanded=true]:not(.ar-folder),.ar-panel .ar-pack button.ar-chip[aria-pressed=true]{
    color:var(--ar-accent);background:var(--ar-selected);border-color:color-mix(in srgb,var(--ar-accent) 36%,transparent)}
  .ar-workspace{padding:7px;background:var(--ar-fill);border:1px solid var(--ar-border-soft);border-radius:8px}
  .ar-workspace > strong{display:block;font-size:12px;margin:0 3px 5px;color:var(--ar-muted);font-weight:600}
  .ar-tree-tools{font-size:12px;gap:4px}
  .ar-tree-tools label,.ar-tree-row .ar-meta,.ar-inline button,.ar-file-head :is(.ar-meta,.ar-pill),.ar-workspace button:not(.ar-folder){flex:none;white-space:nowrap}
  .ar-tree-tools label{display:flex;align-items:center;gap:3px;cursor:pointer;color:var(--ar-muted)}
  .ar-tree{max-height:220px;overflow:auto;margin-top:5px;overscroll-behavior:contain}
  .ar-tree-row{cursor:pointer;min-height:28px;padding-inline-end:4px;border-radius:6px;font-size:12.5px}
  .ar-tree-row:hover{background:var(--ar-hover)}
  .ar-tree-row:has(:checked){color:var(--ar-accent);background:var(--ar-selected)}
  .ar-workspace input[type=checkbox]{width:14px;height:14px;flex:none;margin:0;accent-color:var(--ar-brand)}
  .ar-pack .ar-workspace button,.ar-pack .ar-file-head button{font-size:12px;min-height:26px;padding:3px 6px}
  .ar-pack .ar-workspace .ar-folder{flex:1;text-align:start;padding-inline:0}
  .ar-folder > span:first-child{font-size:10px;width:14px;text-align:center}
  .ar-filename{flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
  .ar-pack .ar-queued{margin-block:6px;padding:6px 8px;border-radius:8px;border:1px solid var(--ar-border-soft);background:var(--ar-fill)}
  .ar-pack .ar-file-head button{font-size:16px;line-height:1;min-width:26px}
  .ar-version{display:grid;grid-template-columns:minmax(0,54fr) minmax(0,46fr);gap:6px;margin-top:4px}
  .ar-pack .ar-queued :is(select,input),.ar-pack .ar-workspace input[type=search]{padding:4px 7px;font-size:12px;border-radius:6px}
  .ar-pack .ar-inline{margin-block:5px}
  .ar-pack .ar-field > span{font-weight:600;font-size:12px;color:var(--ar-muted)}
  .ar-pack .ar-people{margin-block:8px}
  .ar-pack .ar-people > strong{font-size:12px;color:var(--ar-muted);font-weight:600}
  .ar-pack button.ar-chip{border-radius:999px;padding:2px 10px;min-height:26px;font-size:12px}
  .ar-chip[aria-pressed=true]::before{content:'✓ '}
  .ar-pack > details > summary{padding-block:7px}
  .ar-pack [role=alert]{color:var(--ar-danger)}
  /* Keep feedback visible with the actions, even when excerpts are open. */
  .ar-pack .ar-send{position:sticky;bottom:0;background:var(--dsw-alias-bg-base,Canvas);border-top:1px solid var(--ar-border-soft);padding-block:9px 10px}
  .ar-pack .ar-send .ar-btn-primary{flex:1;font-weight:600}
  .ar-panel:has(.ar-pack){padding-bottom:0;scroll-padding-bottom:68px}
  @media(pointer:coarse){
    .ar-pack .ar-workspace button,.ar-pack .ar-file-head button,.ar-tree-row,.ar-tree-tools label{min-height:44px}
    .ar-pack .ar-file-head button{min-width:44px}
  }
  @media (pointer:coarse){
    .ar-panel button,.ar-panel .ar-segments button,.ar-panel select,.ar-panel input:not([type=checkbox]),
    .ar-dock button,.ar-card button,.ar-topbar a,.ar-panel summary{min-height:44px}
  }
`)


function useRequest(load, key, revision, { enabled = true, retain = false } = {}) {
  const [request, set] = React.useState({ key: null })
  React.useEffect(() => {
    if (key === null) {
      set(current => current.key === null ? current : { key: null })
      return
    }
    if (!enabled) return
    const abort = new AbortController()
    set(current => ({ key, loading: true, data: retain && current.key === key ? current.data : undefined }))
    load(abort.signal).then(data => { if (!abort.signal.aborted) set({ key, data }) },
      error => { if (!abort.signal.aborted) set({ key, error: message(error) }) })
    return () => abort.abort()
  }, [key, revision, enabled, retain])
  return request.key === key ? request : { loading: key !== null }
}

function useJob() {
  const active = React.useRef(null)
  const [state, set] = React.useState({ busy: false })
  React.useEffect(() => () => active.current?.abort(), [])
  async function run(work, success, failure) {
    if (active.current) return
    const abort = new AbortController()
    active.current = abort
    set({ busy: true })
    try {
      const result = await work(abort.signal)
      if (!abort.signal.aborted) {
        success?.(result)
        set({ busy: false })
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        failure?.(error)
        set({ busy: false, error: message(error) })
      }
    } finally { active.current = null }
  }
  return { ...state, run }
}

function syncPreview({ thread, nodes }, since = 0) {
  const pending = nodes.filter(n => n.seq > since)
  const count = pending.filter(n => n.kind === 'handoff').length
  return '#' + Math.min(since + 1,thread.latestSeq) + ' → #' + thread.latestSeq + '，' + count + ' 条交接，' +
    thread.liveState.latestFiles.length + ' 个附件' + (pending.length > count ? '（已忽略 ' + (pending.length - count) + ' 条轻回复）' : '')
}

function DeltaBanner({ services, sessionId, inputActions, summary, onView, dock = false }) {
  const job = useJob()
  const { configured, linked } = summary
  const latest = linked?.latestNode
  const key = configured && linked && latest &&
    JSON.stringify([summary.serverUrl, summary.user?.id, sessionId, linked.threadId])
  const dismissedThrough = services.useDismissedProgress(key)
  const preview = useRequest(signal => services.call('getThreadDetail', { sessionId, threadId: linked.threadId }, signal),
    key && linked.behindCount > 0 && dismissedThrough < latest.seq ? key : null, linked?.latestSeq)
  if (!configured || !(linked?.behindCount > 0) || (latest && dismissedThrough >= latest.seq)) return null
  function sync(deliver) {
    job.run(async signal => {
      const span = deliver === 'draft' ? inputActions?.captureInsertion?.() : undefined
      const value = await services.call('syncToSession', { sessionId, threadId: linked.threadId, mode: 'delta', deliver }, signal)
      signal.throwIfAborted()
      if (deliver === 'draft') await services.insertDraft(sessionId, inputActions, value, span, signal)
      services.showSaved(sessionId, value.downloadedFiles)
    }, () => services.refresh())
  }
  return h('section', { className: 'ar-dock', 'aria-label': '议题新增进展' }, dock ? styles : null,
    group(h('span', null, '议题「' + linked.title + '」新增 ' + linked.behindCount + ' 条交接' +
      (latest ? '（#' + latest.seq + ' ' + latest.authorDisplayName + '：' + latest.preview + '）' : '')),
    preview.data ? h('span', { className: 'ar-meta' }, syncPreview(preview.data, linked.syncedSeq)) : null,
    button('一键同步增量（立即对齐）', () => sync('prompt'), { className: 'ar-btn-primary', disabled: job.busy }),
    button('放入输入框', () => sync('draft'), { disabled: job.busy || !inputActions }),
    button('查看', () => onView(linked.threadId), { className: 'ar-btn-ghost' }),
    key ? button('关闭', () => services.dismissProgress(key, latest.seq), {
      'aria-label': '关闭本次进展提示', className: 'ar-btn-ghost', disabled: job.busy,
    }) : null),
    notice(job.error, true))
}

function orderTasksDfs(tasks) {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const children = new Map()
  const roots = []
  for (const task of tasks) {
    if (task.parentTaskId === null || !byId.has(task.parentTaskId)) roots.push(task)
    else (children.get(task.parentTaskId) ?? (children.set(task.parentTaskId, []), children.get(task.parentTaskId))).push(task)
  }
  const ordered = []
  const visited = new Set()
  function visit(task, depth) {
    if (visited.has(task.id)) return
    visited.add(task.id)
    ordered.push({ task, depth, label: depth === 0 ? task.title : '　'.repeat(depth - 1) + '└ ' + task.title })
    for (const child of children.get(task.id) ?? []) visit(child, depth + 1)
  }
  for (const task of roots) visit(task, 0)
  for (const task of tasks) visit(task, 0)
  return ordered
}

function visibleSubtreeIds(tasks, rootTaskId) {
  const byParent = new Map()
  for (const task of tasks) (byParent.get(task.parentTaskId) ?? (byParent.set(task.parentTaskId, []), byParent.get(task.parentTaskId))).push(task.id)
  const visible = new Set([rootTaskId])
  const pending = [rootTaskId]
  while (pending.length) for (const id of byParent.get(pending.pop()) ?? []) if (!visible.has(id)) {
    visible.add(id)
    pending.push(id)
  }
  return visible
}

function effectiveRecipientIds(thread) {
  return [...new Set([...thread.members.map(member => member.userId), ...(thread.viewers ?? []).map(viewer => viewer.id)])].sort()
}
function createClientServices(ctx) {
  const lifetime = new AbortController()
  let version = 0
  const listeners = new Set()
  const polls = new Map()
  const mounted = ctx.sidebarRight.mounted
  const sessions = ctx.sessions.list
  const navigation = new Map()
  const drafts = new Map()
  const saved = new Map()
  const dismissedProgress = new Map()
  const progressListeners = new Set()
  const progressStorageKey = key => packageId + '/dismissed-progress/' + key
  function dismissedThrough(key) {
    if (!key) return 0
    if (dismissedProgress.has(key)) return dismissedProgress.get(key)
    try {
      const seq = Number(window.sessionStorage.getItem(progressStorageKey(key)))
      return Number.isSafeInteger(seq) && seq > 0 ? seq : 0
    } catch { return 0 }
  }
  function subscribeProgress(listener) {
    progressListeners.add(listener)
    return () => progressListeners.delete(listener)
  }
  function useDismissedProgress(key) {
    return React.useSyncExternalStore(subscribeProgress, () => dismissedThrough(key))
  }
  function dismissProgress(key, seq) {
    if (seq <= dismissedThrough(key)) return
    dismissedProgress.set(key, seq)
    try { window.sessionStorage.setItem(progressStorageKey(key), String(seq)) }
    catch { /* Keep the dismissal in memory if the browser blocks storage. */ }
    for (const listener of progressListeners) listener()
  }
  const draftListeners = new Set()
  const initial = { kind: 'new', taskId: '', discussionMode: 'private', title: '', threadId: '', conclusion: '', members: [], attachments: [], refs: [],
    locked: '', assumptions: '', ruledOut: '', supersedes: '', ask: '', pick: {} }
  const draftFor = id => drafts.get(id) ?? initial
  function subscribeDraft(listener) {
    draftListeners.add(listener)
    return () => draftListeners.delete(listener)
  }
  function useDraft(id) {
    return React.useSyncExternalStore(subscribeDraft, () => draftFor(id))
  }
  function editDraft(id, changes) {
    if (!id) return
    if (!changes) drafts.delete(id)
    else drafts.set(id, { ...draftFor(id), ...changes })
    for (const listener of draftListeners) listener()
  }
  function enqueue(id, key, path, metadata) {
    if (!id || !path) return
    const draft = draftFor(id)
    if (draft[key].some(item => item.path === path)) return
    if (draft[key].length >= (key === 'attachments' ? 10 : 50)) throw new Error('invalid_input')
    const item = { path, ...metadata }
    if (key === 'attachments' && draft.nextReplacement) item.replacesFileId = draft.nextReplacement.fileId
    editDraft(id, { [key]: [...draft[key], item], ...(key === 'attachments' ? { nextReplacement: undefined } : {}) })
  }
  function discard(sessionId, stageId) {
    if (stageId) void call('discardBrowserFile', { sessionId, stageId }, AbortSignal.timeout(5000)).catch(noop)
  }
  async function importFiles(sessionId, files, signal) {
    if (files.length + draftFor(sessionId).attachments.length > 10) throw new Error('too_many_attachments')
    for (const file of files) {
      if (file.size > 104857600) throw new Error('attachment_too_large')
      const { stageId, path, chunkSize } = await call('stageBrowserFileStart', {
        sessionId, filename: file.name, sizeBytes: file.size,
      }, signal)
      try {
        if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 524288) throw new Error('invalid_input')
        for (let offset = 0; offset < file.size; offset += chunkSize) {
          const bytes = new Uint8Array(await file.slice(offset, offset + chunkSize).arrayBuffer())
          let dataBase64
          if (bytes.toBase64) dataBase64 = bytes.toBase64()
          else {
            let binary = ''
            for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
            dataBase64 = btoa(binary)
          }
          const chunk = await call('stageBrowserFileChunk', { sessionId, stageId, offset, dataBase64 }, signal)
          if (chunk.done !== (offset + bytes.length === file.size)) throw new Error('attachment_checksum_mismatch')
        }
        signal.throwIfAborted()
        enqueue(sessionId, 'attachments', path, { stageId, source: 'browser' })
      } catch (error) {
        discard(sessionId, stageId)
        throw error
      }
    }
  }
  function clearDrafts() {
    for (const [id, draft] of drafts) for (const file of draft.attachments) discard(id, file.stageId)
    drafts.clear()
    saved.clear()
    navigation.clear()
    for (const listener of draftListeners) listener()
  }
  const emit = () => { version += 1; for (const listener of listeners) listener() }
  const subscribe = listener => {
    if (lifetime.signal.aborted) return noop
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const useVersion = () => React.useSyncExternalStore(subscribe, () => version)
  const subscribeTo = store => listener => {
    if (lifetime.signal.aborted) return noop
    let listening = true
    const unsubscribe = store.subscribe(() => { if (listening && !lifetime.signal.aborted) listener() })
    return () => { listening = false; unsubscribe() }
  }
  const subscribeActive = subscribeTo(mounted)
  const subscribeSessions = subscribeTo(sessions)
  const activeSession = () => lifetime.signal.aborted ? undefined : mounted.getSnapshot()
  const useActive = () => React.useSyncExternalStore(subscribeActive, activeSession)
  const useSessions = () => React.useSyncExternalStore(subscribeSessions,
    () => lifetime.signal.aborted ? undefined : sessions.getSnapshot())
  async function call(method, request, signal) {
    const requestSignal = AbortSignal.any([lifetime.signal, signal, AbortSignal.timeout(180_000)])
    requestSignal.throwIfAborted()
    const reply = await ctx.connection.rpc.call('/api', 'agentRelay/' + method, { args: { request } }, requestSignal)
    requestSignal.throwIfAborted()
    if (!reply?.ok) throw new Error(reply?.error?.code ?? 'transport_unavailable')
    if (reply.value.outcome === 'conflict') return reply.value
    if (reply.value.outcome !== 'ok') throw new Error(reply.value.code)
    if (method === 'saveCredential' || method === 'saveConfig') clearDrafts()
    return reply.value
  }
  async function updatePlugin(version, spec, fallbackSpec) {
    // DSH unloads this client during HMR. Keep the update RPC alive through removal and installation.
    const run = target => ctx.connection.rpc.call('/api', 'pluginManager/updateBundle', {
      args: { name: packageId, version, options: { spec: target, requestId: randomKey() } },
    })
    const first = await run(spec)
    if (!first?.ok) throw new Error(first?.error?.code ?? 'transport_unavailable')
    if (fallbackSpec && first.value?.step === 'check' && first.value?.result?.changed === false &&
      first.value?.result?.application === 'failed' && first.value?.result?.failedAt === 'spec-host') {
      const second = await run(fallbackSpec)
      if (second?.ok && (second.value?.step !== 'check' || second.value?.result?.application !== 'failed')) return second.value
    }
    return first.value
  }
  async function downloadFile(sessionId, threadId, fileId, onProgress, signal) {
    const { downloadId, filename, sizeBytes, chunkSize } = await call('prepareFileDownload', { sessionId, threadId, fileId }, signal)
    const parts = []
    let offset = 0
    try {
      while (offset < sizeBytes) {
        const length = Math.min(chunkSize, sizeBytes - offset)
        const chunk = await call('readFileDownloadChunk', { sessionId, downloadId, offset, length }, signal)
        const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(chunk.dataBase64) :
          Uint8Array.from(atob(chunk.dataBase64), char => char.charCodeAt(0))
        if (chunk.offset !== offset || !length || bytes.length !== length || chunk.byteLength !== length ||
          chunk.done !== (offset + length === sizeBytes)) throw new Error('attachment_checksum_mismatch')
        parts.push(bytes)
        offset += length
        onProgress?.(Math.floor(100 * offset / sizeBytes))
      }
      signal.throwIfAborted()
      const url = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }))
      const link = document.createElement('a')
      try {
        link.href = url
        link.download = filename
        document.body.append(link)
        link.click()
      } finally {
        link.remove()
        // Give the browser time to start consuming the Blob after the click.
        setTimeout(() => URL.revokeObjectURL(url), 30_000)
      }
    } catch (error) {
      if (offset < sizeBytes) void call('cancelFileDownload', { sessionId, downloadId }, AbortSignal.timeout(5000)).catch(noop)
      if (error.message === 'confirmation_expired') throw new Error('download_expired')
      throw error
    }
  }
  async function insertDraft(sessionId, actions, value, span, signal) {
    signal.throwIfAborted()
    if (activeSession() !== sessionId) throw new Error('composer_busy')
    await insertion(actions, value, span)
    // Editing a composer draft does not deliver context to the agent.
  }
  async function files(request, signal) {
    const items = []
    let { snapshotSeq, cursor } = request
    do {
      const result = await call('getThreadFiles', { ...request, snapshotSeq, cursor, limit: 200 }, signal)
      items.push(...result.items)
      snapshotSeq = result.snapshotSeq
      cursor = result.nextCursor
    } while (cursor)
    return items
  }
  async function poll(sessionId, state) {
    if (state.pending || document.hidden || activeSession() !== sessionId) return
    const abort = new AbortController()
    state.pending = abort
    try {
      let status = state.status
      if (!status || (status.configured && !status.user)) status = await call('status', { sessionId }, abort.signal)
      abort.signal.throwIfAborted()
      state.status = status
      if (status.incompatibleServer === true) {
        if (!abort.signal.aborted) state.value = status
        return
      }
      const summary = status.configured ? await call('pollSync', { sessionId }, abort.signal) : undefined
      if (!abort.signal.aborted) state.value = { ...state.status, ...summary }
    } catch (error) {
      if (!abort.signal.aborted && ['authorization_required', 'credential_missing'].includes(error.message)) clearDrafts()
      if (!abort.signal.aborted) state.value = { ...state.status, error: message(error) }
    } finally {
      if (state.pending !== abort) return
      state.pending = null
      for (const listener of state.listeners) listener()
      clearTimeout(state.timer)
      if (!lifetime.signal.aborted && state.listeners.size && !document.hidden && !state.status?.incompatibleServer) state.timer = setTimeout(() => poll(sessionId, state),
        1000 * (state.status?.pollIntervalSeconds ?? 15))
    }
  }
  function usePoll(sessionId) {
    const get = () => polls.get(sessionId)?.value ?? emptySnapshot
    return React.useSyncExternalStore(React.useCallback(listener => {
      if (!sessionId || lifetime.signal.aborted) return noop
      const state = polls.get(sessionId) ?? { listeners: new Set() }
      polls.set(sessionId, state)
      state.listeners.add(listener)
      void poll(sessionId, state)
      return () => {
        state.listeners.delete(listener)
        if (state.listeners.size || polls.get(sessionId) !== state) return
        clearTimeout(state.timer)
        state.pending?.abort()
        state.pending = null
        polls.delete(sessionId)
      }
    }, [sessionId]), get)
  }
  function refreshPolls({ reset = false, restart = reset } = {}) {
    if (lifetime.signal.aborted) return
    for (const [sessionId, state] of polls) {
      clearTimeout(state.timer)
      if (restart) {
        state.pending?.abort()
        state.pending = null
      }
      if (reset) {
        state.status = undefined
        state.value = emptySnapshot
      }
      void poll(sessionId, state)
    }
  }
  function refresh(reset = false) {
    refreshPolls({ reset })
    emit()
  }
  const focus = () => refresh()
  const visibility = () => {
    if (document.hidden) for (const state of polls.values()) clearTimeout(state.timer)
    else refresh()
  }
  ctx.on('connection/reset', () => { clearDrafts(); refresh(true) })
  ctx.effect(() => {
    const unsubscribe = subscribeActive(() => refresh())
    window.addEventListener('focus', focus)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      lifetime.abort()
      unsubscribe()
      window.removeEventListener('focus', focus)
      document.removeEventListener('visibilitychange', visibility)
      for (const state of polls.values()) {
        state.pending?.abort()
        state.pending = null
        clearTimeout(state.timer)
      }
      polls.clear()
      listeners.clear()
      navigation.clear()
      draftListeners.clear()
      progressListeners.clear()
      clearDrafts()
    }
  })
  return { call, updatePlugin, files, downloadFile, importFiles, discard, insertDraft, enqueue, draftFor, useDraft, editDraft, saved,
    showSaved(id, files) { saved.set(id, files) },
    reveal(path) { ctx.sidebarRight.openTab('files', { params: { path } }) },
    refresh, refreshPolls, useActive, useSessions, usePoll, useVersion, navigation, useDismissedProgress, dismissProgress,
    open(sessionId = activeSession(), threadId) {
      if (!sessionId || sessionId !== activeSession()) return
      if (threadId) navigation.set(sessionId, { threadId })
      ctx.sidebarRight.openTab(panelKind)
      emit()
    },
  }
}

function randomKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

async function insertion(actions, result, span) {
  if (await actions?.insertQuote?.(result.envelopeText, result.quoteSummary)) return
  if (actions?.insertText && span) {
    if (await actions.insertText(result.envelopeText, span)) return
  }
  throw new Error('composer_busy')
}
