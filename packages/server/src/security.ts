import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { ApiError } from './http.js'

export const SCRYPT_PARAMS = {
  N: 16384,
  r: 8,
  p: 1,
  maxmem: 32 * 1024 * 1024,
  keyLen: 64,
} as const

const DUMMY_PASSWORD = 'agent-relay-dummy-password'
const DUMMY_PASSWORD_HASH = 'scrypt$16384$8$1$YWdlbnQtcmVsYXktZHVtbXktc2FsdA$P-vOx4yJlcAR7s1PpTW4Y7bJoV30LBgN9XSZxyBobXXnmVL5CqHjPaCG0zw_iRKJKoOYzRSTqBqgGnYXMcJv-Q'

export function normalizeUsername(value: string): string {
  return value.trim().toLowerCase()
}

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase()
}

export function normalizeIdentifier(value: string): string {
  return value.trim().toLowerCase()
}

export class ScryptSemaphore {
  private active = 0

  constructor(private readonly maxConcurrent = 8) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) throw new RangeError('maxConcurrent must be a positive integer')
  }

  run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      return Promise.reject(new ApiError(429, 'rate_limited', 'Too many authentication requests', { retryAfterSeconds: 1 }))
    }
    this.active++
    return Promise.resolve().then(fn).finally(() => { this.active-- })
  }
}

const defaultScryptSemaphore = new ScryptSemaphore()

function derive(password: string, salt: Buffer, semaphore: ScryptSemaphore): Promise<Buffer> {
  return semaphore.run(() => new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, SCRYPT_PARAMS.keyLen, {
      N: SCRYPT_PARAMS.N,
      r: SCRYPT_PARAMS.r,
      p: SCRYPT_PARAMS.p,
      maxmem: SCRYPT_PARAMS.maxmem,
    }, (error, derived) => error ? reject(error) : resolve(derived))
  }))
}

export function hashPasswordSync(password: string): string {
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, SCRYPT_PARAMS.keyLen, {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    maxmem: SCRYPT_PARAMS.maxmem,
  })
  return `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt.toString('base64url')}$${hash.toString('base64url')}`
}

export function selfCheckScryptSync(): void {
  const parsed = /^scrypt\$16384\$8\$1\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(DUMMY_PASSWORD_HASH)
  if (!parsed) throw new Error('Scrypt self-check failed')
  const actual = scryptSync(DUMMY_PASSWORD, Buffer.from(parsed[1], 'base64url'), SCRYPT_PARAMS.keyLen, {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    maxmem: SCRYPT_PARAMS.maxmem,
  })
  const expected = Buffer.from(parsed[2], 'base64url')
  if (expected.length !== actual.length || !timingSafeEqual(actual, expected)) throw new Error('Scrypt self-check failed')
}
export async function hashPassword(password: string, semaphore = defaultScryptSemaphore): Promise<string> {
  const salt = randomBytes(16)
  const hash = await derive(password, salt, semaphore)
  return `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt.toString('base64url')}$${hash.toString('base64url')}`
}
function parseScryptHash(storedHash: string): { salt: Buffer; hash: Buffer } | undefined {
  const match = /^scrypt\$16384\$8\$1\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(storedHash)
  if (!match) return undefined
  const salt = Buffer.from(match[1], 'base64url')
  const hash = Buffer.from(match[2], 'base64url')
  if (salt.length === 0 || hash.length !== SCRYPT_PARAMS.keyLen) return undefined
  return { salt, hash }
}

export async function verifyPassword(password: string, storedHash: string, semaphore = defaultScryptSemaphore): Promise<boolean> {
  const parsed = parseScryptHash(storedHash)
  if (!parsed) {
    await derive(password, Buffer.from('agent-relay-invalid-salt'), semaphore)
    return false
  }
  const actual = await derive(password, parsed.salt, semaphore)
  return timingSafeEqual(actual, parsed.hash)
}

export function verifyDummyPassword(password: string, semaphore = defaultScryptSemaphore): Promise<boolean> {
  return verifyPassword(password, DUMMY_PASSWORD_HASH, semaphore)
}

export async function selfCheckScrypt(): Promise<void> {
  if (!await verifyDummyPassword(DUMMY_PASSWORD)) throw new Error('Scrypt self-check failed')
}

type LoginRateLimiterOptions = {
  windowMs?: number
  maxAttempts?: number
  maxKeys?: number
}

type AttemptWindow = { attempts: number[] }

export class LoginRateLimiter {
  private readonly entries = new Map<string, AttemptWindow>()
  private readonly windowMs: number
  private readonly maxAttempts: number
  private readonly maxKeys: number

  constructor(options?: LoginRateLimiterOptions)
  constructor(windowMs?: number, maxAttempts?: number, maxKeys?: number)
  constructor(optionsOrWindow: LoginRateLimiterOptions | number = {}, attempts = 10, keys = 10_000) {
    if (typeof optionsOrWindow === 'number') {
      this.windowMs = optionsOrWindow
      this.maxAttempts = attempts
      this.maxKeys = keys
    } else {
      this.windowMs = optionsOrWindow.windowMs ?? 60_000
      this.maxAttempts = optionsOrWindow.maxAttempts ?? 10
      this.maxKeys = optionsOrWindow.maxKeys ?? 10_000
    }
    if (!Number.isFinite(this.windowMs) || this.windowMs < 0) throw new RangeError('windowMs must be non-negative')
    if (!Number.isInteger(this.maxAttempts) || this.maxAttempts < 1) throw new RangeError('maxAttempts must be positive')
    if (!Number.isInteger(this.maxKeys) || this.maxKeys < 1) throw new RangeError('maxKeys must be positive')
  }

  check(key: string): void {
    if (this.windowMs === 0) return
    const now = Date.now()
    this.evictExpired(now)
    let entry = this.entries.get(key)
    if (!entry) {
      while (this.entries.size >= this.maxKeys) {
        const oldest = this.entries.keys().next().value as string | undefined
        if (oldest === undefined) break
        this.entries.delete(oldest)
      }
      entry = { attempts: [] }
      this.entries.set(key, entry)
    }
    const cutoff = now - this.windowMs
    entry.attempts = entry.attempts.filter(timestamp => timestamp > cutoff)
    if (entry.attempts.length >= this.maxAttempts) {
      const retryAfterMs = Math.max(1, (entry.attempts[0] + this.windowMs) - now)
      throw new ApiError(429, 'rate_limited', 'Too many authentication requests', {
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      })
    }
    entry.attempts.push(now)
  }

  clear(): void {
    this.entries.clear()
  }

  get size(): number {
    return this.entries.size
  }

  private evictExpired(now: number): void {
    const cutoff = now - this.windowMs
    for (const [key, entry] of this.entries) {
      entry.attempts = entry.attempts.filter(timestamp => timestamp > cutoff)
      if (entry.attempts.length === 0) this.entries.delete(key)
    }
  }
}

export function extractClientIp(input: { xForwardedFor?: string; socketAddress?: string }, trustProxyHops: 0 | 1): string {
  const fallback = input.socketAddress || 'unknown'
  if (trustProxyHops === 0 || input.xForwardedFor === undefined) return fallback
  const candidates = input.xForwardedFor.split(',').map(value => value.trim()).filter(Boolean)
  const candidate = candidates[candidates.length - 1]
  return candidate !== undefined && isIP(candidate) !== 0 ? candidate : fallback
}

function csrfProtected(method: string, path: string): boolean {
  const upperMethod = method.toUpperCase()
  if (upperMethod !== 'POST' && upperMethod !== 'PATCH' && upperMethod !== 'DELETE') return false
  return path.startsWith('/auth/') || path.startsWith('/api/v1/') || path.startsWith('/api/v2/')
}

function originFromReferer(value: string): string | undefined {
  try {
    return new URL(value).origin
  } catch {
    return undefined
  }
}

function ownOrigin(input: {
  requestUrl: string
  host?: string
  forwardedProto?: string
  trustProxyHops: 0 | 1
}): string | undefined {
  try {
    const request = new URL(input.requestUrl)
    if (input.trustProxyHops === 0) return request.origin
    const protocol = input.forwardedProto?.split(',')[0]?.trim().replace(/:$/, '') || request.protocol.replace(/:$/, '')
    const host = input.host?.trim() || request.host
    return new URL(`${protocol}://${host}`).origin
  } catch {
    return undefined
  }
}

export function checkOriginCsrf(input: {
  method: string
  path: string
  authorization?: string
  origin?: string
  referer?: string
  requestUrl: string
  host?: string
  forwardedProto?: string
  publicOrigin?: string
  trustProxyHops: 0 | 1
  isProduction: boolean
}): void {
  if (!csrfProtected(input.method, input.path)) return
  if (input.authorization !== undefined && /^Bearer\s+\S+$/i.test(input.authorization)) return

  let requestOrigin: string | undefined
  if (input.origin !== undefined) {
    requestOrigin = originFromReferer(input.origin)
  } else if (input.referer !== undefined) {
    requestOrigin = originFromReferer(input.referer)
  }
  const deny = () => { throw new ApiError(403, 'csrf_forbidden', 'Origin check failed') }
  if ((input.origin !== undefined || input.referer !== undefined) && requestOrigin === undefined) deny()

  if (input.publicOrigin !== undefined) {
    if (requestOrigin !== input.publicOrigin) deny()
    return
  }
  if (requestOrigin === undefined) {
    if (input.isProduction) deny()
    return
  }
  if (requestOrigin !== ownOrigin(input)) deny()
}
