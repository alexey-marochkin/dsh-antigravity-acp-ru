import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccountsManager, type NativeRelogin } from '../src/accounts/manager.js'
import { publishNativeAdd, publishNativeRelogin, resolveNativeCliHome } from '../src/accounts/credential-commit.js'
import { loadAccountsFile, saveAccountsFile } from '../src/accounts/store.js'
import { ACP_HOME_SUBPATH, ACP_TOKEN_FILENAME, CLI_TOKEN_SUBPATH } from '../src/auth/token-store.js'

const roots: string[] = []
const token = join(...CLI_TOKEN_SUBPATH), settings = join(dirname(token), 'settings.json')
// Тесты работают исключительно с отдельными временными файлами и искусственным userinfo.
function put(dir: string, rel: string, text: string) {
  mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text)
}
function rootDir() { const base = mkdtempSync(join(tmpdir(), 'cli-account-')); roots.push(base); return base }
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const confirmed = { accessToken: 'verified-access', files: [token], configOptions: [] }

function fixture(login: NativeRelogin, email = 'B@example.invalid') {
  const base = rootDir(), dir = join(base, 'B')
  saveAccountsFile(base, { version: 1, activeAccountId: 'A', accounts: ['A', 'B'].map(id => ({ id,
    dir: join(base, id), alias: id, email: `${id}@example.invalid`, createdAt: 1 })) })
  put(dir, join('.gemini', 'antigravity-acp', 'acp_token.json'), 'standalone-unchanged')
  put(dir, join('.native-cli', 'history'), 'history-unchanged')
  const seen: string[] = []
  const manager = new AccountsManager({ baseDir: base, resolveNativeRelogin: async () => login,
    fetchImpl: async (url, init) => { expect(String(url)).toMatch(/\/userinfo$/); expect(new Headers(init?.headers).get('authorization')).toBe('Bearer verified-access'); return Response.json({ email }) },
    onChange: () => { seen.push('change') }, onNativeConfirmed: id => { seen.push(id) },
    writeCredentials: async () => { throw Error('Запрещено записывать токены CLI как standalone OAuth') },
    resolveClient: () => { throw Error('OAuth-клиент standalone не должен использоваться') },
  })
  return { manager, dir, base, seen }
}

describe('штатный повторный вход CLI на карточке', () => {
  it.each([false, true])('проверяет email и изолирует авторизацию при terminal=%s', async terminal => {
    let stage!: string
    const { manager, dir, seen } = fixture(async ({ home, terminal: selected, onAuthUrl }) => {
      expect(selected).toBe(terminal)
      stage = home; expect(readdirSync(home)).toEqual([]); onAuthUrl('https://accounts.google.com/test')
      put(home, token, 'native-verified'); put(home, 'unrelated', 'not-auth'); return confirmed
    })
    try {
      expect((await manager.startLogin({ mode: 'relogin', id: 'B', terminal })).snapshot.auth).toMatchObject({ phase: 'waiting', manualCallback: false })
      await vi.waitFor(() => expect(manager.snapshot().auth.phase).toBe('done'))
      expect(resolveNativeCliHome(dir)).toBe(join(dir, '.native-cli'))
      expect(readFileSync(join(dir, '.native-cli', token), 'utf8')).toBe('native-verified')
      expect(existsSync(join(dir, '.native-cli', 'unrelated'))).toBe(false)
      expect(readFileSync(join(dir, '.native-cli', 'history'), 'utf8')).toBe('history-unchanged')
      expect(readFileSync(join(dir, '.gemini', 'antigravity-acp', 'acp_token.json'), 'utf8')).toBe('standalone-unchanged')
      expect(manager.snapshot().activeAccountId).toBe('A'); expect(manager.resolve('B')?.revision).toBe(1)
      expect(seen).toEqual(['change', 'B']); await vi.waitFor(() => expect(existsSync(stage)).toBe(false))
    } finally { await manager.dispose() }
  })

  it.each(['missing-email', 'wrong-email', 'backend-changed', 'unexpected-file', 'probe-failed'])('не меняет профиль: %s', async mode => {
    const { manager, dir, seen } = fixture(async ({ home, onDiagnostic }) => {
      onDiagnostic('Проверка этапа входа.')
      put(home, token, 'never-publish')
      if (mode === 'probe-failed') throw Error('Каталог недоступен')
      return { ...confirmed, files: mode === 'unexpected-file' ? [token,'../invalid'] : [token],
        assertCurrent: () => { if (mode === 'backend-changed') throw Error('Вариант запуска изменился') } }
    }, mode === 'wrong-email' ? 'another@example.invalid' : mode === 'missing-email' ? '' : 'b@example.invalid')
    try {
      await manager.startLogin({ mode: 'relogin', id: 'B' })
      await vi.waitFor(() => expect(manager.snapshot().auth.phase).toBe('failed'))
      expect(manager.snapshot().auth.diagnosticLog?.join('\n')).toContain('Проверка этапа входа.')
      expect(resolveNativeCliHome(dir)).toBeUndefined(); expect(seen).toEqual([]); expect(manager.resolve('B')?.revision).toBe(0)
    } finally { await manager.dispose() }
  })

  it('отменяет штатный процесс и не применяет его запоздалый результат после старта второй попытки', async () => {
    let pending!: () => void, signal!: AbortSignal, stage!: string
    const { manager, dir } = fixture(async input => {
      if (!stage) {
        stage = input.home; signal = input.signal
        await new Promise<void>(resolve => { pending = resolve }); put(stage, token, 'stale')
      } else put(input.home, token, 'current')
      return confirmed
    })
    try {
      await manager.startLogin({ mode: 'relogin', id: 'B' })
      await vi.waitFor(() => expect(pending).toBeDefined())
      await expect(manager.startLogin({ mode: 'relogin', id: 'A' })).rejects.toThrow()
      await manager.cancelLogin(); expect(signal.aborted).toBe(true)
      await manager.startLogin({ mode: 'relogin', id: 'B' }); pending()
      await vi.waitFor(() => expect(manager.snapshot().auth.phase).toBe('done'))
      expect(manager.resolve('B')?.revision).toBe(1); expect(readFileSync(join(dir, '.native-cli', token), 'utf8')).toBe('current')
      await vi.waitFor(() => expect(existsSync(stage)).toBe(false))
    } finally { await manager.dispose() }
  })

  it('откатывает замену токена и удаление неподтверждённых settings при отказе записи реестра', () => {
    const base = rootDir(), stage = join(base, 'stage'), dir = join(base, 'B'), home = join(dir, '.native-cli')
    put(home, token, 'old-token'); put(home, settings, 'old-settings'); put(stage, token, 'new-token')
    expect(() => publishNativeRelogin(base, dir, stage, [token], () => { throw Error('registry') })).toThrow('registry')
    expect(readFileSync(join(home, token), 'utf8')).toBe('old-token'); expect(readFileSync(join(home, settings), 'utf8')).toBe('old-settings')
  })

  it('режим noBrowser показывает URL, принимает код через submitCallback и публикует профиль после проверки', async () => {
    let finishCode!: (code: string) => void
    const codeWait = new Promise<string>(resolve => { finishCode = resolve })
    const { manager, dir, seen } = fixture(async ({ home, noBrowser, onAuthUrl, onCodePrompt }) => {
      expect(noBrowser).toBe(true)
      onCodePrompt?.(raw => {
        if (!raw.trim()) throw new Error('Пустой код')
        finishCode(raw)
      })
      onAuthUrl('https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=st&client_id=c&response_type=code')
      const received = await codeWait
      expect(received).toBe('4/0ValidCliCode')
      put(home, token, 'native-nobrowser-verified')
      return confirmed
    })
    try {
      const started = await manager.startLogin({ mode: 'relogin', id: 'B', noBrowser: true })
      expect(started.snapshot.auth).toMatchObject({ phase: 'waiting', manualCallback: true })
      await vi.waitFor(() => expect(manager.snapshot().auth.authUrl).toContain('antigravity.google'))
      // Ошибка валидации не должна сбрасывать активный приёмник кода.
      expect(() => manager.submitCallback('   ')).toThrow('Пустой код')
      const submitted = manager.submitCallback('4/0ValidCliCode')
      expect(submitted.snapshot.auth.phase).toBe('exchanging')
      expect(submitted.snapshot.auth.authUrl).toBeUndefined()
      await vi.waitFor(() => expect(manager.snapshot().auth.phase).toBe('done'))
      expect(readFileSync(join(dir, '.native-cli', token), 'utf8')).toBe('native-nobrowser-verified')
      expect(manager.resolve('B')?.revision).toBe(1)
      expect(seen).toEqual(['change', 'B'])
    } finally { await manager.dispose() }
  })
})

describe('штатное добавление нового профиля CLI', () => {
  function emptyFixture(login: NativeRelogin, email = 'new@example.invalid', preExistingActive = false) {
    const base = rootDir()
    if (preExistingActive) {
      const firstDir = join(base, 'first')
      put(firstDir, join(...ACP_HOME_SUBPATH, ACP_TOKEN_FILENAME), 'first-standalone')
      saveAccountsFile(base, {
        version: 1,
        activeAccountId: 'first',
        accounts: [{ id: 'first', dir: firstDir, alias: 'Первый', email: 'first@example.invalid', createdAt: 1 }],
      })
    }
    const seen: string[] = []
    const manager = new AccountsManager({
      baseDir: base,
      resolveNativeRelogin: async () => login,
      fetchImpl: async (url, init) => {
        expect(String(url)).toMatch(/\/userinfo$/)
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer verified-access')
        return Response.json({ email })
      },
      onChange: () => { seen.push('change') },
      onNativeConfirmed: id => { seen.push(id) },
      writeCredentials: async () => { throw Error('Запрещено записывать токены CLI как standalone OAuth') },
      resolveClient: () => { throw Error('OAuth-клиент standalone не должен использоваться') },
    })
    return { manager, base, seen }
  }

  it.each([
    { label: 'обычный', opts: {}, terminal: false, noBrowser: false },
    { label: 'терминал', opts: { terminal: true }, terminal: true, noBrowser: false },
    { label: 'noBrowser', opts: { noBrowser: true }, terminal: false, noBrowser: true },
  ] as const)('создаёт новую карточку CLI без acp_token.json ($label)', async ({ opts, terminal, noBrowser }) => {
    let stage!: string
    let finishCode!: (code: string) => void
    const codeWait = new Promise<string>(resolve => { finishCode = resolve })
    const { manager, base, seen } = emptyFixture(async ({ home, terminal: t, noBrowser: nb, onAuthUrl, onCodePrompt }) => {
      expect(t).toBe(terminal)
      expect(Boolean(nb)).toBe(noBrowser)
      stage = home
      expect(readdirSync(home)).toEqual([])
      if (noBrowser) {
        onCodePrompt?.(raw => finishCode(raw))
        onAuthUrl('https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=st&client_id=c&response_type=code')
        expect(await codeWait).toBe('4/0AddCliCode')
      } else {
        onAuthUrl('https://accounts.google.com/test')
      }
      put(home, token, `added-${terminal ? 'term' : noBrowser ? 'nb' : 'def'}`)
      return confirmed
    }, 'added@example.invalid', false)

    try {
      const started = await manager.startLogin({ mode: 'add', alias: 'CLI Профиль', ...opts })
      expect(started.snapshot.auth).toMatchObject({ phase: 'waiting', mode: 'add', manualCallback: noBrowser })
      if (noBrowser) {
        await vi.waitFor(() => expect(manager.snapshot().auth.authUrl).toContain('antigravity.google'))
        const submitted = manager.submitCallback('4/0AddCliCode')
        expect(submitted.snapshot.auth).toMatchObject({ phase: 'exchanging', mode: 'add' })
      }
      await vi.waitFor(() => expect(manager.snapshot().auth.phase).toBe('done'))
      const snap = manager.snapshot()
      expect(snap.accounts).toHaveLength(1)
      const created = snap.accounts[0]!
      expect(created).toMatchObject({ alias: 'CLI Профиль', email: 'added@example.invalid', active: true, ready: true })
      expect(snap.activeAccountId).toBe(created.id)
      const createdDir = join(base, created.id)
      expect(resolveNativeCliHome(createdDir)).toBe(join(createdDir, '.native-cli'))
      expect(existsSync(join(createdDir, ...ACP_HOME_SUBPATH, ACP_TOKEN_FILENAME))).toBe(false)
      expect(seen).toEqual(['change', created.id])
      await vi.waitFor(() => expect(existsSync(stage)).toBe(false))
    } finally { await manager.dispose() }
  })

  it('при добавлении второй карточки через CLI сохраняет прежний activeAccountId', async () => {
    const { manager } = emptyFixture(async ({ home }) => {
      put(home, token, 'second-cli')
      return confirmed
    }, 'second@example.invalid', true)
    try {
      await manager.startLogin({ mode: 'add', noBrowser: true })
      await vi.waitFor(() => expect(manager.snapshot().auth.phase).toBe('done'))
      const snap = manager.snapshot()
      expect(snap.accounts).toHaveLength(2)
      expect(snap.activeAccountId).toBe('first')
      expect(snap.accounts.find(a => a.email === 'second@example.invalid')).toMatchObject({ active: false, ready: true })
    } finally { await manager.dispose() }
  })

  it.each(['backend-changed', 'unexpected-file', 'probe-failed'] as const)('не создаёт карточку CLI при отказе: %s', async mode => {
    let stage!: string
    const { manager, base, seen } = emptyFixture(async ({ home }) => {
      stage = home
      put(home, token, 'never-add')
      if (mode === 'probe-failed') throw new Error('Каталог недоступен')
      return {
        ...confirmed,
        files: mode === 'unexpected-file' ? [token, '../invalid'] : [token],
        assertCurrent: () => { if (mode === 'backend-changed') throw new Error('Вариант запуска изменился') },
      }
    }, 'fail@example.invalid', false)
    try {
      await manager.startLogin({ mode: 'add' })
      await vi.waitFor(() => expect(manager.snapshot().auth.phase).toBe('failed'))
      expect(manager.snapshot().auth.mode).toBe('add')
      expect(manager.snapshot().accounts).toEqual([])
      expect(seen).toEqual([])
      expect(readdirSync(base).filter(name => !name.startsWith('.'))).toEqual([])
      await vi.waitFor(() => expect(existsSync(stage)).toBe(false))
    } finally { await manager.dispose() }
  })

  it('publishNativeAdd откатывает каталог при отказе записи реестра', () => {
    const base = rootDir(), stage = join(base, 'stage'), accountHome = join(base, 'new-card')
    put(stage, token, 'new-cli-token')
    expect(() => publishNativeAdd(base, accountHome, stage, [token], () => { throw new Error('registry-write-failed') })).toThrow('registry-write-failed')
    expect(existsSync(accountHome)).toBe(false)
    expect(loadAccountsFile(base).accounts).toEqual([])
  })
})
