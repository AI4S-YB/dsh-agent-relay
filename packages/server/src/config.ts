import { resolve } from 'node:path'
import {
  emailSchema, localLoginSchema, passwordSchema, usernameSchema,
} from '@local/agent-relay-shared'
import type { LocalLoginRequest } from '@local/agent-relay-shared'

export interface BootstrapAdmin {
  username: string
  displayName?: string
  email?: string
  password?: string
}

export interface Config {
  host: string
  port: number
  sqlitePath: string
  storageRoot: string
  webDistDir?: string
  pluginReleaseToken?: string
  maxFileBytes: number
  stageTtlMs: number
  gcIntervalMs: number
  maxStagedFilesPerUser: number
  maxStagedBytesPerUser: number
  authMode: 'local' | 'password' | 'oidc'
  allowLocalAuthInProduction: boolean
  publicOrigin?: string
  trustProxyHops: 0 | 1
  allowInsecureCookieInProduction: boolean
  loginRateLimitWindowMs: number
  loginRateLimitMaxAttempts: number
  loginRateLimitMaxKeys: number
  scryptMaxConcurrent: number
  bootstrapAdmin?: BootstrapAdmin
  localUsers: LocalLoginRequest[]
  localTeamPasscode?: string
  localAllowSelfRegister: boolean
  cookieSecure: boolean
  devAuthBypass: boolean
  nodeEnv?: string
}

function bool(value: string | undefined, fallback: boolean, name: string): boolean {
  if (value === undefined) return fallback
  if (value === 'true' || value === 'false') return value === 'true'
  throw new Error(name + ' must be true or false')
}

function integer(value: string | undefined, fallback: number, name: string, min: number, max: number): number {
  if (value === undefined) return fallback
  const parsed = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(name + ' must be an integer between ' + min + ' and ' + max)
  }
  return parsed
}

function origin(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === '') return undefined
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('PUBLIC_ORIGIN must be a valid HTTP(S) origin')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' ||
    parsed.username !== '' || parsed.password !== '' || parsed.pathname !== '/' && parsed.pathname !== '' ||
    value.includes('?') || value.includes('#') || parsed.search !== '' || parsed.hash !== '') {
    throw new Error('PUBLIC_ORIGIN must be an HTTP(S) origin without a path, query, or fragment')
  }
  return parsed.origin
}

function bootstrap(env: NodeJS.ProcessEnv, authMode: Config['authMode']): BootstrapAdmin | undefined {
  const names = ['BOOTSTRAP_ADMIN_USERNAME', 'BOOTSTRAP_ADMIN_DISPLAY_NAME', 'BOOTSTRAP_ADMIN_EMAIL', 'BOOTSTRAP_ADMIN_PASSWORD'] as const
  const configured = names.some(name => env[name] !== undefined)
  if (!configured) return undefined
  const username = env.BOOTSTRAP_ADMIN_USERNAME
  const displayName = env.BOOTSTRAP_ADMIN_DISPLAY_NAME
  const email = env.BOOTSTRAP_ADMIN_EMAIL
  const password = env.BOOTSTRAP_ADMIN_PASSWORD
  if (authMode === 'password' && (!username || !displayName || !email || !password)) {
    throw new Error('Password auth bootstrap requires BOOTSTRAP_ADMIN_USERNAME, BOOTSTRAP_ADMIN_DISPLAY_NAME, BOOTSTRAP_ADMIN_EMAIL, and BOOTSTRAP_ADMIN_PASSWORD')
  }
  if (!username) {
    if (authMode === 'local') return undefined
    throw new Error('BOOTSTRAP_ADMIN_USERNAME is required')
  }
  if (!usernameSchema.safeParse(username).success) throw new Error('Invalid BOOTSTRAP_ADMIN_USERNAME')
  if (email !== undefined && !emailSchema.safeParse(email).success) throw new Error('Invalid BOOTSTRAP_ADMIN_EMAIL')
  if (password !== undefined && !passwordSchema.safeParse(password).success) throw new Error('Invalid BOOTSTRAP_ADMIN_PASSWORD')
  if (displayName !== undefined && displayName.trim().length === 0) throw new Error('Invalid BOOTSTRAP_ADMIN_DISPLAY_NAME')
  return { username, displayName, email, password }
}

export function assertAuthConfig(config: Config): void {
  if (config.authMode === 'oidc') throw new Error('AUTH_MODE=oidc requires an enabled OIDC adapter')
  if (config.nodeEnv === 'production' && config.devAuthBypass) throw new Error('DEV_AUTH_BYPASS is forbidden in production')
  if (config.nodeEnv === 'production' && config.authMode === 'local' && !config.allowLocalAuthInProduction) {
    throw new Error('AUTH_MODE=local is forbidden in production unless ALLOW_LOCAL_AUTH_IN_PRODUCTION=true')
  }
  if (config.nodeEnv === 'production' && config.authMode === 'password' && !config.publicOrigin) {
    throw new Error('PUBLIC_ORIGIN is required for password auth in production')
  }
  if (config.nodeEnv === 'production' && config.authMode === 'password' && !config.cookieSecure && !config.allowInsecureCookieInProduction) {
    throw new Error('COOKIE_SECURE=true is required for password auth in production')
  }
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const authMode = env.AUTH_MODE ?? 'local'
  if (authMode !== 'local' && authMode !== 'password' && authMode !== 'oidc') {
    throw new Error('AUTH_MODE must be local, password, or oidc')
  }
  const config: Config = {
    host: env.HOST ?? '127.0.0.1',
    port: integer(env.PORT, 8090, 'PORT', 0, 65535),
    sqlitePath: env.SQLITE_PATH === ':memory:' ? ':memory:' : resolve(env.SQLITE_PATH ?? 'data/relay.sqlite'),
    storageRoot: resolve(env.STORAGE_ROOT ?? 'data/files'),
    webDistDir: env.WEB_DIST_DIR ? resolve(env.WEB_DIST_DIR) : undefined,
    pluginReleaseToken: env.RELAY_PLUGIN_RELEASE_TOKEN || undefined,
    maxFileBytes: integer(env.MAX_FILE_BYTES, 100 * 1024 * 1024, 'MAX_FILE_BYTES', 1, Number.MAX_SAFE_INTEGER),
    stageTtlMs: integer(env.STAGE_TTL_MS, 86400000, 'STAGE_TTL_MS', 1, 8640000000000000 - Date.now()),
    gcIntervalMs: integer(env.GC_INTERVAL_MS, 900000, 'GC_INTERVAL_MS', 0, 2147483647),
    maxStagedFilesPerUser: integer(env.MAX_STAGED_FILES_PER_USER, 50, 'MAX_STAGED_FILES_PER_USER', 1, Number.MAX_SAFE_INTEGER),
    maxStagedBytesPerUser: integer(env.MAX_STAGED_BYTES_PER_USER, 500 * 1024 * 1024, 'MAX_STAGED_BYTES_PER_USER', 1, Number.MAX_SAFE_INTEGER),
    authMode,
    allowLocalAuthInProduction: bool(env.ALLOW_LOCAL_AUTH_IN_PRODUCTION, false, 'ALLOW_LOCAL_AUTH_IN_PRODUCTION'),
    publicOrigin: origin(env.PUBLIC_ORIGIN),
    trustProxyHops: integer(env.TRUST_PROXY_HOPS, 0, 'TRUST_PROXY_HOPS', 0, 1) as 0 | 1,
    allowInsecureCookieInProduction: bool(env.ALLOW_INSECURE_COOKIE_IN_PRODUCTION, false, 'ALLOW_INSECURE_COOKIE_IN_PRODUCTION'),
    loginRateLimitWindowMs: integer(env.LOGIN_RATE_LIMIT_WINDOW_MS, 60_000, 'LOGIN_RATE_LIMIT_WINDOW_MS', 0, Number.MAX_SAFE_INTEGER),
    loginRateLimitMaxAttempts: integer(env.LOGIN_RATE_LIMIT_MAX_ATTEMPTS, 10, 'LOGIN_RATE_LIMIT_MAX_ATTEMPTS', 1, Number.MAX_SAFE_INTEGER),
    loginRateLimitMaxKeys: integer(env.LOGIN_RATE_LIMIT_MAX_KEYS, 10_000, 'LOGIN_RATE_LIMIT_MAX_KEYS', 1, Number.MAX_SAFE_INTEGER),
    scryptMaxConcurrent: integer(env.SCRYPT_MAX_CONCURRENT, 8, 'SCRYPT_MAX_CONCURRENT', 1, Number.MAX_SAFE_INTEGER),
    bootstrapAdmin: bootstrap(env, authMode),
    localUsers: [],
    localTeamPasscode: env.LOCAL_TEAM_PASSCODE || undefined,
    localAllowSelfRegister: bool(env.LOCAL_ALLOW_SELF_REGISTER, true, 'LOCAL_ALLOW_SELF_REGISTER'),
    cookieSecure: bool(env.COOKIE_SECURE, false, 'COOKIE_SECURE'),
    devAuthBypass: bool(env.DEV_AUTH_BYPASS, false, 'DEV_AUTH_BYPASS'),
    nodeEnv: env.NODE_ENV,
  }
  assertAuthConfig(config)
  const seed = env.LOCAL_USERS ?? 'leader_a:领导A,member_b:成员B,member_c:成员C'
  if (seed.trim()) {
    config.localUsers = seed.split(',').map(entry => {
      const colon = entry.indexOf(':')
      if (colon < 0) throw new Error('LOCAL_USERS entries must be username:Display Name')
      const parsed = localLoginSchema.safeParse({ username: entry.slice(0, colon), displayName: entry.slice(colon + 1) })
      if (!parsed.success) throw new Error('Invalid LOCAL_USERS entry')
      return parsed.data
    })
    if (new Set(config.localUsers.map(user => user.username.toLowerCase())).size !== config.localUsers.length) {
      throw new Error('LOCAL_USERS contains duplicate usernames')
    }
  }
  return config
}
