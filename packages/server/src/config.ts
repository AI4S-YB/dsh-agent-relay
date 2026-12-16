import { resolve } from 'node:path'
import { localLoginSchema } from '@local/agent-relay-shared'
import type { LocalLoginRequest } from '@local/agent-relay-shared'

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
  authMode: 'local' | 'oidc'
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

export function assertAuthConfig(config: Config): void {
  if (config.nodeEnv === 'production' && config.devAuthBypass) throw new Error('DEV_AUTH_BYPASS is forbidden in production')
  if (config.authMode !== 'local') throw new Error('AUTH_MODE=oidc requires an enabled OIDC adapter')
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const authMode = env.AUTH_MODE ?? 'local'
  if (authMode !== 'local' && authMode !== 'oidc') throw new Error('AUTH_MODE must be local or oidc')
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
    if (new Set(config.localUsers.map(user => user.username)).size !== config.localUsers.length) {
      throw new Error('LOCAL_USERS contains duplicate usernames')
    }
  }
  return config
}
