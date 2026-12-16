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

const stableVersion = z.string().regex(/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/)
export const pluginReleaseSchema = z.strictObject({ release: z.strictObject({
  version: stableVersion,
  dshVersion: z.string().max(100).regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).nullable() })

export function compatibleUpdate(release, installed, running) {
  if (!release || release.dshVersion !== running || !stableVersion.safeParse(installed).success) return null
  const current = installed.split('.').map(Number)
  const comparison = release.version.split('.').map((part, index) => Number(part) - current[index]).find(Boolean)
  if (!(comparison > 0)) return null
  const { version } = release
  const base = 'https://github.com/AI4S-YB/dsh-agent-relay/releases/'
  return { version, releaseUrl: base + 'tag/v' + version,
    downloadUrl: base + 'download/v' + version + '/local-dsh-agent-relay-' + version + '.tgz' }
}
