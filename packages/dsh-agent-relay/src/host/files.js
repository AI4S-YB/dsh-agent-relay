import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdtemp, open, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { RelayError } from './api.js'
import { safeFilename } from './protocol.js'

export const maxAttachmentBytes = 100 * 1024 * 1024
export function expandPath(path, cwd = homedir()) {
  if (path === '~') return homedir()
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
    const path = expandPath(raw, cwd)
    const info = await readLocal(path, available, signal)
    available -= info.sizeBytes
    files.push({ path, filename: safeFilename(basename(path)), ...info })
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

export function attachmentsByNode(nodes) {
  const entries = new Map()
  for (const node of nodes) {
    const names = new Set()
    for (const file of node.files) {
      const filename = safeFilename(file.filename)
      let name = safeFilename('n' + node.seq + '_' + filename)
      let counter = 1
      while (names.has(name.toLowerCase())) {
        name = safeFilename('n' + node.seq + '_' + counter + '_' + filename)
        counter += 1
      }
      names.add(name.toLowerCase())
      entries.set(file.id, { ...file, localName: name })
    }
  }
  return entries
}

export async function downloadFile(api, file, directory, signal, token) {
  const localPath = join(directory, file.localName)
  const info = { fileId: file.id, filename: file.filename, sizeBytes: file.sizeBytes, sha256: file.sha256, localPath }
  const previous = await lstat(localPath).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (previous?.isFile() && previous.size === file.sizeBytes && matches(file, await readLocal(localPath, file.sizeBytes, signal))) return info
  const temporary = join(directory, '.download-' + randomUUID())
  try {
    const response = await api.request('/api/v1/files/' + encodeURIComponent(file.id) + '/download', { signal, token })
    const actual = await digest(response.body, file.sizeBytes, signal, temporary)
    if (!matches(file, actual)) throw new RelayError('attachment_checksum_mismatch')
    await rename(temporary, localPath)
    return info
  } finally {
    await rm(temporary, { force: true })
  }
}
