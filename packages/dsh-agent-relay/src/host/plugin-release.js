import { createRequire } from 'node:module'
import { z } from 'zod'

const require = createRequire(import.meta.url)
export const installedVersion = require('../../package.json').version
export function runningDshVersion(installAnchor) {
  if (!installAnchor) return
  try { return createRequire(installAnchor)('@deepseek-ai/dsh-app-boot').getDshRuntimeVersion() }
  catch { /* Try the installation manifest if app-boot is unavailable. */ }
  try {
    const manifest = require(installAnchor)
    if (manifest.name === '@deepseek-ai/dsh') return manifest.version
  } catch { /* The running version is required to offer an update. */ }
}

const releaseRepository = 'AI4S-YB/dsh-agent-relay'
const pluginPath = 'packages/dsh-agent-relay'
const fullCommit = /^[0-9a-f]{40}$/
const stableVersion = z.string().regex(/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/)
export const pluginReleaseSchema = z.strictObject({ release: z.strictObject({
  version: stableVersion,
  dshVersion: z.string().max(100).regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  commit: z.string().regex(fullCommit).optional(),
}).nullable() })

function pinnedRelayPrefix(source) {
  if (typeof source !== 'string') return
  const hash = source.indexOf('#')
  if (hash < 0) return
  const prefix = source.slice(0, hash)
  // This prefix goes back to the browser. Never echo URL credentials or arbitrary Git transports.
  const origin = /^(?:github:|git@github\.com:|(?:git\+)?https:\/\/github\.com\/|git\+ssh:\/\/git@github\.com\/)/i.exec(prefix)
  if (!origin || prefix.slice(origin[0].length).replace(/\/+$/, '').replace(/\.git$/i, '') !== releaseRepository) return
  const parameters = source.slice(hash + 1).split('&')
  const path = parameters.find(parameter => parameter.startsWith('path:'))
  const commit = parameters.find(parameter => !parameter.startsWith('path:'))
  if (parameters.length !== 2 || !path || !commit || !/^[0-9a-f]{40}$/i.test(commit) ||
    path.slice(5).replace(/^\/+|\/+$/g, '') !== pluginPath) return
  return prefix
}

export function compatibleUpdate(release, installed, running, installedSource) {
  if (!release || release.dshVersion !== running || !stableVersion.safeParse(installed).success) return null
  const current = installed.split('.').map(Number)
  const comparison = release.version.split('.').map((part, index) => Number(part) - current[index]).find(Boolean)
  if (!(comparison > 0)) return null
  const { version, commit } = release
  const base = 'https://github.com/' + releaseRepository + '/releases/'
  const update = { version, releaseUrl: base + 'tag/v' + version,
    downloadUrl: base + 'download/v' + version + '/local-dsh-agent-relay-' + version + '.tgz' }
  if (!commit || !fullCommit.test(commit)) return update
  const pin = '#' + commit + '&path:' + pluginPath
  const prefix = pinnedRelayPrefix(installedSource)
  const git = prefix ? {
    gitSpec: prefix + pin,
    ...(/^(?:github:|https?:\/\/)/i.test(prefix) ? {
      gitFallbackSpec: 'git+ssh://git@github.com/' + releaseRepository + '.git' + pin,
    } : {}),
  } : {}
  return { ...update, installSpec: 'github:' + releaseRepository + pin, ...git }
}
