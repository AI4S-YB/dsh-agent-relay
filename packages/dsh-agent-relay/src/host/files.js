import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { access, link, lstat, mkdtemp, open, opendir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import { atomicWrite, privateDirectory, readPrivate, serialize } from './links.js'
import { downloadChunkSize, maxAttachmentBytes, threadId as safeId } from './contracts.js'
import { RelayError } from './api.js'
import { safeFilename } from './protocol.js'

export { maxAttachmentBytes }
export function expandPath(path, cwd = homedir()) {
  if (path === '~') return homedir()
  if (!isAbsolute(path) && !path.startsWith('~/') && !(cwd && isAbsolute(cwd))) throw new RelayError('attachment_unreadable')
  return path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : resolve(cwd, path)
}

async function digest(stream, limit, signal, destination) {
  const hash = createHash('sha256')
  let sizeBytes = 0
  const verify = chunk => {
    sizeBytes += chunk.length
    if (sizeBytes > limit) throw new RelayError('attachment_too_large')
    hash.update(chunk)
  }
  await pipeline(stream, new Transform({ transform(chunk, _encoding, done) {
    try { verify(chunk); done(null, destination ? chunk : undefined) }
    catch (error) { done(error) }
  } }), destination ? createWriteStream(destination, { flags: 'wx', mode: 0o600 }) : async source => {
    for await (const chunk of source) { /* Drain the validation stream. */ }
  }, { signal })
  return { sizeBytes, sha256: hash.digest('hex') }
}

async function readLocal(path, limit, signal, destination) {
  signal.throwIfAborted()
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await file.stat()
    if (!info.isFile()) throw new RelayError('attachment_unreadable')
    if (info.size > limit) throw new RelayError('attachment_too_large')
    return await digest(file.createReadStream(), limit, signal, destination)
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof RelayError) throw error
    throw new RelayError('attachment_unreadable')
  } finally {
    await file?.close()
  }
}

export async function inspectAttachments(paths, cwd, signal) {
  const files = []
  let available = maxAttachmentBytes
  for (const raw of paths ?? []) {
    const { path: input, replacesFileId, note } = raw
    const path = expandPath(input, cwd)
    const info = await readLocal(path, available, signal)
    available -= info.sizeBytes
    files.push({ path, filename: localName(basename(path)), ...info, replacesFileId, note })
  }
  return files
}

const matches = (expected, actual) => expected.sha256 === actual.sha256 && expected.sizeBytes === actual.sizeBytes

export async function withStagedAttachments(root, attachments, signal, run) {
  if (!attachments.length) return run([])
  const temporary = await mkdtemp(join(root, '.upload-'))
  try {
    const staged = []
    for (const [index, file] of attachments.entries()) {
      const path = join(temporary, String(index))
      const current = await readLocal(file.path, file.sizeBytes, signal, path)
      if (!matches(file, current)) throw new RelayError('attachment_changed')
      staged.push({ ...file, stream: () => createReadStream(path) })
    }
    return await run(staged)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

function localName(name, suffix = '') {
  const extension = extname(name)
  const ext = extension && Buffer.byteLength(extension) <= 64 ? '.' + safeFilename(extension.slice(1)) : ''
  const stem = safeFilename(ext ? name.slice(0, -extension.length) : name).replace(/^\.+/, '_')
  const budget = 240 - Buffer.byteLength(suffix + ext)
  let prefix = ''
  for (const char of stem) {
    if (Buffer.byteLength(prefix + char) > budget) break
    prefix += char
  }
  return safeFilename((prefix || '_') + suffix + ext)
}

export async function listWorkspaceDir(cwd, { relPath = '', query = '', showHidden = false }, signal) {
  signal.throwIfAborted()
  const unavailable = { available: false, rootLabel: '', entries: [], truncated: false }
  if (!cwd || !isAbsolute(cwd)) return unavailable
  if (isAbsolute(relPath) || relPath.includes('\0') || relPath.split(/[\\/]/).includes('..')) throw new RelayError('invalid_input')
  const rootPath = await realpath(cwd).catch(() => null)
  if (!rootPath) return unavailable
  const hidden = name => !showHidden && (name.startsWith('.') || name === 'node_modules')
  let directory = rootPath
  for (const name of relPath.split(sep).filter(Boolean)) {
    if (hidden(name)) throw new RelayError('invalid_input')
    directory = join(directory, name)
    if (!(await statIfPresent(directory))?.isDirectory()) throw new RelayError('invalid_input')
  }
  const needle = query.trim().toLowerCase()
  const limit = needle ? 50 : 200
  const queue = [{ path: needle ? rootPath : directory, depth: 0 }]
  const entries = []
  let visited = 0
  let truncated = false
  for (const { path, depth } of queue) {
    signal.throwIfAborted()
    // Recheck queued directories before opening them in case the tree changed.
    if (await realpath(path).catch(() => null) !== path) {
      if (!depth) throw new RelayError('invalid_input')
      continue
    }
    const dir = await opendir(path).catch(() => null)
    if (!dir) {
      if (!depth) return unavailable
      continue
    }
    try {
      for await (const item of dir) {
        signal.throwIfAborted()
        if (needle && ++visited > 2000) { truncated = true; break }
        if (hidden(item.name) || !(item.isFile() || item.isDirectory())) continue
        const child = join(path, item.name)
        const relPath = relative(rootPath, child)
        if (needle && item.isDirectory()) {
          if (depth < 4) queue.push({ path: child, depth: depth + 1 })
          else truncated = true
        }
        if (!needle || relPath.toLowerCase().includes(needle)) {
          entries.push({ relPath, path: child, name: item.name, kind: item.isDirectory() ? 'directory' : 'file' })
          if (needle && entries.length === limit) { truncated = true; break }
        }
      }
    } catch (error) {
      signal.throwIfAborted()
      if (!depth) return unavailable
    }
    if (needle && (visited > 2000 || entries.length === limit)) break
  }
  entries.sort((a, b) => a.kind.localeCompare(b.kind) || a.relPath.localeCompare(b.relPath))
  const selected = await Promise.all(entries.slice(0, limit).map(async entry => {
    const info = await lstat(entry.path).catch(() => null)
    if (info?.isDirectory()) return { ...entry, kind: 'directory', mtimeMs: info.mtimeMs }
    if (info?.isFile()) return { ...entry, kind: 'file', sizeBytes: info.size, mtimeMs: info.mtimeMs }
  }))
  signal.throwIfAborted()
  return { available: true, rootLabel: basename(rootPath) || rootPath, rootPath,
    entries: selected.filter(Boolean), truncated: truncated || entries.length > limit }
}

export function browserStaging(root) {
  const base = join(root, '.browser-staged')
  const stages = new Map()
  const lifetime = 30 * 60_000
  function owned({ stageId, sessionId }, agent) {
    const stage = stages.get(stageId)
    if (!stage || stage.agent !== agent || stage.sessionId !== sessionId || stage.expires <= Date.now()) {
      throw new RelayError('browser_stage_expired')
    }
    return stage
  }
  async function remove(stage) {
    clearTimeout(stage.timer)
    stages.delete(stage.stageId)
    try { await stage.handle?.close() }
    finally { await rm(stage.directory, { recursive: true, force: true }) }
  }
  async function progress(stage) {
    const { path, filename, received: sizeBytes } = stage
    const done = sizeBytes === stage.expected
    if (done) {
      await stage.handle.close()
      stage.handle = null
      stage.sha256 = stage.hash.digest('hex')
    }
    return { path, filename, sizeBytes, done, sha256: stage.sha256 }
  }
  async function start({ sessionId, filename, sizeBytes }, signal, agent) {
    if (stages.size >= 20) throw new RelayError('too_many_stages')
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > maxAttachmentBytes) throw new RelayError('invalid_input')
    const stageId = randomUUID()
    const directory = join(base, stageId)
    filename = localName(filename)
    const path = join(directory, filename)
    const stage = { stageId, agent, sessionId, directory, path, filename, received: 0, expected: sizeBytes,
      hash: createHash('sha256'), expires: Date.now() + lifetime }
    stages.set(stageId, stage)
    try {
      await privateDirectory(directory, { recursive: true })
      stage.handle = await open(path, 'wx', 0o600)
      signal.throwIfAborted()
      stage.timer = setTimeout(() => {
        void serialize(directory, () => remove(stage)).catch(() => {})
      }, lifetime).unref()
      return { stageId, chunkSize: downloadChunkSize, ...await progress(stage) }
    } catch (error) {
      stages.delete(stageId)
      if (stage.handle) await remove(stage)
      throw error
    }
  }
  function chunk(request, signal, agent) {
    const stage = owned(request, agent)
    return serialize(stage.directory, async () => {
      owned(request, agent)
      signal.throwIfAborted()
      const data = Buffer.from(request.dataBase64, 'base64')
      if (!stage.handle || request.offset !== stage.received || !data.length || data.length > downloadChunkSize ||
        stage.received + data.length > stage.expected) throw new RelayError('invalid_input')
      try {
        await stage.handle.writeFile(data, { signal })
        stage.hash.update(data)
        stage.received += data.length
        return await progress(stage)
      } catch (error) {
        await remove(stage)
        throw error
      }
    })
  }
  async function discard(request, signal, agent) {
    const stage = owned(request, agent)
    await serialize(stage.directory, () => remove(stage))
    return {}
  }
  async function check(paths, cwd, agent) {
    for (const input of paths) {
      const path = expandPath(input, cwd)
      const actual = await realpath(path).catch(() => path)
      if (!actual.startsWith(base + sep)) continue
      const stage = owned({ stageId: basename(dirname(actual)), sessionId: agent.session.id }, agent)
      if (!stage.sha256 || stage.path !== path || path !== actual) throw new RelayError('invalid_input')
    }
  }
  async function committed(attachments, agent) {
    for (const stage of stages.values()) {
      if (stage.agent === agent && attachments.some(file => file.path === stage.path)) await remove(stage)
    }
  }
  return { start, chunk, discard, check, committed }
}

const indexSchema = z.record(z.string(), z.strictObject({
  threadId: safeId, fileId: safeId, artifactId: safeId, versionNo: z.number().int().positive(),
  filename: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/), updatedAt: z.iso.datetime(),
}))
const indexPath = (root, id) => join(root, 'index', safeId.parse(id) + '.json')

export async function inspectTrayFiles(root, paths, cwd, threadId, signal) {
  const directory = await privateDirectory(join(root, 'index'), { recursive: true })
  const ids = threadId ? [threadId] : (await readdir(directory)).filter(name => /^[\w-]+\.json$/.test(name)).map(name => name.slice(0, -5))
  const indices = []
  for (const id of ids) indices.push(await readPrivate(indexPath(root, id), indexSchema) ?? {})
  const files = []
  for (const path of paths) {
    const filename = localName(basename(path))
    try {
      const absolute = expandPath(path, cwd)
      const info = await readLocal(absolute, maxAttachmentBytes, signal)
      const record = indices.map(index => index[absolute]).filter(Boolean).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
      const result = { path, filename, ...info, readable: true }
      if (record) {
        const { updatedAt, sha256, ...target } = record
        result.suggestedReplace = { ...target, modified: sha256 !== info.sha256, unchanged: sha256 === info.sha256 }
      }
      files.push(result)
    } catch (error) {
      signal.throwIfAborted()
      files.push({ path, filename, readable: false, errorCode: error.code ?? 'attachment_unreadable' })
    }
  }
  return files
}

async function statIfPresent(path) {
  try { return await lstat(path) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

export async function cachedFile(root, api, id, file, signal, token) {
  const dir = await privateDirectory(join(root, 'cache', safeId.parse(id), safeId.parse(file.fileId)), { recursive: true })
  const path = join(dir, localName(file.filename))
  if (!await statIfPresent(path)) {
    const temp = join(dir, '.download-' + randomUUID())
    try {
      const response = await api.request('/api/v1/files/' + file.fileId + '/download', { signal, token })
      if (!matches(file, await digest(response.body, file.sizeBytes, signal, temp))) throw new RelayError('attachment_checksum_mismatch')
      try { await link(temp, path) }
      catch (error) { if (error.code !== 'EEXIST') throw error }
    } finally { await rm(temp, { force: true }) }
  }
  const identity = await lstat(path, { bigint: true })
  if (!matches(file, await readLocal(path, file.sizeBytes, signal))) throw new RelayError('attachment_checksum_mismatch')
  return { path, identity }
}

export async function readCachedChunk({ path, identity }, offset, length, signal) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    async function check() {
      signal.throwIfAborted()
      const info = await handle.stat({ bigint: true })
      if (!info.isFile() || info.ino !== identity.ino || info.dev !== identity.dev || info.ctimeNs !== identity.ctimeNs) {
        throw new RelayError('attachment_changed')
      }
    }
    await check()
    const bytes = Buffer.alloc(length)
    const { bytesRead } = await handle.read(bytes, 0, length, offset)
    if (bytesRead !== length) throw new RelayError('attachment_changed')
    await check()
    return bytes.toString('base64')
  } finally { await handle.close() }
}

async function workspaceDirectory(cwd, thread, index) {
  if (!cwd || !isAbsolute(cwd)) return
  cwd = resolve(cwd)
  const stat = await lstat(cwd)
  if (!stat.isDirectory() || !(stat.mode & 0o222) || await realpath(cwd) !== cwd) return
  await access(cwd, constants.W_OK)
  const root = await privateDirectory(join(cwd, 'relay-files'))
  const ignore = join(root, '.gitignore')
  try { await writeFile(ignore, '*\n', { flag: 'wx', mode: 0o600 }) }
  catch (error) {
    if (error.code !== 'EEXIST' || !(await lstat(ignore)).isFile()) throw error
  }
  const existing = Object.keys(index).map(path => dirname(path)).find(dir => dirname(dir) === root)
  const slug = safeFilename([...thread.title].slice(0, 32).join('')).replace(/^\.+/, '_').replace(/\s+/gu, '-')
  return privateDirectory(existing ?? join(root, slug + '-' + thread.id.slice(0, 6)))
}

async function materialize(directory, source, file, index, signal) {
  const entries = Object.keys(index).filter(path => dirname(path) === directory)
  const same = entries.filter(path => index[path].artifactId === file.artifactId)
  const recorded = same.find(path => index[path].fileId === file.fileId)
  let path = recorded ?? same[0] ?? join(directory, localName(file.filename))
  const occupied = candidate => entries.some(name => name.toLowerCase() === candidate.toLowerCase() && index[name].artifactId !== file.artifactId)
  for (let n = 1; occupied(path); n++) {
    path = join(directory, localName(file.filename, ' (' + file.fileId.slice(0, 4) + (n > 1 ? '-' + n : '') + ')'))
  }
  const temp = join(directory, '.relay-' + randomUUID())
  const author = [...safeFilename(file.author.displayName)].slice(0, 24).join('')
  try {
    if (!matches(file, await readLocal(source, file.sizeBytes, signal, temp))) throw new RelayError('attachment_checksum_mismatch')
    for (let n = 0; ; n++) {
      signal.throwIfAborted()
      if (n) path = join(directory, localName(file.filename, ' (v' + file.versionNo + ' 来自 ' + author + (n > 1 ? ' ' + n : '') + ')'))
      const saved = { localPath: path, location: 'workspace', ...(n ? { conflictSavedAs: path } : {}) }
      const before = await statIfPresent(path)
      if (!before) {
        try { await link(temp, path); return saved }
        catch (error) { if (error.code === 'EEXIST') continue; throw error }
      }
      if (!before.isFile() || occupied(path)) continue
      const prior = index[path]
      if (before.size > Math.max(file.sizeBytes, maxAttachmentBytes)) continue
      const current = await readLocal(path, before.size, signal)
      if (matches(file, current)) return saved
      if (prior?.artifactId !== file.artifactId || prior.sha256 !== current.sha256 || prior.versionNo >= file.versionNo) continue
      // Recheck identity and edits after hashing, immediately before the atomic replacement.
      const after = await lstat(path)
      if (before.ino !== after.ino || before.ctimeMs !== after.ctimeMs || before.size !== after.size) continue
      await rename(temp, path)
      return saved
    }
  } finally { await rm(temp, { force: true }) }
}

export async function saveFiles(root, api, thread, files, cwd, signal, token) {
  if (!files.length) return []
  const path = indexPath(root, thread.id)
  await privateDirectory(dirname(path), { recursive: true })
  return serialize(path, async () => {
    const index = await readPrivate(path, indexSchema) ?? {}
    const directory = await workspaceDirectory(cwd, thread, index).catch(() => undefined)
    const saved = []
    for (const file of files) {
      const { fileId, filename, sizeBytes, sha256, artifactId, versionNo } = file
      const { path: cache } = await cachedFile(root, api, thread.id, file, signal, token)
      const record = { threadId: thread.id, fileId, artifactId, versionNo, filename, sha256, updatedAt: new Date().toISOString() }
      index[cache] = record
      let result = { location: 'cache', localPath: cache }
      if (directory) {
        try { result = await materialize(directory, cache, file, index, signal) }
        catch (error) {
          signal.throwIfAborted()
          if (error.code === 'attachment_checksum_mismatch') throw error
        }
      }
      index[result.localPath] = record
      await atomicWrite(path, JSON.stringify(indexSchema.parse(index), null, 2) + '\n')
      saved.push({ fileId, filename, sizeBytes, sha256, ...result })
    }
    return saved
  })
}
