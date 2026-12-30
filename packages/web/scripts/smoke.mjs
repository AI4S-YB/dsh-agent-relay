import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const modules = join(root, 'packages/web/node_modules')
let temp
let child
let exited
let origin
let html

before(async () => {
  await mkdir(modules, { recursive: true })
  temp = await mkdtemp(join(modules, '.relay-web-smoke-'))
  child = spawn(process.execPath, ['packages/server/dist/main.js'], {
    cwd: root,
    env: {
      HOST: '127.0.0.1', PORT: '0', WEB_DIST_DIR: 'packages/web/dist',
      SQLITE_PATH: join(temp, 'relay.sqlite'), STORAGE_ROOT: join(temp, 'files'),
      AUTH_MODE: 'local', LOCAL_ALLOW_SELF_REGISTER: 'false', LOCAL_TEAM_PASSCODE: 'smoke-passcode',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
  exited = new Promise(resolve => child.once('close', resolve))
  const lines = createInterface({ input: child.stdout })
  let timer
  try {
    origin = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Server startup timed out: ${stderr}`)), 8000)
      child.once('error', reject)
      void exited.then(code => reject(new Error(`Server exited with ${code}: ${stderr}`)))
      lines.on('line', line => {
        const port = /Agent Relay listening on 127\.0\.0\.1 port (\d+)/.exec(line)?.[1]
        if (port) resolve(`http://127.0.0.1:${port}`)
      })
    })
  } finally {
    clearTimeout(timer)
    lines.close()
    child.stdout.resume()
  }
})

after(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill()
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
    try { await exited } finally { clearTimeout(timer) }
  }
  if (temp) await rm(temp, { recursive: true, force: true })
})

function request(path, options = {}) {
  return fetch(origin + path, { ...options, signal: AbortSignal.timeout(5000) })
}

const htmlHeaders = { Accept: 'text/html' }

test('serves the built message center at /', async () => {
  const response = await request('/', { headers: htmlHeaders })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/html/)
  html = await response.text()
  assert.match(html, /<title>Agent Relay · 消息中心<\/title>/)
  assert.match(html, /<script[^>]*src="\/assets\/[^"\s]+\.js"/)
})

test('serves the referenced JavaScript and CSS with the correct media types', async () => {
  const files = Array.from(html.matchAll(/(?:src|href)="(\/assets\/[^"\s]+\.(js|css))"/g))
  assert.deepEqual(new Set(files.map(match => match[2])), new Set(['js', 'css']))
  for (const [, path, extension] of files) {
    const response = await request(path)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), extension === 'js' ? /javascript/ : /text\/css/)
    assert.ok((await response.arrayBuffer()).byteLength > 0)
  }
})

test('direct thread URL falls back to the built SPA', async () => {
  const response = await request('/threads/thr_demo', { headers: htmlHeaders })
  assert.equal(response.status, 200)
  assert.equal(await response.text(), html)
})

function post(body, key = randomUUID()) {
  return { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key } }
}

async function expectJson(response, status) {
  assert.equal(response.status, status, `${response.status} ${response.url}`)
  return response.json()
}

async function startSmokeServer(environment) {
  const serverTemp = await mkdtemp(join(modules, '.relay-smoke-server-'))
  const server = spawn(process.execPath, ['packages/server/dist/main.js'], {
    cwd: root,
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', WEB_DIST_DIR: 'packages/web/dist',
      SQLITE_PATH: join(serverTemp, 'relay.sqlite'), STORAGE_ROOT: join(serverTemp, 'files'), ...environment },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  server.stderr.setEncoding('utf8').on('data', data => { stderr += data })
  const exited = once(server, 'close')
  const lines = createInterface({ input: server.stdout })
  const serverOrigin = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server startup timed out: ${stderr}`)), 8000)
    server.once('error', reject)
    void exited.then(code => reject(new Error(`Server exited with ${code}: ${stderr}`)))
    lines.on('line', line => {
      const port = /Agent Relay listening on 127\.0\.0\.1 port (\d+)/.exec(line)?.[1]
      if (port) { clearTimeout(timer); resolve(`http://127.0.0.1:${port}`) }
    })
  }).finally(() => { lines.close(); server.stdout.resume() })
  return { server, serverTemp, origin: serverOrigin, exited }
}

async function login(username) {
  const response = await request('/auth/local/login', post({ username, passcode: 'smoke-passcode' }))
  const cookie = response.headers.get('set-cookie')?.split(';')[0]
  const { user } = await expectJson(response, 200)
  assert.equal(user.username, username)
  assert.match(cookie ?? '', /^agent_relay_session=/)
  return { user, cookie, call: (path, options = {}) => request(path, { ...options, headers: { ...options.headers, Cookie: cookie } }) }
}

// Runs inside the built SPA. A second writer advances the same series before submit.
async function exerciseVault() {
  const get = selector => document.querySelector(selector)
  const all = selector => Array.from(document.querySelectorAll(selector))
  const wait = async (label, check) => {
    for (let i = 0; i < 200; i++) {
      if (check()) return
      await new Promise(resolve => setTimeout(resolve, 30))
    }
    throw new Error(label + ': ' + document.body.innerText.slice(-600))
  }
  const change = (selector, value) => {
    const input = get(selector)
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const click = text => {
    const button = all('button,summary').find(item => item.textContent.includes(text) && item.getClientRects().length)
    if (!button || button.disabled) throw new Error('Unavailable control ' + text)
    button.click()
  }
  async function add(name, replace = false) {
    if (replace) {
      click('上传新版')
      await wait('replacement target', () => get('.composer').innerText.includes('下一个附件将替换'))
    }
    const input = get('.composer input[type=file]')
    const data = new DataTransfer()
    data.items.add(new File([name], name))
    input.files = data.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await wait('auto handoff ' + name, () => get('.composer [aria-pressed=true]')?.textContent === '文件交接' &&
      get('[name=conclusion]').value.includes(name))
    if (replace && !get('.file-picks select').value) throw new Error('No replacement selected')
  }
  const path = '/api/v1' + location.pathname
  async function advance() {
    const predecessor = get('.file-picks select').value
    const upload = await fetch(path + '/files', { method: 'POST', body: 'concurrent',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': 'concurrent.txt', 'Idempotency-Key': crypto.randomUUID() } })
    const { file } = await upload.json()
    const published = await fetch(path + '/nodes', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ kind: 'handoff', packet: { schemaVersion: 1, conclusion: 'concurrent' },
        attachments: [{ fileId: file.id, replacesFileId: predecessor }] }) })
    if (!published.ok) throw new Error('Concurrent publication failed')
  }
  await wait('empty vault', () => get('.vault')?.innerText.includes('暂无已发布文件'))
  await add('report.txt')
  change('.file-picks input', 'review')
  await wait('auto summary', () => get('[name=conclusion]').value.includes('review'))
  click('外部路径引用')
  change('[name=ref-path-0]', '/work/external')
  change('[name=ref-host-0]', 'lab')
  click('发送交接')
  await wait('published v1', () => get('.vault').innerText.includes('v1') && get('.refs')?.innerText.includes('/work/external'))
  if (!get('.vault').innerText.includes('交接文件') || !get('.vault').innerText.includes('review')) throw new Error('Missing file labels')
  await add('renamed.txt', true)
  await add('extra.txt', true)
  if (all('.file-picks select')[1].value !== '') throw new Error('Replacement target assigned twice')
  get('[aria-label="移除 extra.txt"]').click()
  await wait('remove extra', () => all('.file-picks select').length === 1)
  click('轻回复（仅人看）')
  await wait('note warning', () => get('.composer').innerText.includes('仅人看 · 不入 Agent 上下文'))
  change('#note-box', 'for humans')
  click('发送回复')
  await wait('human v2', () => get('.vault').innerText.includes('Agent 当前仍使用较早交接版') && get('.vault').innerText.includes('v2'))
  click('历史（2 版）')
  await wait('version history', () => all('.file-history .vault-row').length === 2 && get('.file-history').innerText.includes('report.txt'))
  await add('rebased.txt', true)
  await advance()
  click('发送交接')
  await wait('conflict', () => get('.composer [role=alert]')?.innerText.includes('concurrent.txt v3 (#3)'))
  await wait('refresh after conflict', () => get('.series > .vault-row')?.innerText.includes('v3') &&
    get('.timeline [aria-label="节点 #3"]') && get('[name=conclusion]').value.includes('rebased.txt'))
  click('基于最新 v3 提交为 v4')
  await wait('rebase', () => get('.series > .vault-row')?.innerText.includes('v4'))
  await add('independent.txt', true)
  await advance()
  click('发送交接')
  await wait('second conflict', () => get('.composer [role=alert]')?.innerText.includes('v5'))
  click('改为独立新文件发送')
  await wait('independent', () => all('.series').length === 2 && get('.series > .vault-row').innerText.includes('independent.txt'))
  const versions = all('.series > .vault-row .tag:first-of-type').map(el => el.textContent)
  change('#note-box', 'review note')
  click('发送回复')
  await wait('new note', () => get('[name=note-pick]'))
  click('文件交接')
  await wait('handoff mode', () => !get('[name=conclusion]').closest('fieldset').disabled)
  click('自上次交接以来')
  const seq = get('[name=note-pick]').value
  get('[name=note-pick]').click()
  await wait('prefill', () => get('[name=note-edit-' + seq + ']')?.value === 'review note')
  change('[name=note-edit-' + seq + ']', 'edited')
  change('[name=conclusion]', 'reviewed')
  click('发送交接')
  await wait('published excerpt', () => get('.excerpt blockquote')?.textContent === 'edited')
  const published = (await (await fetch(path)).json()).nodes.at(-1)
  const excerpt = published.packet.excerpts[0]
  if (excerpt.speaker !== 'external' || !excerpt.redacted || excerpt.label !== '同事轻回复 #' + seq + ' (' + published.author.displayName + ')') throw Error('Bad attribution')
  return versions
}

test('built browser vault, automatic handoff, refs, note history and both conflict recoveries', { timeout: 60000 }, async t => {
  const owner = await login('leader_a')
  const { thread } = await expectJson(await owner.call('/api/v1/threads', post({ title: '文件协作' })), 201)
  const chrome = process.env.RELAY_SMOKE_CHROME ?? (process.platform === 'darwin' ?
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'chromium')
  const browser = spawn(chrome, ['--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run',
    '--no-default-browser-check', '--remote-debugging-port=0', '--user-data-dir=' + join(temp, 'chrome'), 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe'] })
  const closed = once(browser, 'close')
  t.after(async () => {
    browser.kill()
    await closed
  })
  const socket = await new Promise((resolve, reject) => {
    browser.once('error', reject)
    browser.once('exit', () => reject(new Error('Chrome exited before startup')))
    browser.stderr.setEncoding('utf8').on('data', chunk => {
      const url = chunk.match(/DevTools listening on (ws:\/\/\S+)/)?.[1]
      if (url) resolve(new URL(url))
    })
  })
  const page = await fetch('http://' + socket.host + '/json/new?about:blank', { method: 'PUT' }).then(res => res.json())
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await once(ws, 'open')
  let id = 0
  function send(method, params) {
    return new Promise((resolve, reject) => {
      const requestId = ++id
      function receive(event) {
        const data = JSON.parse(event.data)
        if (data.id !== requestId) return
        ws.removeEventListener('message', receive)
        if (data.error) reject(new Error(data.error.message))
        else resolve(data.result)
      }
      ws.addEventListener('message', receive)
      ws.send(JSON.stringify({ id: requestId, method, params }))
    })
  }
  try {
    const [name, value] = owner.cookie.split('=')
    assert.ok((await send('Network.setCookie', { name, value, url: origin })).success)
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await send('Page.enable')
    const loaded = new Promise(resolve => ws.addEventListener('message', event => {
      if (JSON.parse(event.data).method === 'Page.loadEventFired') resolve()
    }))
    await send('Page.navigate', { url: origin + '/threads/' + thread.id })
    await loaded
    const result = await send('Runtime.evaluate', { expression: '(' + exerciseVault + ')()', awaitPromise: true, returnByValue: true })
    assert.equal(result.exceptionDetails?.exception?.description, undefined)
    assert.deepEqual(result.result.value, ['v1', 'v5'])
    const detail = await expectJson(await owner.call('/api/v1/threads/' + thread.id), 200)
    assert.deepEqual(detail.nodes.map(node => node.kind), ['handoff', 'note', 'handoff', 'handoff', 'handoff', 'handoff', 'note', 'handoff'])
    assert.equal(detail.nodes[0].packet.refs[0].host, 'lab')
    assert.equal(detail.thread.liveState.latestFiles.length, 2)
  } finally {
    ws.close()
  }
})

test('cookie login, token, attachment-backed handoff, note, unread, download, revoke and logout', async () => {
  assert.deepEqual(await expectJson(await request('/auth/mode'), 200), {
    authMode: 'local', allowSelfRegister: false, passcodeRequired: true, devHeaderEnabled: false,
  })
  assert.equal((await request('/api/v1/me')).status, 401)
  assert.equal((await request('/auth/local/login', post({ username: 'leader_a', passcode: 'wrong' }))).status, 401)
  const owner = await login('leader_a')
  const teammate = await login('member_b')
  const call = owner.call
  assert.equal((await expectJson(await call('/api/v1/me'), 200)).user.id, owner.user.id)
  const { users } = await expectJson(await call('/api/v1/users'), 200)
  const third = users.find(user => user.username === 'member_c')
  assert.ok(third)

  const tokenPath = '/api/v1/me/tokens'
  const tokenKey = randomUUID()
  const { token, plaintext } = await expectJson(await call(tokenPath, post({ name: 'DSH Smoke' }, tokenKey)), 201)
  assert.ok(plaintext)
  assert.deepEqual(await expectJson(await call(tokenPath, post({ name: 'DSH Smoke' }, tokenKey)), 201), { token })
  assert.equal((await expectJson(await call(tokenPath), 200)).tokens[0].id, token.id)

  const { thread } = await expectJson(await call('/api/v1/threads', post({ title: '试用议题', memberIds: [teammate.user.id] })), 201)
  const path = `/api/v1/threads/${thread.id}`
  await expectJson(await call(`${path}/members`, post({ memberIds: [third.id] })), 200)
  const filename = '核验材料.txt'
  const bytes = Buffer.from('relay file smoke\n')
  const upload = {
    method: 'POST', body: bytes,
    headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(filename), 'Idempotency-Key': randomUUID() },
  }
  const { file } = await expectJson(await call(`${path}/files`, upload), 201)
  assert.equal(file.filename, filename)
  assert.equal((await expectJson(await call(`${path}/files`, upload), 201)).file.id, file.id)

  const node = post({
    kind: 'handoff', fileIds: [file.id],
    packet: {
      schemaVersion: 1, conclusion: '准备交接', ask: [{ toUserIds: [teammate.user.id], text: '请核验附件' }],
      locked: ['仅使用已发布材料'], openAssumptions: ['待确认版本'], ruledOut: [{ option: '旧版', rejectedBecause: '缺少出处' }],
      excerpts: [{ speaker: 'agent', label: '外部推导', content: '  保留原话格式\n', sourceTurnSeq: 0, redacted: true }],
    },
  })
  assert.equal((await expectJson(await call(`${path}/nodes`, node), 201)).node.seq, 1)
  assert.equal((await expectJson(await call(`${path}/nodes`, node), 201)).node.seq, 1)
  assert.equal((await expectJson(await call(`${path}/nodes`, post({ kind: 'note', bodyText: '请查收。', mentions: [teammate.user.id] })), 201)).node.seq, 2)
  const { thread: detail, nodes } = await expectJson(await call(path), 200)
  assert.equal(detail.liveState.latestHandoffSeq, 1)
  assert.equal(detail.liveState.latestFiles[0].fileId, file.id)
  assert.deepEqual(nodes.map(node => node.kind), ['handoff', 'note'])
  assert.equal(nodes[0].packet.excerpts[0].content, '  保留原话格式\n')

  const summary = await expectJson(await teammate.call(`/api/v1/sync/summary?threadIds=${thread.id}`), 200)
  assert.equal(summary.totalUnreadNodes, 2)
  assert.equal(summary.threads[0].hasUnreadMention, true)
  await expectJson(await teammate.call(`${path}/read`, post({ lastReadSeq: 2 })), 200)
  const { threads } = await expectJson(await teammate.call('/api/v1/threads'), 200)
  assert.equal(threads[0].unreadCount, 0)
  assert.equal(threads[0].hasUnreadMention, false)

  const download = await teammate.call(`/api/v1/files/${file.id}/download`)
  assert.equal(download.status, 200)
  assert.match(download.headers.get('content-disposition'), /attachment/)
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes)
  const { thread: resolved } = await expectJson(await call(path, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'resolved' }),
  }), 200)
  assert.equal(resolved.status, 'resolved')
  await expectJson(await call(`${tokenPath}/${token.id}`, { method: 'DELETE' }), 200)
  assert.equal((await request('/api/v1/me', { headers: { Authorization: `Bearer ${plaintext}` } })).status, 401)
  await expectJson(await call('/auth/logout', { method: 'POST' }), 200)
  assert.equal((await call('/api/v1/me')).status, 401)
})

test('phase 1B open mode auto-join, audience guard, task tree and audit UI', { timeout: 120000 }, async t => {
  const password = await startSmokeServer({
    AUTH_MODE: 'password', LOGIN_RATE_LIMIT_WINDOW_MS: '0',
    BOOTSTRAP_ADMIN_USERNAME: 'admin', BOOTSTRAP_ADMIN_DISPLAY_NAME: '管理员',
    BOOTSTRAP_ADMIN_EMAIL: 'admin@example.com', BOOTSTRAP_ADMIN_PASSWORD: 'password123',
  })
  t.after(async () => {
    if (password.server.exitCode === null && password.server.signalCode === null) {
      password.server.kill()
      const timer = setTimeout(() => password.server.kill('SIGKILL'), 3000)
      try { await password.exited } finally { clearTimeout(timer) }
    }
    await rm(password.serverTemp, { recursive: true, force: true })
  })
  const chrome = process.env.RELAY_SMOKE_CHROME ?? (process.platform === 'darwin' ?
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'chromium')
  const adminLogin = await fetch(password.origin + '/auth/password/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identifier: 'admin', password: 'password123' }) })
  assert.equal(adminLogin.status, 200)
  const adminCookie = adminLogin.headers.get('set-cookie')?.split(';')[0]
  assert.match(adminCookie ?? '', /^agent_relay_session=/)
  const adminApi = (path, options = {}) => fetch(password.origin + path, { ...options, headers: { ...options.headers, Cookie: adminCookie } })
  const browser = spawn(chrome, ['--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run',
    '--no-default-browser-check', '--remote-debugging-port=0', '--user-data-dir=' + join(password.serverTemp, 'chrome'), 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe'] })
  const closed = once(browser, 'close')
  t.after(async () => { browser.kill(); await closed })
  const socket = await new Promise((resolve, reject) => {
    browser.once('error', reject)
    browser.once('exit', () => reject(new Error('Chrome exited before startup')))
    browser.stderr.setEncoding('utf8').on('data', chunk => {
      const url = chunk.match(/DevTools listening on (ws:\/\/\S+)/)?.[1]
      if (url) resolve(new URL(url))
    })
  })
  const page = await fetch('http://' + socket.host + '/json/new?about:blank', { method: 'PUT' }).then(response => response.json())
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await once(ws, 'open')
  let id = 0
  const browserErrors = []
  ws.addEventListener('message', event => {
    const data = JSON.parse(event.data)
    if (data.method === 'Runtime.exceptionThrown') browserErrors.push(data.params.exceptionDetails?.text ?? 'page exception')
  })
  function send(method, params) {
    return new Promise((resolve, reject) => {
      const requestId = ++id
      function receive(event) {
        const data = JSON.parse(event.data)
        if (data.id !== requestId) return
        ws.removeEventListener('message', receive)
        if (data.error) reject(new Error(data.error.message))
        else resolve(data.result)
      }
      ws.addEventListener('message', receive)
      ws.send(JSON.stringify({ id: requestId, method, params }))
    })
  }
  await send('Runtime.enable')
  await send('Log.enable')
  await send('Page.enable')
  const loaded = new Promise(resolve => ws.addEventListener('message', event => {
    if (JSON.parse(event.data).method === 'Page.loadEventFired') resolve()
  }))
  await send('Page.navigate', { url: password.origin + '/' })
  await loaded
  const exercise = async function () {
    const wait = async (label, check) => {
      for (let i = 0; i < 250; i++) {
        if (check()) return
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      throw new Error(label + ': ' + document.body.innerText.slice(-800))
    }
    const visible = element => element && element.getClientRects().length > 0
    const click = text => {
      const button = Array.from(document.querySelectorAll('button,summary')).find(item => visible(item) && item.textContent.trim() === text)
      if (!button || button.disabled) throw new Error('Unavailable control ' + text)
      button.click()
    }
    const set = (selector, value) => {
      const input = document.querySelector(selector)
      if (!input) throw new Error('Missing field ' + selector)
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set
      setter.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
    }
    const choose = (selector, value) => {
      const input = document.querySelector(selector)
      if (!input) throw new Error('Missing select ' + selector)
      input.value = value
      input.dispatchEvent(new Event('change', { bubbles: true }))
    }
    const dialog = () => document.querySelector('dialog[open]')
    const setDialogField = (name, value) => {
      const input = dialog()?.querySelector(`[name=${name}]`) ?? (name === 'displayName' ? Array.from(dialog()?.querySelectorAll('label') ?? []).find(label => label.innerText.startsWith('显示名称'))?.querySelector('input') : null)
      if (!input) throw new Error('Missing dialog field ' + name)
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set
      setter.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
    }
    await wait('password login', () => document.querySelector('[name=identifier]') && document.body.innerText.includes('用户名或邮箱') && document.body.innerText.includes('密码'))
    set('[name=identifier]', 'admin')
    set('[name=password]', 'password123')
    click('登录')
    await wait('workspace', () => document.body.innerText.includes('人员管理'))
    click('人员管理')
    await wait('admin dialog', () => dialog()?.innerText.includes('电话'))
    click('新建用户')
    await wait('create user form', () => dialog()?.innerText.includes('新建用户'))
    setDialogField('username', 'member_1')
    setDialogField('displayName', 'Member One')
    setDialogField('email', 'member1@example.com')
    setDialogField('phone', '+8613800000001')
    setDialogField('password', 'memberpass123')
    click('创建')
    await wait('created member', () => dialog()?.innerText.includes('member_1') && dialog()?.innerText.includes('+8613800000001'))
    const memberRow = () => Array.from(dialog()?.querySelectorAll('tr') ?? []).find(row => row.innerText.includes('member_1'))
    memberRow()?.querySelector('button')?.click()
    await wait('edit member', () => dialog()?.innerText.includes('编辑用户'))
    setDialogField('displayName', 'Member One Edited')
    click('保存')
    await wait('edited member', () => dialog()?.innerText.includes('Member One Edited'))
    document.querySelector('dialog[open] button[aria-label="关闭"]').click()
    click('人员管理')
    await wait('admin dialog reopened', () => dialog()?.innerText.includes('人员管理'))
    click('新建用户')
    await wait('second user form', () => dialog()?.innerText.includes('新建用户'))
    setDialogField('username', 'member_2')
    setDialogField('displayName', 'Member Two')
    setDialogField('email', 'member2@example.com')
    setDialogField('password', 'memberpass123')
    click('创建')
    await wait('created second member', () => dialog()?.innerText.includes('member_2'))
    document.querySelector('dialog[open] button[aria-label="关闭"]').click()
    click('新建任务')
    await wait('root task form', () => dialog()?.innerText.includes('新建任务'))
    setDialogField('title', '总任务')
    click('创建任务')
    await wait('root task', () => Array.from(document.querySelectorAll('.task-choice')).some(item => item.innerText.includes('总任务')))
    Array.from(document.querySelectorAll('.task-choice')).find(item => item.innerText.includes('总任务')).click()
    await wait('root task selected', () => Array.from(document.querySelectorAll('button')).some(item => item.textContent.trim() === '管理任务' && visible(item)))
    click('管理任务')
    await wait('root task dialog', () => dialog()?.innerText.includes('任务成员'))
    click('新建子任务')
    await wait('child task form', () => dialog()?.innerText.includes('新建子任务'))
    setDialogField('title', '子任务B')
    click('创建任务')
    await wait('child task', () => Array.from(document.querySelectorAll('.task-choice')).some(item => item.innerText.includes('子任务B')))
    const rootChoice = Array.from(document.querySelectorAll('.task-choice')).find(item => item.innerText.includes('总任务'))
    const rootChevron = rootChoice?.closest('.task-tree-node')?.querySelector('.task-chevron')
    if (!rootChevron || rootChevron.getAttribute('aria-expanded') !== 'true') throw new Error('Root task is not expanded')
    rootChevron.click()
    await wait('task tree collapsed', () => rootChevron.getAttribute('aria-expanded') === 'false')
    if (Array.from(document.querySelectorAll('.task-choice')).some(item => visible(item) && item.innerText.includes('子任务B'))) throw new Error('Task tree did not collapse')
    rootChevron.click()
    await wait('task tree expanded', () => rootChevron.getAttribute('aria-expanded') === 'true' && Array.from(document.querySelectorAll('.task-choice')).some(item => visible(item) && item.innerText.includes('子任务B')))
    Array.from(document.querySelectorAll('.task-choice')).find(item => item.innerText.includes('子任务B')).click()
    await wait('child task selected', () => Array.from(document.querySelectorAll('button')).some(item => item.textContent.trim() === '管理任务' && visible(item)))
    click('管理任务')
    await wait('child task dialog', () => dialog()?.innerText.includes('任务成员'))
    const memberId = (await (await fetch('/api/v2/users')).json()).users.find(user => user.username === 'member_1').id
    choose('[name=userId]', memberId)
    click('添加或更新成员')
    await wait('member task grant', () => dialog()?.innerText.includes('Member One Edited'))
    document.querySelector('dialog[open] button[aria-label="关闭"]').click()
    click('新建议题')
    await wait('new thread form', () => dialog()?.innerText.includes('新建议题'))
    setDialogField('title', '子任务B议题')
    await wait('inherited audience', () => dialog()?.innerText.includes('任务继承可见：Member One Edited'))
    click('创建议题')
    await wait('created thread', () => document.body.innerText.includes('子任务B议题'))
    const threadPath = location.pathname
    await wait('private mode thread', () => document.body.innerText.includes('仅成员可发言'))
    window.confirm = () => true
    click('切换为任务成员可参与')
    await wait('open mode thread', () => document.querySelector('.mode-badge.open')?.textContent.includes('任务成员可参与'))
    click('变更审计')
    await wait('mode audit', () => document.body.innerText.includes('切换讨论模式'))
    click('退出')
    await wait('member login screen', () => document.querySelector('[name=identifier]'))
    set('[name=identifier]', 'member_1')
    set('[name=password]', 'memberpass123')
    click('登录')
    await wait('member workspace', () => document.body.innerText.includes('账号与安全') && !document.body.innerText.includes('人员管理'))
    const [directory, me] = await Promise.all([fetch('/api/v2/users').then(response => response.json()), fetch('/api/v2/me').then(response => response.json())])
    if (directory.users.some(user => 'phone' in user) || 'phone' in me.user || document.body.innerText.includes('+8613800000001')) throw new Error('Phone leaked to member')
    history.pushState(null, '', threadPath)
    window.dispatchEvent(new PopStateEvent('popstate'))
    await wait('open viewer thread', () => document.body.innerText.includes('任务成员可参与，你发送首条回复') && document.querySelector('.composer'))
    if (document.body.innerText.includes('你当前通过任务权限只读查看此议题')) throw new Error('Open viewer has read-only callout')
    set('#note-box', '成员首条开放回复')
    click('发送回复')
    await wait('auto joined reply', () => document.body.innerText.includes('成员首条开放回复') && !document.body.innerText.includes('任务成员可参与，你发送首条回复'))
    click('变更审计')
    await wait('auto join audit', () => document.body.innerText.includes('任务成员可参与自动加入'))
    const fileInput = document.querySelector('.composer input[type=file]')
    const fileData = new DataTransfer()
    fileData.items.add(new File(['audience snapshot'], 'audience.txt'))
    fileInput.files = fileData.files
    fileInput.dispatchEvent(new Event('change', { bubbles: true }))
    await wait('audience attachment', () => document.querySelector('.composer')?.innerText.includes('文件交接'))
    const threadId = threadPath.split('/').pop()
    window.__audienceReady = { threadId, taskId: (await (await fetch('/api/v2/threads/' + threadId)).json()).thread.tasks[0].taskId }
    await wait('admin adds audience member', () => window.__audienceAdded === true)
    click('发送交接')
    await wait('audience conflict', () => document.body.innerText.includes('议题任务可见成员已变更') && document.body.innerText.includes('Member Two'))
    click('发送交接')
    await wait('audience retry succeeds', () => document.body.innerText.includes('audience.txt'))
    window.__privateReady = threadId
    await wait('admin switches private', () => window.__privateSwitched === true)
    history.pushState(null, '', '/')
    window.dispatchEvent(new PopStateEvent('popstate'))
    await wait('clear thread selection', () => !document.querySelector('.composer'))
    history.pushState(null, '', threadPath)
    window.dispatchEvent(new PopStateEvent('popstate'))
    await wait('private member reload', () => document.body.innerText.includes('仅成员可发言') && document.querySelector('.composer'))
    set('#note-box', '私密模式成员回复')
    click('发送回复')
    await wait('private reply', () => document.body.innerText.includes('私密模式成员回复'))
    window.__removeReady = threadId
    await wait('admin removes member', () => window.__memberRemoved === true)
    history.pushState(null, '', '/')
    window.dispatchEvent(new PopStateEvent('popstate'))
    await wait('clear removed selection', () => !document.querySelector('.composer'))
    history.pushState(null, '', threadPath)
    window.dispatchEvent(new PopStateEvent('popstate'))
    await wait('removed member read only', () => document.body.innerText.includes('你当前通过任务权限只读查看此议题'))
    if (document.querySelector('.composer')) throw new Error('Removed member still has composer')
    click('退出')
    await wait('admin relogin screen', () => document.querySelector('[name=identifier]'))
    set('[name=identifier]', 'admin')
    set('[name=password]', 'password123')
    click('登录')
    await wait('admin workspace after audit', () => document.body.innerText.includes('人员管理'))
    await wait('admin tasks after audit', () => Array.from(document.querySelectorAll('.task-choice')).some(item => visible(item) && item.innerText.includes('子任务B')))
    Array.from(document.querySelectorAll('.task-choice')).find(item => visible(item) && item.innerText.includes('子任务B')).click()
    await wait('manage child task', () => Array.from(document.querySelectorAll('button')).some(item => visible(item) && item.textContent.trim() === '管理任务'))
    click('管理任务')
    await wait('task audit dialog', () => dialog()?.innerText.includes('任务审计记录'))
    click('任务审计记录')
    await wait('task audit loaded', () => dialog()?.innerText.includes('创建任务'))
    document.querySelector('dialog[open] button[aria-label="关闭"]').click()
    click('人员管理')
    await wait('admin dialog audit', () => dialog()?.innerText.includes('账号审计记录'))
    click('账号审计记录')
    await wait('account audit loaded', () => dialog()?.innerText.includes('创建账号'))
  }
  try {
    const running = send('Runtime.evaluate', { expression: '(' + exercise + ')()', awaitPromise: true, returnByValue: true })
    let audience
    for (let attempt = 0; attempt < 250; attempt++) {
      const marker = await send('Runtime.evaluate', { expression: 'window.__audienceReady ?? null', returnByValue: true })
      audience = marker.result.value
      if (audience) break
      await new Promise(resolve => setTimeout(resolve, 30))
    }
    if (!audience?.threadId || !audience?.taskId) {
      const state = await send('Runtime.evaluate', { expression: 'typeof window.__audienceReady + " | " + document.body.innerText.slice(-500)', returnByValue: true })
      const finished = await running
      throw new Error('Audience marker missing: ' + state.result.value + ' | ' + (finished.exceptionDetails?.exception?.description ?? 'no browser exception'))
    }
    const [directory, tasks] = await Promise.all([
      adminApi('/api/v2/users').then(response => response.json()),
      adminApi('/api/v2/tasks').then(response => response.json()),
    ])
    const member2 = directory.users.find(user => user.username === 'member_2')
    const child = tasks.tasks.find(task => task.id === audience.taskId)
    assert.ok(member2 && child)
    const addMember = await adminApi(`/api/v2/tasks/${encodeURIComponent(child.id)}/members`, post({ userId: member2.id, role: 'member' }))
    assert.equal(addMember.status, 200)
    await send('Runtime.evaluate', { expression: 'window.__audienceAdded = true' })
    for (let attempt = 0; attempt < 250; attempt++) {
      const marker = await send('Runtime.evaluate', { expression: 'window.__privateReady ?? null', returnByValue: true })
      if (marker.result.value) {
        const switched = await adminApi(`/api/v2/threads/${encodeURIComponent(marker.result.value)}`, { method: 'PATCH', body: JSON.stringify({ discussionMode: 'private' }), headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() } })
        assert.equal(switched.status, 200)
        await send('Runtime.evaluate', { expression: 'window.__privateSwitched = true' })
        break
      }
      await new Promise(resolve => setTimeout(resolve, 30))
    }
    for (let attempt = 0; attempt < 250; attempt++) {
      const marker = await send('Runtime.evaluate', { expression: 'window.__removeReady ?? null', returnByValue: true })
      if (marker.result.value) {
        const member1 = directory.users.find(user => user.username === 'member_1')
        const removed = await adminApi(`/api/v2/threads/${encodeURIComponent(marker.result.value)}/members/${encodeURIComponent(member1.id)}`, { method: 'DELETE', headers: { 'Idempotency-Key': randomUUID() } })
        assert.equal(removed.status, 200)
        await send('Runtime.evaluate', { expression: 'window.__memberRemoved = true' })
        break
      }
      await new Promise(resolve => setTimeout(resolve, 30))
    }
    const result = await running
    assert.equal(result.exceptionDetails?.exception?.description, undefined)
    assert.deepEqual(browserErrors, [])
  } finally {
    ws.close()
  }
})
