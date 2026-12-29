#!/usr/bin/env node
// Только для доверенного локального npm pack: node scripts/verify-unpacked.mjs <абсолютный путь к package>.
// Не устанавливает пакет и не вызывает apply, CLI, ACP или API хоста.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import dgram from 'node:dgram'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'

const packageName = '@devos-dsh/dsh-antigravity-acp-ru'
let phase = 'ожидается абсолютный локальный путь к распакованному package'
let attemptedExternalOperation = false

// Отказ учитываем даже тогда, когда проверяемый модуль сам перехватил исключение.
function deny() {
  attemptedExternalOperation = true
  throw new Error('Внешняя операция запрещена')
}

// Подменяем окружение до первого импорта кода из архива. Изменения действуют только в этом процессе.
async function isolate(scratch) {
  const home = join(scratch, '.dsh')
  const profile = join(home, 'profiles', 'smoke')
  const accounts = join(scratch, 'accounts')
  const cacheDir = join(home, 'cache', 'antigravity-acp')
  for (const dir of [profile, accounts, cacheDir]) await mkdir(dir, { recursive: true, mode: 0o700 })
  for (const key of Object.keys(process.env)) if (!/^(systemroot|windir)$/i.test(key)) delete process.env[key]
  Object.assign(process.env, {
    HOME: scratch,
    USERPROFILE: scratch,
    APPDATA: scratch,
    LOCALAPPDATA: scratch,
    TMPDIR: scratch,
    TMP: scratch,
    TEMP: scratch,
    PATH: '',
    DSH_HOME: home,
    DSH_PROFILE: 'smoke',
    DSH_PROFILE_DIR: profile,
    AGY_ACP_ACCOUNTS_DIR: accounts,
    AGY_REAL_ACP: '0',
  })
  process.chdir(profile)
  globalThis.fetch = deny
  net.Socket.prototype.connect = deny
  net.Server.prototype.listen = deny
  dgram.createSocket = deny
  for (const name of ['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync'])
    childProcess[name] = deny
  syncBuiltinESMExports()
  return cacheDir
}

// Не разрешаем загрузить модули из checkout вместо содержимого архива. Зависимости доступны через node_modules.
async function verifyPackage(dir, cacheDir) {
  const file = async (name) => {
    const path = join(dir, name)
    assert.equal(relative(path, await realpath(path)), '')
    const info = await stat(path)
    assert(info.isFile() && info.size > 0)
    return path
  }
  const text = async (name) => readFile(await file(name), 'utf8')
  const load = async (name) => import(pathToFileURL(await file(name)).href)
  phase = 'манифест и Cordis patch'
  const expected = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const manifest = JSON.parse(await text('package.json'))
  assert.equal(manifest.name, packageName)
  for (const key of ['version', 'type', 'main', 'types', 'exports', 'engines', 'peerDependencies', 'dsh']) {
    assert.deepEqual(manifest[key], expected[key])
  }
  assert.equal(manifest.exports['.'], './dist/index.js')
  assert.equal(manifest.exports['./client'], './dist/client.js')
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  assert.equal(manifest.icon, './icon.svg')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh.client.platform, 'web')
  await file('icon.svg')
  await file('dist/index.d.ts')
  const patch = (await text('cordis.patch.yml'))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
  assert.deepEqual(patch, [
    '- insert:',
    '- id: llm-antigravity-acp',
    `name: '${packageName}'`,
    'inject: [llm, subprocess]',
  ])

  phase = 'локали ru/en/zh и русское описание'
  let keys
  for (const lang of ['ru', 'en', 'zh']) {
    const { meta, ui } = JSON.parse(await text(`locale/${lang}.json`))
    assert(meta.title.trim() && meta.description.trim() && ui['settings.pageTitle'].trim())
    assert.equal(ui['advanced.modelQuotaMode.acp'], 'ACP')
    assert.equal(ui['advanced.modelQuotaMode.cli'], 'CLI')
    keys ??= Object.keys(ui).sort()
    assert.deepEqual(Object.keys(ui).sort(), keys)
    if (lang === 'ru') {
      assert.equal(meta.detail, 'docs/DETAIL.ru.md')
      await file('docs/DETAIL.ru.md')
    }
  }

  phase = 'экспорты Host и идентификаторы RPC'
  const host = await load('dist/index.js')
  const rpc = await load('dist/shared/rpc-contract.js')
  assert.equal(host.name, 'llm-antigravity-acp')
  assert.equal(host.AGY_PROVIDER_ID, 'antigravity-acp')
  assert.equal(typeof host.apply, 'function')
  assert(host.Config)
  assert.deepEqual(host.inject, ['llm', 'subprocess'])
  assert.equal(rpc.PACKAGE_NAME, packageName)
  assert.equal(rpc.REMOTE_SERVICE_NAME, 'antigravity')
  assert.equal(rpc.SETTINGS_ENTRY_ID, host.name)
  assert.equal(rpc.PROVIDER_ID, host.AGY_PROVIDER_ID)
  const { liveHostConfig } = await load('dist/settings.js')
  assert.equal(liveHostConfig(host.Config({ acpBackend: 'cli' })).modelQuotaMode, 'acp')
  assert.equal(liveHostConfig(host.Config({ modelQuotaMode: 'cli' })).modelQuotaMode, 'cli')
  await file('dist/runtime/code-assist-quota.js')

  phase = 'регистрация Web Client с React 19'
  verifyClient(await text('dist/client.js'), createRequire(join(dir, 'package.json')))
  phase = 'изоляция кэша каталога'
  const { CatalogStore } = await load('dist/session/catalog-store.js')
  await verifyCatalog(CatalogStore, cacheDir)
  phase = 'миграция карты v3 и сохранность сессий'
  const { createFileSessionStore } = await load('dist/session/session-store.js')
  await verifySessions(createFileSessionStore, cacheDir)
  assert(!attemptedExternalOperation)
}

// Отдаём фабрике только модули, которые разделяет с плагином клиент DSH 0.4.
function verifyClient(code, requireFromPackage) {
  const shared = new Set(['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'])
  assert.match(requireFromPackage('react').version, /^19\./)
  for (const match of code.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) assert(shared.has(match[1]))
  const registrations = []
  runInNewContext(code, {
    window: { __ModuleLoader__: { load: (entry) => registrations.push(entry) } },
    URL,
    Promise,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
  })
  assert.equal(registrations.length, 1)
  const [registration] = registrations
  assert.equal(registration.id, packageName)
  const client = registration.factory((id) => {
    assert(shared.has(id))
    return requireFromPackage(id)
  })
  assert.equal(client.name, packageName)
  assert.equal(typeof client.apply, 'function')
  assert.deepEqual([...client.inject], ['slots', 'remote', 'remote:settings', 'theme', 'uiResponsive', 'locale'])
}

// Кэш прежней версии без scope не переносится между аккаунтами. Источник моделей — только тестовое наблюдение.
async function verifyCatalog(CatalogStore, cacheDir) {
  const legacy = { format: 3, models: [{ id: 'legacy', name: 'Legacy' }] }
  await writeFile(join(cacheDir, 'catalog.json'), JSON.stringify(legacy))
  const account = { id: 'fixture', revision: 1 }
  const catalog = new CatalogStore({ cacheDir })
  catalog.selectAccount(account)
  assert.deepEqual(await catalog.listAllModels(), [])
  catalog.observeConfigOptions([
    {
      type: 'select',
      id: 'model',
      category: 'model',
      name: 'Model',
      currentValue: 'observed',
      options: [{ value: 'observed', name: 'Observed' }],
    },
  ])
  await catalog.flush()
  const reopened = new CatalogStore({ cacheDir })
  reopened.selectAccount(account)
  assert.deepEqual(
    (await reopened.listAllModels()).map((model) => model.id),
    ['observed'],
  )
  reopened.selectAccount({ id: 'other', revision: 1 })
  assert.deepEqual(await reopened.listAllModels(), [])

  // Файл 1.2.13 подходит только своему профилю CLI, без запуска подпроцесса и без смены аккаунта.
  const id = 'old-card'
  const accountId = `${id}::cli`
  const acpVersion = '1.5.2'
  const filename = createHash('sha256')
    .update(JSON.stringify([accountId, acpVersion]))
    .digest('hex')
  const folder = join(cacheDir, 'catalogs')
  await mkdir(folder, { recursive: true })
  const original = JSON.stringify({
    format: 4,
    accountId,
    acpVersion,
    models: [{ id: 'gemini-4-carbon', name: 'Carbon', contextWindow: 1048576 }],
  })
  const file = join(folder, `${filename}.json`)
  await writeFile(file, original)
  const old = new CatalogStore({ cacheDir, modelQuotaMode: 'acp', loadCliModels: deny })
  old.selectAccount({ id, revision: 0, authKind: 'oauth' })
  assert.deepEqual(
    (await old.listVisibleModels()).map((row) => row.id),
    ['gemini-4-carbon'],
  )
  assert.equal((await old.resolveModel('antigravity-acp', 'gemini-4-carbon')).context.contextWindow, 786432)
  assert.equal(await readFile(file, 'utf8'), original)
}

// Проверяем импорт, барьер inFlight, повторное открытие и удаление на синтетических привязках.
async function verifySessions(createStore, cacheDir) {
  const data = join(cacheDir, 'sessions.d')
  const path = (key) => join(data, `${createHash('sha256').update(key).digest('hex')}.json`)
  const hash = 'a'.repeat(64)
  const entry = {
    sessionId: 'legacy',
    cwd: cacheDir,
    sentCount: 1,
    sentHash: hash,
    outputHash: hash,
    route: hash,
    routeVersion: 3,
    accountId: 'fixture',
    updatedAt: Date.now(),
  }
  const existing = { ...entry, sessionId: 'existing', routeVersion: 4 }
  const original = JSON.stringify({ format: 3, entries: { chat: entry, other: entry } })
  const untouched = JSON.stringify({ key: 'other', entry: existing })
  await mkdir(data)
  await writeFile(path('other'), untouched)
  await writeFile(join(cacheDir, 'sessions.json'), original)
  const first = createStore(cacheDir)
  assert.deepEqual(await first.get('chat'), entry)
  assert.deepEqual(await first.get('other'), existing)
  assert.deepEqual(JSON.parse(await readFile(join(data, '.migrated-v3'), 'utf8')), { format: 3 })
  const marker = {
    ...entry,
    routeVersion: 5,
    inFlight: true,
    updatedAt: entry.updatedAt + 1,
    coreSentCount: 1,
    coreSentHash: hash,
    coreSkeletonHash: hash,
    sentDeveloperDigests: ['b'.repeat(32)],
    turnMessageIds: { [hash]: 'turn-1' },
  }
  await first.setCritical('chat', marker)
  assert.deepEqual(JSON.parse(await readFile(path('chat'), 'utf8')), { key: 'chat', entry: marker })
  await assert.rejects(first.setCritical('chat', { ...marker, updatedAt: 1 }), /Запрос не отправлен/)
  await first.close()
  const second = createStore(cacheDir)
  assert.deepEqual(await second.get('chat'), marker)
  second.delete('chat')
  await second.close()
  const third = createStore(cacheDir)
  assert.equal(await third.get('chat'), undefined)
  assert.deepEqual(await third.get('other'), existing)
  await third.close()
  assert.equal(await readFile(path('other'), 'utf8'), untouched)
  assert.equal(await readFile(join(cacheDir, 'sessions.json'), 'utf8'), original)
}

// Удаляем исключительно созданный здесь временный каталог, не распакованный пакет и не его зависимости.
async function main() {
  const input = process.argv[2]
  assert(process.argv.length === 3 && isAbsolute(input) && !/^[\\/]{2}/.test(input))
  const dir = await realpath(input)
  assert.notEqual(dir, await realpath(fileURLToPath(new URL('../', import.meta.url))))
  const previous = process.cwd()
  phase = 'временная изоляция'
  const scratch = await mkdtemp(join(tmpdir(), 'devos-acp-verify-'))
  try {
    const cacheDir = await isolate(scratch)
    await verifyPackage(dir, cacheDir)
    phase = 'очистка временного каталога'
  } finally {
    process.chdir(previous)
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}

try {
  await main()
  console.log(`PASS ${packageName}: Host, Client, локали, каталог и сессии`)
} catch {
  // Не выводим текст исключения, аргументы, содержимое архива и пути из окружения.
  console.error(`FAIL: ${attemptedExternalOperation ? 'запрещённая внешняя операция' : phase}`)
  process.exitCode = 1
}
