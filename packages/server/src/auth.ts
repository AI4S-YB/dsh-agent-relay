import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import {
  adminCreateUserSchema, adminResetPasswordSchema, adminUpdateUserSchema, adminUserSchema, changePasswordSchema,
  createTokenSchema, listAuditQuerySchema, localLoginSchema, passwordLoginSchema, revokeTokenSchema, updateMeV2Schema,
} from '@local/agent-relay-shared'
import type {
  ApiToken, AuthMode, TokenResponse, User, V2MeUser,
} from '@local/agent-relay-shared'
import type { Config } from './config.js'
import { DEFAULT_LEGACY_TASK_ID, type RelayDatabase } from './database.js'
import { audit, queryAuditEvents } from './audit.js'
import { ApiError, forbidden, idempotencyKey, invalid, jsonInput, notFound, parse, sha256, unauthorized } from './http.js'
import { idempotent, idempotentProtocol } from './idempotency.js'
import {
  extractClientIp, hashPassword, hashPasswordSync, LoginRateLimiter, normalizeEmail, normalizeIdentifier,
  normalizeUsername, ScryptSemaphore, verifyDummyPassword, verifyPassword,
} from './security.js'

export type AuthContext = { user: V2MeUser; kind: 'cookie' | 'bearer' | 'dev'; sessionId?: string; tokenScope?: 'full' | 'cli_draft' }
export type RelayEnv = { Variables: { user: User; auth: AuthContext } }
type RelayContext = Context<RelayEnv>

export interface AuthProvider {
  mode(): AuthMode
  semaphore: ScryptSemaphore
  authenticateSession(c: RelayContext): AuthContext | undefined
  mount(app: Hono<RelayEnv>): void
}

export const cookieName = 'agent_relay_session'
const sessionLifetime = 7 * 24 * 60 * 60
const userColumns = 'id, username, display_name AS displayName, email, created_at AS createdAt'
const tokenColumns = `scope, id, name, last_used_at AS lastUsedAt, expires_at AS expiresAt,
  revoked_at AS revokedAt, created_at AS createdAt`
const secret = (prefix: string) => prefix + randomBytes(32).toString('base64url')

export function v2MeUser(db: RelayDatabase, id: string): V2MeUser | undefined {
  const row = db.prepare<[string], Omit<V2MeUser, 'emailVerified'> & { emailVerified: number }>(`
    SELECT u.id, u.username, u.display_name AS displayName, u.email,
      EXISTS (SELECT 1 FROM user_contacts c WHERE c.user_id = u.id AND c.contact_type = 'email'
        AND c.verified_at IS NOT NULL AND c.revoked_at IS NULL) AS emailVerified,
      u.system_role AS systemRole, u.created_at AS createdAt
    FROM users u WHERE u.id = ?
  `).get(id)
  return row ? { ...row, emailVerified: Boolean(row.emailVerified) } : undefined
}

function newUser(db: RelayDatabase, username: string, displayName = username, email: string | null = null, passwordHash: string | null = null, systemRole: 'user' | 'system_admin' = 'user'): User {
  const user = { id: `usr_${randomUUID()}`, username, displayName, email, createdAt: new Date().toISOString() }
  db.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, system_role, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(user.id, user.username, user.displayName, user.email, passwordHash, systemRole, user.createdAt)
  if (email !== null) {
    db.prepare(`INSERT INTO user_contacts (id, user_id, contact_type, normalized_value, raw_value, verified_at, created_at)
      VALUES (?, ?, 'email', ?, ?, ?, ?)`).run(`uc_${randomUUID()}`, user.id, normalizeEmail(email), email, user.createdAt, user.createdAt)
  }
  return user
}

function passcodeMatches(actual: string, expected: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value, 'utf16le').digest()
  return timingSafeEqual(digest(actual), digest(expected))
}

function ensureContact(db: RelayDatabase, userId: string, type: 'email' | 'phone', rawValue: string, at: string): void {
  const normalized = type === 'email' ? normalizeEmail(rawValue) : rawValue.trim()
  const collision = db.prepare<[string, string, string], { userId: string }>(`
    SELECT user_id AS userId FROM user_contacts
    WHERE contact_type = ? AND normalized_value = ? AND revoked_at IS NULL AND user_id <> ?
  `).get(type, normalized, userId)
  if (collision) throw new ApiError(409, 'conflict', 'Contact is already in use')
  db.prepare(`UPDATE user_contacts SET revoked_at = ? WHERE user_id = ? AND contact_type = ? AND revoked_at IS NULL`)
    .run(at, userId, type)
  db.prepare(`INSERT INTO user_contacts (id, user_id, contact_type, normalized_value, raw_value, verified_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(`uc_${randomUUID()}`, userId, type, normalized, rawValue, at, at)
  if (type === 'email') db.prepare('UPDATE users SET email = ? WHERE id = ?').run(normalized, userId)
}

function grantLegacyAdmin(db: RelayDatabase, userId: string, at: string): void {
  if (!db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(DEFAULT_LEGACY_TASK_ID)) return
  db.prepare(`INSERT INTO task_members (task_id, user_id, role, joined_at) VALUES (?, ?, 'admin', ?)
    ON CONFLICT(task_id, user_id) DO UPDATE SET role = 'admin'`).run(DEFAULT_LEGACY_TASK_ID, userId, at)
}

function seedBootstrap(db: RelayDatabase, config: Config): void {
  if (config.authMode === 'local') {
    if (!config.bootstrapAdmin) return
    const input = config.bootstrapAdmin
    const at = new Date().toISOString()
    db.transaction(() => {
      let row = db.prepare<[string], { id: string }>('SELECT id FROM users WHERE lower(username) = ?').get(normalizeUsername(input.username))
      if (!row) {
        const created = newUser(db, input.username, input.displayName ?? input.username, null, null, 'system_admin')
        row = { id: created.id }
      } else {
        db.prepare("UPDATE users SET system_role = 'system_admin', disabled_at = NULL WHERE id = ?").run(row.id)
      }
      if (input.email !== undefined) ensureContact(db, row.id, 'email', input.email, at)
      grantLegacyAdmin(db, row.id, at)
    }).immediate()
    return
  }
  if (config.authMode !== 'password') return
  const configured = config.bootstrapAdmin
  db.transaction(() => {
    const ready = db.prepare(`SELECT 1 FROM users WHERE system_role = 'system_admin' AND disabled_at IS NULL AND password_hash IS NOT NULL LIMIT 1`).get()
    if (!ready && configured) {
      const at = new Date().toISOString()
      const normalized = normalizeUsername(configured.username)
      let row = db.prepare<[string], { id: string; passwordHash: string | null }>(
        'SELECT id, password_hash AS passwordHash FROM users WHERE lower(username) = ?',
      ).get(normalized)
      const passwordHash = configured.password === undefined ? null : hashPasswordSync(configured.password)
      if (!row) {
        const created = newUser(db, configured.username, configured.displayName ?? configured.username,
          null, passwordHash, 'system_admin')
        row = { id: created.id, passwordHash }
      } else {
        db.prepare(`UPDATE users SET system_role = 'system_admin', disabled_at = NULL,
          password_hash = COALESCE(password_hash, ?) WHERE id = ?`).run(passwordHash, row.id)
      }
      if (configured.email !== undefined) ensureContact(db, row.id, 'email', configured.email, at)
      grantLegacyAdmin(db, row.id, at)
    }
  }).immediate()
  if (!db.prepare(`SELECT 1 FROM users WHERE system_role = 'system_admin' AND disabled_at IS NULL AND password_hash IS NOT NULL LIMIT 1`).get()) {
    throw new Error('Password auth requires an active system admin with a password')
  }
}

interface LoginResult {
  user: User
  sessionId: string
  expiresAt: string
  sessionToken?: string
}

export function createAuthProvider(db: RelayDatabase, config: Config): AuthProvider {
  const semaphore = new ScryptSemaphore(config.scryptMaxConcurrent)
  const limiter = new LoginRateLimiter({
    windowMs: config.loginRateLimitWindowMs,
    maxAttempts: config.loginRateLimitMaxAttempts,
    maxKeys: config.loginRateLimitMaxKeys,
  })
  const byUsername = db.prepare<[string], User>(`SELECT ${userColumns} FROM users WHERE lower(username) = ?`)
  const cookieOptions = { httpOnly: true, sameSite: 'Lax' as const, path: '/', secure: config.cookieSecure }
  db.transaction(() => {
    if (config.authMode === 'local' && !db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
      for (const user of config.localUsers) newUser(db, user.username, user.displayName)
    }
  }).immediate()
  seedBootstrap(db, config)

  const mode = (): AuthMode => ({
    authMode: config.authMode,
    allowSelfRegister: config.authMode === 'local' ? config.localAllowSelfRegister : false,
    passcodeRequired: config.authMode === 'local' && config.localTeamPasscode !== undefined,
    devHeaderEnabled: config.devAuthBypass,
  })

  const authenticateSession = (c: RelayContext): AuthContext | undefined => {
    const authorization = c.req.header('Authorization')
    if (authorization !== undefined) {
      const match = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(authorization)
      if (!match) return undefined
      const at = new Date().toISOString()
      const used = db.prepare<[string, string, string, string], { userId: string; scope: 'full' | 'cli_draft' }>(`
        UPDATE api_tokens SET last_used_at = MAX(COALESCE(last_used_at, ?), ?)
        WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
          AND EXISTS (SELECT 1 FROM users WHERE users.id = api_tokens.user_id AND users.disabled_at IS NULL)
        RETURNING user_id AS userId, scope
      `).get(at, at, sha256(match[1]), at)
      if (!used) return undefined
      const user = v2MeUser(db, used.userId)
      return user ? { user, kind: 'bearer', tokenScope: used.scope } : undefined
    }
    const cookie = getCookie(c, cookieName)
    if (cookie) {
      const session = db.prepare<[string, string], { sessionId: string; userId: string }>(`
        SELECT s.id AS sessionId, s.user_id AS userId FROM web_sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled_at IS NULL
      `).get(sha256(cookie), new Date().toISOString())
      if (session) {
        const user = v2MeUser(db, session.userId)
        if (user) return { user, kind: 'cookie', sessionId: session.sessionId }
      }
    }
    const devUsername = c.req.header('X-Dev-User')
    if (!config.devAuthBypass || !devUsername) return undefined
    const user = byUsername.get(normalizeUsername(devUsername))
    if (!user) return undefined
    const row = db.prepare<[string], { disabled: string | null }>('SELECT disabled_at AS disabled FROM users WHERE id = ?').get(user.id)
    if (!row || row.disabled !== null) return undefined
    const v2 = v2MeUser(db, user.id)
    return v2 ? { user: v2, kind: 'dev' } : undefined
  }

  const provider: AuthProvider = {
    mode,
    semaphore,
    authenticateSession,
    mount(app) {
      app.get('/auth/mode', c => c.json(mode()))
      app.post('/auth/password/login', async c => {
        if (config.authMode !== 'password') throw new ApiError(403, 'auth_mode_disabled', 'Password authentication is disabled')
        const { body } = await jsonInput(c, passwordLoginSchema)
        const identifier = normalizeIdentifier(body.identifier)
        const forwarded = c.req.header('X-Forwarded-For')
        const socketAddress = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress
        const clientIp = extractClientIp({ xForwardedFor: forwarded, socketAddress }, config.trustProxyHops)
        limiter.check(`ip:${clientIp}`)
        limiter.check(`id:${identifier}`)
        const rows = db.prepare<[string, string], {
          id: string; username: string; displayName: string; email: string | null; createdAt: string; passwordHash: string | null; disabledAt: string | null
        }>(`
          SELECT DISTINCT u.id, u.username, u.display_name AS displayName, u.email, u.created_at AS createdAt,
            u.password_hash AS passwordHash, u.disabled_at AS disabledAt
          FROM users u LEFT JOIN user_contacts c ON c.user_id = u.id AND c.contact_type = 'email'
            AND c.normalized_value = ? AND c.verified_at IS NOT NULL AND c.revoked_at IS NULL
          WHERE lower(u.username) = ? OR c.user_id IS NOT NULL
        `).all(identifier, identifier)
        const row = rows.length === 1 ? rows[0] : undefined
        if (!row || row.disabledAt !== null || row.passwordHash === null) {
          await verifyDummyPassword(body.password, semaphore)
          throw unauthorized('Invalid credentials')
        }
        if (!await verifyPassword(body.password, row.passwordHash, semaphore)) throw unauthorized('Invalid credentials')
        const at = new Date()
        const sessionToken = secret('ars_')
        const sessionId = `ses_${randomUUID()}`
        const expiresAt = new Date(at.getTime() + sessionLifetime * 1000).toISOString()
        db.prepare('INSERT INTO web_sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(sessionId, row.id, sha256(sessionToken), expiresAt, at.toISOString())
        const user = v2MeUser(db, row.id)
        if (!user) throw unauthorized('Invalid credentials')
        setCookie(c, cookieName, sessionToken, { ...cookieOptions, expires: new Date(expiresAt) })
        c.header('Cache-Control', 'no-store')
        return c.json({ user }, 200)
      })
      app.post('/auth/local/login', async c => {
        if (config.authMode !== 'local') throw new ApiError(403, 'auth_mode_disabled', 'Local authentication is disabled')
        const { body } = await jsonInput(c, localLoginSchema)
        if (config.localTeamPasscode !== undefined && !passcodeMatches(body.passcode ?? '', config.localTeamPasscode)) {
          throw unauthorized('Invalid team passcode')
        }
        const key = idempotencyKey(c)
        const at = new Date()
        const request = { username: body.username, displayName: body.displayName ?? null }
        const result = idempotent<LoginResult, 200>(db, key, 'local-login', `local:${normalizeUsername(body.username)}`, request, 200, () => {
          let user = byUsername.get(normalizeUsername(body.username))
          if (!user) {
            if (!config.localAllowSelfRegister) throw unauthorized('Local account is unavailable')
            user = newUser(db, body.username, body.displayName)
          }
          const active = db.prepare<[string], { disabledAt: string | null }>('SELECT disabled_at AS disabledAt FROM users WHERE id = ?').get(user.id)
          if (!active || active.disabledAt !== null) throw unauthorized('Authentication required')
          const sessionToken = secret('ars_')
          const sessionId = `ses_${randomUUID()}`
          const expiresAt = new Date(at.getTime() + sessionLifetime * 1000).toISOString()
          db.prepare('INSERT INTO web_sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(sessionId, user.id, sha256(sessionToken), expiresAt, at.toISOString())
          return { user, sessionId, expiresAt, sessionToken }
        }, ({ user, sessionId, expiresAt }) => ({ user, sessionId, expiresAt }))
        const active = db.prepare<[string], { disabledAt: string | null }>('SELECT disabled_at AS disabledAt FROM users WHERE id = ?').get(result.body.user.id)
        if (!active || active.disabledAt !== null) throw unauthorized('Authentication required')
        let sessionToken = result.body.sessionToken
        if (!sessionToken) {
          const previous = getCookie(c, cookieName)
          if (previous && db.prepare('SELECT 1 FROM web_sessions WHERE id = ? AND token_hash = ? AND expires_at > ?')
            .get(result.body.sessionId, sha256(previous), at.toISOString())) sessionToken = previous
          else {
            sessionToken = secret('ars_')
            const updated = db.prepare('UPDATE web_sessions SET token_hash = ? WHERE id = ? AND expires_at > ?')
              .run(sha256(sessionToken), result.body.sessionId, at.toISOString())
            if (!updated.changes) throw unauthorized('Session ended. Sign in with a new Idempotency-Key')
          }
        }
        setCookie(c, cookieName, sessionToken, { ...cookieOptions, expires: new Date(result.body.expiresAt) })
        c.header('Cache-Control', 'no-store')
        return c.json({ user: result.body.user }, result.status)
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
  return provider
}

export function authenticateRequest(_db: RelayDatabase, provider: AuthProvider, c: RelayContext): AuthContext | undefined {
  return provider.authenticateSession(c)
}

function adminOnly(c: RelayContext): AuthContext {
  const auth = c.get('auth')
  if (auth.kind !== 'cookie' || auth.user.systemRole !== 'system_admin') throw forbidden('System admin cookie session required')
  return auth
}

function adminUser(db: RelayDatabase, id: string) {
  const row = db.prepare<[string], {
    id: string; username: string; displayName: string; email: string | null; emailVerified: number; phone: string | null; systemRole: 'user' | 'system_admin'; disabledAt: string | null; createdAt: string
  }>(`
    SELECT u.id, u.username, u.display_name AS displayName, u.email,
      EXISTS (SELECT 1 FROM user_contacts c WHERE c.user_id = u.id AND c.contact_type = 'email' AND c.verified_at IS NOT NULL AND c.revoked_at IS NULL) AS emailVerified,
      (SELECT raw_value FROM user_contacts c WHERE c.user_id = u.id AND c.contact_type = 'phone' AND c.revoked_at IS NULL) AS phone,
      u.system_role AS systemRole, u.disabled_at AS disabledAt, u.created_at AS createdAt
    FROM users u WHERE u.id = ?
  `).get(id)
  return row ? { ...row, emailVerified: Boolean(row.emailVerified) } as ReturnType<typeof adminUserSchema.parse> : undefined
}

export function mountIdentityRoutes(app: Hono<RelayEnv>, db: RelayDatabase, config: Config, provider: AuthProvider): void {
  app.get('/api/v1/me', c => c.json({ user: c.get('user') }))
  app.get('/api/v1/users', c => c.json({ users: db.prepare<[], User>(`SELECT ${userColumns} FROM users WHERE disabled_at IS NULL ORDER BY username`).all() }))
  app.get('/api/v2/me', c => c.json({ user: c.get('auth').user }))
  app.patch('/api/v2/me', async c => {
    const { body } = await jsonInput(c, updateMeV2Schema)
    const userId = c.get('auth').user.id
    db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(body.displayName, userId)
    audit(db, { actorId: userId, action: 'user.updated', objectType: 'user', objectId: userId, metadata: { displayNameUpdated: true } })
    const user = v2MeUser(db, userId)
    if (!user) throw unauthorized()
    return c.json({ user })
  })
  app.post('/api/v2/me/password', async c => {
    const auth = c.get('auth')
    if (auth.kind !== 'cookie') throw forbidden('Cookie session required')
    if (config.authMode !== 'password') throw new ApiError(403, 'auth_mode_disabled', 'Password authentication is disabled')
    const { body } = await jsonInput(c, changePasswordSchema)
    const stored = db.prepare<[string], { passwordHash: string | null }>('SELECT password_hash AS passwordHash FROM users WHERE id = ?').get(auth.user.id)
    if (!stored?.passwordHash || !await verifyPassword(body.currentPassword, stored.passwordHash, provider.semaphore)) {
      throw unauthorized('Invalid credentials')
    }
    const passwordHash = await hashPassword(body.newPassword, provider.semaphore)
    db.transaction(() => {
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, auth.user.id)
      if (auth.sessionId) db.prepare('DELETE FROM web_sessions WHERE user_id = ? AND id <> ?').run(auth.user.id, auth.sessionId)
      else db.prepare('DELETE FROM web_sessions WHERE user_id = ?').run(auth.user.id)
      audit(db, { actorId: auth.user.id, action: 'user.password_changed', objectType: 'user', objectId: auth.user.id })
    }).immediate()
    c.header('Cache-Control', 'no-store')
    return c.json({ ok: true as const })
  })
  app.get('/api/v2/users', c => c.json({ users: db.prepare<[], User>(`SELECT ${userColumns} FROM users WHERE disabled_at IS NULL ORDER BY username`).all() }))

  const listTokens = (c: RelayContext) => {
    const tokens = db.prepare<[string], ApiToken>(`SELECT ${tokenColumns} FROM api_tokens WHERE user_id = ? ORDER BY created_at, id`)
      .all(c.get('user').id)
    return c.json({ tokens })
  }
  const createToken = async (c: RelayContext, protocol: 'v1' | 'v2') => {
    const { body, raw } = await jsonInput(c, createTokenSchema)
    const userId = c.get('user').id
    const run = protocol === 'v1' ? idempotent : ((database: RelayDatabase, key: string | undefined, scope: string, actorId: string, request: unknown, status: 201, action: () => TokenResponse, replay: (body: TokenResponse) => TokenResponse) =>
      idempotentProtocol(database, 'v2', key, scope, actorId, request, status, action, replay))
    const result = run(db, idempotencyKey(c, protocol === 'v2'), 'create-token', userId, raw, 201, () => {
      const createdAt = new Date().toISOString()
      const expiresAt = body.expiresAt ? new Date(body.expiresAt).toISOString() : body.scope === 'cli_draft' ? new Date(Date.now() + 30 * 86400000).toISOString() : null
      if (expiresAt !== null && expiresAt <= createdAt) throw invalid('expiresAt must be in the future')
      const plaintext = secret('art_')
      const token: ApiToken = { scope: body.scope ?? 'full', id: `tok_${randomUUID()}`, name: body.name, lastUsedAt: null, expiresAt, revokedAt: null, createdAt }
      db.prepare('INSERT INTO api_tokens (id, user_id, name, token_hash, expires_at, created_at, scope) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(token.id, userId, token.name, sha256(plaintext), expiresAt, createdAt, token.scope)
      return { token, plaintext }
    }, ({ token }) => ({ token }))
    return c.json(result.body, result.status)
  }
  const revoke = (c: RelayContext, tokenId: string) => {
    const changed = db.prepare(`UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?)
      WHERE id = ? AND user_id = ?`).run(new Date().toISOString(), tokenId, c.get('user').id)
    if (!changed.changes) throw notFound()
    return c.json({ ok: true as const })
  }
  app.get('/api/v1/me/tokens', listTokens)
  app.post('/api/v1/me/tokens', c => createToken(c, 'v1'))
  app.delete('/api/v1/me/tokens/:tokenId', c => revoke(c, c.req.param('tokenId')))
  app.delete('/api/v1/me/tokens', async c => revoke(c, (await jsonInput(c, revokeTokenSchema)).body.tokenId))
  app.get('/api/v2/me/tokens', listTokens)
  app.post('/api/v2/me/tokens', c => createToken(c, 'v2'))
  app.delete('/api/v2/me/tokens/:tokenId', c => revoke(c, c.req.param('tokenId')))
  app.delete('/api/v2/me/tokens', async c => revoke(c, (await jsonInput(c, revokeTokenSchema)).body.tokenId))

  app.get('/api/v2/admin/users', c => {
    adminOnly(c)
    const users = db.prepare<[], ReturnType<typeof adminUserSchema.parse>>(`
      SELECT u.id, u.username, u.display_name AS displayName, u.email,
        EXISTS (SELECT 1 FROM user_contacts c WHERE c.user_id = u.id AND c.contact_type = 'email' AND c.verified_at IS NOT NULL AND c.revoked_at IS NULL) AS emailVerified,
        (SELECT raw_value FROM user_contacts c WHERE c.user_id = u.id AND c.contact_type = 'phone' AND c.revoked_at IS NULL) AS phone,
        u.system_role AS systemRole, u.disabled_at AS disabledAt, u.created_at AS createdAt
      FROM users u ORDER BY u.username
    `).all().map(user => ({ ...user, emailVerified: Boolean(user.emailVerified) }))
    return c.json({ users })
  })

  app.get('/api/v2/admin/audit', c => {
    adminOnly(c)
    const query = parse(listAuditQuerySchema, c.req.query())
    return c.json(queryAuditEvents(db, {
      objectType: 'user', objectId: query.objectId, action: query.action, limit: query.limit, cursor: query.cursor,
    }))
  })

  app.post('/api/v2/admin/users', async c => {
    const actor = adminOnly(c)
    const { body, raw } = await jsonInput(c, adminCreateUserSchema)
    const passwordHash = await hashPassword(body.password, provider.semaphore)
    const result = idempotentProtocol(db, 'v2', idempotencyKey(c, true), 'admin-create-user', actor.user.id, raw, 201, () => {
      const at = new Date().toISOString()
      const username = normalizeUsername(body.username)
      const email = normalizeEmail(body.email)
      if (username === email) throw new ApiError(409, 'conflict', 'Username or email is already in use')
      const collision = db.prepare<[string, string, string, string], { id: string }>(`SELECT id FROM users
        WHERE lower(username) IN (?, ?) OR lower(email) IN (?, ?) LIMIT 1`).get(username, email, username, email)
      const contactCollision = db.prepare<[string, string], { userId: string }>(`SELECT user_id AS userId FROM user_contacts
        WHERE contact_type = 'email' AND normalized_value IN (?, ?) AND revoked_at IS NULL LIMIT 1`).get(username, email)
      if (collision || contactCollision) throw new ApiError(409, 'conflict', 'Username or email is already in use')
      const phone = body.phone?.trim() ?? null
      if (phone && db.prepare<[string], { id: string }>(`SELECT user_id AS id FROM user_contacts WHERE contact_type = 'phone' AND normalized_value = ? AND revoked_at IS NULL`).get(phone)) {
        throw new ApiError(409, 'conflict', 'Phone is already in use')
      }
      const user = newUser(db, body.username, body.displayName, email, passwordHash, body.systemRole ?? 'user')
      if (phone) ensureContact(db, user.id, 'phone', phone, at)
      audit(db, { actorId: actor.user.id, action: 'user.created', objectType: 'user', objectId: user.id, metadata: { systemRole: body.systemRole ?? 'user', phoneUpdated: Boolean(phone) } })
      return { user: adminUser(db, user.id)! }
    })
    return c.json(result.body, result.status)
  })

  app.patch('/api/v2/admin/users/:userId', async c => {
    const actor = adminOnly(c)
    const targetId = c.req.param('userId')
    const { body } = await jsonInput(c, adminUpdateUserSchema)
    const at = new Date().toISOString()
    const result = db.transaction(() => {
      const target = db.prepare<[string], { id: string; systemRole: 'user' | 'system_admin'; disabledAt: string | null }>(
        'SELECT id, system_role AS systemRole, disabled_at AS disabledAt FROM users WHERE id = ?',
      ).get(targetId)
      if (!target) throw notFound()
      if (targetId === actor.user.id && body.disabled === true) throw new ApiError(409, 'cannot_disable_self', 'Cannot disable current admin')
      if (targetId === actor.user.id && body.systemRole === 'user') throw new ApiError(409, 'cannot_demote_self', 'Cannot demote current admin')
      const demoting = body.systemRole === 'user' && target.systemRole === 'system_admin'
      const disabling = body.disabled === true && target.disabledAt === null
      if ((demoting || disabling) && !db.prepare<[string], { count: number }>(`SELECT count(*) AS count FROM users WHERE system_role = 'system_admin' AND disabled_at IS NULL AND id <> ?`).get(targetId)!.count) {
        throw new ApiError(409, 'last_system_admin', 'Cannot remove last active system admin')
      }
      if (body.email !== undefined) {
        const email = normalizeEmail(body.email)
        const collision = db.prepare<[string, string, string], { id: string }>(`SELECT id FROM users
          WHERE lower(username) = ? OR (lower(email) = ? AND id <> ?) LIMIT 1`).get(email, email, targetId)
        const contactCollision = db.prepare<[string, string], { userId: string }>(`SELECT user_id AS userId FROM user_contacts
          WHERE contact_type = 'email' AND normalized_value = ? AND revoked_at IS NULL AND user_id <> ? LIMIT 1`).get(email, targetId)
        if (collision || contactCollision) throw new ApiError(409, 'conflict', 'Username or email is already in use')
        ensureContact(db, targetId, 'email', email, at)
      }
      if (body.phone !== undefined) {
        if (body.phone === null) db.prepare(`UPDATE user_contacts SET revoked_at = ? WHERE user_id = ? AND contact_type = 'phone' AND revoked_at IS NULL`).run(at, targetId)
        else ensureContact(db, targetId, 'phone', body.phone, at)
      }
      db.prepare(`UPDATE users SET display_name = COALESCE(?, display_name), disabled_at = CASE WHEN ? IS NULL THEN disabled_at WHEN ? = 1 THEN ? ELSE NULL END,
        system_role = COALESCE(?, system_role) WHERE id = ?`).run(body.displayName ?? null, body.disabled === undefined ? null : body.disabled ? 1 : 0, body.disabled === undefined ? null : body.disabled ? 1 : 0, body.disabled ? at : null, body.systemRole ?? null, targetId)
      if (body.disabled === true) {
        db.prepare('DELETE FROM web_sessions WHERE user_id = ?').run(targetId)
        db.prepare('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?').run(at, targetId)
      }
      audit(db, { actorId: actor.user.id, action: 'user.updated', objectType: 'user', objectId: targetId, metadata: { emailUpdated: body.email !== undefined, phoneUpdated: body.phone !== undefined, displayNameUpdated: body.displayName !== undefined } })
      if (body.disabled === true) audit(db, { actorId: actor.user.id, action: 'user.disabled', objectType: 'user', objectId: targetId })
      if (body.disabled === false) audit(db, { actorId: actor.user.id, action: 'user.enabled', objectType: 'user', objectId: targetId })
      if (body.systemRole !== undefined) audit(db, { actorId: actor.user.id, action: 'user.role_changed', objectType: 'user', objectId: targetId, metadata: { systemRole: body.systemRole } })
      return { user: adminUser(db, targetId)! }
    }).immediate()
    return c.json(result)
  })

  app.post('/api/v2/admin/users/:userId/reset-password', async c => {
    const actor = adminOnly(c)
    const targetId = c.req.param('userId')
    const { body } = await jsonInput(c, adminResetPasswordSchema)
    const passwordHash = await hashPassword(body.newPassword, provider.semaphore)
    db.transaction(() => {
      if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(targetId)) throw notFound()
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, targetId)
      db.prepare('DELETE FROM web_sessions WHERE user_id = ?').run(targetId)
      audit(db, { actorId: actor.user.id, action: 'user.password_reset', objectType: 'user', objectId: targetId })
    }).immediate()
    return c.json({ ok: true as const })
  })
}
