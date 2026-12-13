/**
 * Cordis 插件入口（v1.0 纯装配根 Composition Root）。
 *
 * 只负责依赖装配、宿主事件接入与生命周期清理闭环：
 * - 单一 `AcpRuntimeManager`（方案 A：按账号共享常驻 ACP 进程，切账号优雅排空）
 * - 单一 `CatalogStore`（全局模型目录与按模型隔离的思考档位元数据）
 * - 单一 `AntigravityAcpAdapter`（多对话并发复用、取消宽限等待、会话恢复、MCP 桥）
 * - 单一 `AntigravityRemoteService`（`remote.antigravity` 统一 RPC 网关）
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subprocess'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { AccountQuotaFailover } from './accounts/failover.js'
import { AccountsManager } from './accounts/manager.js'
import { resolveAccountsDir } from './accounts/paths.js'
import { fetchManagedQuotaSnapshot } from './auth/code-assist.js'
import { OAUTH_AUTHORIZE_URL } from './auth/oauth-client.js'
import { AntigravityRemoteService, registerAntigravityRemote } from './remote/service.js'
import { AcpRuntimeManager } from './runtime/acp-runtime.js'
import { installAgyCli, isAgyCliAutoInstallSupported, resolveAgyCliDownloadUrl } from './runtime/agy-cli-install.js'
import { agyCliCandidates } from './runtime/agy-cli.js'
import { DEFAULT_ACP_SERVER_VERSION, ensureAgentBinary, isAgyCliExecutable, resolveCacheDir, resolveEffectiveBackendSync } from './runtime/binary.js'
import { runNativeRelogin } from './runtime/native-relogin.js'
import { createLiveProxiedFetch, resolveHttpsProxy, resolveProxy } from './runtime/proxy.js'
import { redactSensitiveText } from './runtime/redact.js'
import { AntigravityAcpAdapter, AGY_PROVIDER_ID } from './session/adapter.js'
import { CatalogStore } from './session/catalog-store.js'
import { createFileSessionStore } from './session/session-store.js'
import { liveHostConfig } from './settings.js'
import type { AntigravityHostConfig, AntigravityPluginConfig } from './settings.js'

export { AGY_PROVIDER_ID } from './session/adapter.js'
export { Config } from './settings.js'
export type { AntigravityHostConfig } from './settings.js'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'loader/volatile-update'(paths: string[][]): void
  }
}

export const name = 'llm-antigravity-acp'
export const inject = ['llm', 'subprocess']

// Передаёт готовую ссылку Google OAuth системному обработчику без командной оболочки.
export async function openOAuthBrowser(
  subprocess: Pick<Context['subprocess'], 'spawn'>,
  url: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (!url.startsWith(`${OAUTH_AUTHORIZE_URL}?`)) return false
  try {
    const argv = platform === 'win32'
      ? [win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'), 'url.dll,FileProtocolHandler', url]
      : [platform === 'darwin' ? 'open' : 'xdg-open', url]
    const handle = subprocess.spawn({
      argv,
      cwd: homedir(),
      stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
      graceMs: 2_000,
      signal: AbortSignal.timeout(5_000),
    })
    return (await handle.done).exitCode === 0
  } catch {
    return false
  }
}

// Проверяем используемые методы до создания хранилищ и запуска ACP, независимо от версии DSH.
function checkHostApi(ctx: Context): void {
  const methods = {
    'llm.registerAdapter': ctx.llm?.registerAdapter,
    'subprocess.spawn': ctx.subprocess?.spawn,
    'ctx.effect': ctx.effect,
    'ctx.on': ctx.on,
    'ctx.get': ctx.get,
    'ctx.inject': ctx.inject,
    'ctx.plugin': ctx.plugin,
  }
  const missing = Object.entries(methods).filter(([, method]) => typeof method !== 'function').map(([key]) => key)
  if (missing.length) throw new Error(`Antigravity ACP: в API DSH отсутствуют методы: ${missing.join(', ')}`)
}

// Подключает адаптер и доступные дополнительные сервисы DSH.
export function apply(ctx: Context, rawConfig: AntigravityPluginConfig = {}): void {
  checkHostApi(ctx)
  const config = liveHostConfig(rawConfig)
  const cacheDir = resolveCacheDir()
  const acpVersion = config.acpVersion ?? DEFAULT_ACP_SERVER_VERSION

  const log = {
    info: (message: string) => ctx.logger?.info?.(message),
    warn: (message: string, error?: unknown) => {
      const detail = error ? `: ${error instanceof Error ? error.message : String(error)}` : ''
      ctx.logger?.warn?.(redactSensitiveText(`${message}${detail}`))
    },
  }

  const pluginFetch = createLiveProxiedFetch(() =>
    resolveHttpsProxy(config.proxyUrl ? { url: config.proxyUrl } : undefined),
  )

  const findCli = (): string | undefined =>
    agyCliCandidates(process.env, homedir(), config.agyCliPath).find((candidate) => existsSync(candidate))

  const notifyCatalogChanged = (): void => {
    try {
      (ctx as unknown as { emit(event: string, ...args: unknown[]): void }).emit('llm/models-updated', AGY_PROVIDER_ID)
    } catch {
      // 无监听方时忽略。
    }
  }

  let runtimeRef: AcpRuntimeManager | undefined
  let catalogRef: CatalogStore | undefined
  let adapterRef: AntigravityAcpAdapter | undefined
  let remoteServiceRef: AntigravityRemoteService | undefined

  // Не смешиваем модели и идентификаторы сессий CLI (в том числе при автовыборе) со standalone.
  const isEffectiveCli = (): boolean =>
    config.acpBackend === 'cli'
    || resolveEffectiveBackendSync({ backend: config.acpBackend, binaryPath: config.binaryPath, cliPath: config.agyCliPath, version: acpVersion }) === 'cli'

  const scopedAccount = (account: { id: string; revision: number } | undefined) => account &&
    ({ ...account, id: isEffectiveCli() ? `${account.id}::cli` : account.id })

  const accounts = new AccountsManager({
    baseDir: resolveAccountsDir(),
    fetchImpl: pluginFetch,
    openBrowser: (url) => openOAuthBrowser(ctx.subprocess, url),
    assertRuntimeAvailable: async () => {
      await ensureAgentBinary({ backend: config.acpBackend, binaryPath: config.binaryPath, cliPath: config.agyCliPath, version: acpVersion })
    },
    resolveNativeRelogin: async () => {
      const selection = () => JSON.stringify([config.acpBackend, config.binaryPath, config.agyCliPath, config.acpVersion, config.proxyUrl])
      const initial = selection()
      const assertCurrent = () => { if (selection() !== initial) throw new Error('Вариант запуска ACP изменился во время входа. Повторите вход для выбранного варианта.') }
      const binary = await ensureAgentBinary({ backend: config.acpBackend, binaryPath: config.binaryPath, cliPath: config.agyCliPath, version: acpVersion })
      assertCurrent()
      if (!isAgyCliExecutable(binary.executablePath)) return undefined
      return async ({ home, terminal, noBrowser, signal, onAuthUrl, onCodePrompt, onDiagnostic }) => {
        assertCurrent()
        const result = await runNativeRelogin({ executable: binary.executablePath, stageHome: home, subprocess: ctx.subprocess, terminal, noBrowser, signal, onAuthUrl, onCodePrompt, onDiagnostic,
          proxy: resolveProxy(config.proxyUrl ? { url: config.proxyUrl } : undefined) })
        return { ...result, assertCurrent }
      }
    },
    onNativeConfirmed: (id, configOptions) => {
      if (accounts.active()?.id === id) catalogRef?.observeConfigOptions(configOptions, { authoritative: false })
    },
    onChange: () => {
      catalogRef?.selectAccount(scopedAccount(accounts.active()))
      notifyCatalogChanged()
      void runtimeRef?.retireIfAccountChanged().catch(() => undefined)
    },
    log,
  })

  let attachmentStore: AttachmentStore | undefined

  const catalog = new CatalogStore({
    cacheDir,
    acpVersion,
    readHiddenModels: () => config.hiddenModels,
    canReadImages: () => attachmentStore !== undefined,
    onCatalogChanged: notifyCatalogChanged,
  })
  // Учитываем и смену активного аккаунта на диске другим экземпляром плагина.
  const activeAccount = () => {
    const account = accounts.active()
    catalog.selectAccount(scopedAccount(account))
    return account
  }
  activeAccount()
  catalogRef = catalog

  const sessionStore = createFileSessionStore(cacheDir, () => {
    log.warn('antigravity-acp: ошибка чтения/записи карты сессий (восстановление сессий ограничено)')
  })

  const runtime = new AcpRuntimeManager({
    subprocess: ctx.subprocess,
    readConfig: () => config,
    resolveAccount: activeAccount,
    isLinkBusy: (link) => adapterRef?.isLinkBusy(link) ?? false,
    fetchImpl: pluginFetch,
    log,
  })
  runtimeRef = runtime

  const quotaFailover = new AccountQuotaFailover({
    accounts,
    fetchQuota: async (accountId, opts) => {
      if (remoteServiceRef) {
        return remoteServiceRef.readQuota({ accountId, force: opts?.force !== false })
      }
      const resolved = accounts.resolve(accountId)
      if (!resolved) {
        return {
          status: 'error',
          updatedAt: new Date().toISOString(),
          groups: [],
          error: { code: 'token-missing', message: 'Аккаунт не найден.' },
        }
      }
      return fetchManagedQuotaSnapshot(resolved.home, { fetchImpl: pluginFetch })
    },
    invalidateQuotaCache: (accountId) => {
      remoteServiceRef?.invalidateQuotaCache(accountId)
    },
    log,
  })

  const adapter = new AntigravityAcpAdapter({
    catalog,
    getLink: (handlers, signal) => runtime.getLink(handlers, signal),
    recycleLink: (link) => runtime.recycle(link),
    resolveAccount: () => scopedAccount(activeAccount()),
    failoverAccountOnQuota: (req) => quotaFailover.failover(req),
    isSeededSession: (dshSessionId) => {
      const sessions = ctx.get('sessions') as { get?(id: string): { header?: { isSeeded?: boolean } } | undefined } | undefined
      return sessions?.get?.(dshSessionId)?.header?.isSeeded === true
    },
    onLinkIdle: () => {
      void runtime.drainRetired().catch(() => undefined)
    },
    sessionStore,
    readSettings: () => ({
      agentMode: config.agentMode,
      resumeSessions: config.resumeSessions,
      cancelGraceMs: config.cancelGraceMs,
      idleRecycleMs: config.idleRecycleMs,
      promptTimeoutMs: config.promptTimeoutMs,
      bridgeParkSettleMs: config.bridgeParkSettleMs,
      autoSwitchAccountOnQuota: config.autoSwitchAccountOnQuota,
    }),
    canReadImages: () => attachmentStore !== undefined,
    readImage: (ref, signal) => {
      if (!attachmentStore) throw new LlmError('Сервис вложений хоста недоступен, чтение изображения невозможно', 'AGY_IMAGE_UNAVAILABLE')
      return attachmentStore.readImage(ref, signal)
    },
    log,
  })
  adapterRef = adapter

  // 弱依赖附件服务：动态感知图像输入能力。
  ctx.inject(['attachments'], (scope) => {
    const store = scope.attachments
    if (typeof store?.readImage !== 'function') {
      log.warn('antigravity-acp: нет attachments.readImage, изображения отключены')
      return
    }
    attachmentStore = store
    notifyCatalogChanged()
    scope.effect(() => () => {
      if (attachmentStore === store) {
        attachmentStore = undefined
        notifyCatalogChanged()
      }
    })
  })

  // 响应隐藏模型、ACP 后端类型、代理地址与空闲回收时长等即时设置变更。
  ctx.on('loader/volatile-update', (paths) => {
    if (paths.some((path) => path[0] === 'acpBackend' || path[0] === 'agyCliPath')) activeAccount()
    if (paths.some((path) => path[0] === 'hiddenModels' || path[0] === 'acpBackend' || path[0] === 'agyCliPath')) {
      notifyCatalogChanged()
    }
    if (paths.some((path) => path[0] === 'proxyUrl' || path[0] === 'acpBackend' || path[0] === 'agyCliPath')) {
      void runtime.retireIfProxyChanged().catch(() => undefined)
    }
    if (paths.some((path) => path[0] === 'idleRecycleMs')) {
      adapter.refreshIdleTimer()
    }
  })

  // 宿主卸载内存活会话（含进程关闭/重启与 live → cold 切换）时仅释放内存句柄、MCP 作用域与
  // ACP 进程侧活跃会话，保留 sessions.json 持久化映射以便重新打开或重启后 session/resume。
  const sessionEvents = ctx as unknown as {
    on(event: 'session/disposed', listener: (session: { id: string }) => void): void
  }
  sessionEvents.on('session/disposed', (session) => {
    try { adapter.releaseConversation(String(session.id)) }
    catch (error) { log.warn('antigravity-acp: не удалось освободить выгруженную сессию', error) }
  })

  const unregisterAdapter = ctx.llm.registerAdapter([AGY_PROVIDER_ID], adapter)

  /** Определяет активный исполняемый ACP-бэкенд (включая автоматический выбор между отдельным сервером и CLI). */
  const resolveActiveRuntime = async (): Promise<{ backend: 'standalone' | 'cli'; executablePath: string } | undefined> => {
    try {
      const binary = await ensureAgentBinary({
        backend: config.acpBackend,
        binaryPath: config.binaryPath,
        cliPath: config.agyCliPath,
        version: acpVersion,
      })
      return {
        backend: isAgyCliExecutable(binary.executablePath) ? 'cli' : 'standalone',
        executablePath: binary.executablePath,
      }
    } catch {
      return undefined
    }
  }

  // 注册唯一 RPC 网关：`remote.antigravity`。
  registerAntigravityRemote(ctx)
  ctx.plugin(AntigravityRemoteService, {
    accounts,
    deps: { fetchImpl: pluginFetch },
    onReady: (svc) => { remoteServiceRef = svc },
    onDispose: (svc) => { if (remoteServiceRef === svc) remoteServiceRef = undefined },
    isCliInstalled: () => Boolean(findCli()),
    isCliAutoInstallAvailable: () => isAgyCliAutoInstallSupported(),
    cliDownloadUrl: resolveAgyCliDownloadUrl(),
    resolveRuntimeBackend: async () => (await resolveActiveRuntime())?.backend ?? 'none',
    isRuntimeAvailable: async () => (await resolveActiveRuntime()) !== undefined,
    isTerminalLoginAvailable: async () => (
      process.platform === 'win32'
      && process.env.SESSIONNAME?.toLowerCase() !== 'services'
      && (await resolveActiveRuntime())?.backend === 'cli'
    ),
    isNoBrowserLoginAvailable: async () => (await resolveActiveRuntime())?.backend === 'cli',
    listModels: async (force) => {
      if (!activeAccount()) return { status: 'ok', models: [] }
      try {
        const generation = catalog.generation
        if (force) await adapter.discoverModels()
        const models = await catalog.listAllModels(AGY_PROVIDER_ID)
        if (generation !== catalog.generation) return { status: 'ok', models: [] }
        return {
          status: 'ok',
          models: models.map(({ id, name: modelName, inputModalities }) => ({
            id,
            name: modelName,
            ...(inputModalities ? { inputModalities } : {}),
          })),
        }
      } catch (error) {
        const cached = await catalog.listAllModels(AGY_PROVIDER_ID)
        const reason = redactSensitiveText(error instanceof Error ? error.message : String(error))
        return {
          status: 'error',
          models: cached.map(({ id, name, inputModalities }) => ({ id, name, ...(inputModalities ? { inputModalities } : {}) })),
          message: cached.length ? `Показан последний каталог ACP. Обновить список не удалось: ${reason}` : reason,
        }
      }
    },
    installCli: async () => {
      const existing = findCli()
      if (existing) return { installed: false, message: `Официальный CLI уже установлен: ${existing}` }
      const outcome = await installAgyCli({
        targetDir: join(homedir(), '.local', 'bin'),
        fetchImpl: pluginFetch as unknown as typeof fetch,
      })
      log.info(`antigravity-acp: установлен официальный CLI ${outcome.version} → ${outcome.path}`)
      activeAccount()
      notifyCatalogChanged()
      return { installed: true, message: `Установлен официальный CLI ${outcome.version} (${outcome.path})` }
    },
    log,
  })

  // 抑制自动表单生成，由自定义客户端卡片接管设置页。
  ctx.inject(['settings'], (settingsCtx) => {
    const settings = settingsCtx.get('settings') as {
      configure: (opts: { auto: boolean }, fiber: unknown) => () => void
    }
    if (typeof settings?.configure !== 'function') {
      log.warn('antigravity-acp: нет settings.configure, оставлена стандартная форма настроек')
      return
    }
    settingsCtx.effect(() => settings.configure({ auto: false }, ctx.fiber), 'antigravity-acp: custom settings card')
  })

  // 卸载清理闭环（逆序释放）。
  ctx.effect(function* () {
    yield () => unregisterAdapter()
    yield async () => {
      try { await adapter.dispose() }
      finally {
        try { await runtime.dispose() }
        finally {
          try { await accounts.dispose() }
          finally {
            try { await sessionStore.close() }
            finally { await pluginFetch.close() }
          }
        }
      }
    }
  }, 'antigravity-acp: lifecycle teardown')
}
