/**
 * Cordis 插件入口（v1.0 纯装配根 Composition Root）。
 *
 * 只负责依赖装配、宿主事件接入与生命周期清理闭环：
 * - 单一 `AcpRuntimeManager`（方案 A：按账号共享常驻 ACP 进程，切账号优雅排空）
 * - 单一 `CatalogStore`（全局模型目录与按模型隔离的思考档位元数据）
 * - 单一 `AntigravityAcpAdapter`（多对话并发复用、取消宽限等待、会话恢复、MCP 桥）
 * - 单一 `AntigravityRemoteService`（`remote:antigravity` 统一 RPC 网关）
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-working-directory'
import { createAgyAuthDriver } from './accounts/agy-auth-driver.js'
import { AccountQuotaFailover } from './accounts/failover.js'
import { AccountsManager } from './accounts/manager.js'
import { resolveAccountsDir } from './accounts/paths.js'
import { OAUTH_AUTHORIZE_URL } from './auth/oauth-client.js'
import type { QuotaStore } from './remote/quota-store.js'
import { AntigravityRemoteService, registerAntigravityRemote, withStorageDirLock } from './remote/service.js'
import { AcpRuntimeManager } from './runtime/acp-runtime.js'
import {
  agyCliCandidates,
  createEphemeralConversationCleaner,
  createSubprocessCliRun,
  fetchAgyModels,
} from './runtime/agy-cli.js'
import { installAgyCli, resolveDefaultAgyCliInstallDir } from './runtime/agy-cli-install.js'
import { isRegionUnavailable } from './runtime/agy-usage.js'
import { resolveCacheDir } from './runtime/binary.js'
import { fetchCodeAssistQuota } from './runtime/code-assist-quota.js'
import type { ProxySettings } from './runtime/proxy.js'
import { createLiveProxiedFetch, resolveHttpsProxy } from './runtime/proxy.js'
import { redactSensitiveText } from './runtime/redact.js'
import { AGY_PROVIDER_ID, AntigravityAcpAdapter } from './session/adapter.js'
import { CatalogStore } from './session/catalog-store.js'
import { HumanTurns } from './session/human-turn.js'
import { createFileSessionStore } from './session/session-store.js'
import type { AntigravityPluginConfig } from './settings.js'
import { liveHostConfig } from './settings.js'
import { accountKeyOf, asRecord, errorMessage } from './shared/guards.js'
import { type InstallCliResult, type ModelQuotaMode, normalizeModelQuotaMode } from './shared/rpc-contract.js'

export { AGY_PROVIDER_ID } from './session/adapter.js'
export type { AntigravityHostConfig } from './settings.js'
export { Config } from './settings.js'

export const name = 'llm-antigravity-acp'
export const inject = ['llm', 'subprocess']

const SAFE_OAUTH_URL_RE = /^https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s"'<>\\#]+$/

/** Открывает проверенную страницу авторизации Google OAuth системным обработчиком без командной оболочки. */
export async function openOAuthBrowser(
  subprocess: Pick<Context['subprocess'], 'spawn'>,
  url: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (!SAFE_OAUTH_URL_RE.test(url) || !URL.canParse(url)) return false
  if (!url.startsWith(`${OAUTH_AUTHORIZE_URL}?`) && !url.startsWith('https://accounts.google.com/o/oauth2/auth?')) {
    return false
  }
  try {
    const argv =
      platform === 'win32'
        ? [
            win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'),
            'url.dll,FileProtocolHandler',
            url,
          ]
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

export function apply(ctx: Context, rawConfig: AntigravityPluginConfig = {}): void {
  const config = liveHostConfig(rawConfig)
  if (config.acpBackend === 'standalone') {
    throw new Error(
      'Ветка 3.x работает через agy CLI. Для отдельного ACP-сервера сохраните 1.2.13 или выберите CLI перед обновлением.',
    )
  }
  const cacheDir = resolveCacheDir()
  const accountsDir = resolveAccountsDir()
  let modelQuotaMode = normalizeModelQuotaMode(config.modelQuotaMode)
  let modeLifetime = new AbortController()
  let updateQuotaMode: ((mode: ModelQuotaMode) => void) | undefined

  const log = {
    info: (message: string) => ctx.logger?.info?.(redactSensitiveText(message)),
    warn: (message: string, error?: unknown) => {
      const detail = error ? `: ${error instanceof Error ? error.message : String(error)}` : ''
      ctx.logger?.warn?.(redactSensitiveText(`${message}${detail}`))
    },
  }

  const readProxySettings = (): ProxySettings | undefined => {
    const url = config.proxyUrl?.trim()
    return url ? { url } : undefined
  }

  const pluginFetch = createLiveProxiedFetch(() => resolveHttpsProxy(readProxySettings()))

  const findCli = (): string | undefined =>
    agyCliCandidates(process.env, homedir(), config.agyCliPath).find((candidate) => existsSync(candidate))

  const cliRun = createSubprocessCliRun(ctx.subprocess, readProxySettings)
  const ephemeralCleaner = createEphemeralConversationCleaner({
    run: (req) => withStorageDirLock(req.homeDir, () => cliRun(req)),
    resolveCliPath: findCli,
  })

  const notifyCatalogChanged = (): void => {
    ctx.emit('llm/models-updated', AGY_PROVIDER_ID)
  }

  let runtimeRef: AcpRuntimeManager | undefined
  let catalogRef: CatalogStore | undefined
  let adapterRef: AntigravityAcpAdapter | undefined

  const authDriver = createAgyAuthDriver({
    subprocess: ctx.subprocess,
    resolveCliPath: findCli,
    readProxy: readProxySettings,
    log,
  })

  const accounts = new AccountsManager({
    baseDir: accountsDir,
    authDriver,
    fetchImpl: pluginFetch,
    openBrowser: (url) => openOAuthBrowser(ctx.subprocess, url),
    beforeReplaceOrRemoveAccountDir: async (accountId) => {
      await runtimeRef?.retireForAccount(accountId).catch(() => undefined)
    },
    onChange: () => {
      catalogRef?.selectAccount(accounts.active())
      notifyCatalogChanged()
      void runtimeRef?.retireIfAccountChanged().catch(() => undefined)
    },
    log,
  })

  let attachmentStore: AttachmentStore | undefined

  const catalog = new CatalogStore({
    cacheDir,
    modelQuotaMode,
    readHiddenModels: () => config.hiddenModels,
    canReadImages: () => attachmentStore !== undefined,
    loadCliModels: async (_force, signal) => {
      if (modelQuotaMode !== 'cli') return []
      const cliPath = findCli()
      if (!cliPath) return []
      const account = accounts.active()
      if (!account) return []
      return fetchAgyModels(cliRun, cliPath, account.dir, signal)
    },
    onCatalogChanged: notifyCatalogChanged,
    log,
  })
  catalogRef = catalog
  catalog.selectAccount(accounts.active())
  const beforeResolveAccount = async (): Promise<void> => {
    await accounts.syncHostGatewayIfNeeded()
    catalog.selectAccount(accounts.active())
  }

  const sessionStore = createFileSessionStore(cacheDir, () => {
    log.warn('antigravity-acp: ошибка чтения или записи привязки чата. Восстановление ограничено.')
  })

  const runtime = new AcpRuntimeManager({
    subprocess: ctx.subprocess,
    readConfig: () => config,
    resolveAccount: () => accounts.active(),
    cacheDir,
    isLinkBusy: (link) => adapterRef?.isLinkBusy(link) ?? false,
    log,
  })
  runtimeRef = runtime

  const accountTierNames = new Map<string, string>()
  const unsubAccountTiers = accounts.subscribe((event) => {
    if (event.kind === 'remove' || event.kind === 'login') {
      accountTierNames.delete(event.accountId)
    }
  })

  const turns = new HumanTurns()
  ctx.on('session/event', (session, event) => turns.observe(session.id, event))
  // Общий с интерфейсом источник квоты. До готовности сервиса автоматический переход запрещён.
  let quotaStore: QuotaStore | undefined
  const failover = new AccountQuotaFailover({
    accounts,
    fetchQuota: async (accountId) => {
      if (!quotaStore) throw new Error('Сервис квот ещё не готов')
      return quotaStore.read({ accountId, force: true, mode: 'sync' })
    },
    invalidateQuotaCache: (id) => quotaStore?.invalidate(id),
    log,
  })
  const adapter = new AntigravityAcpAdapter({
    catalog,
    isNewUserTurn: (id, messageId, since) => turns.isNew(id, messageId, since),
    isActiveTurnDriver: (id, messageId, since) => turns.isActiveTurnDriver(id, messageId, since),
    // Устаревший опрос резервных карточек не должен переключить аккаунт после смены источника.
    failoverAccountOnQuota: (request) =>
      failover.failover({
        ...request,
        signal: request.signal ? AbortSignal.any([request.signal, modeLifetime.signal]) : modeLifetime.signal,
      }),
    getLink: (handlers, signal) => runtime.getLink(handlers, signal),
    recycleLink: (link) => runtime.recycle(link),
    retireLink: (link) => runtime.retireLink(link),
    resolveAccount: () => accounts.active(),
    beforeResolveAccount,
    onTierObserved: (tierName, acc) => {
      if (acc?.id) accountTierNames.set(acc.id, tierName)
    },
    onPromptActivitySettled: (acc) => {
      if (acc?.id && acc.authKind !== 'gateway') {
        quotaStore?.scheduleRefresh(acc.id)
      }
    },
    resolveSessionHeader: (id) => ctx.get('sessions')?.get(id)?.header,
    resolveSessionCwd: (dshSessionId) => {
      // 优先读取 DSH 工作目录服务（涵盖 session.header.cwd 初始值及 enter_worktree 等 workspace-root/change 动态切换），
      // 其次降级读取 session.header.cwd，最后回退 defaultDirectory；不依赖宿主进程 process.cwd()（Issue #29）。
      const session = dshSessionId ? ctx.get('sessions')?.get(dshSessionId) : undefined
      const workingDirectory = ctx.get('workingDirectory')
      if (session) return workingDirectory?.get(session) ?? session.header.cwd ?? workingDirectory?.defaultDirectory
      return workingDirectory?.defaultDirectory
    },
    onEphemeralSessionClosed: (ephemeralSessionId, acc) => {
      if (acc?.dir) ephemeralCleaner.enqueue(ephemeralSessionId, acc.dir)
    },
    onLinkIdle: () => {
      void runtime.drainRetired().catch(() => undefined)
    },
    sessionStore,
    readSettings: () => ({
      resumeSessions: config.resumeSessions,
      autoSwitchAccountOnQuota: config.autoSwitchAccountOnQuota,
      cancelGraceMs: config.cancelGraceMs,
      idleRecycleMs: config.idleRecycleMs,
      promptTimeoutMs: config.promptTimeoutMs,
      bridgeParkSettleMs: config.bridgeParkSettleMs,
      enableNativeImageGeneration: config.enableNativeImageGeneration,
    }),
    canReadImages: () => attachmentStore !== undefined,
    readImage: (ref, signal) => {
      if (!attachmentStore) {
        throw LlmError.fromFailure({
          message: 'Служба вложений DSH недоступна. Не удалось прочитать изображение.',
          code: 'AGY_IMAGE_UNAVAILABLE',
        })
      }
      return attachmentStore.readImage(ref, signal)
    },
    log,
  })
  adapterRef = adapter

  // 弱依赖附件服务：动态感知图像输入能力。
  ctx.inject(['attachments'], (scope) => {
    const store = scope.attachments
    attachmentStore = store
    notifyCatalogChanged()
    scope.effect(() => () => {
      if (attachmentStore === store) {
        attachmentStore = undefined
        notifyCatalogChanged()
      }
    })
  })

  // 响应隐藏模型、CLI 路径、代理地址与空闲回收时长等即时设置变更。
  ctx.on('loader/volatile-update', (paths) => {
    if (paths.some((path) => path[0] === 'modelQuotaMode')) {
      const next = normalizeModelQuotaMode(config.modelQuotaMode)
      if (modelQuotaMode !== next) {
        // Отменяем только запросы источника данных. Активные чаты, инструменты и аккаунт не меняются.
        modelQuotaMode = next
        modeLifetime.abort()
        modeLifetime = new AbortController()
        catalog.setModelQuotaMode(next)
        updateQuotaMode?.(next)
        notifyCatalogChanged()
      }
    }
    if (paths.some((path) => path[0] === 'hiddenModels')) {
      notifyCatalogChanged()
    }
    if (paths.some((path) => path[0] === 'agyCliPath')) {
      catalog.clearCliModels()
      notifyCatalogChanged()
    }
    if (paths.some((path) => path[0] === 'proxyUrl' || path[0] === 'enableNativeImageGeneration')) {
      void runtime.retireIfRuntimeConfigChanged().catch(() => undefined)
    }
    if (paths.some((path) => path[0] === 'idleRecycleMs')) {
      adapter.refreshIdleTimer()
    }
  })

  // 宿主卸载内存活会话（含进程关闭/重启与 live → cold 切换）时仅释放内存句柄、MCP 作用域与
  // ACP 进程侧活跃会话，保留 sessions.json 持久化映射以便重新打开或重启后 session/resume。
  ctx.on('session/disposed', (session) => {
    turns.release(session.id)
    try {
      adapter.releaseConversation(String(session.id))
    } catch (error) {
      log.warn('antigravity-acp: 释放已卸载会话失败', error)
    }
  })

  const unregisterAdapter = ctx.llm.registerAdapter([AGY_PROVIDER_ID], adapter)

  // 注册唯一 RPC 网关：`remote:antigravity`。
  registerAntigravityRemote(ctx)
  ctx.plugin(AntigravityRemoteService, {
    accounts,
    cacheDir,
    modelQuotaMode,
    loadHttpQuota: (home, signal, profile) =>
      fetchCodeAssistQuota({ accountsDir, home, profile, signal, fetchImpl: pluginFetch }),
    bindModelQuotaMode: (change) => {
      updateQuotaMode = change
      change(modelQuotaMode)
      return () => {
        if (updateQuotaMode === change) updateQuotaMode = undefined
      }
    },
    bindQuota: (store) => {
      quotaStore = store
      return () => {
        if (quotaStore === store) quotaStore = undefined
      }
    },
    readPlanName: (accountId) => accountTierNames.get(accountId),
    resolveCli: () => {
      const cliPath = findCli()
      return cliPath ? { run: cliRun, cliPath } : undefined
    },
    listModels: async (force) => {
      const { signal } = modeLifetime
      let requested: string | undefined
      try {
        await beforeResolveAccount()
        const activeAccount = accounts.active()
        if (!activeAccount) {
          return {
            status: 'ok',
            models: [],
            reason: 'no-account',
            message: 'Выберите аккаунт в настройках Antigravity ACP.',
            messageKey: 'rpc.models.noAccount',
          }
        }
        requested = accountKeyOf(activeAccount)
        signal.throwIfAborted()
        // Только явное обновление в режиме ACP открывает служебную сессию без инструментов и prompt.
        if (force) {
          if (modelQuotaMode === 'acp') await adapter.discoverModels(signal)
          else await catalog.refreshCliModels(true, signal)
        }
        const models = force
          ? await catalog.listCachedModels(AGY_PROVIDER_ID)
          : await catalog.listAllModels(AGY_PROVIDER_ID)
        if (signal.aborted || requested !== accountKeyOf(accounts.active())) return { status: 'ok', models: [] }
        // Селектор DSH сохраняет рабочий каталог, но в настройках должна быть видна и ошибка фонового чтения.
        if (modelQuotaMode === 'cli' && catalog.cliRefreshError) throw catalog.cliRefreshError
        return {
          status: 'ok',
          models: models.map(({ id, name: modelName }) => ({
            id,
            name: modelName,
          })),
        }
      } catch (error) {
        // Не повторяем запрос и не подменяем источник при отказе. Кэш допустим только для той же карточки.
        const regional = asRecord(error)?.code === 'region-unavailable' || isRegionUnavailable(errorMessage(error))
        const cached =
          requested && !signal.aborted && requested === accountKeyOf(accounts.active())
            ? await catalog.listCachedModels(AGY_PROVIDER_ID)
            : []
        if (signal.aborted || (requested && requested !== accountKeyOf(accounts.active())))
          return { status: 'ok', models: [] }
        return {
          status: 'error',
          models: cached.map(({ id, name }) => ({ id, name })),
          messageKey: regional ? 'rpc.models.regionUnavailable' : 'rpc.models.refreshFailed',
          message: regional
            ? 'Google сообщил, что обновление каталога недоступно в текущем регионе.'
            : 'Не удалось обновить каталог моделей.',
        }
      }
    },
    installCli: async (onProgress): Promise<InstallCliResult> => {
      const existing = findCli()
      if (existing) {
        return {
          installed: false,
          message: `官方 CLI 已存在：${existing}`,
          messageKey: 'rpc.cli.alreadyInstalled',
          messageParams: { path: existing },
        }
      }
      const outcome = await installAgyCli({
        targetDir: resolveDefaultAgyCliInstallDir(),
        fetchImpl: pluginFetch as unknown as typeof fetch,
        onProgress,
      })
      catalogRef?.clearCliModels()
      notifyCatalogChanged()
      log.info(`antigravity-acp: 已安装官方 CLI ${outcome.version} → ${outcome.path}`)
      return {
        installed: true,
        message: `已安装官方 CLI ${outcome.version}（${outcome.path}）`,
        messageKey: 'rpc.cli.installed',
        messageParams: { version: outcome.version, path: outcome.path },
      }
    },
    log,
  })

  // 抑制自动表单生成，由自定义客户端卡片接管设置页。
  ctx.inject(['settings'], (settingsCtx) => {
    settingsCtx.effect(
      () => settingsCtx.settings.configure({ auto: false }, ctx.fiber),
      'antigravity-acp: custom settings card',
    )
  })

  // 卸载清理闭环（逆序释放）。
  ctx.effect(function* () {
    yield () => {
      modeLifetime.abort()
      ephemeralCleaner.dispose()
      unsubAccountTiers()
      accountTierNames.clear()
      unregisterAdapter()
    }
    yield async () => {
      try {
        await adapter.dispose()
      } finally {
        try {
          await runtime.dispose()
        } finally {
          try {
            await accounts.dispose()
          } finally {
            try {
              await sessionStore.close()
            } finally {
              await pluginFetch.close()
            }
          }
        }
      }
    }
  }, 'antigravity-acp: lifecycle teardown')
}
