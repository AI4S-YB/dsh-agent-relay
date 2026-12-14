import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pack, skills, validate, withScratch } from './check.mjs'

const repository = new URL('../../../', import.meta.url)
const draftConclusion = 'Colleague update for draft sync'
const exitAbort = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => exitAbort.abort(new Error(signal)))
const timeout = () => AbortSignal.any([exitAbort.signal, AbortSignal.timeout(15_000)])
const safe = line => line.replace(/\bhttps?:\/\/\S*\?\S*/gu, '[launch URL]')
const spawnLogged = (command, args, options) => {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  const state = { child, logs: '' }
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { state.logs = (state.logs + data).slice(-80_000) })
  state.result = new Promise(resolve => {
    child.on('error', error => resolve({ error }))
    child.on('close', (code, signal) => resolve({ code, signal }))
  })
  return state
}

async function stop(state) {
  const { child, result } = state
  function terminate(signal) {
    if (child.pid) {
      try { process.kill(-child.pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
  }
  terminate('SIGTERM')
  if (await Promise.race([result.then(() => false), delay(2500, true, { ref: false })])) terminate('SIGKILL')
  await result
}

async function wait(state, pattern, ms = 35_000) {
  const deadline = Date.now() + ms
  for (;;) {
    exitAbort.signal.throwIfAborted()
    const match = state.logs.match(pattern)
    if (match) return match
    if (!state.child.pid || state.child.exitCode !== null || Date.now() >= deadline) {
      throw new Error('Startup failed: ' + state.logs.split('\n').slice(-12).map(safe).join('\n'))
    }
    await delay(100, undefined, { signal: exitAbort.signal })
  }
}

async function seed(origin, username) {
  const login = await fetch(origin + '/auth/local/login', { method: 'POST', signal: timeout(),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username }) })
  assert.ok(login.ok, 'Relay local login')
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const response = await fetch(origin + '/api/v1/me/tokens', { method: 'POST', signal: timeout(),
    headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ name: 'relay smoke' }) })
  assert.equal(response.status, 201)
  return { user: (await login.json()).user, token: (await response.json()).plaintext }
}

async function browserSmoke(chrome, launchUrl, thread, filesRoot, sessionId, appendHandoff) {
  const { 1: socketUrl } = await wait(chrome, /DevTools listening on (ws:\/\/[^\s]+)/)
  const debug = new URL(socketUrl)
  const page = await fetch('http://' + debug.host + '/json/new?about:blank', { method: 'PUT', signal: timeout() }).then(response => response.json())
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  const problems = []
  const exceptions = []
  const waiting = new Map()
  let count = 0
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++count
      waiting.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
  }
  ws.addEventListener('message', event => {
    const data = JSON.parse(event.data)
    if (data.id) {
      const entry = waiting.get(data.id)
      waiting.delete(data.id)
      if (data.error) entry?.reject(new Error(data.error.message))
      else entry?.resolve(data.result)
    }
    if (data.method === 'Runtime.exceptionThrown') {
      exceptions.push(data.params.exceptionDetails.exception?.description ?? data.params.exceptionDetails.text)
    }
    if (data.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(data.params.type)) {
      problems.push(data.params.args.map(arg => arg.value ?? arg.description).join(' '))
    }
  })
  async function until(stage, check) {
    const deadline = Date.now() + 15_000
    do {
      exitAbort.signal.throwIfAborted()
      assert.equal(exceptions.length, 0, 'Uncaught browser exceptions during ' + stage)
      const value = await check()
      if (value) return value
      await delay(100, undefined, { signal: exitAbort.signal })
    } while (Date.now() < deadline)
    throw new Error('DSH browser timed out: ' + stage)
  }
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true })
    assert.equal(!!result.exceptionDetails, false, 'Browser evaluation failed')
    return result.result.value
  }
  const panel = 'section.ar-panel[aria-label="消息中心"]'
  const banner = panel + ' > .ar-topbar + .ar-dock[aria-label="议题新增进展"]'
  const otherSessions = panel + ' .ar-more-sessions'
  const syncBar = panel + ' .ar-sync-bar'
  const select = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const conversation = '[data-conversation-session=' + JSON.stringify(sessionId) + ']'
  const linksPath = join(filesRoot, '.session-links.json')
  const links = async () => JSON.parse(await readFile(linksPath, 'utf8'))
  async function assertDelta(seq) {
    await until('record delta sync through #' + seq, async () => (await links())[sessionId].syncedSeq === seq)
    const envelope = JSON.parse(await readFile(join(filesRoot, thread.id, 'envelope.json'), 'utf8'))
    assert.deepEqual([envelope.mode, envelope.fromSeq, envelope.toSeq], ['delta', seq, seq])
    assert.deepEqual(envelope.nodes.map(node => node.seq), [seq])
    await until('hide delta banner after sync', () => evaluate('!' + select(banner)))
  }
  function click(stage, predicate, scope = 'document') {
    return until(stage, () => evaluate(`(() => {
      const button = [...(${scope})?.querySelectorAll('button') ?? []].find(button => !button.disabled && (${predicate}))
      if (!button) return false
      button.click()
      return true
    })()`))
  }
  try {
    await once(ws, 'open', { signal: timeout() })
    await send('Runtime.enable')
    await send('Page.navigate', { url: launchUrl })
    await until('open the linked blank session in hero mode', () =>
      evaluate(select(conversation + '[data-content-phase="hero"]') + '?.getClientRects().length > 0'))
    await click('open relay footer', "button.getAttribute('aria-label')?.startsWith('消息中心')")
    await until('fit the unread pill before the DSH tab title fade', () => evaluate(`(() => {
      const count = document.querySelector('.ar-tab-title .ar-tab-count')
      const title = count?.closest('[data-dockkit-tab-title]')
      return title && count.getBoundingClientRect().right <= title.getBoundingClientRect().right - 30
    })()`))
    await until('show draft delta banner at the top of the hero sidebar', () => evaluate(`
      ${select(banner)}?.textContent.includes(${JSON.stringify('议题「' + thread.title + '」新增 1 条进展（#2 Smoke B：' + draftConclusion + '）')}) &&
        !${select(conversation + ' [data-composer-dock] .ar-dock')}`))
    await click('show pack view before opening linked thread', "button.textContent.trim() === '打包发出'", select(panel))
    await click('view linked thread from the top banner', "button.textContent.trim() === '查看'", select(banner))
    const boundary = panel + ' .ar-boundary'
    await until('render compact boundary and full handoff fields', () => evaluate(`(() => {
      const card = ${select(boundary)}
      const panel = ${select(panel)}
      return card?.querySelector('h3').textContent === '边界卡' && getComputedStyle(card).position !== 'sticky' &&
        card.querySelector('s')?.textContent === 'Original boundary' &&
        card.querySelector('.ar-pill-corrected')?.textContent === '已由 #2 修正' &&
        [...panel.querySelectorAll('.ar-node .ar-copy')].some(node => node.textContent === 'Confirmed by smoke') &&
        panel.querySelector('.ar-ask')?.textContent === '@Smoke B：Review the boundary' &&
        panel.querySelector('.ar-supersede')?.textContent === '修正 #1：Correct the original boundary' &&
        /^\\d{2}-\\d{2} \\d{2}:\\d{2}$/.test(panel.querySelector('.ar-node time')?.textContent) &&
        panel.querySelector('.ar-node .ar-pill-agent')?.textContent === '外部 Agent 推导 · 未核实' &&
        !${select(otherSessions)}.open
    })()`))
    await click('return to the scannable thread list', "button.textContent.trim() === '← 返回列表'", select(panel))
    await until('render list preview and member names', () => evaluate(`(() => {
      const card = ${select(panel + ' .ar-thread-card')}
      return card?.querySelector('.ar-preview')?.textContent === ${JSON.stringify('#2 Smoke B：' + draftConclusion)} &&
        card.querySelector('.ar-meta')?.textContent.includes('Smoke A、Smoke B')
    })()`))
    await click('reopen the thread from its card', "button.classList.contains('ar-thread-card')", select(panel))
    await until('open the existing-session picker', () => evaluate(`(() => {
      const details = ${select(otherSessions)}
      if (!details) return false
      details.querySelector('summary').click()
      return details.open && details.querySelector('select').getClientRects().length > 0
    })()`))
    await click('insert delta quote from sidebar', "button.textContent.trim() === '放入输入框'", select(banner))
    await until('render the handoff quote summary in the hero composer', () => evaluate(`
      ${select(conversation + ' [contenteditable=true]')}?.textContent.includes(${JSON.stringify(thread.title)}) &&
        ${select(conversation + ' [contenteditable=true]')}?.textContent.includes('议题交接')`))
    await assertDelta(2)
    await appendHandoff(3, 'Colleague update for prompt sync')
    await evaluate("window.dispatchEvent(new Event('focus'))")
    await until('show the next delta banner', () => evaluate(select(banner) + "?.textContent.includes('#3 Smoke B：')"))
    await click('queue delta prompt from sidebar', "button.textContent.trim() === '一键同步增量（立即对齐）'", select(banner))
    await assertDelta(3)
    console.log('PASS hero sidebar banner, linked thread navigation, draft delta #2 and queued prompt delta #3')

    await click('insert a full handoff quote', "button.textContent.trim() === '放入输入框'", select(syncBar))
    await until('confirm full quote insertion', () => evaluate(select(panel) + "?.textContent.includes('已放入输入框。')"))
    await until('reveal the new-session action', () => evaluate(`(() => {
      const details = ${select(otherSessions)}
      if (!details) return false
      if (!details.open) details.querySelector('summary').click()
      return details.open
    })()`))
    const previous = await links()
    await click('create and sync a new session', "button.textContent.trim() === '新开会话带入'", select(otherSessions))
    const targetSessionId = await until('bind newly created session', async () => {
      const current = await links()
      return Object.keys(current).find(id => !Object.hasOwn(previous, id) && current[id].threadId === thread.id)
    })
    const target = '[data-conversation-session=' + JSON.stringify(targetSessionId) + ']'
    await until('navigate to new session', () => evaluate(select(target) + '?.getClientRects().length > 0'))
    assert.equal(exceptions.length, 0, 'Uncaught browser exceptions')
    assert.equal(problems.filter(problem => /agent-relay|slots? .*not declared|missing service/i.test(problem)).length, 0,
      'DSH plugin service errors')
    return targetSessionId
  } finally { ws.close() }
}

await validate()
await withScratch('relay-web-smoke-', async temporary => {
  const home = join(temporary, 'dsh')
  const filesRoot = join(temporary, 'files')
  await mkdir(home, { mode: 0o700 })
  const env = { ...process.env, TMPDIR: temporary, npm_config_cache: join(temporary, 'npm'),
    XDG_CACHE_HOME: join(temporary, 'cache'), XDG_DATA_HOME: join(temporary, 'data'), XDG_CONFIG_HOME: join(temporary, 'config') }
  delete env.AGENT_RELAY_TOKEN
  for (const key of Object.keys(env)) if (key.startsWith('DEEPSEEK_')) delete env[key]
  const processes = []
  const launch = (command, args, extra = {}) => {
    const process = spawnLogged(command, args, { cwd: repository, env: { ...env, ...extra, DSH_HOME: home } })
    processes.unshift(process)
    return process
  }
  try {
    const tarball = await pack(temporary)
    const relay = launch(process.execPath, ['packages/server/dist/main.js'], {
      HOST: '127.0.0.1', PORT: '0', SQLITE_PATH: ':memory:', STORAGE_ROOT: join(temporary, 'storage'),
      AUTH_MODE: 'local', LOCAL_TEAM_PASSCODE: '', LOCAL_ALLOW_SELF_REGISTER: 'true', LOCAL_USERS: 'smoke_a:Smoke A,smoke_b:Smoke B',
      DEV_AUTH_BYPASS: 'false', COOKIE_SECURE: 'false', WEB_DIST_DIR: '',
    })
    const [, relayPort] = await wait(relay, /Agent Relay listening on 127\.0\.0\.1 port (\d+)/)
    const origin = 'http://127.0.0.1:' + relayPort
    const owner = await seed(origin, 'smoke_a')
    const colleague = await seed(origin, 'smoke_b')
    const install = launch('dsh', ['plugin', '--profile', 'web', 'add', tarball.path, '--ignore-scripts'])
    const installed = await Promise.race([install.result, delay(180_000, { code: 'timeout' }, { signal: exitAbort.signal, ref: false })])
    assert.equal(installed.code, 0, 'DSH plugin add failed: ' + install.logs.split('\n').slice(-12).map(safe).join('\n'))
    console.log('PASS isolated tarball install SHA-256 ' + tarball.sha256)
    const web = launch('dsh', ['web', '--host', '127.0.0.1', '--port', '0', '--no-open'], { DEEPSEEK_BASE_URL: origin })
    const [, launchUrl] = await wait(web, /dsh web: (http:\/\/127\.0\.0\.1:\d+\/[^\s]*)/)
    const webOrigin = new URL(launchUrl).origin
    const entry = await fetch(launchUrl, { redirect: 'manual', signal: timeout() })
    assert.equal(entry.status, 303)
    const cookie = entry.headers.get('set-cookie').split(';')[0]
    async function gateway(method, request, namespace = 'agentRelay') {
      const endpoint = namespace + '/' + method
      const rpcId = randomUUID()
      const response = await fetch(webOrigin + '/api/' + endpoint, { method: 'POST', signal: timeout(),
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: webOrigin },
        body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args: { request } } }) })
      assert.equal(response.status, 200, endpoint + ' · ' + web.logs.split('\n').slice(-20).map(safe).join('\n'))
      const envelope = await response.json()
      assert.equal(envelope.rpcId, rpcId)
      return envelope.result
    }
    async function call(method, request = {}, namespace) {
      const reply = await gateway(method, request, namespace)
      assert.ok(reply.ok, method + ': ' + JSON.stringify(reply.error) + '\n' + web.logs.split('\n').slice(-20).map(safe).join('\n'))
      if (namespace === undefined) assert.equal(reply.value.outcome, 'ok', method + ': ' + JSON.stringify(reply.value))
      return reply.value
    }
    const initial = await call('getConfig')
    assert.equal(initial.credential.bound, false)
    assert.equal(initial.editable, true)
    const candidate = await call('testConnection', { serverUrl: origin })
    assert.equal(candidate.health, 'ok')
    assert.equal(candidate.identity, 'skipped_unsaved_origin')
    const changed = await call('saveConfig', { config: { ...initial.config, serverUrl: origin, filesRoot }, expectedFingerprint: initial.fingerprint })
    assert.equal(changed.reloadRequired, true)
    const credential = await call('saveCredential', { token: owner.token })
    assert.equal(credential.user.id, owner.user.id)
    assert.equal((await call('getConfig')).fingerprint, changed.fingerprint)
    assert.equal((await call('testConnection')).identity, 'ok')
    assert.equal((await gateway('getConfig', { sessionId: 'invalid' })).error.code, 'gateway/input-invalid')
    console.log('PASS root RPCs, credential persistence, origin isolation and strict root codec')

    const { workspace } = await call('create', { path: temporary }, 'workspace')
    const { sessionId } = await call('create', { workspaceId: workspace.workspaceId }, 'session')
    const session = { sessionId }
    assert.equal((await call('status', session)).user.id, owner.user.id)
    assert.equal((await call('listThreads', session)).users.length, 2)
    assert.deepEqual((await call('getSessionTurns', session)).turns, [])
    const catalog = await call('list', session, 'skills')
    for (const skill of skills) assert.ok(catalog.skills.some(item => item.name === skill), skill)
    const absent = await gateway('status', { sessionId: 'absent-relay-smoke-session' })
    assert.deepEqual(absent.value, { outcome: 'error', code: 'session_not_accessible' })
    assert.equal((await gateway('status', { ...session, extra: true })).error.code, 'gateway/input-invalid')
    const file = join(temporary, 'relay fixture.txt')
    const content = 'isolated relay smoke attachment\n'
    await writeFile(file, content)
    const draft = { kind: 'new', title: 'Relay smoke', memberIds: [colleague.user.id],
      packet: { schemaVersion: 1, conclusion: 'Confirmed by smoke', locked: ['Original boundary'],
        ask: [{ toUserIds: [colleague.user.id], text: 'Review the boundary' }],
        excerpts: [{ speaker: 'agent', label: 'External analysis', content: 'Unchecked reasoning' }] }, attachmentPaths: [file] }
    const preview = await call('prepareHandoff', { ...session, draft })
    const receipt = await call('commitHandoff', { ...session, confirmationCode: preview.confirmationCode })
    assert.equal(receipt.node.seq, 1)
    assert.equal((await gateway('commitHandoff', { ...session, confirmationCode: preview.confirmationCode })).value.code, 'confirmation_expired')
    assert.equal((await call('pollSync', session)).linked.threadId, receipt.thread.id)
    const synced = await call('syncToSession', { ...session, threadId: receipt.thread.id, mode: 'full', deliver: 'draft' })
    assert.equal(synced.downloadedFiles[0].sha256, createHash('sha256').update(content).digest('hex'))
    assert.equal(await readFile(synced.downloadedFiles[0].localPath, 'utf8'), content)
    assert.match(synced.envelopeText, /^<agent-relay-handoff /)
    assert.equal((await call('pollSync', session)).linked.behindCount, 0)
    console.log('PASS two skills, session RPCs, invalid session, strict session codec, single use and verified file sync')

    async function appendHandoff(seq, conclusion) {
      const response = await fetch(origin + '/api/v1/threads/' + receipt.thread.id + '/nodes', {
        method: 'POST', signal: timeout(),
        headers: { Authorization: 'Bearer ' + colleague.token, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
        body: JSON.stringify({ kind: 'handoff', packet: { schemaVersion: 1, conclusion,
          ...(seq === 2 ? { supersedes: [{ targetSeq: 1, whatChanged: 'Correct the original boundary' }] } : {}) } }),
      })
      assert.equal(response.status, 201)
      assert.equal((await response.json()).node.seq, seq)
    }
    await appendHandoff(2, draftConclusion)
    const { linked } = await call('pollSync', session)
    assert.deepEqual([linked.syncedSeq, linked.latestSeq, linked.behindCount], [1, 2, 1])

    const chrome = process.env.RELAY_SMOKE_CHROME ?? (process.platform === 'darwin' ?
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'chromium')
    const browser = launch(chrome, ['--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run',
      '--no-default-browser-check', '--remote-debugging-port=0', '--user-data-dir=' + resolve(temporary, 'chrome'), 'about:blank'])
    const newSessionId = await browserSmoke(browser, launchUrl, receipt.thread, filesRoot, sessionId, appendHandoff)
    assert.equal((await call('status', { sessionId: newSessionId })).linkedThread.threadId, receipt.thread.id)
    console.log('PASS live DSH browser clicked footer and thread, rendered boundary, nodes, picker and handoff quote, and created, linked and opened a new session with zero uncaught exceptions')
  } finally {
    for (const process of processes) await stop(process)
  }
})
console.log('PASS temporary processes and profiles cleaned up')
