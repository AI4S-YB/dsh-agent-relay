import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { clientFile, renderClient } from './build-client.mjs'

const directory = fileURLToPath(new URL('../', import.meta.url))
const scratch = fileURLToPath(new URL('../.local/tmp/', import.meta.url))
export const packageId = '@local/dsh-agent-relay'
export const targetDshVersion = '0.4.0-rc.1'
export const supportedDshRange = '>=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0'
export const skills = ['relay-pack', 'relay-consume']
const expectedPatch = [
  '- insert:', '    - id: agent-relay', "      name: '@local/dsh-agent-relay'", '    - id: agent-relay-skills',
  "      name: '@deepseek-ai/dsh-skill-filesystem'", '      config:', '        providerName: agent-relay-skills',
  '        includeDefaultRoots: false', '        customSkillDirs:',
  "          - !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@local/dsh-agent-relay')), 'skills')",
].join('\n') + '\n'

export async function withScratch(prefix, run) {
  await mkdir(scratch, { recursive: true, mode: 0o700 })
  const dir = await mkdtemp(join(scratch, prefix))
  try { return await run(dir) }
  finally { await rm(dir, { recursive: true, force: true }) }
}

export async function pack(destination) {
  const result = await withScratch('relay-npm-', cache => JSON.parse(execFileSync('npm',
    ['pack', '--ignore-scripts', '--json', '--pack-destination', destination], {
      cwd: directory, encoding: 'utf8', env: { ...process.env, npm_config_cache: cache }, timeout: 30_000,
    }))[0])
  const path = join(destination, result.filename)
  const content = await readFile(path)
  const sha256 = createHash('sha256').update(content).digest('hex')
  assert.equal(result.integrity, 'sha512-' + createHash('sha512').update(content).digest('base64'))
  const extract = file => execFileSync('tar', ['-xOzf', path, 'package/' + file], { encoding: 'utf8' })
  const manifest = JSON.parse(extract('package.json'))
  assert.equal(manifest.name, packageId)
  assert.equal(result.filename, 'local-dsh-agent-relay-' + manifest.version + '.tgz')
  for (const scope of [manifest.dependencies, manifest.peerDependencies, manifest.optionalDependencies]) {
    assert.ok(Object.entries(scope ?? {}).every(([dep, version]) => !dep.startsWith('@local/') && !version.startsWith('workspace:')))
  }
  assert.equal(extract('client.js'), await readFile(clientFile, 'utf8'))
  assert.equal(extract('cordis.patch.yml'), expectedPatch)
  assert.ok(extract('src/host/protocol.js').includes('renderRelayContextEnvelope'))
  for (const skill of skills) assert.match(extract('skills/' + skill + '/SKILL.md'), new RegExp('^---\nname: ' + skill + '\n'))
  return { path, sha256, version: manifest.version, dshVersion: targetDshVersion, dshRange: manifest.engines.dsh }
}

export async function validate() {
  const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  assert.equal(manifest.name, packageId)
  assert.match(manifest.version, /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/)
  assert.equal(manifest.engines.dsh, supportedDshRange)
  for (const name of ['dsh-credentials', 'dsh-tools']) {
    assert.equal(manifest.dependencies['@deepseek-ai/' + name], supportedDshRange)
  }
  assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-typert-protocol'], supportedDshRange)
  assert.equal(manifest.private, true)
  assert.equal(manifest.type, 'module')
  assert.deepEqual(manifest.exports, { '.': './index.js', './client': './client.js' })
  const { Config, apply, inject } = await import('../index.js')
  assert.equal(Config.parse(undefined).pollIntervalSeconds, 15)
  assert.ok(inject.includes('typert'))
  const tools = []
  const commands = []
  apply({ effect: callback => callback(), on() {}, plugin() {}, typert: { register: model => assert.equal(model.invocations.length, 31) },
    tools: { guard() {}, register: tool => tools.push(tool.name) }, commands: { register: command => commands.push(command.name) } })
  assert.deepEqual(tools, ['relay_read_recent_turns', 'relay_list_tasks', 'relay_list_threads', 'relay_send_handoff', 'relay_pull_thread'])
  assert.deepEqual(commands, ['relay-status', 'relay-sync'])
  assert.equal(await readFile(join(directory, 'cordis.patch.yml'), 'utf8'), expectedPatch)
  assert.deepEqual((await readdir(join(directory, 'skills'))).sort(), [...skills].sort())
  for (const skill of skills) {
    assert.match(await readFile(join(directory, 'skills', skill, 'SKILL.md'), 'utf8'),
      new RegExp('^---\nname: ' + skill + '\ndescription: [^\n]+\n---\n'))
  }
  const source = await readFile(clientFile, 'utf8')
  assert.equal(source, await renderClient(), 'Build client.js before checking')
  let packed
  runInNewContext(source, { window: { __ModuleLoader__: { load: module => { packed = module } } } })
  assert.equal(packed.id, packageId)
  const client = packed.factory(name => { assert.equal(name, 'react'); return { createElement() {} } })
  assert.equal(typeof client.apply, 'function')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await validate()
  console.log('PASS plugin exports, insert-only patch, skills and client freshness')
  if (process.argv.includes('--pack')) await withScratch('relay-pack-', async directory => {
    const { sha256 } = await pack(directory)
    console.log('PASS self-contained tarball SHA-256 ' + sha256)
  })
  if (process.argv.includes('--release')) {
    const output = process.argv[process.argv.indexOf('--release') + 1]
    assert.ok(output, 'Provide a release output directory')
    const destination = resolve(output)
    await mkdir(destination, { recursive: true })
    const { path, ...manifest } = await pack(destination)
    const updateFile = join(destination, 'dsh-agent-relay-update.json')
    await writeFile(updateFile, JSON.stringify(manifest, null, 2) + '\n')
    console.log(path + '\n' + updateFile)
  }
}
