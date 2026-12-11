import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const modules = join(root, 'node_modules')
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

async function login(username) {
  const response = await request('/auth/local/login', post({ username, passcode: 'smoke-passcode' }))
  const cookie = response.headers.get('set-cookie')?.split(';')[0]
  const { user } = await expectJson(response, 200)
  assert.equal(user.username, username)
  assert.match(cookie ?? '', /^agent_relay_session=/)
  return { user, call: (path, options = {}) => request(path, { ...options, headers: { ...options.headers, Cookie: cookie } }) }
}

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
