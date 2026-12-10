// Запуск: node scripts/verify-unpacked.mjs <каталог package из доверенного .tgz>.
// Для разрешения зависимостей распакуйте в новый подкаталог checkout с готовым node_modules.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { syncBuiltinESMExports } from 'node:module'
import childProcess from 'node:child_process'
import net from 'node:net'

assert(process.argv.length === 3, 'Укажите распакованный каталог package')
const pkg = await realpath(resolve(process.argv[2]))
assert.notEqual(pkg, await realpath(fileURLToPath(new URL('../', import.meta.url))), 'Нужен артефакт, не checkout')
const scratch = await mkdtemp(join(tmpdir(), 'dsh-agy-smoke-'))
try {
  const dshHome = join(scratch, '.dsh')
  const profile = join(dshHome, 'profiles', 'smoke')
  const cacheDir = join(dshHome, 'cache', 'antigravity-acp')
  for (const key of Object.keys(process.env)) if (/^(DSH_|AGY_|GOOGLE_|ANTIGRAVITY_)/i.test(key)) delete process.env[key]
  Object.assign(process.env, { HOME: scratch, USERPROFILE: scratch, DSH_HOME: dshHome, DSH_PROFILE: 'smoke',
    DSH_PROFILE_DIR: profile, AGY_ACP_ACCOUNTS_DIR: join(profile, 'accounts'), PATH: '' })
  await Promise.all([profile, cacheDir, process.env.AGY_ACP_ACCOUNTS_DIR].map(dir => mkdir(dir, { recursive: true })))
  process.chdir(profile)
  const attempts = []
  const deny = () => { attempts.push('запрещённое действие'); throw Error('Сеть и запуск процессов запрещены') }
  globalThis.fetch = net.Socket.prototype.connect = net.Server.prototype.listen = deny
  for (const method of ['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync']) childProcess[method] = deny
  syncBuiltinESMExports()

  const text = path => readFile(join(pkg, path), 'utf8')
  const fromPackage = path => import(pathToFileURL(join(pkg, path)).href)
  const m = JSON.parse(await text('package.json'))
  assert.equal(m.name, '@devos-dsh/dsh-antigravity-acp-ru')
  assert.equal(m.dsh.client.platform, 'web')
  for (const dep of ['@deepseek-ai/dsh-client-ui-settings', '@deepseek-ai/dsh-client-ui-model-selection', '@deepseek-ai/dsh-api-remotes']) assert(m.dsh.client.inject.includes(dep), dep)
  const patch = await text(m.dsh.bundle.patch)
  assert.match(patch, /^\s*- id: llm-antigravity-acp\s*$/m)
  assert(patch.includes(`name: '${m.name}'`))
  const host = await fromPackage(m.exports['.'])
  assert.equal(host.name, 'llm-antigravity-acp')
  assert.equal(host.AGY_PROVIDER_ID, 'antigravity-acp')
  assert.equal(typeof host.apply, 'function')
  assert(host.Config)
  assert.deepEqual(host.inject, ['llm', 'subprocess'])
  let registration
  runInNewContext(await text(m.exports['./client']), { window: { __ModuleLoader__: { load(row) { assert(!registration); registration = row } } } })
  assert.equal(registration.id, m.name)
  const client = registration.factory(id => { assert.equal(id, 'react'); return {} })
  assert.equal(client.name, m.name)
  assert.equal(typeof client.apply, 'function')
  assert.deepEqual([...client.inject].sort(), ['remote', 'remote.llm', 'remote.settings', 'slots'])

  const { CatalogStore } = await fromPackage('dist/session/catalog-store.js')
  const { createFileSessionStore } = await fromPackage('dist/session/session-store.js')
  const version = 'smoke-1'
  await writeFile(join(cacheDir, 'catalog.json'), JSON.stringify({ format: 3, acpVersion: version,
    models: [{ id: 'legacy-acp', name: 'Old ACP' }, { id: 'quota-only', name: 'Quota only' }] }))
  const catalog = new CatalogStore({ cacheDir, acpVersion: version })
  catalog.selectAccount({ id: 'fixture', revision: 1 })
  assert.deepEqual(await catalog.listAllModels(), [], 'Смешанный кэш не является каталогом ACP')
  catalog.observeConfigOptions([{ id: 'model', category: 'model', type: 'select', name: 'Model',
    currentValue: 'observed', options: [{ value: 'observed', name: 'Observed' }] }])
  assert.deepEqual((await catalog.listAllModels()).map(row => row.id), ['observed'])
  await catalog.flush()
  const hash = 'a'.repeat(64)
  const entry = { sessionId: 'old-acp-session', cwd: profile, sentCount: 2, sentHash: hash, outputHash: hash,
    route: hash, routeVersion: 1, accountId: 'fixture', updatedAt: Date.now() }
  const legacy = JSON.stringify({ format: 3, entries: { chat: entry, 'existing-chat': entry } })
  const data = join(cacheDir, 'sessions.d')
  await mkdir(data)
  const newer = { ...entry, sessionId: 'already-migrated', updatedAt: entry.updatedAt + 1 }
  const filename = key => createHash('sha256').update(key).digest('hex') + '.json'
  await writeFile(join(data, filename('existing-chat')), JSON.stringify({ key: 'existing-chat', entry: newer }))
  await writeFile(join(cacheDir, 'sessions.json'), legacy)
  for (let pass = 0; pass < 2; pass++) {
    const store = createFileSessionStore(cacheDir)
    try {
      assert.deepEqual(await store.get('chat'), entry)
      assert.deepEqual(await store.get('existing-chat'), newer)
    } finally { await store.close() }
  }
  assert.deepEqual(JSON.parse(await readFile(join(data, filename('chat')), 'utf8')), { key: 'chat', entry })
  assert.equal(await readFile(join(cacheDir, 'sessions.json'), 'utf8'), legacy)
  assert.deepEqual(JSON.parse(await readFile(join(data, '.migrated-v3'), 'utf8')), { format: 3 })
  assert.deepEqual(attempts, [])
  console.log(`PASS ${m.name}@${m.version}: host, client/manifest, legacy catalog, session migration`)
} finally {
  process.chdir(dirname(scratch))
  await rm(scratch, { recursive: true, force: true })
}
