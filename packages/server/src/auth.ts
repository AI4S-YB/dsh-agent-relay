import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { createTokenSchema, localLoginSchema, revokeTokenSchema } from '@local/agent-relay-shared'
import type { ApiToken, AuthMode, TokenResponse, User } from '@local/agent-relay-shared'
import type { Config } from './config.js'
import { assertAuthConfig } from './config.js'
import type { RelayDatabase } from './database.js'
import { ApiError, idempotencyKey, invalid, jsonInput, notFound, sha256, unauthorized } from './http.js'
import { idempotent } from './idempotency.js'

export type RelayEnv = { Variables: { user: User } }
type RelayContext = Context<RelayEnv>

export interface AuthProvider {
  mode(): AuthMode
  authenticateSession(c: RelayContext): User | undefined
  mount(app: Hono<RelayEnv>): void
}

const cookieName = 'agent_relay_session'
const sessionLifetime = 7 * 24 * 60 * 60
const userColumns = 'id, username, display_name AS displayName, email, created_at AS createdAt'
const tokenColumns = `id, name, last_used_at AS lastUsedAt, expires_at AS expiresAt,
  revoked_at AS revokedAt, created_at AS createdAt`
const secret = (prefix: string) => prefix + randomBytes(32).toString('base64url')

function userById(db: RelayDatabase, id: string): User | undefined {
  return db.prepare<[string], User>(`SELECT ${userColumns} FROM users WHERE id = ?`).get(id)
}

function newUser(db: RelayDatabase, username: string, displayName = username): User {
  const user = { id: `usr_${randomUUID()}`, username, displayName, email: null, createdAt: new Date().toISOString() }
  db.prepare('INSERT INTO users (id, username, display_name, created_at) VALUES (?, ?, ?, ?)')
    .run(user.id, user.username, user.displayName, user.createdAt)
  return user
}

function passcodeMatches(actual: string, expected: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value, 'utf16le').digest()
  return timingSafeEqual(digest(actual), digest(expected))
}

interface LoginResult {
  user: User
  sessionId: string
  expiresAt: string
  sessionToken?: string
}

export function createAuthProvider(db: RelayDatabase, config: Config): AuthProvider {
  assertAuthConfig(config)
  const byUsername = db.prepare<[string], User>(`SELECT ${userColumns} FROM users WHERE username = ?`)
  const cookieOptions = { httpOnly: true, sameSite: 'Lax' as const, path: '/', secure: config.cookieSecure }
  db.transaction(() => {
    if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
      for (const user of config.localUsers) newUser(db, user.username, user.displayName)
    }
  }).immediate()

  return {
    mode: () => ({
      authMode: 'local', allowSelfRegister: config.localAllowSelfRegister,
      passcodeRequired: config.localTeamPasscode !== undefined, devHeaderEnabled: config.devAuthBypass,
    }),
    authenticateSession(c) {
      const cookie = getCookie(c, cookieName)
      if (cookie) {
        const session = db.prepare<[string, string], { userId: string }>(`
          SELECT user_id AS userId FROM web_sessions WHERE token_hash = ? AND expires_at > ?
        `).get(sha256(cookie), new Date().toISOString())
        if (session) return userById(db, session.userId)
      }
      const devUsername = c.req.header('X-Dev-User')
      return config.devAuthBypass && devUsername ? byUsername.get(devUsername) : undefined
    },
    mount(app) {
      app.get('/auth/mode', c => c.json(this.mode()))
      app.post('/auth/local/login', async c => {
        const { body } = await jsonInput(c, localLoginSchema)
        if (config.localTeamPasscode !== undefined && !passcodeMatches(body.passcode ?? '', config.localTeamPasscode)) {
          throw unauthorized('Invalid team passcode')
        }
        const key = idempotencyKey(c)
        const at = new Date()
        const request = { username: body.username, displayName: body.displayName ?? null }
        const result = idempotent<LoginResult, 200>(db, key, 'local-login', `local:${body.username}`, request, 200, () => {
          let user = byUsername.get(body.username)
          if (!user) {
            if (!config.localAllowSelfRegister) throw unauthorized('Local account is unavailable')
            user = newUser(db, body.username, body.displayName)
          }
          const sessionToken = secret('ars_')
          const sessionId = `ses_${randomUUID()}`
          const expiresAt = new Date(at.getTime() + sessionLifetime * 1000).toISOString()
          db.prepare('INSERT INTO web_sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(sessionId, user.id, sha256(sessionToken), expiresAt, at.toISOString())
          return { user, sessionId, expiresAt, sessionToken }
        }, ({ user, sessionId, expiresAt }) => ({ user, sessionId, expiresAt }))

        const { user, sessionId, expiresAt } = result.body
        let sessionToken = result.body.sessionToken
        if (!sessionToken) {
          const previous = getCookie(c, cookieName)
          if (previous && db.prepare('SELECT 1 FROM web_sessions WHERE id = ? AND token_hash = ? AND expires_at > ?')
            .get(sessionId, sha256(previous), at.toISOString())) {
            sessionToken = previous
          } else {
            sessionToken = secret('ars_')
            const updated = db.prepare('UPDATE web_sessions SET token_hash = ? WHERE id = ? AND expires_at > ?')
              .run(sha256(sessionToken), sessionId, at.toISOString())
            if (!updated.changes) throw unauthorized('Session ended. Sign in with a new Idempotency-Key')
          }
        }
        setCookie(c, cookieName, sessionToken, { ...cookieOptions, expires: new Date(expiresAt) })
        c.header('Cache-Control', 'no-store')
        return c.json({ user }, result.status)
      })
      app.post('/auth/logout', c => {
        const cookie = getCookie(c, cookieName)
        const tokenHash = cookie ? sha256(cookie) : ''
        const result = idempotent(db, idempotencyKey(c), 'logout', tokenHash, null, 200, () => {
          if (cookie) db.prepare('DELETE FROM web_sessions WHERE token_hash = ?').run(tokenHash)
          return { ok: true as const }
        })
        deleteCookie(c, cookieName, cookieOptions)
        c.header('Cache-Control', 'no-store')
        return c.json(result.body, result.status)
      })
    },
  }
}

export function authenticateRequest(db: RelayDatabase, provider: AuthProvider, c: RelayContext): User | undefined {
  const authorization = c.req.header('Authorization')
  if (authorization === undefined) return provider.authenticateSession(c)
  const match = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(authorization)
  if (!match) return undefined
  const at = new Date().toISOString()
  // Verify and record use as a single statement so a revocation cannot race with validation.
  const used = db.prepare<[string, string, string, string], { userId: string }>(`
    UPDATE api_tokens SET last_used_at = MAX(COALESCE(last_used_at, ?), ?)
    WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
    RETURNING user_id AS userId
  `).get(at, at, sha256(match[1]), at)
  return used && userById(db, used.userId)
}

export function mountIdentityRoutes(app: Hono<RelayEnv>, db: RelayDatabase): void {
  app.get('/api/v1/me', c => c.json({ user: c.get('user') }))
  app.get('/api/v1/users', c => c.json({ users: db.prepare<[], User>(`SELECT ${userColumns} FROM users ORDER BY username`).all() }))
  app.get('/api/v1/me/tokens', c => {
    const tokens = db.prepare<[string], ApiToken>(`SELECT ${tokenColumns} FROM api_tokens WHERE user_id = ? ORDER BY created_at, id`)
      .all(c.get('user').id)
    return c.json({ tokens })
  })
  app.post('/api/v1/me/tokens', async c => {
    const { body, raw } = await jsonInput(c, createTokenSchema)
    const userId = c.get('user').id
    const result = idempotent<TokenResponse, 201>(db, idempotencyKey(c), 'create-token', userId, raw, 201, () => {
      const createdAt = new Date().toISOString()
      const expiresAt = body.expiresAt ? new Date(body.expiresAt).toISOString() : null
      if (expiresAt !== null && expiresAt <= createdAt) throw invalid('expiresAt must be in the future')
      const plaintext = secret('art_')
      const token: ApiToken = { id: `tok_${randomUUID()}`, name: body.name, lastUsedAt: null, expiresAt, revokedAt: null, createdAt }
      db.prepare('INSERT INTO api_tokens (id, user_id, name, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(token.id, userId, token.name, sha256(plaintext), expiresAt, createdAt)
      return { token, plaintext }
    }, ({ token }) => ({ token }))
    return c.json(result.body, result.status)
  })

  function revoke(c: RelayContext, tokenId: string) {
    const changed = db.prepare(`UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?)
      WHERE id = ? AND user_id = ?`).run(new Date().toISOString(), tokenId, c.get('user').id)
    if (!changed.changes) throw notFound()
    return c.json({ ok: true as const })
  }
  app.delete('/api/v1/me/tokens/:tokenId', c => revoke(c, c.req.param('tokenId')))
  app.delete('/api/v1/me/tokens', async c => revoke(c, (await jsonInput(c, revokeTokenSchema)).body.tokenId))
}
