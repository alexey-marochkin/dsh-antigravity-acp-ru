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
import { AccountsManager } from './accounts/manager.js'
import { resolveAccountsDir } from './accounts/paths.js'
import { OAUTH_AUTHORIZE_URL } from './auth/oauth-client.js'
import { AntigravityRemoteService, registerAntigravityRemote } from './remote/service.js'
import { AcpRuntimeManager } from './runtime/acp-runtime.js'
import { installAgyCli } from './runtime/agy-cli-install.js'
import { agyCliCandidates, createSubprocessCliRun, fetchAgyModels } from './runtime/agy-cli.js'
import { DEFAULT_ACP_SERVER_VERSION, resolveCacheDir } from './runtime/binary.js'
import { createLiveProxiedFetch, resolveHttpsProxy } from './runtime/proxy.js'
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

export function apply(ctx: Context, rawConfig: AntigravityPluginConfig = {}): void {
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

  const cliRun = createSubprocessCliRun(
    ctx.subprocess,
    () => (config.proxyUrl ? { url: config.proxyUrl } : undefined),
  )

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

  const accounts = new AccountsManager({
    baseDir: resolveAccountsDir(),
    fetchImpl: pluginFetch,
    openBrowser: (url) => openOAuthBrowser(ctx.subprocess, url),
    onChange: () => {
      catalogRef?.clearCliModels()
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
    loadCliModels: async () => {
      const cliPath = findCli()
      if (!cliPath) return []
      const account = accounts.active()
      if (!account?.dir) return []
      const rows = await fetchAgyModels(cliRun, cliPath, account.dir)
      const latest = accounts.active()
      return latest?.id === account.id && latest.revision === account.revision ? rows : []
    },
    onCatalogChanged: notifyCatalogChanged,
  })
  catalogRef = catalog

  const sessionStore = createFileSessionStore(cacheDir, () => {
    log.warn('antigravity-acp: ошибка чтения/записи карты сессий (восстановление сессий ограничено)')
  })

  const runtime = new AcpRuntimeManager({
    subprocess: ctx.subprocess,
    readConfig: () => config,
    resolveAccount: () => accounts.active(),
    isLinkBusy: (link) => adapterRef?.isLinkBusy(link) ?? false,
    fetchImpl: pluginFetch,
    log,
  })
  runtimeRef = runtime

  const adapter = new AntigravityAcpAdapter({
    catalog,
    getLink: (handlers, signal) => runtime.getLink(handlers, signal),
    recycleLink: (link) => runtime.recycle(link),
    resolveAccount: () => accounts.active(),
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
    attachmentStore = store
    notifyCatalogChanged()
    scope.effect(() => () => {
      if (attachmentStore === store) {
        attachmentStore = undefined
        notifyCatalogChanged()
      }
    })
  })

  // 响应隐藏模型、代理地址与空闲回收时长等即时设置变更。
  ctx.on('loader/volatile-update', (paths) => {
    if (paths.some((path) => path[0] === 'hiddenModels')) {
      notifyCatalogChanged()
    }
    if (paths.some((path) => path[0] === 'proxyUrl')) {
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

  // 注册唯一 RPC 网关：`remote.antigravity`。
  registerAntigravityRemote(ctx)
  ctx.plugin(AntigravityRemoteService, {
    accounts,
    deps: { fetchImpl: pluginFetch },
    cliQuotaEnabled: () => config.cliQuotaEnabled === true,
    resolveCli: () => {
      const cliPath = findCli()
      return cliPath ? { run: cliRun, cliPath } : undefined
    },
    listModels: async (force) => {
      if (!accounts.active()) return { status: 'ok', models: [] }
      try {
        // При ручном обновлении запрашиваем сам ACP: каталог CLI может быть уже.
        if (force) await adapter.discoverModels()
        if (findCli()) await catalog.refreshCliModels(force)
        const models = await catalog.listAllModels(AGY_PROVIDER_ID)
        return {
          status: 'ok',
          models: models.map(({ id, name: modelName, inputModalities }) => ({
            id,
            name: modelName,
            ...(inputModalities ? { inputModalities } : {}),
          })),
        }
      } catch (error) {
        return {
          status: 'error',
          models: [],
          message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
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
      return { installed: true, message: `Установлен официальный CLI ${outcome.version} (${outcome.path})` }
    },
    log,
  })

  // 抑制自动表单生成，由自定义客户端卡片接管设置页。
  ctx.inject(['settings'], (settingsCtx) => {
    const settings = settingsCtx.get('settings') as {
      configure: (opts: { auto: boolean }, fiber: unknown) => () => void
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
