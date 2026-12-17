import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { RelayError } from './api.js'

export const linkSchema = z.strictObject({
  threadId: z.string().min(1), threadTitle: z.string().min(1), syncedSeq: z.number().int().nonnegative(),
  localDir: z.string().min(1), updatedAt: z.iso.datetime(),
})
export const sessionKey = id => createHash('sha256').update(id).digest('hex')
const linksSchema = z.record(z.string(), linkSchema)
const pendingWrites = new Map()
const windows = process.platform === 'win32'

export function serialize(key, run) {
  const previous = pendingWrites.get(key) ?? Promise.resolve()
  const result = previous.catch(() => {}).then(run)
  pendingWrites.set(key, result)
  const clear = () => { if (pendingWrites.get(key) === result) pendingWrites.delete(key) }
  result.then(clear, clear)
  return result
}

export async function privateDirectory(path, { recursive = false } = {}) {
  path = resolve(path)
  if (recursive && dirname(path) !== path) await privateDirectory(dirname(path), { recursive })
  // Creating a drive root on Windows can fail with EPERM even when it exists.
  if (dirname(path) !== path) await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
  if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path)) !== '') throw new RelayError('unsafe_local_directory')
  return path
}

export async function atomicWrite(path, text) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: 'wx' })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function readPrivate(path, schema) {
  let handle
  try {
    // Windows has no O_NOFOLLOW. Reject links before opening, then verify the
    // opened file's identity with full-width file IDs before reading any data.
    const entry = windows ? await lstat(path, { bigint: true }) : undefined
    if (entry && !entry.isFile()) throw new RelayError('unsafe_session_links')
    handle = await open(path, windows ? 'r' : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await handle.stat({ bigint: true })
    if (!info.isFile()) throw new RelayError('unsafe_session_links')
    if (entry) {
      // Windows access is governed by ACLs. Node's synthetic rw bits are not an ACL.
      if (entry.dev !== info.dev || entry.ino !== info.ino) throw new RelayError('unsafe_session_links')
    } else if (info.mode & 0o077n) throw new RelayError('unsafe_session_links')
    return schema.parse(JSON.parse(await handle.readFile('utf8')))
  } catch (error) {
    if (!handle && error.code === 'ENOENT') return
    if (error instanceof RelayError) throw error
    if (error.code === 'ELOOP') throw new RelayError('unsafe_session_links')
    if (['EACCES', 'EPERM'].includes(error.code)) throw new RelayError('session_links_access_denied')
    throw new RelayError('invalid_session_links')
  } finally { await handle?.close() }
}

export function createLinks(root) {
  const pathFor = sessionId => join(root, 'links', sessionKey(sessionId) + '.json')
  async function read(sessionId) {
    await privateDirectory(join(root, 'links'), { recursive: true })
    const path = pathFor(sessionId)
    const saved = await readPrivate(path, linkSchema)
    if (saved) return saved
    const legacy = await readPrivate(join(root, '.session-links.json'), linksSchema)
    if (!legacy || !Object.hasOwn(legacy, sessionId)) return
    const link = legacy[sessionId]
    await atomicWrite(path, JSON.stringify(link) + '\n')
    return link
  }
  return {
    read: sessionId => serialize(pathFor(sessionId), () => read(sessionId)),
    write(sessionId, link) {
      const path = pathFor(sessionId)
      return serialize(path, async () => {
        const previous = await read(sessionId)
        const syncedSeq = previous?.threadId === link.threadId ? Math.max(previous.syncedSeq, link.syncedSeq) : link.syncedSeq
        const value = linkSchema.parse({ ...link, syncedSeq, updatedAt: new Date().toISOString() })
        await atomicWrite(path, JSON.stringify(value, null, 2) + '\n')
        return value
      })
    },
  }
}
