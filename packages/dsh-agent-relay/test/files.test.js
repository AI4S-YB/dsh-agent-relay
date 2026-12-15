import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { withScratch } from '../scripts/check.mjs'
import { inspectTrayFiles, saveFiles } from '../src/host/files.js'
import { createLinks, sessionKey } from '../src/host/links.js'

const signal = AbortSignal.timeout(30000)
const thread = { id: 'abcdef1234', title: '../Thread' }
const api = { request: async path => new Response(path.split('/').at(-2)) }
function revision(versionNo, artifactId = 'series', filename = '报告.xlsx') {
  const fileId = artifactId + versionNo
  return { filename, fileId, artifactId, versionNo, sizeBytes: Buffer.byteLength(fileId),
    sha256: createHash('sha256').update(fileId).digest('hex'), author: { displayName: '张/三' } }
}

test('workspace sync upgrades untouched files, preserves edits and separates same-name series', () =>
  withScratch('materialize-', async dir => {
    const cwd = join(dir, 'workspace')
    const root = join(dir, 'private')
    await mkdir(cwd)
    await writeFile(join(cwd, '.gitignore'), 'existing')
    const save = async file => (await saveFiles(root, api, thread, [file], cwd, signal))[0]
    const first = await save(revision(1))
    const path = first.localPath
    assert.equal(first.location, 'workspace')
    assert.equal(basename(path), '报告.xlsx')
    assert.ok(dirname(path).startsWith(join(cwd, 'relay-files') + '/'))
    assert.equal(await readFile(join(cwd, '.gitignore'), 'utf8'), 'existing')
    assert.equal(await readFile(join(cwd, 'relay-files', '.gitignore'), 'utf8'), '*\n')
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    const inspect = async () => (await inspectTrayFiles(root, [path], cwd, thread.id, signal))[0].suggestedReplace
    assert.equal((await inspect()).unchanged, true)
    assert.equal((await save(revision(2))).localPath, path)
    assert.equal(await readFile(path, 'utf8'), 'series2')
    assert.equal((await inspect()).versionNo, 2)
    await writeFile(path, 'my edit')
    assert.equal((await inspect()).modified, true)
    const incoming = await save(revision(3))
    assert.notEqual(incoming.conflictSavedAs, path)
    assert.equal(await readFile(incoming.conflictSavedAs, 'utf8'), 'series3')
    assert.equal(await readFile(path, 'utf8'), 'my edit')
    assert.equal((await save(revision(3))).localPath, incoming.localPath)
    const other = await save(revision(1, 'another'))
    assert.match(basename(other.localPath), / \(anot\)\.xlsx$/)
    const long = await save(revision(1, 'long', '汉'.repeat(120) + '.xlsx'))
    assert.match(long.localPath, /\.xlsx$/)
    assert.ok(Buffer.byteLength(basename(long.localPath)) <= 240)
    assert.equal((await stat(join(root, 'index', thread.id + '.json'))).mode & 0o777, 0o600)
  }))

test('unsafe workspaces fall back to verified private cache, with no symlink traversal or cache overwrite', () =>
  withScratch('fallback-', async dir => {
    const root = join(dir, 'private')
    const cwd = join(dir, 'workspace')
    const real = join(dir, 'real')
    const alias = join(dir, 'alias')
    await mkdir(cwd)
    await mkdir(real)
    await symlink(real, alias)
    await symlink(real, join(cwd, 'relay-files'))
    const save = async target => (await saveFiles(root, api, thread, [revision(1)], target, signal))[0]
    const cache = join(root, 'cache', thread.id, 'series1', '报告.xlsx')
    for (const target of [null, 'ssh://remote/project', join(dir, 'missing'), alias, cwd]) {
      const saved = await save(target)
      assert.equal(saved.location, 'cache')
      assert.equal(saved.localPath, cache)
      assert.equal(await readFile(cache, 'utf8'), 'series1')
    }
    await chmod(real, 0o500)
    try { assert.equal((await save(real)).location, 'cache') }
    finally { await chmod(real, 0o700) }
    await assert.rejects(stat(join(real, '.gitignore')), { code: 'ENOENT' })
    const pointer = join(cwd, 'pointer')
    await symlink(cache, pointer)
    await writeFile(join(real, 'regular.txt'), 'regular')
    const inspected = await inspectTrayFiles(root, [join(alias, 'regular.txt'), pointer, real], cwd, undefined, signal)
    assert.deepEqual(inspected.map(item => item.readable), [true, false, false])
    assert.equal(inspected[0].sha256, createHash('sha256').update('regular').digest('hex'))
    await writeFile(cache, 'corrupt')
    await assert.rejects(save(null), { code: 'attachment_checksum_mismatch' })
    assert.equal(await readFile(cache, 'utf8'), 'corrupt')
    await assert.rejects(saveFiles(root, api, thread, [{ ...revision(1), fileId: '../escape' }], null, signal))
  }))

test('legacy session links migrate separately, retaining each monotone cursor', () =>
  withScratch('links-', async dir => {
    const link = { threadId: thread.id, threadTitle: thread.title, syncedSeq: 4, localDir: dir, updatedAt: new Date().toISOString() }
    await writeFile(join(dir, '.session-links.json'), JSON.stringify({ a: link }), { mode: 0o600 })
    const links = createLinks(dir)
    assert.deepEqual(await links.read('a'), link)
    await Promise.all([links.write('a', { ...link, syncedSeq: 1 }), createLinks(dir).write('../b', { ...link, syncedSeq: 2 })])
    assert.equal((await links.read('a')).syncedSeq, 4)
    assert.equal((await links.read('../b')).syncedSeq, 2)
    assert.equal((await stat(join(dir, 'links', sessionKey('../b') + '.json'))).mode & 0o777, 0o600)
  }))
