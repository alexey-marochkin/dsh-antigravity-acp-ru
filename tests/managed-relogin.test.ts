import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccountsManager } from '../src/accounts/manager.js'
import { accountsFilePath } from '../src/accounts/paths.js'
import { saveAccountsFile } from '../src/accounts/store.js'
import { ACP_HOME_SUBPATH, ACP_TOKEN_FILENAME, CLI_TOKEN_SUBPATH } from '../src/auth/token-store.js'
import { AUTH_GUARD_REL } from '../src/auth/refresh-guard.js'
import { publishRelogin, SETTINGS_REL } from '../src/accounts/credential-commit.js'

const roots: string[] = []
const acp = join(...ACP_HOME_SUBPATH, ACP_TOKEN_FILENAME), cli = join(...CLI_TOKEN_SUBPATH)
const creds = [acp, cli, SETTINGS_REL, AUTH_GUARD_REL]
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })

// Настоящие loopback и реестр; все файлы временные, оба запроса Google подменены.
function fixture(email = 'b@example.invalid', selected = 'B') {
  const base = mkdtempSync(join(tmpdir(), 'agy-relogin-')); roots.push(base)
  const rows = ['A', 'B'].map(id => ({ id, alias: `Card ${id}`, email: `${id.toLowerCase()}@example.invalid`, dir: join(base, id), createdAt: 1 }))
  for (const { id, dir } of rows) for (const path of creds) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), JSON.stringify(path === SETTINGS_REL ? { preserved: id } : { token: `before-${id}`, refresh_token: `before-${id}` }))
  }
  saveAccountsFile(base, { version: 1, activeAccountId: selected, accounts: rows })
  const manager = new AccountsManager({ baseDir: base, loginPort: 0, fetchImpl: async (url) => {
    if (String(url).endsWith('/token')) return Response.json({ access_token: 'fixture-new', refresh_token: 'fixture-refresh', expires_in: 3600 })
    if (String(url).endsWith('/userinfo')) return Response.json({ email })
    throw new Error('Внешняя сеть недоступна в тесте')
  } })
  const files = (id: string) => creds.map(path => readFileSync(join(base, id, path), 'utf8'))
  return { manager, files, base }
}

// По адресу обратного вызова приходит только искусственный код с правильным state.
async function reauthorize(manager: AccountsManager) {
  const { snapshot } = await manager.startLogin({ mode: 'relogin', id: 'B' })
  expect(snapshot.auth).toMatchObject({ accountId: 'B', mode: 'relogin', phase: 'waiting' })
  const url = new URL(snapshot.auth.authUrl!), callback = new URL(url.searchParams.get('redirect_uri')!)
  callback.searchParams.set('state', url.searchParams.get('state')!)
  callback.searchParams.set('code', 'fake-code')
  expect((await fetch(callback)).status).toBe(200)
  await vi.waitFor(() => expect(['done', 'failed']).toContain(manager.snapshot().auth.phase))
}

describe('повторная авторизация в той же карточке', () => {
  it.each(['A', 'B'])('обновляет именно B и сохраняет текущий активный ID %s', async active => {
    const { manager, files } = fixture('B@EXAMPLE.INVALID', active)
    const other = files('A'), before = manager.resolve('B')!
    try {
      await reauthorize(manager)
      expect(manager.snapshot(), manager.snapshot().auth.message).toMatchObject({ activeAccountId: active, auth: { phase: 'done', accountId: 'B', mode: 'relogin' } })
      expect(manager.snapshot().accounts.map(a => a.id)).toEqual(['A', 'B'])
      expect(manager.resolve('B')).toEqual({ ...before, revision: 1 })
      expect(files('A')).toEqual(other)
      expect(JSON.parse(files('B')[0]!)).toMatchObject({ token: 'fixture-new' })
      expect(JSON.parse(files('B')[2]!)).toMatchObject({ preserved: 'B' })
    } finally { await manager.dispose() }
  })

  it.each(['a@example.invalid', ''])('не меняет карточку при несовпадении/отсутствии e-mail (%s)', async email => {
    const { manager, files, base } = fixture(email)
    const before = files('B'), registry = readFileSync(accountsFilePath(base), 'utf8')
    try {
      await reauthorize(manager)
      expect(manager.snapshot().auth).toMatchObject({ phase: 'failed', mode: 'relogin', accountId: 'B' })
      expect(files('B')).toEqual(before)
      expect(readFileSync(accountsFilePath(base), 'utf8')).toBe(registry)
      expect(manager.resolve('B')?.revision).toBe(0)
    } finally { await manager.dispose() }
  })

  it('не создаёт дубликат при отмене или устаревшем ID и не переиспользует state прежнего входа', async () => {
    const { manager, files } = fixture()
    const before = files('B')
    try {
      for (const id of ['primary', 'unknown', '']) await expect(manager.startLogin({ mode: 'relogin', id })).rejects.toThrow()
      const attempt = manager.startLogin({ mode: 'relogin', id: 'B' })
      await expect(manager.startLogin({ mode: 'add' })).rejects.toThrow()
      const url = new URL((await attempt).snapshot.auth.authUrl!)
      expect((await manager.cancelLogin()).snapshot.auth).toMatchObject({ phase: 'cancelled', accountId: 'B', mode: 'relogin' })
      await manager.startLogin({ mode: 'relogin', id: 'B' })
      expect(() => manager.submitCallback(`http://localhost/oauth-callback?code=old&state=${url.searchParams.get('state')}`)).toThrow()
      await manager.cancelLogin()
      expect(files('B')).toEqual(before)
      expect(manager.snapshot().accounts.length).toBe(2)
    } finally { await manager.dispose() }
  })

  it('назначает свободный номер новой карточке, сохраняя прежний «账号 2»', async () => {
    const { manager, base } = fixture()
    await manager.dispose()
    saveAccountsFile(base, { version: 1, activeAccountId: 'B', accounts: [{ id: 'B', alias: '账号 2', dir: join(base, 'B'), createdAt: 1 }] })
    const next = new AccountsManager({ baseDir: base, randomId: () => 'new', fetchImpl: async url => String(url).endsWith('/token')
      ? Response.json({ access_token: 'fixture' }) : Response.json({ email: 'new@example.invalid' }) })
    try {
      const { snapshot } = await next.importRefreshToken({ refreshToken: 'fake-token-long' })
      expect(snapshot.activeAccountId).toBe('B')
      expect(snapshot.accounts.map(a => a.alias)).toEqual(['账号 2', 'Аккаунт 1'])
    } finally { await next.dispose() }
  })

  it('откатывает файлы входа и состояние авторизации при отказе реестра', async () => {
    const { manager, files, base } = fixture(), stage = join(base, '.fixture-stage')
    const before = files('B')
    try {
      for (const rel of creds) { mkdirSync(dirname(join(stage, rel)), { recursive: true }); writeFileSync(join(stage, rel), 'new') }
      expect(() => publishRelogin(base, join(base, 'B'), stage, () => { throw Error('registry') })).toThrow('registry')
      expect(files('B')).toEqual(before)
    } finally { await manager.dispose() }
  })

  it('отбрасывает системную запись старого реестра, выбирает первую карточку без перезаписи', async () => {
    const { manager, base } = fixture('b@example.invalid', 'primary')
    await manager.dispose()
    const path = accountsFilePath(base), data = JSON.parse(readFileSync(path, 'utf8'))
    data.accounts.unshift({ ...data.accounts[0], id: 'legacy', system: true })
    const raw = JSON.stringify(data); writeFileSync(path, raw)
    const migrated = new AccountsManager({ baseDir: base })
    try {
      expect(migrated.snapshot().accounts.map(a => a.id)).toEqual(['A', 'B'])
      expect(migrated.active()?.id).toBe('A')
      expect(migrated.resolve('primary')).toBeUndefined()
      expect(readFileSync(path, 'utf8')).toBe(raw)
    } finally { await migrated.dispose() }
  })
})
