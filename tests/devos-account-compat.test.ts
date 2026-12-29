import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type AgyAuthDriver, createAgyAuthDriver } from '../src/accounts/agy-auth-driver.js'
import * as gateway from '../src/accounts/gateway-config.js'
import {
  CLI_TOKEN_SUBPATH,
  hasVerifiedIsolatedSignIn,
  markIsolationUnverified,
  resolveEffectiveAccountDir,
} from '../src/accounts/isolation.js'
import { AccountsManager } from '../src/accounts/manager.js'
import { QuotaStore } from '../src/remote/quota-store.js'

const roots: string[] = []
const token = join(...CLI_TOKEN_SUBPATH)
const history = join(dirname(token), 'conversations', 'old.db')
const email = 'owner@example.invalid'

// В тестах только синтетические файлы. Ни один вызов не запускает установленный CLI или браузер.
function put(home: string, relative: string, content: string): void {
  const file = join(home, relative)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

// Реестр 1.2.13 содержит корень карточки, а не каталог .native-cli.
function fixture(owner = email) {
  const root = mkdtempSync(join(tmpdir(), 'devos-accounts-'))
  roots.push(root)
  const baseDir = join(root, 'accounts')
  const hostHomeDir = join(root, 'host')
  const card = join(baseDir, 'old')
  const native = join(card, '.native-cli')
  const registry = JSON.stringify({
    version: 1,
    activeAccountId: 'old',
    accounts: [
      { id: 'old', dir: card, alias: 'Профиль', email: owner, createdAt: 1, lastUsedAt: 2 },
      { id: 'primary', dir: join(baseDir, 'primary') },
      { id: 'external', dir: join(baseDir, 'external'), system: true },
    ],
  })
  put(baseDir, 'accounts.json', registry)
  put(hostHomeDir, token, 'host-only')
  put(
    hostHomeDir,
    '.gemini/config/config.json',
    JSON.stringify({ gateway: { enabled: true, url: 'https://host.invalid' } }),
  )
  return { baseDir, hostHomeDir, card, native, registry }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('Совместимость с изолированными аккаунтами DevOS', () => {
  it.each([false, true])(
    'использует один HOME для карточки, квот и статуса CLI (есть второй токен: %s)',
    async (both) => {
      const { card, native, baseDir, hostHomeDir, registry } = fixture()
      put(native, token, 'native')
      if (both) put(card, token, 'standalone')
      const accounts = new AccountsManager({ baseDir, hostHomeDir })
      const run = vi.fn(async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } }),
        stderr: '',
      }))
      const quota = new QuotaStore({ accounts, resolveCli: () => ({ cliPath: '/fake/agy', run }) })
      try {
        expect(resolveEffectiveAccountDir(card)).toBe(native)
        expect(accounts.snapshot().accounts).toMatchObject([
          { id: 'old', active: true, ready: true, authKind: 'oauth' },
        ])
        expect(accounts.active()).toMatchObject({ id: 'old', home: native, dir: native })
        expect((await quota.read({ mode: 'sync' })).status).toBe('ok')
        expect(run).toHaveBeenCalledWith(expect.objectContaining({ homeDir: native }))
        const spawn = vi.fn(() => ({ done: Promise.resolve({ exitCode: 0 }), collected: {} }))
        const driver = createAgyAuthDriver({
          subprocess: { spawn } as unknown as SubprocessRuntime,
          resolveCliPath: () => '/fake/agy',
        })
        expect(await driver.probeAccountStatus({ accountDir: '' })).toMatchObject({ signedIn: false })
        await driver.probeAccountStatus({ accountDir: card })
        expect(spawn).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            env: expect.objectContaining({ HOME: native, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }),
          }),
        )
        expect(readFileSync(join(baseDir, 'accounts.json'), 'utf8')).toBe(registry)
        expect(readFileSync(join(native, token), 'utf8')).toBe('native')
        expect(existsSync(join(card, token))).toBe(both)
        if (both) expect(readFileSync(join(card, token), 'utf8')).toBe('standalone')
      } finally {
        quota.dispose()
        await accounts.dispose()
      }
    },
  )

  it('публикует только проверенный вход по коду и сохраняет обе истории, обе настройки и реестр', async () => {
    const { card, native, baseDir, hostHomeDir, registry } = fixture()
    const settings = join(dirname(token), 'settings.json')
    for (const home of [card, native]) {
      put(home, history, `history:${home}`)
      put(home, settings, `settings:${home}`)
      put(home, token, `before:${home}`)
    }
    const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test'
    const openBrowser = vi.fn(async () => true)
    let confirmedEmail = 'other@example.invalid'
    const authDriver: AgyAuthDriver = {
      async startInteractiveLogin({ accountDir }) {
        expect(accountDir).not.toBe(card)
        expect(accountDir).not.toBe(native)
        expect(existsSync(join(accountDir, token))).toBe(false)
        const result = Promise.withResolvers<{ email: string }>()
        return {
          authUrl,
          submitCode(code) {
            expect(code).toBe('4/code')
            put(accountDir, token, 'verified')
            put(accountDir, history, 'not-to-publish')
            put(accountDir, settings, 'not-to-publish')
            result.resolve({ email })
          },
          cancel: () => result.reject(new Error('cancelled')),
          result: result.promise,
        }
      },
      async probeAccountStatus({ accountDir }) {
        expect(accountDir).not.toBe(native)
        return { signedIn: true, email: confirmedEmail }
      },
    }
    const accounts = new AccountsManager({ baseDir, hostHomeDir, authDriver, openBrowser })
    try {
      const request = { mode: 'relogin', id: 'old' } as const
      await accounts.startLogin(request)
      expect(openBrowser).toHaveBeenCalledWith(authUrl)
      expect(accounts.submitCallback('4/code').snapshot.auth.authUrl).toBeUndefined()
      expect(() => accounts.submitCallback('4/code')).toThrow()
      await vi.waitFor(() => expect(accounts.snapshot().auth.phase).toBe('failed'))
      expect(readFileSync(join(native, token), 'utf8')).toBe(`before:${native}`)
      expect(accounts.active()).toMatchObject({ id: 'old', revision: 0, home: native })
      confirmedEmail = email
      await accounts.startLogin(request)
      accounts.submitCallback('4/code')
      await vi.waitFor(() => expect(accounts.snapshot().auth.phase).toBe('done'))
      expect(accounts.active()).toMatchObject({ id: 'old', revision: 1, home: native })
      expect(readFileSync(join(native, token), 'utf8')).toBe('verified')
      expect(readFileSync(join(card, token), 'utf8')).toBe(`before:${card}`)
      for (const home of [card, native]) {
        expect(readFileSync(join(home, history), 'utf8')).toBe(`history:${home}`)
        expect(readFileSync(join(home, settings), 'utf8')).toBe(`settings:${home}`)
      }
      expect(readFileSync(join(baseDir, 'accounts.json'), 'utf8')).toBe(registry)
    } finally {
      await accounts.dispose()
    }
  })

  it.each(['registry', 'credentials'])('отклоняет подмену %s во время остановки старого ACP', async (changed) => {
    const { card, native, baseDir, hostHomeDir } = fixture()
    put(native, token, 'original')
    put(native, history, 'history')
    let staging = ''
    const accounts = new AccountsManager({
      baseDir,
      hostHomeDir,
      authDriver: {
        startInteractiveLogin: vi.fn(),
        async probeAccountStatus({ accountDir }) {
          staging = accountDir
          return { signedIn: true, email }
        },
      },
      async beforeReplaceOrRemoveAccountDir() {
        if (changed === 'registry') {
          put(
            baseDir,
            'accounts.json',
            JSON.stringify({ version: 1, accounts: [{ id: 'old', dir: card, email: 'another@example.invalid' }] }),
          )
        } else {
          put(staging, token, 'different')
        }
      },
    })
    try {
      await expect(
        accounts.importRefreshToken({ mode: 'relogin', id: 'old', refreshToken: '1//sample-offline' }),
      ).rejects.toThrow(/изменил/)
      expect(readFileSync(join(native, token), 'utf8')).toBe('original')
      expect(readFileSync(join(native, history), 'utf8')).toBe('history')
      expect(existsSync(staging)).toBe(false)
    } finally {
      await accounts.dispose()
    }
  })

  it.each([false, true])(
    'восстанавливает вход без CLI-токена, не трогая прежние данные (история в .native-cli: %s)',
    async (legacy) => {
      const { card, native, baseDir, hostHomeDir } = fixture()
      const home = legacy ? native : card
      put(card, '.gemini/antigravity-acp/acp_token.json', 'standalone-only')
      put(home, history, 'chat')
      const accounts = new AccountsManager({
        baseDir,
        hostHomeDir,
        authDriver: {
          startInteractiveLogin: vi.fn(),
          probeAccountStatus: async () => ({ signedIn: true, email }),
        },
      })
      try {
        expect(accounts.snapshot().accounts).toMatchObject([{ ready: false }])
        expect(() => accounts.activate('old')).toThrow(/Войдите/)
        expect(accounts.active()).toBeUndefined()
        await accounts.importRefreshToken({ mode: 'relogin', id: 'old', refreshToken: '1//sample-offline' })
        expect(accounts.active()).toMatchObject({ id: 'old', home, dir: home })
        expect(readFileSync(join(home, history), 'utf8')).toBe('chat')
        expect(readFileSync(join(card, '.gemini/antigravity-acp/acp_token.json'), 'utf8')).toBe('standalone-only')
        expect(readFileSync(join(hostHomeDir, token), 'utf8')).toBe('host-only')
      } finally {
        await accounts.dispose()
      }
    },
  )

  it('не следует по ссылкам на хост и не снимает блокировку изоляции выбором соседнего токена', async () => {
    const { card, native, baseDir, hostHomeDir } = fixture()
    mkdirSync(card)
    symlinkSync(hostHomeDir, native, process.platform === 'win32' ? 'junction' : 'dir')
    const accounts = new AccountsManager({ baseDir, hostHomeDir })
    try {
      expect(accounts.active()).toBeUndefined()
      rmSync(native)
      mkdirSync(dirname(join(native, token)), { recursive: true })
      linkSync(join(hostHomeDir, token), join(native, token))
      expect(hasVerifiedIsolatedSignIn(card)).toBe(false)
      rmSync(join(native, token))
      put(native, token, 'native')
      put(card, token, 'root')
      markIsolationUnverified(native)
      expect(accounts.active()).toBeUndefined()
      expect(accounts.snapshot().accounts[0]?.ready).toBe(false)
    } finally {
      await accounts.dispose()
    }
  })

  it('не пробует авторизацию для карточки без подтверждённого адреса', async () => {
    const { baseDir, hostHomeDir, native } = fixture('')
    put(native, history, 'private')
    const authDriver = { startInteractiveLogin: vi.fn(), probeAccountStatus: vi.fn() }
    const accounts = new AccountsManager({ baseDir, hostHomeDir, authDriver })
    try {
      await expect(accounts.startLogin({ mode: 'relogin', id: 'old' })).rejects.toThrow(/подтверждённого адреса/)
      expect(authDriver.startInteractiveLogin).not.toHaveBeenCalled()
      expect(readFileSync(join(native, history), 'utf8')).toBe('private')
    } finally {
      await accounts.dispose()
    }
  })

  it('не читает шлюз хоста без согласия, разовый импорт не включает отслеживание', async () => {
    const { baseDir, hostHomeDir } = fixture()
    const readHost = vi.spyOn(gateway, 'readHostGatewayConfig')
    const statHost = vi.spyOn(gateway, 'readHostGatewayConfigStatSig')
    const accounts = new AccountsManager({
      baseDir,
      hostHomeDir,
      authDriver: {
        startInteractiveLogin: vi.fn(),
        probeAccountStatus: async () => ({ signedIn: true, authKind: 'gateway', gatewayUrl: 'https://host.invalid' }),
      },
    })
    try {
      expect(accounts.snapshot().hostGateway).toBeUndefined()
      await accounts.syncHostGatewayIfNeeded()
      expect(readHost).not.toHaveBeenCalled()
      const imported = await accounts.importGatewayConfig({ source: 'host' })
      expect(imported.snapshot.accounts[1]).toMatchObject({ authKind: 'gateway', autoSyncHostConfig: false })
      expect(accounts.snapshot().hostGateway).toBeUndefined()
      await accounts.syncHostGatewayIfNeeded()
      expect(readHost).toHaveBeenCalledTimes(1)
      expect(statHost).not.toHaveBeenCalled()
    } finally {
      await accounts.dispose()
    }
  })
})
