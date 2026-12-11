import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { RelayError } from './api.js'
import { threadId } from './contracts.js'
import { downloadFile, attachmentsByNode, expandPath, inspectAttachments, withStagedAttachments } from './files.js'
import { readTurns } from './history.js'
import { atomicWrite, createLinks, privateDirectory, serialize } from './links.js'
import { fileResponseSchema, markReadSchema, nodeResponseSchema, nodesResponseSchema, renderHandoffMarkdown,
  renderRelayContextEnvelope, syncSummarySchema, threadDetailResponseSchema, threadResponseSchema,
  threadsResponseSchema, usersResponseSchema } from './protocol.js'
import { createSettings } from './settings.js'

const threadsPath = '/api/v1/threads'
const pathFor = id => threadsPath + '/' + encodeURIComponent(threadId.parse(id))
const previewLifetime = 300_000
const privacyNotice = '议题成员可查看结论、摘录和附件。请核对接收范围，并删除凭据、私聊及无关内容。'
const withoutPath = ({ filename, sizeBytes, sha256 }) => ({ filename, sizeBytes, sha256 })
const ok = value => ({ outcome: 'ok', ...value })

async function retryWrite(run, signal) {
  try { return await run() }
  catch (error) {
    signal.throwIfAborted()
    if (error.code !== 'server_unavailable') throw error
    return run()
  }
}

export function createRuntime(ctx, raw, reference, fetcher = fetch) {
  const settings = createSettings({ raw, getCredentials: () => ctx.get('credentials'), reference,
    getEditor: () => ctx.get('configEditor'), entry: ctx.fiber?.entry, fetcher })
  const { config, api } = settings
  const root = expandPath(config.filesRoot)
  const links = createLinks(root)
  const confirmations = new Map()
  const getLink = async sessionId => (await links.read())[sessionId]
  const synced = (link, id) => link?.threadId === id ? link.syncedSeq : 0
  const detail = (id, signal, token) => api.json(pathFor(id), threadDetailResponseSchema, { signal, token })
  const markRead = (id, seq, signal, token) => retryWrite(() => api.json(pathFor(id) + '/read', markReadSchema,
    { signal, token, method: 'POST', json: { lastReadSeq: seq } }), signal)
  const listUsers = async (signal) => (await api.json('/api/v1/users', usersResponseSchema, { signal })).users
  const linkThread = (sessionId, thread, seq, localDir) => links.write(sessionId, {
    threadId: thread.id, threadTitle: thread.title, syncedSeq: seq, localDir,
  })

  async function resolveAgent(sessionId, signal) {
    signal.throwIfAborted()
    let agent
    try { ({ agent } = await ctx.sessionController.resolveAgent(sessionId)) }
    catch { signal.throwIfAborted() }
    signal.throwIfAborted()
    if (!agent || ctx.agents.get(agent.id) !== agent) throw new RelayError('session_not_accessible')
    return agent
  }

  async function prepare(agent, draft, signal) {
    const account = await settings.me(signal)
    const [users, existing] = await Promise.all([listUsers(signal), draft.kind === 'append' ? detail(draft.threadId, signal) : undefined])
    if (existing?.thread.status === 'archived') throw new RelayError('thread_archived')
    const title = existing?.thread.title ?? draft.title
    const ids = [...new Set(existing ? existing.thread.members.map(item => item.userId) : draft.memberIds ?? [])]
      .filter(id => id !== account.id)
    const recipients = ids.map(id => users.find(user => user.id === id) ?? existing?.thread.members.find(item => item.userId === id)?.user)
    if (recipients.some(user => !user)) throw new RelayError('invalid_recipient')
    const targetIds = [...(draft.mentions ?? []), ...(draft.packet.ask ?? []).flatMap(ask => ask.toUserIds ?? [])]
    if (targetIds.some(id => id !== account.id && !ids.includes(id))) throw new RelayError('invalid_recipient')
    const cwd = ctx.get('workingDirectory')?.get(agent.session) ?? homedir()
    const attachments = await inspectAttachments(draft.attachmentPaths, cwd, signal)
    const preview = { title, recipients, conclusion: draft.packet.conclusion, excerptsCount: draft.packet.excerpts?.length ?? 0,
      attachments: attachments.map(withoutPath), privacyNotice }
    return { agent, draft, accountId: account.id, existingMembers: ids.sort(), attachments, preview,
      key: randomUUID(), expires: Date.now() + previewLifetime }
  }

  async function commit(plan, signal) {
    const { agent, draft, attachments, key } = plan
    if (plan.expires <= Date.now()) throw new RelayError('confirmation_expired')
    const sessionId = agent.session.id
    await privateDirectory(root, { recursive: true })
    return serialize(join(root, '.session-' + sessionId), () => withStagedAttachments(root, attachments, signal, async staged => {
      if (ctx.agents.get(agent.id) !== agent) throw new RelayError('session_not_accessible')
      // Keep every request in this write under the identity that approved the preview.
      const token = await settings.resolveToken()
      const account = await settings.me(signal, token)
      if (account.id !== plan.accountId || !token) throw new RelayError('confirmation_expired')
      if (draft.kind === 'append') {
        const { thread } = await api.json(pathFor(draft.threadId), threadDetailResponseSchema, { signal, token })
        const ids = thread.members.map(member => member.userId).filter(id => id !== account.id).sort()
        if (thread.title !== plan.preview.title || JSON.stringify(ids) !== JSON.stringify(plan.existingMembers)) {
          throw new RelayError('confirmation_expired')
        }
      }
      const base = { kind: 'handoff', packet: draft.packet,
        ...(draft.kind === 'append' && draft.replyToSeq !== undefined ? { replyToSeq: draft.replyToSeq } : {}),
        mentions: [...new Set([...(draft.mentions ?? []), ...(draft.packet.ask ?? []).flatMap(ask => ask.toUserIds ?? [])])],
      }
      const inline = draft.kind === 'new' && !staged.length
      const created = draft.kind === 'new' ? await retryWrite(() => api.json(threadsPath, threadResponseSchema, {
        signal, token, method: 'POST', key: inline ? key : key + '-thread', json: { title: draft.title, memberIds: draft.memberIds,
          ...(inline ? { initialNode: base } : {}) },
      }), signal) : undefined
      const id = created?.thread.id ?? draft.threadId
      const path = pathFor(id)
      const fileIds = []
      for (const [index, file] of staged.entries()) {
        const uploaded = await retryWrite(async () => {
          const stream = file.stream()
          try { return await api.json(path + '/files', fileResponseSchema, { signal, token, method: 'POST',
            key: key + '-file-' + index, upload: { ...file, stream } }) }
          finally { stream.destroy() }
        }, signal)
        if (uploaded.file.sha256 !== file.sha256 || uploaded.file.sizeBytes !== file.sizeBytes) throw new RelayError('attachment_checksum_mismatch')
        fileIds.push(uploaded.file.id)
      }
      const appended = inline ? undefined : await retryWrite(() => api.json(path + '/nodes', nodeResponseSchema,
        { signal, token, method: 'POST', key, json: { ...base, fileIds } }), signal)
      const result = await api.json(path, threadDetailResponseSchema, { signal, token })
      const node = appended?.node ?? result.nodes.find(item => item.seq === created.thread.latestSeq)
      if (!node || node.kind !== 'handoff') throw new RelayError('server_protocol')
      await linkThread(sessionId, result.thread, node.seq, join(root, id))
      return { thread: result.thread, node }
    }))
  }

  async function syncToSession(request, signal) {
    const { sessionId, targetSessionId = sessionId, threadId: id, mode = 'full', deliver = 'draft' } = request
    if (targetSessionId !== sessionId) await resolveAgent(targetSessionId, signal)
    return serialize(join(root, '.session-' + targetSessionId), () => serialize(join(root, id), async () => {
      const token = await settings.resolveToken()
      if (!token) throw new RelayError('credential_missing')
      const { thread, nodes: history } = await detail(id, signal, token)
      const since = mode === 'delta' ? synced(await getLink(targetSessionId), id) : 0
      const fromSeq = since + 1
      const toSeq = thread.latestSeq
      const { nodes } = await api.json(pathFor(id) + '/nodes?' + new URLSearchParams({ sinceSeq: String(since), kind: 'handoff' }),
        nodesResponseSchema, { signal, token })
      const localDir = await privateDirectory(root, { recursive: true }).then(() => privateDirectory(join(root, id)))
      const retained = nodes.filter(node => node.seq <= toSeq)
      const allFiles = attachmentsByNode(history)
      const fileIds = new Set([...retained.flatMap(node => node.files.map(file => file.id)), ...thread.liveState.latestFiles.map(file => file.fileId)])
      const downloadedFiles = []
      for (const fileId of fileIds) {
        const file = allFiles.get(fileId)
        if (!file) throw new RelayError('server_protocol')
        downloadedFiles.push(await downloadFile(api, file, localDir, signal, token))
      }
      const localFilePaths = Object.fromEntries(downloadedFiles.map(file => [file.fileId, file.localPath]))
      const envelope = { thread: { id, title: thread.title, liveState: thread.liveState }, nodes: retained, mode, fromSeq, toSeq, localFilePaths }
      const envelopeText = renderRelayContextEnvelope(envelope)
      await atomicWrite(join(localDir, 'HANDOFF.md'), renderHandoffMarkdown(envelope))
      await atomicWrite(join(localDir, 'envelope.json'), JSON.stringify({ ...envelope, envelopeText }, null, 2) + '\n')
      signal.throwIfAborted()
      if (deliver === 'prompt') {
        const receipt = await ctx.sessionController.prompt({ sessionId: targetSessionId, requestId: randomUUID(),
          mode: 'queue', content: [{ type: 'text', text: envelopeText }] }, signal)
        if (receipt?.accepted !== true) throw new RelayError('prompt_rejected')
      }
      await linkThread(targetSessionId, thread, toSeq, localDir)
      await markRead(id, toSeq, signal, token)
      const quoteSummary = { label: '议题交接', title: thread.title, detail: '#' + fromSeq + '–#' + toSeq,
        body: thread.liveState.latestConclusion ?? '' }
      return { threadId: id, title: thread.title, fromSeq, toSeq, syncedSeq: toSeq, localDir,
        downloadedFiles, envelopeText, quoteSummary, delivered: deliver }
    }))
  }

  const session = {
    async status({ sessionId }, signal) {
      const { bound } = await settings.credential()
      let user
      if (bound) {
        try { user = await settings.me(signal) }
        catch { signal.throwIfAborted() }
      }
      return { protocol: 1, configured: bound, serverUrl: config.serverUrl, pollIntervalSeconds: config.pollIntervalSeconds,
        user, linkedThread: await getLink(sessionId) }
    },
    async listThreads(_request, signal) {
      const [{ threads }, users, local] = await Promise.all([api.json(threadsPath, threadsResponseSchema, { signal }), listUsers(signal), links.read()])
      return { threads, users, links: local }
    },
    async getThreadDetail(request, signal) {
      const result = await detail(request.threadId, signal)
      return { ...result, syncedSeq: synced(await getLink(request.sessionId), request.threadId) }
    },
    async pollSync({ sessionId }, signal) {
      const link = await getLink(sessionId)
      const summary = await api.json('/api/v1/sync/summary?' + new URLSearchParams({ threadIds: link?.threadId ?? '' }), syncSummarySchema, { signal })
      const thread = summary.threads.find(item => item.threadId === link?.threadId)
      const linked = thread && { threadId: thread.threadId, title: thread.title, status: thread.status,
        latestSeq: thread.latestSeq, syncedSeq: link.syncedSeq, behindCount: Math.max(0, thread.latestSeq - link.syncedSeq), latestNode: thread.latestNode }
      return { totalUnreadThreads: summary.totalUnreadThreads, totalUnreadNodes: summary.totalUnreadNodes, linked }
    },
    async getSessionTurns({ sessionId, limit = 20 }, signal) {
      return { turns: await readTurns(ctx, sessionId, limit, signal) }
    },
    async postNote(request, signal) {
      const { bodyText, replyToSeq } = request
      const key = request.idempotencyKey ?? randomUUID()
      const token = await settings.resolveToken()
      if (!token) throw new RelayError('credential_missing')
      return retryWrite(() => api.json(pathFor(request.threadId) + '/nodes', nodeResponseSchema,
        { signal, token, method: 'POST', key, json: { kind: 'note', bodyText, replyToSeq } }), signal)
    },
    async prepareHandoff({ draft }, signal, agent) {
      const plan = await prepare(agent, draft, signal)
      for (const [code, previous] of confirmations) if (previous.expires <= Date.now()) confirmations.delete(code)
      if (confirmations.size >= 128) throw new RelayError('too_many_previews')
      const confirmationCode = randomUUID()
      confirmations.set(confirmationCode, plan)
      return { confirmationCode, idempotencyKey: plan.key, expiresInSeconds: 300, preview: plan.preview }
    },
    async commitHandoff({ confirmationCode }, signal, agent) {
      const plan = confirmations.get(confirmationCode)
      if (plan?.agent !== agent) throw new RelayError('confirmation_expired')
      confirmations.delete(confirmationCode)
      return commit(plan, signal)
    },
    syncToSession,
  }

  return { settings, session, prepare, commit, getLink, resolveAgent, ok }
}
