import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { ApiError } from './http.js'

type ByteStream = ReadableStream<Uint8Array>
interface StoredBytes { sha256: string; sizeBytes: number }

export interface StorageDriver {
  put(key: string, body: ByteStream, maxBytes: number, signal: AbortSignal): Promise<StoredBytes>
  get(key: string, signal: AbortSignal): Promise<ByteStream>
  delete(key: string): Promise<void>
}

export const fileTooLarge = () => new ApiError(413, 'file_too_large', 'Upload exceeds MAX_FILE_BYTES')

export class LocalDiskStorageDriver implements StorageDriver {
  constructor(private readonly root: string) {}

  private path(key: string): string {
    if (!/^fil_[0-9a-f-]{36}$/.test(key)) throw new Error('Invalid storage key')
    return join(this.root, key)
  }

  async put(key: string, body: ByteStream, maxBytes: number, signal: AbortSignal): Promise<StoredBytes> {
    const destination = this.path(key)
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const handle = await open(destination, 'wx', 0o600)
    const hash = createHash('sha256')
    let sizeBytes = 0
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        sizeBytes += chunk.byteLength
        if (sizeBytes > maxBytes) return done(fileTooLarge())
        hash.update(chunk)
        done(null, chunk)
      },
    })
    try {
      await pipeline(Readable.fromWeb(body as NodeReadableStream<Uint8Array>), meter, handle.createWriteStream({ flush: true }), { signal })
      return { sha256: hash.digest('hex'), sizeBytes }
    } catch (error) {
      try {
        await handle.close()
      } finally {
        await this.delete(key)
      }
      throw error
    }
  }

  async get(key: string, signal: AbortSignal): Promise<ByteStream> {
    const handle = await open(this.path(key), constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      if (!(await handle.stat()).isFile()) throw new Error('Stored attachment is not a regular file')
      return Readable.toWeb(handle.createReadStream({ signal }), {
        strategy: { highWaterMark: 64 * 1024, size: chunk => (chunk as Uint8Array).byteLength },
      }) as ByteStream
    } catch (error) {
      await handle.close()
      throw error
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true })
  }
}
