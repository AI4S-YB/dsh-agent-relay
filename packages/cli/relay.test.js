import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { text } from 'node:stream/consumers'
import { emptyThreadLiveState } from '@local/agent-relay-shared'

test('login, XML pull with download and single-file private draft', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-cli-'))
  const config = join(dir, 'config.json')
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer secret')
    const send = data => res.end(JSON.stringify(data))
    if (req.url === '/api/v2/me') {
      res.setHeader('X-Relay-Token-Scope', 'cli_draft')
      return send({ user: { username: 'alice', id: 'u' } })
    }
    if (req.url === '/api/v2/threads/th/handoff-context?sinceSeq=2') {
      const liveState = { ...emptyThreadLiveState(), latestHandoffSeq: 3, latestFiles: [{ fileId: 'fil_a', filename: 'old.txt' }] }
      return send({ thread: { id: 'th', title: 'Test', latestHandoffSeq: 3, liveState }, handoffs: [], openRequestsForMe: [] })
    }
    if (req.url === '/api/v2/threads/th/files/fil_a') return res.end('old')
    assert.ok(req.headers['idempotency-key'])
    if (req.url === '/api/v2/threads/th/files') {
      assert.equal(await text(req), 'new')
      return send({ file: { id: 'fil_b' } })
    }
    assert.equal(req.url, '/api/v2/drafts')
    assert.deepEqual(JSON.parse(await text(req)).attachment, { fileId: 'fil_b', replacesFileId: 'fil_a', note: 'revision' })
    send({ reviewUrl: 'https://relay.test/threads/th?draft=drf_1' })
  })
  t.after(async () => { server.close(); await rm(dir, { recursive: true, force: true }) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const run = async (...args) => (await promisify(execFile)(process.execPath, ['relay.js', ...args], {
    env: { ...process.env, RELAY_CONFIG_PATH: config },
  })).stdout.trim()
  assert.equal(await run('auth', 'login', '--server', 'http://127.0.0.1:' + server.address().port, '--token', 'secret'), 'alice cli_draft')
  assert.equal((await stat(config)).mode & 0o777, 0o600)
  assert.match(await run('pull', 'th', '--since', '2', '--out', dir), /<agent-relay-handoff.*mode="delta"/)
  assert.equal(await readFile(join(dir, 'fil_a-old.txt'), 'utf8'), 'old')
  const packet = join(dir, 'packet.json')
  await writeFile(packet, JSON.stringify({ schemaVersion: 1, conclusion: 'result' }))
  const file = join(dir, 'new.txt')
  await writeFile(file, 'new')
  assert.equal(await run('draft', 'th', '--json', packet, '--file', file, '--replaces', 'fil_a', '--file-note', 'revision'),
    'https://relay.test/threads/th?draft=drf_1')
})
