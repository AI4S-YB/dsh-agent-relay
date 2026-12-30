import { randomUUID } from 'node:crypto'
import { isAbsolute, join, relative, sep } from 'node:path'
import { RelayError } from './api.js'
import { conflictDetails, downloadChunkSize, maxAttachmentBytes, threadId } from './contracts.js'
import { browserStaging, listWorkspaceDir, cachedFile, readCachedChunk, saveFiles, inspectTrayFiles, expandPath, inspectAttachments, withStagedAttachments } from './files.js'
import { readTurns } from './history.js'
import { atomicWrite, createLinks, privateDirectory, serialize, sessionKey } from './links.js'
import { compatibleUpdate, installedVersion, pluginReleaseSchema, runningDshVersion } from './plugin-release.js'
import { v2InboxResponseSchema, withdrawalSchema, fileResponseSchema, markReadSchema, v2NodeResponseSchema, renderHandoffMarkdown,
  renderRelayContextEnvelope, sessionSyncSummarySchema, syncSummarySchema, v2ThreadDetailResponseSchema, v2ThreadResponseSchema,
  v2ThreadsResponseSchema, v2TasksListResponseSchema, taskAudienceSchema, usersResponseSchema, threadFilesResponseSchema, versionConflictTipSchema,
  audienceConflictDetailsSchema } from './protocol.js'
import { createSettings } from './settings.js'

const threadsPath = '/api/v2/threads'
const pathFor = id => threadsPath + '/' + encodeURIComponent(threadId.parse(id))
const previewLifetime = 300_000
const downloadLifetime = 300_000
const privacyNotice = '议题成员及所属任务（含上级任务）可见成员可查看结论、摘录、附件和引用路径。引用不复制内容。请核对接收范围，并删除凭据、私聊及无关内容。'
const sessionDir = (root, sessionId, id) => join(root, 'sessions', sessionKey(sessionId), threadId.parse(id))
const sortedIds = ids => JSON.stringify([...new Set(ids)].sort())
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
  const downloads = new Map()
  const browser = browserStaging(root)
  const getLink = links.read
  const pending = new WeakMap()
  const lock = sessionId => join(root, 'links', sessionKey(sessionId))
  const cwd = agent => {
    try {
      const directory = ctx.get('workingDirectory')
      if (directory?.host?.(agent.session)) return null
      return directory?.get(agent.session) ?? null
    } catch { return null }
  }
  const page = (id, query, signal, token) => {
    const params = new URLSearchParams(Object.entries(query).filter(([, value]) => value !== undefined))
    return api.json(pathFor(id) + '/files?' + params, threadFilesResponseSchema, { signal, token })
  }
  async function vault(id, snapshotSeq, signal, token) {
    const files = new Map()
    let cursor
    do {
      const result = await page(id, { view: 'all', snapshotSeq, limit: 200, cursor }, signal, token)
      if (result.snapshotSeq !== snapshotSeq || result.nextCursor && result.nextCursor === cursor) throw new RelayError('server_protocol')
      for (const file of result.items) files.set(file.fileId, file)
      cursor = result.nextCursor
    } while (cursor)
    return files
  }
  const synced = (link, id) => link?.threadId === id ? link.syncedSeq : 0
  const detail = (id, signal, token) => api.json(pathFor(id), v2ThreadDetailResponseSchema, { signal, token })
  const markRead = (id, seq, signal, token) => retryWrite(() => api.json(pathFor(id) + '/read', markReadSchema,
    { signal, token, method: 'POST', json: { lastReadSeq: seq } }), signal)
  const listUsers = async (signal) => (await api.json('/api/v2/users', usersResponseSchema, { signal })).users
  const listTasks = async signal => api.json('/api/v2/tasks', v2TasksListResponseSchema, { signal })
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
    const [account, users, source] = await Promise.all([
      settings.me(signal), listUsers(signal), draft.kind === 'append' ? detail(draft.threadId, signal) : listTasks(signal),
    ])
    const activeUsers = new Map(users.map(user => [user.id, user]))
    let existing
    let tasks
    let title
    let discussionMode
    let expectedMemberIds
    let expectedRecipientIds
    let expectedMembershipRevision
    let expectedMountRevision
    let recipients
    let viewers
    let willAutoJoin = false
    let taskScopeNotice
    if (draft.kind === 'new') {
      tasks = source.tasks
      const task = tasks.find(item => item.id === draft.taskId)
      if (!task) throw new RelayError('invalid_task')
      const memberIds = [...new Set(draft.memberIds ?? [])]
      if (memberIds.some(id => id !== account.id && !activeUsers.has(id))) throw new RelayError('invalid_recipient')
      const targetIds = [...(draft.mentions ?? []), ...(draft.packet.ask ?? []).flatMap(ask => ask.toUserIds ?? [])]
      if (targetIds.some(id => id !== account.id && !memberIds.includes(id))) throw new RelayError('invalid_recipient')
      title = draft.title
      discussionMode = draft.discussionMode ?? 'private'
      expectedMemberIds = [...new Set([...memberIds, account.id])].sort()
      if (draft.expectedMemberIds && sortedIds(draft.expectedMemberIds) !== sortedIds(expectedMemberIds)) throw new RelayError('audience_changed')
      recipients = memberIds.filter(id => id !== account.id).map(id => activeUsers.get(id)).filter(Boolean)
      const { members } = await api.json('/api/v2/tasks/' + encodeURIComponent(task.id), taskAudienceSchema, { signal })
      const inherited = draft.expectedRecipientIds ?? members.map(member => member.userId).filter(id => activeUsers.has(id))
      expectedRecipientIds = [...new Set([...expectedMemberIds, ...inherited])].sort()
      viewers = expectedRecipientIds.filter(id => !expectedMemberIds.includes(id)).map(id => activeUsers.get(id)).filter(Boolean)
      if (viewers.length + expectedMemberIds.length !== expectedRecipientIds.length) throw new RelayError('audience_changed')
      tasks = [{ taskId: task.id, title: task.title }]
      taskScopeNotice = '所属任务「' + task.title + '」及其上级任务成员也可查看与下载' +
        (discussionMode === 'open' ? '，首次发言将自动加入直属成员' : '') + '。'
    } else {
      existing = source
      if (existing.thread.status === 'archived') throw new RelayError('thread_archived')
      if (!existing.thread.capabilities.canAppendHandoff) throw new RelayError('read_only_thread')
      const directMemberIds = existing.thread.members.map(member => member.userId)
      const viewerUsers = existing.thread.viewers ?? []
      expectedMemberIds = [...new Set(directMemberIds)].sort()
      expectedRecipientIds = [...new Set([...directMemberIds, ...viewerUsers.map(user => user.id)])].sort()
      expectedMembershipRevision = existing.thread.membershipRevision
      expectedMountRevision = existing.thread.mountRevision
      if (draft.expectedMemberIds && sortedIds(draft.expectedMemberIds) !== sortedIds(expectedMemberIds)) throw new RelayError('audience_changed')
      if (draft.expectedRecipientIds && sortedIds(draft.expectedRecipientIds) !== sortedIds(expectedRecipientIds)) throw new RelayError('audience_changed')
      if (draft.expectedMembershipRevision !== undefined && draft.expectedMembershipRevision !== expectedMembershipRevision) throw new RelayError('audience_changed')
      if (draft.expectedMountRevision !== undefined && draft.expectedMountRevision !== expectedMountRevision) throw new RelayError('audience_changed')
      const activeIds = new Set(users.map(user => user.id))
      const allowed = existing.thread.discussionMode === 'private'
        ? new Set(directMemberIds) : new Set(expectedRecipientIds.filter(id => activeIds.has(id)))
      const targetIds = [...(draft.mentions ?? []), ...(draft.packet.ask ?? []).flatMap(ask => ask.toUserIds ?? [])]
      if (targetIds.some(id => !allowed.has(id))) throw new RelayError('invalid_recipient')
      title = existing.thread.title
      discussionMode = existing.thread.discussionMode
      recipients = existing.thread.members.filter(member => member.userId !== account.id)
        .map(member => activeUsers.get(member.userId) ?? member.user).filter(Boolean)
      viewers = viewerUsers.filter(user => user.id !== account.id)
      tasks = existing.thread.tasks.map(task => ({ taskId: task.taskId, title: task.title }))
      willAutoJoin = discussionMode === 'open' && !directMemberIds.includes(account.id)
      expectedRecipientIds = [...expectedRecipientIds]
    }
    const items = draft.attachments ?? draft.attachmentPaths?.map(path => ({ path }))
    const workspace = cwd(agent)
    if (items) await browser.check(items.map(item => item.path), workspace, agent)
    const attachments = await inspectAttachments(items, workspace, signal)
    const files = existing && attachments.some(item => item.replacesFileId)
      ? await vault(existing.thread.id, existing.thread.latestSeq, signal) : new Map()
    const previews = attachments.map(({ path, ...file }) => {
      if (!file.replacesFileId) return file
      const prior = files.get(file.replacesFileId)
      if (!prior) throw new RelayError('invalid_attachment')
      const latest = [...files.values()].filter(row => row.artifactId === prior.artifactId)
        .sort((a, b) => b.versionNo - a.versionNo)[0]
      file.replacesLabel = prior.filename + ' v' + prior.versionNo
      file.unchanged = file.sha256 === prior.sha256
      if (latest.fileId !== prior.fileId) {
        const { fileId, filename, versionNo, nodeSeq, nodeKind, uploadedBy, createdAt } = latest
        file.staleTip = versionConflictTipSchema.parse({ fileId, filename, versionNo, nodeSeq, nodeKind, uploadedBy,
          createdAt, authorDisplayName: latest.author.displayName })
      }
      return file
    })
    const preview = { title, discussionMode, tasks, hasHiddenTasks: existing?.thread.hasHiddenTasks ?? false,
      recipients, viewers, willAutoJoin, ...(taskScopeNotice ? { taskScopeNotice } : {}),
      conclusion: draft.packet.conclusion, excerptsCount: draft.packet.excerpts?.length ?? 0,
      attachments: previews, totalAttachmentBytes: attachments.reduce((sum, item) => sum + item.sizeBytes, 0),
      refs: draft.packet.refs ?? [], privacyNotice }
    return { agent, draft, accountId: account.id, expectedMemberIds, expectedRecipientIds,
      expectedMembershipRevision, expectedMountRevision, attachments, preview, discussionMode,
      key: randomUUID(), expires: Date.now() + previewLifetime }
  }

  async function commit(plan, signal) {
    const { agent, draft, attachments, key } = plan
    if (plan.expires <= Date.now()) throw new RelayError('confirmation_expired')
    const sessionId = agent.session.id
    await privateDirectory(root, { recursive: true })
    return serialize(lock(sessionId), async () => {
      if (ctx.agents.get(agent.id) !== agent) throw new RelayError('session_not_accessible')
      const token = await settings.resolveToken()
      const account = await settings.me(signal, token)
      if (account.id !== plan.accountId || !token) throw new RelayError('confirmation_expired')
      let pinned
      if (draft.kind === 'append') {
        pinned = await api.json(pathFor(draft.threadId), v2ThreadDetailResponseSchema, { signal, token })
        const thread = pinned.thread
        if (thread.status === 'archived') throw new RelayError('thread_archived')
        if (!thread.capabilities.canAppendHandoff) throw new RelayError('read_only_thread')
        if (thread.title !== plan.preview.title || thread.discussionMode !== plan.preview.discussionMode) {
          throw new RelayError('confirmation_expired')
        }
        const currentMemberIds = [...new Set(thread.members.map(member => member.userId))].sort()
        const currentRecipientIds = [...new Set([...currentMemberIds, ...(thread.viewers ?? []).map(user => user.id)])].sort()
        let reason
        if (thread.membershipRevision !== plan.expectedMembershipRevision) reason = 'membership'
        else if (thread.mountRevision !== plan.expectedMountRevision) reason = 'mounts'
        else if (sortedIds(currentMemberIds) !== sortedIds(plan.expectedMemberIds)) reason = 'members'
        else if (sortedIds(currentRecipientIds) !== sortedIds(plan.expectedRecipientIds)) reason = 'recipients'
        if (reason) {
          const error = new RelayError('audience_changed')
          error.audienceConflict = audienceConflictDetailsSchema.parse({ reason,
            currentMembershipRevision: thread.membershipRevision, currentMountRevision: thread.mountRevision,
            currentMemberIds, currentRecipientIds })
          throw error
        }
      }
      return withStagedAttachments(root, attachments, signal, async staged => {
        const mentions = [...new Set([...(draft.mentions ?? []), ...(draft.packet.ask ?? []).flatMap(ask => ask.toUserIds ?? [])])]
        const base = { kind: 'handoff', packet: draft.packet, expectedMemberIds: plan.expectedMemberIds,
          ...(draft.kind === 'append' && draft.replyToSeq !== undefined ? { replyToSeq: draft.replyToSeq } : {}), mentions }
        const inline = draft.kind === 'new' && !staged.length
        const created = draft.kind === 'new' ? await retryWrite(() => api.json(threadsPath, v2ThreadResponseSchema, {
          signal, token, method: 'POST', key: inline ? key : key + '-thread', json: {
            taskId: draft.taskId, title: draft.title, ...(draft.memberIds ? { memberIds: draft.memberIds } : {}),
            discussionMode: plan.discussionMode, expectedRecipientIds: plan.expectedRecipientIds, ...(inline ? { initialNode: base } : {}),
          },
        }), signal).catch(error => {
          const audience = audienceConflictDetailsSchema.safeParse(error.details)
          if (error.code === 'audience_changed' && audience.success) error.audienceConflict = audience.data
          throw error
        }) : undefined
        const id = created?.thread.id ?? draft.threadId
        const path = pathFor(id)
        const uploadedFiles = []
        for (const [index, file] of staged.entries()) {
          const uploaded = await retryWrite(async () => {
            const stream = file.stream()
            try { return await api.json(path + '/files', fileResponseSchema, { signal, token, method: 'POST',
              key: key + '-file-' + index, upload: { ...file, stream } }) }
            finally { stream.destroy() }
          }, signal)
          if (uploaded.file.sha256 !== file.sha256 || uploaded.file.sizeBytes !== file.sizeBytes) throw new RelayError('attachment_checksum_mismatch')
          uploadedFiles.push({ fileId: uploaded.file.id, replacesFileId: file.replacesFileId, note: file.note })
        }
        let appended
        if (!inline) {
          const thread = created?.thread ?? pinned?.thread
          const currentMemberIds = thread ? [...new Set(thread.members.map(member => member.userId))].sort() : plan.expectedMemberIds
          const currentRecipientIds = thread ? [...new Set([...currentMemberIds, ...(thread.viewers ?? []).map(user => user.id)])].sort() : plan.expectedRecipientIds
          const nodeBody = { ...base, attachments: uploadedFiles,
            expectedRecipientIds: currentRecipientIds,
            expectedMembershipRevision: thread?.membershipRevision ?? plan.expectedMembershipRevision,
            expectedMountRevision: thread?.mountRevision ?? plan.expectedMountRevision,
          }
          appended = await retryWrite(() => api.json(path + '/nodes', v2NodeResponseSchema,
            { signal, token, method: 'POST', key, json: nodeBody }), signal).catch(error => {
            const details = conflictDetails.safeParse(error.details)
            if (error.code === 'version_conflict' && details.success) {
              const attachmentIndex = uploadedFiles.findIndex(file => file.fileId === details.data.fileId &&
                file.replacesFileId === details.data.expectedFileId)
              if (attachmentIndex >= 0) error.conflict = { ...details.data, attachmentIndex }
            }
            const audience = audienceConflictDetailsSchema.safeParse(error.details)
            if (error.code === 'audience_changed' && audience.success) {
              error.audienceConflict = audience.data
              if (created) error.createdThreadId = created.thread.id
            }
            throw error
          })
        }
        const result = await api.json(path, v2ThreadDetailResponseSchema, { signal, token })
        const node = appended?.node ?? result.nodes.find(item => item.seq === created?.thread.latestSeq)
        if (!node || node.kind !== 'handoff') throw new RelayError('server_protocol')
        const previous = synced(await getLink(sessionId), id)
        const hasHandoffGap = result.nodes.some(item => item.kind === 'handoff' && item.seq > previous && item.seq < node.seq)
        const through = hasHandoffGap ? previous : Math.max(previous, node.seq)
        await linkThread(sessionId, result.thread, through, sessionDir(root, sessionId, id))
        if (pending.get(agent)?.thread.id !== id) pending.delete(agent)
        await browser.committed(attachments, agent).catch(() => {})
        return { thread: result.thread, node, autoJoined: Boolean(appended?.autoJoined) }
      })
    })
  }

  async function acknowledge(sessionId, delivery, signal) {
    const { thread, toSeq, localDir } = delivery
    signal.throwIfAborted()
    const { syncedSeq } = await linkThread(sessionId, thread, toSeq, localDir)
    pending.delete(delivery.agent)
    return { syncedSeq }
  }

  async function syncToSession(request, signal) {
    const { sessionId, targetSessionId = sessionId, threadId: id, mode = 'full', deliver = 'draft' } = request
    const agent = await resolveAgent(targetSessionId, signal)
    return serialize(lock(targetSessionId), async () => {
      const token = await settings.resolveToken()
      if (!token) throw new RelayError('credential_missing')
      const { thread, nodes } = await detail(id, signal, token)
      const previous = synced(await getLink(targetSessionId), id)
      const since = mode === 'delta' ? previous : 0
      const toSeq = thread.latestSeq
      const retained = nodes.filter(node => node.kind === 'handoff' && node.seq > since && node.seq <= toSeq)
      const fromSeq = Math.min(since + 1, toSeq)
      const files = await vault(id, toSeq, signal, token)
      const selected = thread.liveState.latestFiles.map(ref => {
        const file = files.get(ref.fileId)
        if (!file?.agentEligible || file.sha256 !== ref.sha256 || file.sizeBytes !== ref.sizeBytes) throw new RelayError('server_protocol')
        return file
      })
      const workspace = cwd(agent)
      if (workspace && isAbsolute(workspace)) {
        const inside = relative(workspace, root)
        if (!isAbsolute(inside) && inside !== '..' && !inside.startsWith('..' + sep)) throw new RelayError('private_root_in_workspace')
      }
      const localDir = await privateDirectory(sessionDir(root, targetSessionId, id), { recursive: true })
      const downloadedFiles = await saveFiles(root, api, thread, selected, workspace, signal, token)
      const localFilePaths = Object.fromEntries(downloadedFiles.map(file => [file.fileId, file.localPath]))
      const fileMetadata = Object.fromEntries([...files.values()].filter(file => file.agentEligible)
        .map(({ fileId, artifactId, versionNo, replacesFileId, note }) => [fileId, { artifactId, versionNo, replacesFileId, note }]))
      const envelope = { thread: { id, title: thread.title, liveState: thread.liveState }, nodes: retained,
        mode, fromSeq, toSeq, localFilePaths, fileMetadata }
      const envelopeText = renderRelayContextEnvelope(envelope)
      await atomicWrite(join(localDir, 'HANDOFF.md'), renderHandoffMarkdown(envelope))
      await atomicWrite(join(localDir, 'envelope.json'), JSON.stringify({ ...envelope, envelopeText }, null, 2) + '\n')
      signal.throwIfAborted()
      const delivery = { thread: { id, title: thread.title }, toSeq, localDir, token, agent }
      let syncedSeq = previous
      if (deliver === 'prompt') {
        const receipt = await ctx.sessionController.prompt({ sessionId: targetSessionId, requestId: randomUUID(),
          mode: 'queue', content: [{ type: 'text', text: envelopeText }] }, signal)
        if (receipt?.accepted !== true) throw new RelayError('prompt_rejected')
        syncedSeq = (await acknowledge(targetSessionId, delivery, signal)).syncedSeq
      } else pending.set(agent, delivery)
      const quoteSummary = { label: '议题交接', title: thread.title,
        detail: retained.length ? '#' + fromSeq + '–#' + toSeq : '无新增交接 · 截至 #' + toSeq,
        body: thread.liveState.latestConclusion ?? '' }
      return { threadId: id, title: thread.title, fromSeq, toSeq, syncedSeq, localDir,
        ...(deliver === 'draft' ? { pendingAck: { threadId: id, toSeq } } : {}),
        downloadedFiles, envelopeText, quoteSummary, delivered: deliver }
    })
  }

  async function committedFiles(threadId, fileIds, signal) {
    const token = await settings.resolveToken()
    if (!token) throw new RelayError('credential_missing')
    const { thread } = await detail(threadId, signal, token)
    const files = await vault(threadId, thread.latestSeq, signal, token)
    const selected = [...new Set(fileIds)].map(id => files.get(id))
    if (selected.some(file => !file)) throw new RelayError('invalid_attachment')
    return { thread, selected, token }
  }

  function getDownload({ sessionId, downloadId }, agent) {
    const entry = downloads.get(downloadId)
    if (!entry || entry.agent !== agent || entry.sessionId !== sessionId || entry.expires <= Date.now()) {
      throw new RelayError('confirmation_expired')
    }
    return entry
  }

  function endDownload(downloadId) {
    clearTimeout(downloads.get(downloadId)?.timer)
    downloads.delete(downloadId)
  }

  const session = {
    async ackSyncDelivery({ sessionId, threadId, toSeq }, signal, agent) {
      return serialize(lock(sessionId), async () => {
        const delivery = pending.get(agent)
        if (!delivery || delivery.agent !== agent || delivery.thread.id !== threadId ||
          delivery.toSeq !== toSeq || delivery.token !== await settings.resolveToken()) throw new RelayError('confirmation_expired')
        return acknowledge(sessionId, delivery, signal)
      })
    },
    getThreadFiles({ sessionId, threadId, ...query }, signal) {
      return page(threadId, query, signal)
    },
    listWorkspaceDir(request, signal, agent) {
      return listWorkspaceDir(cwd(agent), request, signal)
    },
    stageBrowserFileStart: browser.start,
    stageBrowserFileChunk: browser.chunk,
    discardBrowserFile: browser.discard,
    async inspectTrayFiles({ paths, threadId }, signal, agent) {
      const workspace = cwd(agent)
      await browser.check(paths, workspace, agent)
      return { files: await inspectTrayFiles(root, paths, workspace, threadId, signal) }
    },
    async saveThreadFiles({ threadId, fileIds, workspace = true }, signal, agent) {
      const { thread, selected, token } = await committedFiles(threadId, fileIds, signal)
      return { savedFiles: await saveFiles(root, api, thread, selected, workspace ? cwd(agent) : null, signal, token) }
    },
    async prepareFileDownload({ sessionId, threadId, fileId }, signal, agent) {
      const { selected: [file], token } = await committedFiles(threadId, [fileId], signal)
      const { filename, mimeType, sizeBytes, sha256 } = file
      if (sizeBytes > maxAttachmentBytes) throw new RelayError('attachment_too_large')
      const cache = await cachedFile(root, api, threadId, file, signal, token)
      signal.throwIfAborted()
      const downloadId = randomUUID()
      if (sizeBytes) {
        if (downloads.size >= 32) throw new RelayError('too_many_downloads')
        const timer = setTimeout(() => downloads.delete(downloadId), downloadLifetime).unref()
        downloads.set(downloadId, { agent, sessionId, token, cache, sizeBytes, timer, expires: Date.now() + downloadLifetime })
      }
      return { downloadId, filename, mimeType, sizeBytes, sha256, chunkSize: downloadChunkSize }
    },
    async readFileDownloadChunk(request, signal, agent) {
      const { downloadId, offset, length } = request
      const entry = getDownload(request, agent)
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) ||
        length < 1 || length > downloadChunkSize || offset + length > entry.sizeBytes) throw new RelayError('invalid_input')
      try {
        if (entry.token !== await settings.resolveToken()) throw new RelayError('confirmation_expired')
        const dataBase64 = await readCachedChunk(entry.cache, offset, length, signal)
        getDownload(request, agent)
        const done = offset + length === entry.sizeBytes
        if (done) endDownload(downloadId)
        return { dataBase64, offset, byteLength: length, done }
      } catch (error) {
        endDownload(downloadId)
        throw error
      }
    },
    async cancelFileDownload(request, signal, agent) {
      getDownload(request, agent)
      endDownload(request.downloadId)
      return {}
    },
    async status({ sessionId }, signal) {
      const { bound } = await settings.credential()
      let user
      let incompatibleServer = false
      if (bound) {
        try { user = await settings.me(signal) }
        catch (error) {
          signal.throwIfAborted()
          if (error.code === 'server_upgrade_required') incompatibleServer = true
        }
      }
      return { protocol: 2, configured: bound, serverUrl: config.serverUrl, pollIntervalSeconds: config.pollIntervalSeconds,
        user, ...(incompatibleServer ? { incompatibleServer: true } : {}), linkedThread: await getLink(sessionId) }
    },
    async listTasks(_request, signal) {
      return listTasks(signal)
    },
    async getInbox({ tab }, signal) {
      return api.json('/api/v2/inbox?tab=' + tab, v2InboxResponseSchema, { signal })
    },
    async withdraw({ threadId, nodeSeq, askIndex }, signal) {
      return api.json(pathFor(threadId) + '/nodes/' + nodeSeq + '/asks/' + askIndex + '/withdraw',
        withdrawalSchema, { signal, method: 'POST', key: randomUUID(), json: {} })
    },
    async listThreads({ sessionId, status, taskId, includeSubtree }, signal) {
      const query = new URLSearchParams()
      if (status) query.set('status', status)
      if (taskId) {
        query.set('taskId', taskId)
        query.set('includeSubtree', String(includeSubtree ?? true))
      } else if (includeSubtree !== undefined) query.set('includeSubtree', String(includeSubtree))
      const suffix = query.toString() ? '?' + query : ''
      const [{ threads, truncated: threadsTruncated }, users, tasks, local] = await Promise.all([
        api.json(threadsPath + suffix, v2ThreadsResponseSchema, { signal }), listUsers(signal), listTasks(signal), getLink(sessionId),
      ])
      return { threads, ...(threadsTruncated === undefined ? {} : { threadsTruncated }), tasks: tasks.tasks, tasksTruncated: tasks.truncated,
        users, links: local ? { [sessionId]: local } : {} }
    },
    async getThreadDetail(request, signal) {
      const token = await settings.resolveToken()
      if (!token) throw new RelayError('credential_missing')
      const expected = request.expectedReaderId
      const account = expected ? await settings.me(signal, token) : undefined
      if (account && account.id !== expected) throw new RelayError('authorization_required')
      const result = await detail(request.threadId, signal, token)
      const readerId = result.thread.unreadCount > 0 ? (account ?? await settings.me(signal, token)).id : undefined
      return { ...result, readerId, syncedSeq: synced(await getLink(request.sessionId), request.threadId) }
    },
    async setThreadStatus({ threadId, accountId, status }, signal) {
      const token = await settings.resolveToken()
      if (!token) throw new RelayError('credential_missing')
      const account = await settings.me(signal, token)
      if (account.id !== accountId) throw new RelayError('authorization_required')
      const { thread } = await detail(threadId, signal, token)
      if (!thread.capabilities.canChangeStatus) throw new RelayError('forbidden')
      return api.json(pathFor(threadId), v2ThreadResponseSchema, { signal, token, method: 'PATCH', json: { status } })
    },
    async setThreadMode({ threadId, accountId, discussionMode }, signal) {
      const token = await settings.resolveToken()
      if (!token) throw new RelayError('credential_missing')
      const account = await settings.me(signal, token)
      if (account.id !== accountId) throw new RelayError('authorization_required')
      const { thread } = await detail(threadId, signal, token)
      if (thread.status === 'archived') throw new RelayError('thread_archived')
      if (!thread.capabilities.canChangeMode) throw new RelayError('forbidden')
      return api.json(pathFor(threadId), v2ThreadResponseSchema, { signal, token, method: 'PATCH', json: { discussionMode } })
    },
    async markThreadRead({ threadId, lastReadSeq, readerId }, signal) {
      const token = await settings.resolveToken()
      if (!token) throw new RelayError('credential_missing')
      if ((await settings.me(signal, token)).id !== readerId) throw new RelayError('authorization_required')
      return markRead(threadId, lastReadSeq, signal, token)
    },
    async checkPluginUpdate(_request, signal) {
      try {
        const query = capabilities => api.json('/api/v1/plugin-release?capabilities=' + capabilities, pluginReleaseSchema, { signal })
        const { release } = await query('git,range').catch(error => {
          if (!(error instanceof RelayError) || error.code !== 'invalid') throw error
          return query('git')
        })
        const running = runningDshVersion(ctx.get('profileContext')?.installAnchor)
        let source
        if (release?.commit) {
          try {
            const name = '@local/dsh-agent-relay'
            const bundles = await ctx.get('pluginManager')?.listBundles?.({ names: [name] })
            source = bundles?.find(bundle => bundle.name === name)?.source
          } catch { /* A manager lookup failure still allows tarball updates. */ }
          signal.throwIfAborted()
        }
        return { installedVersion, update: compatibleUpdate(release, installedVersion, running, source) }
      } catch (error) {
        if (error.code !== 'not_found') throw error
        return { installedVersion, update: null }
      }
    },
    async pollSync({ sessionId }, signal) {
      const link = await getLink(sessionId)
      const unread = async () => {
        const { totalUnreadThreads, totalUnreadNodes } = await api.json('/api/v2/sync/summary?threadIds=', syncSummarySchema, { signal })
        return { totalUnreadThreads, totalUnreadNodes }
      }
      if (!link) return unread()
      const params = new URLSearchParams({ threadId: link.threadId, sinceSeq: String(link.syncedSeq) })
      let summary
      try {
        summary = await api.json('/api/v2/sync/session-summary?' + params, sessionSyncSummarySchema, { signal })
      } catch (error) {
        if (error.code !== 'not_found') throw error
        return unread()
      }
      const thread = summary.threads.find(item => item.threadId === link.threadId)
      const linked = thread && { threadId: thread.threadId, title: thread.title, status: thread.status,
        latestSeq: thread.latestSeq, syncedSeq: link.syncedSeq, behindCount: summary.pending.count, latestNode: summary.pending.latestNode }
      return { totalUnreadThreads: summary.totalUnreadThreads, totalUnreadNodes: summary.totalUnreadNodes, linked }
    },
    async getSessionTurns({ sessionId, limit = 20 }, signal) {
      return { turns: await readTurns(ctx, sessionId, limit, signal) }
    },
    async postNote(request, signal) {
      const { bodyText, replyToSeq, expectedRecipientIds, expectedMembershipRevision, expectedMountRevision } = request
      const key = request.idempotencyKey ?? randomUUID()
      const token = await settings.resolveToken()
      if (!token) throw new RelayError('credential_missing')
      const result = await retryWrite(() => api.json(pathFor(request.threadId) + '/nodes', v2NodeResponseSchema,
        { signal, token, method: 'POST', key, json: { kind: 'note', bodyText, replyToSeq, resolveTargetIds: request.resolveTargetIds,
          ...(expectedRecipientIds ? { expectedRecipientIds } : {}),
          ...(expectedMembershipRevision !== undefined ? { expectedMembershipRevision } : {}),
          ...(expectedMountRevision !== undefined ? { expectedMountRevision } : {}) } }), signal)
      return { node: result.node, autoJoined: Boolean(result.autoJoined) }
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
      return commit(plan, signal).catch(error => {
        if (error.conflict) return { outcome: 'conflict', code: 'version_conflict', conflict: error.conflict }
        if (error.audienceConflict) return { outcome: 'conflict', code: 'audience_changed', audienceConflict: error.audienceConflict,
          ...(error.createdThreadId ? { createdThreadId: error.createdThreadId } : {}) }
        throw error
      })
    },
    syncToSession,
  }

  return { settings, session, prepare, commit, getLink, resolveAgent, ok }
}
