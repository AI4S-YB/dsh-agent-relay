import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { sessionKey } from '../src/host/links.js'
import { pack, skills, validate, withScratch } from './check.mjs'

const repository = new URL('../../../', import.meta.url)
const fixtureContent = 'isolated relay smoke attachment\n'.repeat(18_000)
const picked = Buffer.concat([Buffer.from([255, 0, 128]), Buffer.from(fixtureContent)])
const draftConclusion = 'Colleague update for draft sync'
function installReleaseFixture(manifest) {
  const fetch = globalThis.fetch
  const base = 'https://api.github.com/repos/AI4S-YB/dsh-agent-relay/releases/'
  globalThis.fetch = async (input, options) => {
    if (String(input) === base + 'latest') return Response.json({ tag_name: 'v' + manifest.version, draft: false, prerelease: false, assets: [
      { id: 1, name: 'dsh-agent-relay-update.json', size: 150 },
      { id: 2, name: 'local-dsh-agent-relay-' + manifest.version + '.tgz', size: 1000, digest: 'sha256:' + manifest.sha256 },
    ] })
    if (String(input) === base + 'assets/1') return Response.json(manifest)
    if (String(input) === base.replace(/releases\/$/, 'git/ref/tags/v') + manifest.version) {
      return Response.json({ object: { type: 'commit', sha: 'c'.repeat(40) } })
    }
    return fetch(input, options)
  }
}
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

async function relayRequest(origin, token, path, { method = 'GET', body } = {}) {
  const response = await fetch(origin + path, { method, signal: timeout(), headers: {
    Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID(),
  }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  assert.ok(response.ok, method + ' ' + path + ' failed with ' + response.status)
  return response.status === 204 ? undefined : response.json()
}
async function createTask(origin, token, input) {
  return (await relayRequest(origin, token, '/api/v2/tasks', { method: 'POST', body: input })).task
}
async function addTaskMember(origin, token, taskId, userId, role = 'member') {
  return (await relayRequest(origin, token, '/api/v2/tasks/' + taskId + '/members', { method: 'POST', body: { userId, role } })).members
}
async function createV2Thread(origin, token, input) {
  return (await relayRequest(origin, token, '/api/v2/threads', { method: 'POST', body: input })).thread
}
async function appendV2Node(origin, token, thread, packet, kind = 'handoff') {
  const current = (await relayRequest(origin, token, '/api/v2/threads/' + thread.id)).thread
  const direct = current.members.map(member => member.userId)
  const recipients = [...new Set([...direct, ...(current.viewers ?? []).map(viewer => viewer.id)])].sort()
  const body = { kind, ...(kind === 'note' ? { bodyText: packet } : { packet }), expectedMemberIds: direct,
    expectedRecipientIds: recipients, expectedMembershipRevision: current.membershipRevision, expectedMountRevision: current.mountRevision }
  const result = await relayRequest(origin, token, '/api/v2/threads/' + thread.id + '/nodes', { method: 'POST', body })
  return { ...result, thread: current }
}
async function browserSmoke(chrome, launchUrl, thread, filesRoot, sessionId, appendHandoff, localPath, workspacePath, inspectEdited, seedThreadList, seedViewerThreads, version, previousVersion, getPrivateThread, getOpenThread, mutateAudience, screenshotDirectory) {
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
      const timer = setTimeout(() => {
        waiting.delete(id)
        reject(new Error('Chrome timed out: ' + method + '\n' + chrome.logs.split('\n').slice(-10).map(safe).join('\n')))
      }, 20_000).unref()
      waiting.set(id, { resolve, reject, timer })
      ws.send(JSON.stringify({ id, method, params }))
    })
  }
  ws.addEventListener('message', event => {
    const data = JSON.parse(event.data)
    if (data.id) {
      const entry = waiting.get(data.id)
      waiting.delete(data.id)
      clearTimeout(entry?.timer)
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
    const deadline = Date.now() + 45_000
    do {
      exitAbort.signal.throwIfAborted()
      assert.equal(exceptions.length, 0, 'Uncaught browser exceptions during ' + stage)
      const value = await check()
      if (value) return value
      await delay(100, undefined, { signal: exitAbort.signal })
    } while (Date.now() < deadline)
    const visible = await evaluate("(document.querySelector('.ar-panel') || document.body).innerText.split('\\n').filter(line => /待发|消息中心|加入|文件|路径|版本|失败|不可|配置|结论|发送|新增|附件|Smoke|替换|预览|原话|交接|relay|议题|修改|变化/.test(line)).slice(-30)")
    throw new Error('DSH browser timed out: ' + stage + ' ' + JSON.stringify(visible))
  }
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true })
    assert.equal(!!result.exceptionDetails, false, 'Browser evaluation failed')
    return result.result.value
  }
  const panel = 'section.ar-panel[aria-label="消息中心"]'
  const banner = panel + ' > .ar-dock[aria-label="议题新增进展"]'
  const otherSessions = panel + ' .ar-more-sessions'
  const syncBar = panel + ' .ar-sync-bar'
  const select = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const conversation = '[data-conversation-session=' + JSON.stringify(sessionId) + ']'
  const link = async id => JSON.parse(await readFile(join(filesRoot, 'links', sessionKey(id) + '.json'), 'utf8'))
  async function assertDelta(seq) {
    await until('record delta sync through #' + seq, async () => (await link(sessionId)).syncedSeq === seq)
    const envelope = JSON.parse(await readFile(join(filesRoot, 'sessions', sessionKey(sessionId), thread.id, 'envelope.json'), 'utf8'))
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
  async function verifyDownload(name, scope) {
    const downloadPath = join(filesRoot, 'browser-' + name)
    await mkdir(downloadPath)
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath })
    await click('download ' + name, "button.textContent.trim() === '下载'", scope)
    const file = join(downloadPath, 'relay fixture.txt')
    await until(name + ' Chrome download', async () => (await readdir(downloadPath)).includes('relay fixture.txt'))
    assert.deepEqual(await readFile(file), Buffer.from(fixtureContent))
  }
  try {
    await once(ws, 'open', { signal: timeout() })
    await send('Runtime.enable')
    await send('Page.navigate', { url: launchUrl })
    await until('open the linked blank session in hero mode', () =>
      evaluate(select(conversation + '[data-content-phase="hero"]') + '?.getClientRects().length > 0'))
    if (!previousVersion) {
      await until('render both inbox entry badges', () => evaluate(`(() => {
        const footer = document.querySelector('.ar-inbox-footer')
        const sidebar = document.querySelector('.ar-inbox-sidebar-wide')
        return footer?.querySelector('svg')?.getClientRects().length && !footer.querySelector('.ar-inbox-label') &&
          footer.querySelector('.ar-inbox-count')?.textContent === '1' &&
          sidebar?.querySelector('.ar-inbox-label')?.textContent === '消息中心' &&
          sidebar.querySelector('.ar-inbox-count')?.textContent === '1'
      })()`))
    }
    await click('open relay footer', previousVersion
      ? "button.getAttribute('aria-label')?.startsWith('消息中心')"
      : "button.classList.contains('ar-inbox-footer')")
    if (previousVersion) {
      const asset = '/download/v' + version + '/local-dsh-agent-relay-' + version + '.tgz'
      await until('render the update in the previous plugin', () => evaluate(`(() => {
        const link = ${select(panel + ' a[href$="' + asset + '"]')}
        return link?.textContent === '下载安装包' && link.parentElement.textContent.includes(${JSON.stringify('插件有新版 ' + version + '（当前 ' + previousVersion + '）')})
      })()`))
      console.log('PASS installed ' + previousVersion + ' shows the ' + version + ' update and download link')
      return
    }
    await until('open the message center from the footer icon', () => evaluate('!!' + select(panel)))
    if (screenshotDirectory) {
      const clip = await evaluate(`(() => {
        const footer = document.querySelector('.ar-inbox-footer').getBoundingClientRect()
        const sidebar = document.querySelector('.ar-inbox-sidebar-wide').getBoundingClientRect()
        return { x: 0, y: 0, width: Math.ceil(sidebar.right + 10), height: Math.ceil(footer.bottom + 28), scale: 1.5 }
      })()`)
      const { data } = await send('Page.captureScreenshot', { format: 'png', clip })
      await mkdir(screenshotDirectory, { recursive: true })
      await writeFile(join(screenshotDirectory, 'relay-inbox-entries.png'), Buffer.from(data, 'base64'))
    }
    const relayTab = select('.ar-tab-title') + '?.closest("[data-dockkit-tab]")'
    await click('close the tab opened by the footer', "button.hasAttribute('data-dockkit-tab-close')", relayTab)
    await until('close the message center before trying the sidebar', () => evaluate('!' + select(panel)))
    await click('collapse the left sidebar', "button.hasAttribute('data-sidebar-toggle')")
    await until('show the inbox and badge in the collapsed sidebar', () => evaluate(`(() => {
      const sidebar = document.querySelector('.ar-inbox-sidebar:not(.ar-inbox-sidebar-wide)')
      return sidebar?.getClientRects().length && !sidebar.querySelector('.ar-inbox-label') &&
        sidebar.querySelector('.ar-inbox-count')?.textContent === '1'
    })()`))
    await click('open Relay from the collapsed left sidebar', "button.classList.contains('ar-inbox-sidebar')")
    await until('open the same message center tab from the sidebar', () => evaluate('!!' + select(panel)))
    await click('expand the left sidebar', "button.hasAttribute('data-sidebar-toggle')")
    await until('restore the expanded message center entry', () => evaluate('!!' + select('.ar-inbox-sidebar-wide')))
    console.log('PASS footer icon and collapsed sidebar share the unread badge and open the same message center tab')
    await until('fit the unread pill before the DSH tab title fade', () => evaluate(`(() => {
      const count = document.querySelector('.ar-tab-title .ar-tab-count')
      const title = count?.closest('[data-dockkit-tab-title]')
      return title && count.getBoundingClientRect().right <= title.getBoundingClientRect().right - 30
    })()`))
    await until('show draft delta banner at the top of the hero sidebar', () => evaluate(`
      ${select(banner)}?.textContent.includes(${JSON.stringify('议题「' + thread.title + '」新增 1 条交接（#2 Smoke A：' + draftConclusion + '）')}) &&
        !${select(conversation + ' [data-composer-dock] .ar-dock')}`))
    await click('show pack view before opening linked thread', "button.textContent.trim() === '打包发出'", select(panel))
    await click('view linked thread from the top banner', "button.textContent.trim() === '查看'", select(banner))
    const boundary = panel + ' .ar-boundary'
    await until('render compact boundary and full handoff fields', () => evaluate(`(() => {
      const card = ${select(boundary)}
      const panel = ${select(panel)}
      return card?.querySelector('h3').textContent === '当前状态' && getComputedStyle(card).position !== 'sticky' &&
        card.querySelector('s')?.textContent === 'Original boundary' &&
        card.querySelector('.ar-pill-corrected')?.textContent === '已由 #2 修正' &&
        [...panel.querySelectorAll('.ar-node .ar-copy')].some(node => node.textContent === 'Confirmed by smoke') &&
        panel.querySelector('.ar-ask')?.textContent === '@Smoke B：Review the boundary' &&
        panel.querySelector('.ar-supersede')?.textContent === '修正 #1：Correct the original boundary' &&
        /^\\d{2}-\\d{2} \\d{2}:\\d{2}$/.test(panel.querySelector('.ar-node time')?.textContent) &&
        panel.querySelector('.ar-node .ar-pill-agent')?.textContent === '外部 Agent 推导 · 未核实' &&
        !${select(otherSessions)}.open
    })()`))
    assert.equal(await evaluate(`${select(panel)}.innerText.includes('管理议题')`), false)
    await until('clear unread badge while keeping the pending handoff', () => evaluate(`
      !${select('.ar-tab-title .ar-tab-count')} && !!${select(banner)}`))
    await click('return to the scannable thread list', "button.textContent.trim() === '← 返回列表'", select(panel))
    await until('render list preview and member names', () => evaluate(`(() => {
      const card = ${select(panel + ' .ar-thread-card')}
      return card?.querySelector('.ar-preview')?.textContent === ${JSON.stringify('#2 Smoke A：' + draftConclusion)} &&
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
    await until('show the next delta banner', () => evaluate(select(banner) + "?.textContent.includes('#3 Smoke A：')"))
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
    const panelClick = text => click(text, 'button.textContent.trim() === ' + JSON.stringify(text), select(panel))
    await verifyDownload('current', select(boundary + ' > .ar-file'))
    await panelClick('保存到工作区')
    await until('explicit workspace save', () => evaluate(select(boundary) + "?.textContent.includes('已保存到工作区')"))
    await until('lazy history', () => evaluate(`(() => {
      const details = ${select(boundary + ' .ar-file details')}
      if (!details) return false
      details.open = true
      return details.textContent.includes('relay fixture.txt')
    })()`))
    await panelClick('在 Files 中打开')
    await until('reveal workspace file', () => evaluate(`[...document.querySelectorAll('[data-files-entry=file]')].some(el =>
      el.dataset.filesPath.endsWith('relay fixture.txt') && el.getClientRects().length)`))
    await writeFile(localPath, 'B edit')
    await inspectEdited()
    async function queue(selector, label) {
      await until('Files context menu trigger', () => evaluate(`(() => {
        const button = ${select(selector)}
        if (!button) return false
        button.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 350, clientY: 200, button: 2 }))
        return true
      })()`))
      await until(label, () => evaluate(`(() => {
        const action = [...document.querySelectorAll('button,[role=menuitem]')].find(el => el.textContent.trim() === ${JSON.stringify(label)})
        if (!action) return false
        action.click()
        return true
      })()`))
    }
    await queue('[data-files-entry=file][data-files-path$="relay fixture.txt"] > div > button', '加入消息中心待发附件')
    await queue('[data-files-entry=directory][data-files-path$="relay-files"] > div > button', '作为路径引用加入消息中心')
    await until('tray title while still in Files', () => evaluate("!!document.querySelector('[data-files-page]') && [...document.querySelectorAll('.ar-tab-title')].some(el => el.textContent.includes('待发 2'))"))
    await click('return to Relay', "button.classList.contains('ar-inbox-footer')")
    await panelClick('打包发出 (2)')
    await until('lazy history stays closed', () => evaluate(select(panel + ' .ar-excerpts') + '?.open === false'))
    async function change(selector, value) {
      await until('set ' + selector, () => evaluate(`(() => {
        const input = ${select(panel + ' ' + selector)}
        if (!input || (input.tagName === 'SELECT' && !Array.from(input.options).some(option => option.value === ${JSON.stringify(value)}))) return false
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, ${JSON.stringify(value)})
        input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
        return true
      })()`))
    }
    await panelClick('追加到议题')
    await change('.ar-destination select', thread.id)
    await until('auto suggestion for edited v1', () => evaluate(`${select(panel + ' .ar-version select')}?.selectedOptions[0]?.textContent.includes('v1') &&
      ${select(panel)}.textContent.includes('已在本地修改')`))
    await until('manual host path fallback', () => evaluate(`(() => {
      const details = ${select(panel + ' .ar-manual')}
      if (!details) return false
      details.open = true
      return true
    })()`))
    await change('input[placeholder="工作区相对路径或绝对路径"]', join(workspacePath, 'sample.h5ad'))
    await panelClick('按路径添加')
    await click('remove manual entry', "button.getAttribute('aria-label') === '移除附件 sample.h5ad'", select(panel))
    await evaluate(select(panel + ' .ar-manual') + '.open = false')
    await until('check viewerless workspace file', () => evaluate(`(() => {
      const checkbox = ${select(panel + ' .ar-tree input[aria-label="sample.h5ad"]')}
      if (!checkbox) return false
      if (!checkbox.checked) checkbox.click()
      return true
    })()`))
    await click('reference folder from inline tree', "button.getAttribute('aria-label') === '引用目录 analysis'", select(panel))
    await until('show both referenced directories', () => evaluate(`${select(panel + ' .ar-refs')}?.open &&
      ${select(panel + ' .ar-refs')}.querySelectorAll('code').length === 2`))
    await until('prevent two attachments replacing the same version', () => evaluate(`(() => {
      const [first, second] = ${select(panel)}.querySelectorAll('.ar-version select')
      return first?.value && !first.selectedOptions[0].disabled && second?.value === '' &&
        [...second.options].some(option => option.value === first.value && option.disabled)
    })()`))
    const local = join(filesRoot, 'measurements.bin')
    await writeFile(local, picked)
    const { result: { objectId } } = await send('Runtime.evaluate', { expression: select(panel + ' input[type=file]') })
    await send('DOM.setFileInputFiles', { objectId, files: [local] })
    await until('stage a multi-chunk computer file', () => evaluate(`(() => {
      const form = ${select(panel + ' .ar-pack')}
      return form.querySelectorAll('.ar-version').length === 3 && form.innerText.includes('本地选取') &&
        !form.querySelector('.ar-send .ar-btn-primary').disabled && !form.innerText.includes('.browser-staged')
    })()`))
    await click('expand the analysis folder', "button.classList.contains('ar-folder') && button.textContent.includes('analysis')", select(panel))
    await until('lazy folder contents', () => evaluate(`${select(panel + ' .ar-tree')}?.innerText.includes('qc.tsv')`))
    await evaluate(`(() => {
      const transfer = new DataTransfer()
      transfer.items.add(new File(['dragged'], 'drop-test.txt'))
      const bar = ${select(panel + ' .ar-drop')}
      for (const type of ['dragover', 'drop']) bar.dispatchEvent(new DragEvent(type, {
        bubbles: true, cancelable: true, dataTransfer: transfer
      }))
    })()`)
    await click('remove dropped file', "button.getAttribute('aria-label') === '移除附件 drop-test.txt'", select(panel))
    await until('discard only the dropped file', async () => (await readdir(join(filesRoot, '.browser-staged'))).length === 1)
    await panelClick('Smoke A')
    await evaluate(select(panel + ' .ar-refs') + '.open = false')
    await until('collapse references and select a mention', () => evaluate(`!${select(panel + ' .ar-refs')}.open &&
      ${select(panel + ' .ar-chip[aria-pressed=true]')}?.textContent === 'Smoke A'`))
    console.log('PASS drag-and-drop, discard and colleague chip')
    const screenshots = process.env.RELAY_SMOKE_SCREENSHOT_DIR
    if (screenshots) {
      await mkdir(screenshots, { recursive: true })
      for (const width of [810, 780, 740, 390]) {
        await send('Emulation.setDeviceMetricsOverride', { width, height: 1160, deviceScaleFactor: 1, mobile: false })
        await delay(350)
        const actual = await evaluate(select(panel) + '?.getBoundingClientRect().width')
        if (actual >= 320 && actual <= 420) break
      }
      for (const [number, theme] of [['12', 'light'], ['13', 'dark']]) {
        await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
        await until('DSH ' + theme + ' theme', () => evaluate(`getComputedStyle(${select(panel)}).colorScheme.includes('${theme}')`))
        await delay(300)
        const clip = await evaluate(`(() => {
          const panel = ${select(panel)}
          panel.scrollTop = 0
          const { x, y, width, height } = panel.getBoundingClientRect()
          return { x, y, width, height, scale: 1.5 }
        })()`)
        assert.ok(clip.width >= 320 && clip.width <= 420, 'Sidebar width: ' + clip.width)
        assert.ok(await evaluate(`(() => {
          const panel = ${select(panel)}
          return panel.scrollWidth <= panel.clientWidth && getComputedStyle(panel.querySelector('.ar-send')).position === 'sticky'
        })()`), 'Narrow sidebar fits and keeps preview sticky')
        const { data } = await send('Page.captureScreenshot', { format: 'png', clip })
        console.log('Captured ' + theme + ' sidebar at ' + clip.width + ' CSS px')
        await writeFile(join(screenshots, number + '-pack-v040-' + theme + '.png'), Buffer.from(data, 'base64'))
      }
      await send('Emulation.clearDeviceMetricsOverride')
      await send('Emulation.setEmulatedMedia', { features: [] })
    }
    await panelClick('预览交接')
    await until('refs, replacement and manual upload in preview', () => evaluate(`(() => {
      const text = ${select(panel + ' [aria-label="交接确认"]')}?.textContent
      return text && ['未复制路径引用', '替换 relay fixture.txt v1', 'sample.h5ad', 'measurements.bin', 'SHA-256'].every(label => text.includes(label))
    })()`))
    await panelClick('确认发送')
    await until('version 2 in current files', () => evaluate(select(boundary) + "?.textContent.includes('v2')"))
    const nodeVersion = version => `[...document.querySelectorAll('${panel} .ar-node-file')].find(item =>
      item.querySelector('strong').textContent === 'relay fixture.txt' && item.querySelector('.ar-pill-file')?.textContent === 'v${version}')`
    await until('render the v2 node attachment', () => evaluate('!!' + nodeVersion(2)))
    await verifyDownload('historical', nodeVersion(1))
    console.log('PASS Chrome downloaded exact multi-chunk bytes from current files and the historical v1 node')
    console.log('PASS workspace reveal, native file and directory menus, manual .h5ad, auto replacement and B commit v2')
    await until('open picker after send', () => evaluate(`(() => {
      const element = ${select(otherSessions)}
      if (!element) return false
      element.open = true
      return true
    })()`))
    await click('create and sync a new session', "button.textContent.trim() === '新开会话带入'", select(otherSessions))
    const targetSessionId = await until('bind newly created session', async () => {
      const id = await evaluate("[...document.querySelectorAll('[data-conversation-session]')].find(el => el.getClientRects().length)?.dataset.conversationSession")
      if (id && id !== sessionId && (await link(id).catch(() => null))?.threadId === thread.id) return id
    })
    const target = '[data-conversation-session=' + JSON.stringify(targetSessionId) + ']'
    await until('navigate to new session', () => evaluate(select(target) + '?.getClientRects().length > 0'))
    await seedThreadList()
    await seedViewerThreads()
    await evaluate("window.dispatchEvent(new Event('focus'))")
    const privateThread = getPrivateThread()
    const openThread = getOpenThread()
    await click('open populated Relay list', "button.classList.contains('ar-inbox-footer')")
    const search = panel + ' input[type="search"]'
    const taskFilter = panel + ' select[aria-label="按任务筛选"]'
    const statusFilter = panel + ' select[aria-label="议题状态"]'
    const cards = panel + ' .ar-thread-card'
    const cardCount = 'document.querySelectorAll(' + JSON.stringify(cards) + ').length'
    async function searchFor(value) {
      await until('show thread search', () => evaluate('!!' + select(search)))
      await evaluate(`(() => {
        const input = ${select(search)}
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)})
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
    }
    async function narrowPanel() {
      for (const width of [810, 780, 740, 390]) {
        await send('Emulation.setDeviceMetricsOverride', { width, height: 1160, deviceScaleFactor: 1, mobile: false })
        await delay(150)
        const actual = await evaluate(select(panel) + '?.getBoundingClientRect().width')
        if (actual >= 320 && actual <= 420) return
      }
      assert.fail('No 320–420 CSS px sidebar width')
    }
    async function capturePair(number) {
      if (!screenshotDirectory) return
      await narrowPanel()
      for (const theme of ['light', 'dark']) {
        await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
        await until('DSH ' + theme + ' theme', () => evaluate(`getComputedStyle(${select(panel)}).colorScheme.includes('${theme}')`))
        const clip = await evaluate(`(() => {
          const panel = ${select(panel)}
          panel.scrollTop = 0
          const rect = panel.getBoundingClientRect()
          return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1.5 }
        })()`)
        assert.ok(clip.width >= 320 && clip.width <= 420, 'Sidebar width: ' + clip.width)
        assert.equal(await evaluate(`(() => { const panel = ${select(panel)}; return panel.scrollWidth <= panel.clientWidth })()`), true,
          'Sidebar overflows at ' + number + '-' + theme)
        const { data } = await send('Page.captureScreenshot', { format: 'png', clip })
        await mkdir(screenshotDirectory, { recursive: true })
        const fileNumber = theme === 'light' ? number.slice(0, 2) : String(Number(number.slice(0, 2)) + 1).padStart(2, '0')
        await writeFile(join(screenshotDirectory, fileNumber + number.slice(2) + '-v040-' + theme + '.png'), Buffer.from(data, 'base64'))
      }
      await send('Emulation.clearDeviceMetricsOverride')
      await send('Emulation.setEmulatedMedia', { features: [] })
    }
    await searchFor('Smoke')
    await until('show Smoke v040 threads', () => evaluate(cardCount + ' >= 3'))
    await until('show child task filter', () => evaluate(`${select(taskFilter)}?.options.length >= 2 && [...${select(taskFilter)}.options].some(option => option.textContent.includes('Visible Child Task C'))`))
    await evaluate(`(() => {
      const input = ${select(taskFilter)}
      const option = [...input.options].find(option => option.textContent.includes('Visible Child Task C'))
      input.value = option.value
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    await until('filter Smoke threads by child task', () => evaluate(cardCount + ' >= 3 && [...document.querySelectorAll(' + JSON.stringify(cards) + ')].every(card => card.innerText.includes(' + JSON.stringify('Visible Child Task C') + '))'))
    await evaluate(`${select(taskFilter)}.value = ''`)
    await evaluate(`${select(taskFilter)}.dispatchEvent(new Event('change', { bubbles: true }))`)
    await until('hide parent task from all Smoke DOM', () => evaluate(`!document.body.innerText.includes(${JSON.stringify('Hidden Parent Task B')}) &&
      ![...document.querySelectorAll('option')].some(option => option.textContent.includes(${JSON.stringify('Hidden Parent Task B')}))`))
    await capturePair('08-list')
    await until('show private read-only card pill', () => evaluate(`(() => {
      const card = [...${select(panel)}.querySelectorAll('button.ar-thread-card')].find(button => button.innerText.includes(${JSON.stringify(privateThread.title)}))
      return card?.innerText.includes('仅只读')
    })()`))
    await click('open private viewer thread', `button.classList.contains('ar-thread-card') && button.innerText.includes(${JSON.stringify(privateThread.title)})`, select(panel))
    await until('render private read-only viewer detail', () => evaluate(`${select(panel)}?.innerText.includes('当前通过任务只读可见') &&
      ${select(panel + ' .ar-readonly-notice')}?.textContent.includes('当前通过任务只读可见') &&
      ${select(panel)}?.innerText.includes('带入当前会话并对齐') && !${select(panel + ' .ar-note-form')} && !${select(panel)}?.innerText.includes('发新版')`))
    await capturePair('10-detail')
    await click('return from private viewer detail', "button.textContent.trim() === '← 返回列表'", select(panel))
    await until('return to Smoke thread list', () => evaluate('!!' + select(search)))
    await searchFor('Smoke')
    await click('open open viewer thread', `button.classList.contains('ar-thread-card') && button.innerText.includes(${JSON.stringify(openThread.title)})`, select(panel))
    await until('render open viewer reply hint', () => evaluate(`${select(panel)}?.innerText.includes('开放') &&
      ${select(panel)}?.innerText.includes('开放讨论 · 发送留言后将自动加入本议题直属成员')`))
    await evaluate(`(() => {
      const area = ${select(panel + ' textarea[aria-label="轻回复"]')}
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, 'Smoke B open reply')
      area.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await click('send open viewer reply', "button.textContent.trim() === '发送留言'", select(panel))
    await until('auto-join open viewer', () => evaluate(`${select(panel)}?.innerText.includes('已发送留言，并自动加入本议题成员。') && ${select(panel)}?.innerText.includes('Smoke B')`))
    await click('return after open reply', "button.textContent.trim() === '← 返回列表'", select(panel))
    await until('return after open reply', () => evaluate('!!' + select(search)))
    await panelClick('打包发出')
    await panelClick('追加到议题')
    await change('.ar-destination select', openThread.id)
    await change('.ar-pack textarea[required]', 'Audience conflict draft')
    await panelClick('预览交接')
    await until('open audience conflict preview', () => evaluate('!!' + select(panel + ' [aria-label="交接确认"]')))
    await mutateAudience()
    await panelClick('确认发送')
    await until('show audience conflict alert', () => evaluate(`${select(panel + ' .ar-alert-box[role="alert"]')}?.innerText.includes('重新预览核对')`))
    await click('refresh audience conflict preview', "button.textContent.trim() === '重新预览核对'", select(panel))
    await until('refresh audience conflict preview', () => evaluate(`${select(panel + ' [aria-label="交接确认"]')}?.innerText.includes('Audience conflict draft')`))
    await click('return to list after audience conflict', "button.textContent.trim() === '返回编辑'", select(panel))
    await panelClick('消息中心')
    await until('restore thread list after audience conflict', () => evaluate('!!' + select(search)))
    async function filterBy(value) {
      await until('show thread status filter', () => evaluate('!!' + select(statusFilter)))
      await evaluate(`(() => {
        const select = ${select(statusFilter)}
        select.value = ${JSON.stringify(value)}
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })()`)
    }
    await searchFor('列表样例')
    await until('render first 30 of 35 matching threads', () => evaluate(cardCount + ' === 30 && ' +
      select(panel + ' .ar-thread-list-footer') + '?.innerText.includes("显示 30 / 35")'))
    await click('show remaining threads', "button.textContent === '显示更多议题'", select(panel))
    await until('render all 35 matches', () => evaluate(cardCount + ' === 35'))
    await searchFor('列表样例 35')
    await until('narrow to one thread', () => evaluate(cardCount + ' === 1'))
    await click('open owned thread', "button.classList.contains('ar-thread-card') && button.innerText.includes('列表样例 35')", select(panel))
    const management = panel + ' .ar-thread-head + details'
    await until('show owner lifecycle controls', () => evaluate(`(() => {
      const details = ${select(management)}
      if (!details) return false
      details.open = true
      return true
    })()`))
    await click('end owned thread', "button.textContent === '结束议题'", select(panel))
    await until('render ended status', () => evaluate(`${select(panel + ' .ar-thread-head')}?.innerText.includes('已结束')`))
    await click('return to open threads', "button.textContent === '← 返回列表'", select(panel))
    await until('hide ended thread from default list', () => evaluate(cardCount + ' === 0 && !!' + select(statusFilter)))
    await filterBy('resolved')
    await click('find ended thread in status filter', "button.classList.contains('ar-thread-card') && button.innerText.includes('已结束')", select(panel))
    await until('open owner management', () => evaluate(`(() => {
      const details = ${select(management)}
      if (!details) return false
      details.open = true
      return true
    })()`))
    await click('start archiving', "button.textContent === '归档议题'", select(panel))
    await click('confirm archive', "button.textContent === '确认归档'", select(panel))
    await until('render read-only archive', () => evaluate(`${select(panel + ' .ar-thread-head')}?.innerText.includes('已归档') && !${select(panel + ' .ar-note-form')}`))
    await click('reopen from archive', "button.textContent === '重新开启'", select(panel))
    await until('restore the reply composer', () => evaluate(`${select(panel + ' .ar-thread-head')}?.innerText.includes('进行中') && !!${select(panel + ' .ar-note-form')}`))
    console.log('PASS 35-thread search, visible row batching, and owner end/archive/reopen')
    const pollNow = () => evaluate("window.dispatchEvent(new Event('focus'))")
    const composer = target + ' [contenteditable=true]'
    const unreadBadge = '.ar-tab-title .ar-tab-count'
    const cursor = (await link(targetSessionId)).syncedSeq
    await appendHandoff(5, 'Dismiss this handoff')
    await pollNow()
    await until('show incoming handoff and unread badge before dismissal', () => evaluate(
      select(banner) + "?.textContent.includes('#5 Smoke A：') && !!" + select(unreadBadge)))
    const before = await evaluate('[' + select(composer) + '?.textContent, ' + select(unreadBadge) + '?.textContent]')
    await click('dismiss the current progress hint', "button.getAttribute('aria-label') === '关闭本次进展提示'", select(banner))
    await until('hide dismissed progress hint', () => evaluate('!' + select(banner)))
    assert.deepEqual(await evaluate('[' + select(composer) + '?.textContent, ' + select(unreadBadge) + '?.textContent]'), before)
    assert.equal((await link(targetSessionId)).syncedSeq, cursor)
    await pollNow()
    await click('return to the list after dismissal', "button.textContent.trim() === '← 返回列表'", select(panel))
    await until('reopen the thread list without the dismissed hint', () => evaluate('!' + select(banner) + ' && !!' + select(search)))
    await appendHandoff(6, 'Show a new hint for this handoff')
    await pollNow()
    await until('show the new handoff after dismissal', () => evaluate(select(banner) + "?.textContent.includes('#6 Smoke A：')"))
    console.log('PASS closing progress preserves unread badge, composer and cursor, and a later handoff shows a new hint')

    assert.equal(exceptions.length, 0, 'Uncaught browser exceptions')
    assert.equal(problems.filter(problem => /agent-relay|slots? .*not declared|missing service|skip.*incompatible|incompatible.*skip/i.test(problem)).length, 0,
      'DSH plugin service errors')
    return targetSessionId
  } finally { ws.close() }
}

await validate()
await withScratch('relay-web-smoke-', async temporary => {
  const home = join(temporary, 'dsh')
  const filesRoot = join(temporary, 'files')
  await mkdir(home, { mode: 0o700 })
  const launchDirectory = join(temporary, 'launch')
  await mkdir(launchDirectory, { mode: 0o700 })
  const userHome = join(temporary, 'user')
  await mkdir(userHome, { mode: 0o700 })
  const env = { ...process.env, HOME: userHome, TMPDIR: temporary, npm_config_cache: join(temporary, 'npm'),
    XDG_CACHE_HOME: join(temporary, 'cache'), XDG_DATA_HOME: join(temporary, 'data'), XDG_CONFIG_HOME: join(temporary, 'config') }
  delete env.AGENT_RELAY_TOKEN
  for (const key of Object.keys(env)) if (key.startsWith('DEEPSEEK_')) delete env[key]
  const processes = []
  const launch = (command, args, extra = {}) => {
    const process = spawnLogged(command, args, { cwd: command === 'dsh' ? launchDirectory : repository, env: { ...env, ...extra, DSH_HOME: home } })
    processes.unshift(process)
    return process
  }
  try {
    const tarball = await pack(temporary)
    const { version, sha256, dshVersion } = tarball
    const previous = process.env.RELAY_SMOKE_PREVIOUS_TARBALL
    const releaseFixture = 'data:text/javascript,' + encodeURIComponent('(' + installReleaseFixture + ')(' + JSON.stringify({ version, sha256, dshVersion }) + ')')
    const relay = launch(process.execPath, ['--import', releaseFixture, 'packages/server/dist/main.js'], {
      HOST: '127.0.0.1', PORT: '0', SQLITE_PATH: ':memory:', STORAGE_ROOT: join(temporary, 'storage'),
      AUTH_MODE: 'local', LOCAL_TEAM_PASSCODE: '', LOCAL_ALLOW_SELF_REGISTER: 'true', LOCAL_USERS: 'smoke_a:Smoke A,smoke_b:Smoke B,smoke_c:Smoke C',
      DEV_AUTH_BYPASS: 'false', COOKIE_SECURE: 'false', WEB_DIST_DIR: '',
    })
    const [, relayPort] = await wait(relay, /Agent Relay listening on 127\.0\.0\.1 port (\d+)/)
    const origin = 'http://127.0.0.1:' + relayPort
    const owner = await seed(origin, 'smoke_a')
    const colleague = await seed(origin, 'smoke_b')
    const recipient = await seed(origin, 'smoke_c')
    const hiddenParent = await createTask(origin, recipient.token, { title: 'Hidden Parent Task B' })
    const childTask = await createTask(origin, recipient.token, { parentTaskId: hiddenParent.id, title: 'Visible Child Task C' })
    await addTaskMember(origin, recipient.token, childTask.id, owner.user.id, 'admin')
    await addTaskMember(origin, recipient.token, childTask.id, colleague.user.id)
    const mutationTask = await createTask(origin, owner.token, { title: 'Mutation Task D' })
    const installPath = previous ? resolve(previous) : tarball.path
    const previousVersion = previous ? JSON.parse(execFileSync('tar', ['-xOzf', installPath, 'package/package.json'],
      { encoding: 'utf8' })).version : undefined
    let runtimeInstallPath = installPath
    const runtimeVersion = execFileSync('dsh', ['--version'], { encoding: 'utf8' }).trim().match(/\d+\.\d+\.\S+/u)?.[0]
    if (runtimeVersion && runtimeVersion !== dshVersion) {
      const compatibilityRoot = join(temporary, 'compatibility-package')
      await mkdir(compatibilityRoot)
      execFileSync('tar', ['-xzf', installPath, '-C', compatibilityRoot])
      const manifestPath = join(compatibilityRoot, 'package', 'package.json')
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      manifest.engines = { ...manifest.engines, dsh: runtimeVersion }
      await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
      runtimeInstallPath = join(temporary, 'local-dsh-agent-relay-' + version + '-compatible.tgz')
      execFileSync('tar', ['-czf', runtimeInstallPath, '-C', compatibilityRoot, 'package'])
      console.log('PASS DSH runtime ' + runtimeVersion + ' differs from target ' + dshVersion + '; isolated compatibility tarball used')
    }
    const install = launch('dsh', ['plugin', '--profile', 'web', 'add', runtimeInstallPath, '--ignore-scripts'])
    const installed = await Promise.race([install.result, delay(180_000, { code: 'timeout' }, { signal: exitAbort.signal, ref: false })])
    assert.equal(installed.code, 0, 'DSH plugin add failed: ' + install.logs.split('\n').slice(-12).map(safe).join('\n'))
    console.log('PASS isolated tarball install SHA-256 ' + createHash('sha256').update(await readFile(installPath)).digest('hex'))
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
    const oldServerRequests = []
    const oldServer = createServer((request, response) => {
      oldServerRequests.push(request.url)
      response.writeHead(request.url === '/healthz' ? 200 : 404, { 'Content-Type': 'text/html' })
      response.end(request.url === '/healthz' ? '{"ok":true}' : '<html>old server</html>')
    })
    oldServer.listen(0, '127.0.0.1')
    await once(oldServer, 'listening')
    const oldOrigin = 'http://127.0.0.1:' + oldServer.address().port
    const oldConfig = await call('getConfig')
    const oldChanged = await call('saveConfig', { config: { ...oldConfig.config, serverUrl: oldOrigin }, expectedFingerprint: oldConfig.fingerprint })
    const oldProbe = await call('testConnection')
    assert.equal(oldProbe.identity, 'server_upgrade_required')
    assert.equal(oldServerRequests.filter(path => path?.startsWith('/api/v2/sync/')).length, 0)
    const restored = await call('getConfig')
    await call('saveConfig', { config: { ...restored.config, serverUrl: origin, filesRoot }, expectedFingerprint: restored.fingerprint })
    oldServer.close()
    console.log('PASS v1-only origin renders server_upgrade_required and sends zero v2 sync requests')
    assert.equal((await gateway('getConfig', { sessionId: 'invalid' })).error.code, 'gateway/input-invalid')
    console.log('PASS root RPCs, credential persistence, origin isolation and strict root codec')

    async function createSession(name) {
      const path = join(temporary, name)
      await mkdir(path)
      const { workspace } = await call('create', { path }, 'workspace')
      const { sessionId } = await call('create', { workspaceId: workspace.workspaceId }, 'session')
      return { sessionId }
    }
    const session = await createSession('A')
    assert.equal((await call('status', session)).user.id, owner.user.id)
    const update = await call('checkPluginUpdate', session)
    assert.equal(update.installedVersion, previousVersion ?? version)
    assert.equal(update.update?.version, previous ? version : undefined)
    assert.equal((await call('listThreads', session)).users.length, 3)
    assert.deepEqual((await call('getSessionTurns', session)).turns, [])
    const catalog = await call('list', session, 'skills')
    for (const skill of skills) assert.ok(catalog.skills.some(item => item.name === skill), skill)
    const absent = await gateway('status', { sessionId: 'absent-relay-smoke-session' })
    assert.deepEqual(absent.value, { outcome: 'error', code: 'session_not_accessible' })
    assert.equal((await gateway('status', { ...session, extra: true })).error.code, 'gateway/input-invalid')
    const file = join(temporary, 'relay fixture.txt')
    const content = fixtureContent
    await writeFile(file, content)
    const draft = { kind: 'new', taskId: childTask.id, title: 'Relay smoke', memberIds: [colleague.user.id, recipient.user.id],
      packet: { schemaVersion: 1, conclusion: 'Confirmed by smoke', locked: ['Original boundary'],
        ask: [{ toUserIds: [colleague.user.id], text: 'Review the boundary' }],
        excerpts: [{ speaker: 'agent', label: 'External analysis', content: 'Unchecked reasoning' }] }, attachmentPaths: [file] }
    const preview = await call('prepareHandoff', { ...session, draft })
    const receipt = await call('commitHandoff', { ...session, confirmationCode: preview.confirmationCode })
    assert.equal(receipt.node.seq, 1)
    assert.equal((await gateway('commitHandoff', { ...session, confirmationCode: preview.confirmationCode })).value.code, 'confirmation_expired')
    assert.equal((await call('pollSync', session)).linked.threadId, receipt.thread.id)
    const b = await createSession('B')
    const { sessionId } = b
    const workspacePath = join(temporary, 'B')
    await writeFile(join(workspacePath, 'sample.h5ad'), 'viewerless')
    await mkdir(join(workspacePath, 'analysis'))
    await writeFile(join(workspacePath, 'analysis', 'qc.tsv'), 'sample\tcount\nA\t42\n')
    await call('saveCredential', { token: colleague.token })
    const synced = await call('syncToSession', { ...b, threadId: receipt.thread.id, mode: 'full', deliver: 'draft' })
    assert.equal(synced.downloadedFiles[0].sha256, createHash('sha256').update(content).digest('hex'))
    assert.equal(await readFile(synced.downloadedFiles[0].localPath, 'utf8'), content)
    assert.match(synced.envelopeText, /^<agent-relay-handoff /)
    const { localPath, location } = synced.downloadedFiles[0]
    assert.equal(location, 'workspace')
    assert.equal(localPath, join(workspacePath, 'relay-files', 'Relay-smoke-' + receipt.thread.id.slice(0, 6), 'relay fixture.txt'))
    assert.equal(await readFile(join(workspacePath, 'relay-files', '.gitignore'), 'utf8'), '*\n')
    assert.equal(synced.localDir, join(filesRoot, 'sessions', sessionKey(sessionId), receipt.thread.id))
    assert.deepEqual((await readdir(synced.localDir)).sort(), ['HANDOFF.md', 'envelope.json'])
    assert.equal(synced.syncedSeq, 0)
    assert.equal((await call('status', b)).linkedThread, undefined)
    assert.equal((await call('ackSyncDelivery', { ...b, ...synced.pendingAck })).syncedSeq, 1)
    assert.equal((await call('pollSync', b)).linked.behindCount, 0)
    console.log('PASS two skills, session RPCs, invalid session, strict session codec, single use and verified file sync')

    async function appendHandoff(seq, conclusion) {
      const current = (await relayRequest(origin, owner.token, '/api/v2/threads/' + receipt.thread.id)).thread
      const direct = current.members.map(member => member.userId)
      const recipients = [...new Set([...direct, ...(current.viewers ?? []).map(viewer => viewer.id)])].sort()
      const response = await relayRequest(origin, owner.token, '/api/v2/threads/' + receipt.thread.id + '/nodes', { method: 'POST', body: {
        kind: 'handoff', packet: { schemaVersion: 1, conclusion,
          ...(seq === 2 ? { supersedes: [{ targetSeq: 1, whatChanged: 'Correct the original boundary' }] } : {}) },
        expectedMemberIds: direct, expectedRecipientIds: recipients,
        expectedMembershipRevision: current.membershipRevision, expectedMountRevision: current.mountRevision,
      } })
      assert.equal(response.node.seq, seq)
    }
    await appendHandoff(2, draftConclusion)
    const { linked } = await call('pollSync', b)
    assert.deepEqual([linked.syncedSeq, linked.latestSeq, linked.behindCount], [1, 2, 1])
    let privateThread
    let openThread
    async function seedViewerThreads() {
      privateThread = await createV2Thread(origin, owner.token, { taskId: childTask.id, title: 'Smoke private viewer', memberIds: [recipient.user.id], discussionMode: 'private' })
      await appendV2Node(origin, owner.token, privateThread, { schemaVersion: 1, conclusion: 'Private viewer boundary' })
      openThread = await createV2Thread(origin, owner.token, { taskId: childTask.id, title: 'Smoke open viewer', memberIds: [recipient.user.id], discussionMode: 'open' })
      await relayRequest(origin, owner.token, '/api/v2/threads/' + openThread.id + '/tasks', { method: 'POST', body: { taskId: mutationTask.id } })
      await appendV2Node(origin, owner.token, openThread, { schemaVersion: 1, conclusion: 'Open viewer boundary' })
    }
    let audienceMutated = false
    const mutateAudience = async () => {
      if (audienceMutated) return
      audienceMutated = true
      await relayRequest(origin, owner.token, '/api/v2/threads/' + openThread.id + '/members/' + recipient.user.id, { method: 'DELETE' })
    }
    const chrome = process.env.RELAY_SMOKE_CHROME ?? (process.platform === 'darwin' ?
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'chromium')
    const browser = launch(chrome, ['--headless', '--window-size=1420,1200', '--disable-gpu', '--disable-background-networking', '--no-first-run', '--use-mock-keychain', '--no-proxy-server',
      '--no-default-browser-check', '--remote-debugging-port=0', '--user-data-dir=' + resolve(temporary, 'chrome'), 'about:blank'])
    async function inspectEdited() {
      const { files } = await call('inspectTrayFiles', { ...b, threadId: receipt.thread.id, paths: [localPath] })
      assert.equal(files[0].suggestedReplace?.modified, true)
      assert.equal(files[0].suggestedReplace.versionNo, 1)
    }
    async function seedThreadList() {
      for (let index = 1; index <= 35; index++) {
        const seeded = await createV2Thread(origin, colleague.token, { taskId: childTask.id, title: '列表样例 ' + String(index).padStart(2, '0') })
        assert.equal(seeded.tasks[0].taskId, childTask.id)
      }
    }
    const screenshotDirectory = process.env.RELAY_SMOKE_SCREENSHOT_DIR
    const newSessionId = await browserSmoke(browser, launchUrl, receipt.thread, filesRoot, sessionId, appendHandoff, localPath, workspacePath, inspectEdited, seedThreadList, seedViewerThreads, version, previousVersion,
      () => privateThread, () => openThread, mutateAudience, screenshotDirectory)
    if (previous) return
    const files = await call('getThreadFiles', { ...b, threadId: receipt.thread.id })
    assert.equal(files.items.find(file => file.filename === 'relay fixture.txt').versionNo, 2)
    const detail = await call('getThreadDetail', { ...b, threadId: receipt.thread.id })
    assert.ok(detail.nodes.find(node => node.seq === 4).packet.refs[0].path.endsWith('relay-files'))
    assert.equal((await call('status', { sessionId: newSessionId })).linkedThread.threadId, receipt.thread.id)
    const c = await createSession('C')
    await call('saveCredential', { token: recipient.token })
    const pull = { ...c, threadId: receipt.thread.id, mode: 'full', deliver: 'draft' }
    const latest = await call('syncToSession', pull)
    assert.equal(latest.downloadedFiles.length, 3)
    assert.deepEqual(await readFile(latest.downloadedFiles.find(file => file.filename === 'measurements.bin').localPath), picked)
    assert.equal(await readFile(latest.downloadedFiles.find(file => file.filename === 'sample.h5ad').localPath, 'utf8'), 'viewerless')
    assert.ok(detail.nodes.find(node => node.seq === 4).packet.refs.some(ref => ref.path === join(workspacePath, 'analysis')))
    assert.deepEqual(await readdir(join(filesRoot, '.browser-staged')), [])
    console.log('PASS embedded tree, folder reference, local picker, exact multi-chunk and viewerless server bytes, stage cleanup')
    const current = latest.downloadedFiles.find(file => file.filename === 'relay fixture.txt')
    assert.equal(await readFile(current.localPath, 'utf8'), 'B edit')
    assert.equal(current.location, 'workspace')
    assert.equal((await call('status', c)).linkedThread, undefined)
    await call('ackSyncDelivery', { ...c, ...latest.pendingAck })
    await writeFile(current.localPath, 'C edit')
    const again = await call('syncToSession', pull)
    const alternate = again.downloadedFiles.find(file => file.fileId === current.fileId)
    assert.equal(await readFile(alternate.conflictSavedAs, 'utf8'), 'B edit')
    assert.equal(await readFile(current.localPath, 'utf8'), 'C edit')
    assert.doesNotMatch(web.logs, /skip.*incompatible|incompatible.*skip/i)
    console.log('PASS zero incompatible bundle skips')
    console.log('PASS C sync only latest files, preserve C edit and gate draft acknowledgement')
    console.log('PASS live DSH browser clicked footer and thread, rendered boundary, nodes, picker and handoff quote, and created, linked and opened a new session with zero uncaught exceptions')
  } finally {
    for (const process of processes) await stop(process)
  }
})
console.log('PASS temporary processes and profiles cleaned up')
