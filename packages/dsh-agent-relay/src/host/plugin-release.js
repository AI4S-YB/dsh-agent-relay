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
const dshComparator = /^(?:[<>]=?|=)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
export const dshRangeSchema = z.string().max(100).refine(range =>
  range.split('||').every(branch => branch.trim().split(/\s+/).every(token => dshComparator.test(token))))
export const pluginReleaseSchema = z.strictObject({ release: z.strictObject({
  version: stableVersion,
  dshVersion: z.string().max(100).regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
  dshRange: dshRangeSchema.optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  commit: z.string().regex(fullCommit).optional(),
}).nullable() })

function parseVersion(version) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(version)
  if (!match) return
  const identifiers = match.slice(1, 4).concat(match[4]?.split('.') ?? [])
  if (identifiers.some(identifier => /^0\d+$/.test(identifier))) return
  return identifiers
}

function compareVersions(left, right) {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const a = left[index]
    const b = right[index]
    if (a === b) continue
    const numericA = /^\d+$/.test(a)
    const numericB = /^\d+$/.test(b)
    if (numericA !== numericB) return numericA ? -1 : 1
    // Compare digit counts first to preserve precision for long numeric identifiers.
    if (numericA && a.length !== b.length) return a.length - b.length
    return a < b ? -1 : 1
  }
  if (left.length === right.length) return 0
  // A release sorts after its prereleases. Otherwise the shorter prefix sorts first.
  if (left.length === 3) return 1
  if (right.length === 3) return -1
  return left.length - right.length
}

function matchesComparator(comparison, operator) {
  switch (operator) {
    case '<': return comparison < 0
    case '<=': return comparison <= 0
    case '>': return comparison > 0
    case '>=': return comparison >= 0
    default: return comparison === 0
  }
}

export function satisfiesDshRange(runningVersion, range) {
  if (typeof runningVersion !== 'string' || !dshRangeSchema.safeParse(range).success) return false
  const running = parseVersion(runningVersion)
  if (!running) return false
  let matches = false
  for (const branch of range.split('||')) {
    let satisfied = true
    for (const token of branch.trim().split(/\s+/)) {
      const [, operator, version] = /^(<=|>=|<|>|=)?(.+)$/.exec(token)
      const target = parseVersion(version)
      if (!target) return false
      if (!matchesComparator(compareVersions(running, target), operator)) satisfied = false
    }
    if (satisfied) matches = true
  }
  return matches
}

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
  if (!release || !stableVersion.safeParse(installed).success) return null
  const compatible = release.dshRange ? satisfiesDshRange(running, release.dshRange) : release.dshVersion === running
  if (!compatible) return null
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
