#!/usr/bin/env node
import { text } from 'node:stream/consumers'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parseArgs } from 'node:util'
import { randomUUID } from 'node:crypto'
import { handoffPacketV1Schema, renderRelayContextEnvelope } from '@local/agent-relay-shared'

async function main() {
  const { positionals: [command, target], values: opts } = parseArgs({
    allowPositionals: true, options: {
      server: { type: 'string' }, token: { type: 'string' }, since: { type: 'string' },
      out: { type: 'string' }, json: { type: 'string' }, file: { type: 'string', multiple: true },
      replaces: { type: 'string', multiple: true }, 'file-note': { type: 'string', multiple: true },
    },
  })
  const path = process.env.RELAY_CONFIG_PATH || join(homedir(), '.config/agent-relay/config.json')
  const login = command === 'auth' && target === 'login'
  if (login && (!opts.server || !opts.token)) throw Error('Expected --server and --token')
  const config = login ? { server: new URL(opts.server).origin, token: opts.token } : JSON.parse(await readFile(path, 'utf8'))
  async function request(route, body = undefined, headers = {}) {
    const mutation = body !== undefined
    const init = { method: mutation ? 'POST' : 'GET', body, duplex: 'half',
      headers: { Authorization: 'Bearer ' + config.token, ...(mutation && { 'Idempotency-Key': randomUUID() }), ...headers } }
    const response = await fetch(config.server + '/api/v2/' + route, { ...init, redirect: 'error' })
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300)
      const hint = response.status === 410 || detail.includes('draft_file_unavailable') ? ' 请重新上传文件并运行 relay draft。'
        : response.status === 409 ? ' 请重新运行 relay pull，核对最新交接、文件版本和可见成员后重试。' : ''
      throw Error('Relay HTTP ' + response.status + ' ' + detail + hint)
    }
    return response
  }
  if (login) {
    const response = await request('me')
    const { user } = await response.json()
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const temp = path + '.' + randomUUID()
    await writeFile(temp, JSON.stringify({ ...config, account: user.id }), { mode: 0o600, flag: 'wx' })
    await rename(temp, path)
    console.log(user.username, response.headers.get('X-Relay-Token-Scope') ?? 'unknown scope')
    return
  }
  if (!target || !/^[\w-]+$/.test(target)) throw Error('Expected a thread ID')
  const route = 'threads/' + target
  if (command === 'pull') {
    const since = Number(opts.since ?? 0)
    if (!Number.isSafeInteger(since) || since < 0) throw Error('Invalid --since')
    const { thread, handoffs, openRequestsForMe } = await (await request(route + '/handoff-context?sinceSeq=' + since)).json()
    const localFilePaths = Object.create(null)
    if (opts.out) {
      await mkdir(opts.out, { recursive: true })
      for (const file of thread.liveState.latestFiles) {
        if (!/^[\w-]+$/.test(file.fileId)) throw Error('Invalid file ID')
        const dest = join(opts.out, file.fileId + '-' + basename(file.filename))
        const response = await request(route + '/files/' + file.fileId)
        await pipeline(response.body, createWriteStream(dest, { flags: 'wx', mode: 0o600 }))
        localFilePaths[file.fileId] = dest
      }
    }
    console.log(renderRelayContextEnvelope({ thread, nodes: handoffs, mode: since ? 'delta' : 'full',
      fromSeq: since + 1, toSeq: thread.latestHandoffSeq, localFilePaths }))
    for (const item of openRequestsForMe) console.log(`待我处理 #${item.nodeSeq} · ${item.requesterName} · ${JSON.stringify(item.promptText)}`)
    return
  }
  if (command !== 'draft' || !opts.json) throw Error('Expected pull or draft THREAD --json FILE')
  const input = JSON.parse(opts.json === '-' ? await text(process.stdin) : await readFile(opts.json, 'utf8'))
  const packet = handoffPacketV1Schema.parse(input.packet ?? input)
  const attachments = []
  const paths = opts.file ?? []
  if (paths.length > 10 || [opts.replaces, opts['file-note']].some(values => values?.length > paths.length)) throw Error('最多 10 个文件，替换和备注按文件顺序对应')
  for (const [i,path] of paths.entries()) {
    const response = await request(route + '/files', createReadStream(path), {
      'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(basename(path)),
    })
    attachments.push({ fileId: (await response.json()).file.id, replacesFileId: opts.replaces?.[i] || undefined, note: opts['file-note']?.[i] || undefined })
  }
  const body = { threadId: target, baseLatestHandoffSeq: input.baseLatestHandoffSeq ?? 0, packet, requestTargets: input.requestTargets, mentions: input.mentions, ...(attachments.length > 1 ? { attachments } : { attachment: attachments[0] }) }
  const response = await request('drafts', JSON.stringify(body), { 'Content-Type': 'application/json' })
  console.log((await response.json()).reviewUrl)
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })
