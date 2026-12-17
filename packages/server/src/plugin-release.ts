import { pluginCommitSchema, pluginReleaseSchema } from '@local/agent-relay-shared'
import type { PluginGitRelease } from '@local/agent-relay-shared'
import { z } from 'zod'
import { ApiError } from './http.js'

const repository = 'https://api.github.com/repos/AI4S-YB/dsh-agent-relay'
const assetSchema = z.object({ id: z.number().int().positive(), name: z.string(), size: z.number().int().nonnegative(),
  digest: z.string().nullable().optional() })
const releaseSchema = z.object({ tag_name: z.string(), draft: z.literal(false), prerelease: z.literal(false), assets: z.array(assetSchema) })
const gitObjectSchema = z.object({ object: z.object({ type: z.enum(['commit', 'tag']), sha: pluginCommitSchema }) })
const unavailable = (message = 'Plugin release check is temporarily unavailable') => new ApiError(503, 'release_unavailable', message)

async function readJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.ok || !response.body) throw unavailable(`GitHub release request returned HTTP ${response.status}`)
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let remaining = maxBytes
  let text = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return JSON.parse(text + decoder.decode())
      remaining -= value.length
      if (remaining < 0) {
        await reader.cancel()
        throw unavailable('GitHub release response exceeded the size limit')
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally { reader.releaseLock() }
}

export function createPluginReleaseCheck(token?: string, fetcher = fetch, reportError?: (error: Error) => void) {
  const headers = { 'User-Agent': 'agent-relay', 'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}) }
  async function load(): Promise<PluginGitRelease | null> {
    const signal = AbortSignal.timeout(8000)
    const metadata = {
      headers: { ...headers, Accept: 'application/vnd.github+json' }, redirect: 'error', signal,
    } as const
    const response = await fetcher(`${repository}/releases/latest`, metadata)
    if (response.status === 404) {
      await response.body?.cancel()
      const access = await fetcher(repository, metadata)
      await access.body?.cancel()
      if (access.ok) return null
      throw unavailable(`GitHub release repository lookup returned HTTP ${access.status}`)
    }
    const release = releaseSchema.parse(await readJson(response, 256 * 1024))
    const manifest = release.assets.find(asset => asset.name === 'dsh-agent-relay-update.json')
    if (!manifest) return null
    if (manifest.size > 8192) throw unavailable('GitHub release manifest exceeded the size limit')
    let asset = await fetcher(`${repository}/releases/assets/${manifest.id}`, {
      headers: { ...headers, Accept: 'application/octet-stream' }, redirect: 'manual', signal,
    })
    if (asset.status === 302) {
      await asset.body?.cancel()
      const url = new URL(asset.headers.get('Location') ?? '')
      if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(url.hostname)) {
        throw unavailable('GitHub release asset used an unexpected redirect')
      }
      asset = await fetcher(url, { redirect: 'error', signal })
    }
    const update = pluginReleaseSchema.parse(await readJson(asset, 8192))
    const tarball = release.assets.find(item => item.name === `local-dsh-agent-relay-${update.version}.tgz`)
    if (release.tag_name !== `v${update.version}` || !tarball || tarball.digest !== `sha256:${update.sha256}`) {
      throw unavailable('GitHub release tag, tarball name or SHA-256 did not match its manifest')
    }
    try {
      const ref = await fetcher(`${repository}/git/ref/tags/${encodeURIComponent(release.tag_name)}`, metadata)
      const { object } = gitObjectSchema.parse(await readJson(ref, 64 * 1024))
      if (object.type === 'commit') return { ...update, commit: object.sha }
      const tag = await fetcher(`${repository}/git/tags/${object.sha}`, metadata)
      const target = gitObjectSchema.parse(await readJson(tag, 64 * 1024)).object
      if (target.type !== 'commit') throw unavailable('GitHub release tag did not point to a commit')
      return { ...update, commit: target.sha }
    } catch (error) {
      reportError?.(error instanceof ApiError ? error : new Error('GitHub release commit lookup failed'))
      return update
    }
  }

  let expiry = 0
  let cached: ReturnType<typeof load>
  return () => {
    if (Date.now() >= expiry) {
      expiry = Infinity
      cached = load().then(value => {
        expiry = Date.now() + 60 * 60_000
        return value
      }, error => {
        expiry = Date.now() + 60_000
        reportError?.(error instanceof ApiError ? error : new Error('GitHub release check failed while fetching or parsing metadata'))
        throw unavailable()
      })
    }
    return cached
  }
}
