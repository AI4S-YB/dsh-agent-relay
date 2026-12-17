import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import test from 'node:test'
import { withScratch } from '../scripts/check.mjs'
import { browserStaging, inspectTrayFiles, listWorkspaceDir, saveFiles } from '../src/host/files.js'
import { createLinks, serialize, sessionKey } from '../src/host/links.js'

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
    assert.ok(dirname(path).startsWith(join(cwd, 'relay-files') + sep))
    assert.equal(await readFile(join(cwd, '.gitignore'), 'utf8'), 'existing')
    assert.equal(await readFile(join(cwd, 'relay-files', '.gitignore'), 'utf8'), '*\n')
    if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600)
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
    if (process.platform !== 'win32') assert.equal((await stat(join(root, 'index', thread.id + '.json'))).mode & 0o777, 0o600)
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

test('workspace listing filters noise, confines paths and bounds recursive search', () =>
  withScratch('browser-tree-', async dir => {
    const root = join(dir, 'workspace')
    await mkdir(root)
    for (const name of ['relay-files', 'dist', 'node_modules', '.git']) await mkdir(join(root, name))
    for (const name of ['b.txt', 'a.h5ad', '.DS_Store', 'dist/QC.tsv', 'node_modules/qc.tsv']) await writeFile(join(root, name), 'abc')
    await symlink(dir, join(root, 'escape'))
    await symlink(join(root, 'b.txt'), join(root, 'link'))
    const list = options => listWorkspaceDir(root, options, signal)
    const names = result => result.entries.map(row => row.name)
    const result = await list({})
    assert.deepEqual(names(result), ['dist', 'relay-files', 'a.h5ad', 'b.txt'])
    assert.equal(result.rootLabel, 'workspace')
    assert.equal(result.rootPath, root)
    assert.equal(result.entries[0].kind, 'directory')
    assert.equal(result.entries[2].sizeBytes, 3)
    assert.equal(result.entries[2].path, join(root, 'a.h5ad'))
    assert.deepEqual(names(await list({ relPath: 'dist' })), ['QC.tsv'])
    assert.deepEqual(names(await list({ showHidden: true })).sort(), ['.DS_Store', '.git', 'a.h5ad', 'b.txt', 'dist', 'node_modules', 'relay-files'])
    assert.deepEqual(names(await list({ query: ' qC.tsV ' })), ['QC.tsv'])
    assert.equal((await list({ showHidden: true, query: 'QC' })).entries.length, 2)
    assert.equal((await list({ query: 'dist/q' })).entries[0].relPath, 'dist/QC.tsv')
    for (const relPath of ['..', 'dist/../../', 'escape', 'escape/workspace', '/absolute', '\0']) {
      await assert.rejects(list({ relPath }), { code: 'invalid_input' })
    }
    for (const path of [null, 'ssh://example', join(root, 'absent'), join(root, 'b.txt')]) {
      assert.equal((await listWorkspaceDir(path, {}, signal)).available, false)
    }
    await assert.rejects(listWorkspaceDir(root, { query: 'abc' }, AbortSignal.abort()), { name: 'AbortError' })
    await Promise.all(Array.from({ length: 201 }, (_, i) => writeFile(join(root, 'dist', i + '.log'), '')))
    for (const [options, limit] of [[{ relPath: 'dist' }, 200], [{ query: '.log' }, 50]]) {
      const page = await list(options)
      assert.equal(page.entries.length, limit)
      assert.equal(page.truncated, true)
    }
  }))

test('staging reserves 20 slots atomically and expires incomplete and finished files', t =>
  withScratch('stage-ttl-', async root => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const staging = browserStaging(root)
    const agent = { session: { id: 'test' } }
    const start = sizeBytes => staging.start({ sessionId: 'test', filename: 'item', sizeBytes }, signal, agent)
    const stages = await Promise.all(Array.from({ length: 20 }, (_, index) => start(index)))
    await assert.rejects(start(1), { code: 'too_many_stages' })
    t.mock.timers.tick(30 * 60_000)
    await Promise.all(stages.map(async stage => {
      const directory = dirname(stage.path)
      await serialize(directory, () => assert.rejects(stat(directory), { code: 'ENOENT' }))
    }))
    const { stageId } = await start(1)
    await staging.discard({ sessionId: 'test', stageId }, signal, agent)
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
    if (process.platform !== 'win32') assert.equal((await stat(join(dir, 'links', sessionKey('../b') + '.json'))).mode & 0o777, 0o600)
  }))

test('session metadata survives reopening and rejects invalid data, links and unsafe Unix modes', () =>
  withScratch('private-links-', async dir => {
    const root = join(dir, '本地资料')
    const link = { threadId: thread.id, threadTitle: thread.title, syncedSeq: 5, localDir: root }
    const path = join(root, 'links', sessionKey('session') + '.json')
    const read = () => createLinks(root).read('session')
    assert.equal(await read(), undefined)
    const saved = await createLinks(root).write('session', link)
    assert.deepEqual(await read(), saved)
    if (process.platform !== 'win32') {
      await chmod(path, 0o644)
      await assert.rejects(read, { code: 'unsafe_session_links' })
      await chmod(path, 0o600)
    }
    for (const text of ['{', '{}']) {
      await writeFile(path, text)
      await assert.rejects(read, { code: 'invalid_session_links' })
      assert.equal(await readFile(path, 'utf8'), text)
    }
    const pointer = join(root, 'links', sessionKey('pointer') + '.json')
    await symlink(root, pointer, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(createLinks(root).read('pointer'), { code: 'unsafe_session_links' })
  }))
