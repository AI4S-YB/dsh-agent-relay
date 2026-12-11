import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { RelayError } from './api.js'

export const linkSchema = z.strictObject({
  threadId: z.string().min(1), threadTitle: z.string().min(1), syncedSeq: z.number().int().nonnegative(),
  localDir: z.string().min(1), updatedAt: z.iso.datetime(),
})
const linksSchema = z.record(z.string(), linkSchema)
const pendingWrites = new Map()

export function serialize(key, run) {
  const previous = pendingWrites.get(key) ?? Promise.resolve()
  const result = previous.catch(() => {}).then(run)
  pendingWrites.set(key, result)
  const clear = () => { if (pendingWrites.get(key) === result) pendingWrites.delete(key) }
  result.then(clear, clear)
  return result
}

export async function privateDirectory(path, { recursive = false } = {}) {
  await mkdir(path, { recursive, mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
  if (!(await lstat(path)).isDirectory()) throw new RelayError('unsafe_local_directory')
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

export function createLinks(root) {
  const path = join(root, '.session-links.json')
  async function read() {
    let raw
    try {
      const info = await lstat(path)
      if (!info.isFile() || info.mode & 0o077) throw new RelayError('unsafe_session_links')
      raw = await readFile(path, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return Object.create(null)
      throw error
    }
    try { return Object.assign(Object.create(null), linksSchema.parse(JSON.parse(raw))) }
    catch { throw new RelayError('invalid_session_links') }
  }
  return {
    read,
    write(sessionId, link) {
      return serialize(path, async () => {
        await privateDirectory(root, { recursive: true })
        const links = await read()
        const previous = links[sessionId]
        const syncedSeq = previous?.threadId === link.threadId ? Math.max(previous.syncedSeq, link.syncedSeq) : link.syncedSeq
        links[sessionId] = linkSchema.parse({ ...link, syncedSeq, updatedAt: new Date().toISOString() })
        await atomicWrite(path, JSON.stringify(links, null, 2) + '\n')
      })
    },
  }
}
