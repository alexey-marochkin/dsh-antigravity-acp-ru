/**
 * Web Client 国际化支持：接入宿主 `ctx.get('locale')` 服务并内置完整中英俄词典。
 * 宿主未提供 locale 服务（如独立单元测试）时默认回退中文词典。
 */
import React from 'react'

export const CLIENT_LOCALE_NS = '@devos-dsh/dsh-antigravity-acp-ru'

export interface ClientLocaleServiceLike {
  getLocale?(): { active?: string; revision?: number }
  getSnapshot?(): { active?: string; revision?: number }
  subscribe?(fn: () => void): () => void
  register?(ns: string, locale: string, dict: Record<string, string>): () => void
  bind?(ns: string): (key: string, params?: Record<string, string | number>) => string
}

export const CLIENT_LOCALE_ZH: Record<string, string> = {
  'settings.label': 'Antigravity ACP',
  'settings.tablist': 'Antigravity 设置分页',
  'settings.tab.account': '账号',
  'settings.tab.models': '模型',
  'settings.tab.advanced': '连接与高级',
  'settings.noDescribe': '宿主未提供 settings.describe，无法编辑插件设置',
  'settings.saving': '保存中…',
  'settings.saved': '已保存；进行中的会话不受影响。',
  'settings.saveModels': '保存模型列表',
  'settings.saveAdvanced': '保存高级配置',
  'settings.discard': '放弃修改',
  'settings.readonly': '当前配置只读或未找到插件配置条目，无法在线保存。',

  'accounts.newAliasPlaceholder': '新账号备注名（可选）',
  'accounts.addLogin': '新增账号登录',
  'accounts.addTerminalLogin': '通过终端添加账号',
  'accounts.addCliCodeLogin': '通过 CLI 授权码添加',
  'accounts.importRt': '通过令牌添加',
  'accounts.empty': '暂无账号。请选择「新增账号登录」或通过令牌添加账号。',
  'accounts.numbered': '账号 {number}',
  'accounts.reloginFor': '重新登录「{account}」',
  'accounts.reloginDone': '已为「{account}」重新登录',
  'accounts.reloginFailed': '「{account}」重新登录失败',
  'accounts.nowActive': '当前正在使用此账号',
  'accounts.notActive': '如需使用此账号，请点击「使用此账号」',
  'accounts.cancelled': '登录已取消',
  'accounts.noActive': '没有可用的当前账号，请在设置中添加或选择账号',
  'accounts.importRtTitle': '通过 Refresh Token 导入账号',
  'accounts.importRtHint': '粘贴 refresh_token 或包含它的 JSON 以添加新账号。若要重新登录，请使用现有账号卡片上的按钮。',
  'accounts.importRtPlaceholder': '粘贴 refresh_token 或完整 JSON…',
  'accounts.importRtSubmit': '确认导入',
  'accounts.importRtCancel': '取消',
  'accounts.installCli': '安装官方 CLI',
  'accounts.downloadCli': '下载官方 CLI',
  'accounts.installingCli': '安装中…',
  'accounts.installingCliNotice': '正在下载并校验官方 agy CLI…',
  'accounts.runtimeMissing': '未找到官方 agy CLI 或独立 ACP 服务器。请先安装官方 CLI 后再登录。',
  'accounts.runtimeMissingStandalone': '未找到本地独立 ACP 服务（agy_acp_server）。请先安装，或将 ACP 运行方式切换为「自动」/「官方 CLI」。',
  'accounts.runtimeMissingCli': '未找到官方 agy CLI。请先安装官方 CLI，或在高级设置中填写路径。',
  'accounts.autoResolvedCli': '自动模式：已检测到官方 agy CLI，将使用官方 CLI 方式登录。',
  'accounts.autoResolvedStandalone': '自动模式：已检测到独立 ACP 服务（agy_acp_server），将使用浏览器 OAuth 登录。',
  'accounts.retry': '重试',
  'accounts.loginJournal': 'CLI 登录日志',
  'accounts.authInProgress': '进行中的授权流程',
  'accounts.waitingAuth': '等待完成 Google 授权…',
  'accounts.cancelLogin': '取消登录',
  'accounts.copyAuthUrl': '复制授权链接',
  'accounts.copied': '已复制',
  'accounts.copyFailed': '复制失败，请手动选中',
  'accounts.openAuthPage': '打开 Google 授权页面',
  'accounts.callbackPlaceholder': '无头主机：粘贴浏览器跳转后的完整回调地址（http://localhost:51121/oauth-callback?...）',
  'accounts.submitCallback': '提交回调',
  'accounts.cliCodePlaceholder': '粘贴 Google 授权码或完整回调地址（https://antigravity.google/oauth-callback?...）',
  'accounts.submitCliCode': '提交授权码',
  'accounts.activeTag': '当前使用',
  'accounts.readyTag': '已登录',
  'accounts.notReadyTag': '未登录',
  'accounts.useAccount': '使用此账号',
  'accounts.relogin': '重新登录',
  'accounts.terminalLogin': '通过终端登录',
  'accounts.cliCodeLogin': '通过 CLI 授权码登录',
  'accounts.delete': '删除',
  'accounts.confirmDelete': '确认删除',
  'accounts.loginSuccess': '登录成功',
  'accounts.loginFailed': '登录失败',
  'accounts.statusUnavailable': '暂时无法从 DSH 获取登录结果，正在重试。',
  'accounts.planPrefix': '套餐：',
  'accounts.planQuota': '套餐额度',
  'accounts.refreshQuota': '刷新额度',
  'accounts.refreshing': '刷新中…',
  'accounts.notReadyQuotaHint': '未登录，完成登录后将自动读取额度',

  'models.hint': '点击模型切换是否在 DSH 模型选择器中显示',
  'models.search': '搜索模型…',
  'models.refresh': '刷新模型目录',
  'models.refreshing': '刷新目录中…',
  'models.empty': '尚未获取此账号的 ACP 模型目录。登录后请点击「刷新模型目录」。',
  'models.otherFamily': '其它',
  'models.notInCatalog': '不在当前目录',
  'models.allHiddenWarn': '全部隐藏后，Antigravity 将从模型选择器中消失。',
  'models.familyAriaSuffix': ' 模型',

  'advanced.hint': '以下配置支持热更新，保存后立即生效（无需重启 DSH）。',
  'advanced.acpBackend.label': 'ACP 运行方式',
  'advanced.acpBackend.auto': '自动',
  'advanced.acpBackend.standalone': '独立服务 (agy_acp_server)',
  'advanced.acpBackend.cli': '官方 CLI (agy acp)',
  'advanced.acpBackend.desc.auto': '优先使用本地缓存中的独立 ACP 服务（1.5.2），未安装时回退到本机官方 agy CLI，并自动匹配对应登录方式。',
  'advanced.acpBackend.desc.standalone': '仅启动本地缓存中的独立 agy_acp_server（注册表分发版）。',
  'advanced.acpBackend.desc.cli': '始终使用本机安装的官方统一 CLI（agy acp），即使本地存在独立版缓存。',
  'advanced.proxyUrl.label': '出网代理地址',
  'advanced.proxyUrl.placeholder': 'http://127.0.0.1:7890（留空继承宿主代理）',
  'advanced.proxyUrl.desc': '支持 HTTP/HTTPS/SOCKS5；始终自动绕过 localhost / 127.0.0.1 / ::1。',
  'advanced.agentMode.label': '会话模式（agentMode）',
  'advanced.agentMode.placeholder': '留空沿用默认，如 auto / plan / accept-edits',
  'advanced.agentMode.desc': '仅作用于新建或恢复的 ACP 会话。',
  'advanced.agyCliPath.label': '官方 agy CLI 路径',
  'advanced.agyCliPath.placeholder': '留空依次查 AGY_CLI_BIN、PATH 和默认安装目录',
  'advanced.resumeSessions.label': '跨进程恢复会话（resumeSessions）',
  'advanced.resumeSessions.desc': '重启或空闲回收后通过 session/resume 接回原 ACP 会话。',
  'advanced.autoSwitchAccountOnQuota.label': '额度耗尽时自动切换账号',
  'advanced.autoSwitchAccountOnQuota.desc': '遇到 429 / RESOURCE_EXHAUSTED 时，自动切换到剩余额度最多的其他账号并无缝重试当前步骤。',
  'advanced.idleRecycleMs.label': '空闲回收时长（毫秒）',
  'advanced.idleRecycleMs.desc': '默认 900000（15 分钟），范围 0–3600000；0 表示不自动回收。',
  'advanced.cancelGraceMs.label': '取消宽限等待（毫秒）',
  'advanced.cancelGraceMs.desc': '默认 30000，范围 0–60000；0 表示取消后立即回收。',
  'advanced.invalidRange': '请输入合法范围内的整数值。',

  'quota.window5h': '5 小时',
  'quota.windowWeekly': '每周',
  'quota.windowDefault': '额度',
  'quota.resetSoon': '即将重置',
  'quota.resetMin': '{m} 分钟后重置',
  'quota.resetHourMin': '{h} 小时 {m} 分后重置',
  'quota.resetHour': '{h} 小时后重置',
  'quota.resetDayHour': '{d} 天 {h} 小时后重置',
  'quota.creditsAria': 'AI Credits 余额',
  'quota.creditsLabel': 'AI Credits 余额',
  'quota.loading': '正在读取…',
  'quota.loadingQuota': '正在读取额度…',
  'quota.queryFailed': '查询失败',
  'quota.notProvided': '未提供',
  'quota.noData': '未提供额度数据',
  'quota.disabled': '已停用',
  'quota.disabledWindow': '此窗口不可用',
  'quota.unknown': '未知',
  'quota.readFailed': '读取失败',
  'quota.reading': '读取中',
  'quota.otherGroup': '其他额度',
  'quota.popoverTitle': 'Antigravity 额度详情',
  'quota.refresh': '刷新',
  'quota.close': '关闭',
  'quota.remainingSuffix': '剩余额度',
  'quota.noBuckets': '暂无窗口数据',
  'quota.fallbackHint': '共享额度组',
  'quota.accountLabel': '账号',
  'quota.accountShortNumber': '账号{number}',
}

export const CLIENT_LOCALE_EN: Record<string, string> = {
  'settings.label': 'Antigravity ACP',
  'settings.tablist': 'Antigravity settings tabs',
  'settings.tab.account': 'Accounts',
  'settings.tab.models': 'Models',
  'settings.tab.advanced': 'Connection & advanced',
  'settings.noDescribe': 'Host did not expose settings.describe; unable to edit plugin settings.',
  'settings.saving': 'Saving…',
  'settings.saved': 'Saved; active conversations are not affected.',
  'settings.saveModels': 'Save model list',
  'settings.saveAdvanced': 'Save advanced settings',
  'settings.discard': 'Discard changes',
  'settings.readonly': 'Settings are read-only or the plugin config entry was not found.',

  'accounts.newAliasPlaceholder': 'Account label (optional)',
  'accounts.addLogin': 'Add account',
  'accounts.addTerminalLogin': 'Add via terminal',
  'accounts.addCliCodeLogin': 'Add with CLI code',
  'accounts.importRt': 'Add with token',
  'accounts.empty': 'No accounts yet. Choose “Add account” or add one with a token.',
  'accounts.numbered': 'Account {number}',
  'accounts.reloginFor': 'Sign in again to {account}',
  'accounts.reloginDone': 'Signed in again to {account}',
  'accounts.reloginFailed': 'Could not sign in again to {account}',
  'accounts.nowActive': 'This account is active',
  'accounts.notActive': 'Select “Use account” to switch to it',
  'accounts.cancelled': 'Sign-in cancelled',
  'accounts.noActive': 'No active account. Add or select an account in settings.',
  'accounts.importRtTitle': 'Import account via Refresh Token',
  'accounts.importRtHint': 'Creates a new account card. Paste a refresh_token or JSON containing it. To sign in again, use the button on the existing card.',
  'accounts.importRtPlaceholder': 'Paste refresh_token or JSON…',
  'accounts.importRtSubmit': 'Import',
  'accounts.importRtCancel': 'Cancel',
  'accounts.installCli': 'Install agy CLI',
  'accounts.downloadCli': 'Download official CLI',
  'accounts.installingCli': 'Installing…',
  'accounts.installingCliNotice': 'Downloading and verifying official agy CLI…',
  'accounts.runtimeMissing': 'Neither the official agy CLI nor a standalone ACP server was found. Install the official CLI before signing in.',
  'accounts.runtimeMissingStandalone': 'Standalone ACP server (agy_acp_server) was not found. Install it or switch ACP runtime backend to “Auto” or “Official CLI”.',
  'accounts.runtimeMissingCli': 'Official agy CLI was not found. Install the official CLI or set its path in advanced settings.',
  'accounts.autoResolvedCli': 'Auto mode: official agy CLI detected — sign-in uses the official CLI flow.',
  'accounts.autoResolvedStandalone': 'Auto mode: standalone ACP server (agy_acp_server) detected — sign-in uses browser OAuth.',
  'accounts.retry': 'Retry',
  'accounts.loginJournal': 'CLI sign-in log',
  'accounts.authInProgress': 'Active sign-in flow',
  'accounts.waitingAuth': 'Waiting for Google authorization…',
  'accounts.cancelLogin': 'Cancel sign-in',
  'accounts.copyAuthUrl': 'Copy auth URL',
  'accounts.copied': 'Copied',
  'accounts.copyFailed': 'Copy failed; select manually',
  'accounts.openAuthPage': 'Open Google authorization page',
  'accounts.callbackPlaceholder': 'Headless host: paste full callback URL (http://localhost:51121/oauth-callback?...)',
  'accounts.submitCallback': 'Submit callback',
  'accounts.cliCodePlaceholder': 'Paste the Google authorization code or full callback URL (https://antigravity.google/oauth-callback?...)',
  'accounts.submitCliCode': 'Submit code',
  'accounts.activeTag': 'Active',
  'accounts.readyTag': 'Signed in',
  'accounts.notReadyTag': 'Not signed in',
  'accounts.useAccount': 'Use account',
  'accounts.relogin': 'Sign in again',
  'accounts.terminalLogin': 'Sign in via terminal',
  'accounts.cliCodeLogin': 'Sign in with CLI code',
  'accounts.delete': 'Delete',
  'accounts.confirmDelete': 'Confirm delete',
  'accounts.loginSuccess': 'Sign-in complete',
  'accounts.loginFailed': 'Sign-in failed',
  'accounts.statusUnavailable': 'Could not get the sign-in status from DSH. Retrying…',
  'accounts.planPrefix': 'Plan: ',
  'accounts.planQuota': 'Plan quota',
  'accounts.refreshQuota': 'Refresh quota',
  'accounts.refreshing': 'Refreshing…',
  'accounts.notReadyQuotaHint': 'Not signed in yet; quota will load after sign-in.',

  'models.hint': 'Click a model to toggle visibility in the DSH model selector',
  'models.search': 'Search models…',
  'models.refresh': 'Refresh catalog',
  'models.refreshing': 'Refreshing…',
  'models.empty': 'No ACP models are available for this account yet. Sign in, then click "Refresh catalog".',
  'models.otherFamily': 'Other',
  'models.notInCatalog': 'Not in current catalog',
  'models.allHiddenWarn': 'Hiding all models removes Antigravity from the model selector.',
  'models.familyAriaSuffix': ' models',

  'advanced.hint': 'These settings hot-reload immediately on save without restarting DSH.',
  'advanced.acpBackend.label': 'ACP runtime backend',
  'advanced.acpBackend.auto': 'Auto',
  'advanced.acpBackend.standalone': 'Standalone (agy_acp_server)',
  'advanced.acpBackend.cli': 'Official CLI (agy acp)',
  'advanced.acpBackend.desc.auto': 'Uses the cached standalone ACP server (1.5.2) when installed, otherwise falls back to the local official agy CLI and picks the matching sign-in flow automatically.',
  'advanced.acpBackend.desc.standalone': 'Uses only the cached standalone agy_acp_server (ACP Registry package).',
  'advanced.acpBackend.desc.cli': 'Always uses the installed official unified CLI (agy acp), even if the standalone cache is present.',
  'advanced.proxyUrl.label': 'Outbound proxy URL',
  'advanced.proxyUrl.placeholder': 'http://127.0.0.1:7890 (empty inherits host proxy)',
  'advanced.proxyUrl.desc': 'Supports HTTP/HTTPS/SOCKS5; localhost / 127.0.0.1 / ::1 are always bypassed.',
  'advanced.agentMode.label': 'Session mode (agentMode)',
  'advanced.agentMode.placeholder': 'Empty uses default, e.g. auto / plan / accept-edits',
  'advanced.agentMode.desc': 'Applies to newly created or resumed ACP sessions only.',
  'advanced.agyCliPath.label': 'Official agy CLI path',
  'advanced.agyCliPath.placeholder': 'Empty checks AGY_CLI_BIN, PATH, and default install directories',
  'advanced.resumeSessions.label': 'Resume sessions across restarts (resumeSessions)',
  'advanced.resumeSessions.desc': 'Reconnects prior ACP sessions via session/resume after restart or idle recycle.',
  'advanced.autoSwitchAccountOnQuota.label': 'Auto-switch account on quota exhaustion',
  'advanced.autoSwitchAccountOnQuota.desc': 'On HTTP 429 / RESOURCE_EXHAUSTED, automatically switch to another account with the highest remaining quota and retry the current step.',
  'advanced.idleRecycleMs.label': 'Idle recycle timeout (ms)',
  'advanced.idleRecycleMs.desc': 'Default 900000 (15 min), range 0–3600000; 0 disables auto-recycle.',
  'advanced.cancelGraceMs.label': 'Cancel grace period (ms)',
  'advanced.cancelGraceMs.desc': 'Default 30000, range 0–60000; 0 recycles immediately on cancel.',
  'advanced.invalidRange': 'Enter an integer within the allowed range.',

  'quota.window5h': '5h',
  'quota.windowWeekly': 'Weekly',
  'quota.windowDefault': 'Quota',
  'quota.resetSoon': 'Resets soon',
  'quota.resetMin': 'Resets in {m}m',
  'quota.resetHourMin': 'Resets in {h}h {m}m',
  'quota.resetHour': 'Resets in {h}h',
  'quota.resetDayHour': 'Resets in {d}d {h}h',
  'quota.creditsAria': 'AI Credits balance',
  'quota.creditsLabel': 'AI Credits',
  'quota.loading': 'Loading…',
  'quota.loadingQuota': 'Loading quota…',
  'quota.queryFailed': 'Query failed',
  'quota.notProvided': 'Unavailable',
  'quota.noData': 'No quota data provided',
  'quota.disabled': 'Disabled',
  'quota.disabledWindow': 'Window unavailable',
  'quota.unknown': 'Unknown',
  'quota.readFailed': 'Failed',
  'quota.reading': 'Loading',
  'quota.otherGroup': 'Other quota',
  'quota.popoverTitle': 'Antigravity quota',
  'quota.refresh': 'Refresh',
  'quota.close': 'Close',
  'quota.remainingSuffix': ' remaining',
  'quota.noBuckets': 'No quota windows',
  'quota.fallbackHint': 'Shared quota group',
  'quota.accountLabel': 'Account',
  'quota.accountShortNumber': 'Acc {number}',
}

export const CLIENT_LOCALE_RU: Record<string, string> = {
  'settings.label': 'Antigravity ACP',
  'settings.tablist': 'Вкладки настроек Antigravity',
  'settings.tab.account': 'Аккаунты',
  'settings.tab.models': 'Модели',
  'settings.tab.advanced': 'Подключение и доп. настройки',
  'settings.noDescribe': 'Хост не предоставил settings.describe — невозможно изменить настройки плагина.',
  'settings.saving': 'Сохранение…',
  'settings.saved': 'Сохранено; текущие диалоги не затрагиваются.',
  'settings.saveModels': 'Сохранить список моделей',
  'settings.saveAdvanced': 'Сохранить доп. настройки',
  'settings.discard': 'Отменить изменения',
  'settings.readonly': 'Настройки доступны только для чтения или запись конфигурации плагина не найдена — сохранение недоступно.',

  'accounts.newAliasPlaceholder': 'Метка аккаунта (необязательно)',
  'accounts.addLogin': 'Добавить аккаунт',
  'accounts.addTerminalLogin': 'Добавить через терминал',
  'accounts.addCliCodeLogin': 'Добавить по коду CLI',
  'accounts.importRt': 'Добавить по токену',
  'accounts.empty': 'Аккаунтов пока нет. Нажмите «Добавить аккаунт» или «Добавить по токену».',
  'accounts.numbered': 'Аккаунт {number}',
  'accounts.reloginFor': 'Повторный вход: {account}',
  'accounts.reloginDone': 'Повторный вход выполнен: {account}',
  'accounts.reloginFailed': 'Не удалось повторно войти в аккаунт «{account}»',
  'accounts.nowActive': 'Этот аккаунт активен',
  'accounts.notActive': 'Чтобы переключиться, нажмите «Использовать аккаунт»',
  'accounts.cancelled': 'Вход отменён',
  'accounts.noActive': 'Нет активного аккаунта. Добавьте или выберите аккаунт в настройках.',
  'accounts.importRtTitle': 'Импорт аккаунта по токену обновления',
  'accounts.importRtHint': 'Будет добавлена новая карточка. Вставьте refresh_token или JSON с этим полем. Для повторного входа используйте кнопку в существующей карточке.',
  'accounts.importRtPlaceholder': 'Вставьте refresh_token или JSON целиком…',
  'accounts.importRtSubmit': 'Импортировать',
  'accounts.importRtCancel': 'Отмена',
  'accounts.installCli': 'Установить официальный CLI',
  'accounts.downloadCli': 'Скачать официальный CLI',
  'accounts.installingCli': 'Установка…',
  'accounts.installingCliNotice': 'Загрузка и проверка официального agy CLI…',
  'accounts.runtimeMissing': 'Не найден ни официальный agy CLI, ни отдельный ACP-сервер. Установите официальный CLI, чтобы выполнить вход.',
  'accounts.runtimeMissingStandalone': 'Отдельный ACP-сервер (agy_acp_server) не найден. Установите его или переключите вариант запуска ACP на «Авто» или «Официальный CLI».',
  'accounts.runtimeMissingCli': 'Официальный agy CLI не найден. Установите официальный CLI или укажите путь к нему в доп. настройках.',
  'accounts.autoResolvedCli': 'Автоматический режим: обнаружен официальный agy CLI — вход выполняется через CLI.',
  'accounts.autoResolvedStandalone': 'Автоматический режим: обнаружен отдельный ACP-сервер (agy_acp_server) — вход выполняется через браузер.',
  'accounts.retry': 'Повторить',
  'accounts.loginJournal': 'Журнал входа CLI',
  'accounts.authInProgress': 'Идёт авторизация',
  'accounts.waitingAuth': 'Ожидание авторизации Google…',
  'accounts.cancelLogin': 'Отменить вход',
  'accounts.copyAuthUrl': 'Скопировать ссылку авторизации',
  'accounts.copied': 'Скопировано',
  'accounts.copyFailed': 'Не удалось скопировать — выделите вручную',
  'accounts.openAuthPage': 'Открыть страницу авторизации Google',
  'accounts.callbackPlaceholder': 'Если на компьютере с DSH нет браузера, вставьте адрес, на который Google перенаправил вас после входа (http://localhost:51121/oauth-callback?...)',
  'accounts.submitCallback': 'Отправить обратный вызов',
  'accounts.cliCodePlaceholder': 'Вставьте код авторизации Google или полный URL обратного вызова (https://antigravity.google/oauth-callback?...)',
  'accounts.submitCliCode': 'Подтвердить код',
  'accounts.activeTag': 'Активен',
  'accounts.readyTag': 'Вход выполнен',
  'accounts.notReadyTag': 'Вход не выполнен',
  'accounts.useAccount': 'Использовать аккаунт',
  'accounts.relogin': 'Войти заново',
  'accounts.terminalLogin': 'Войти через терминал',
  'accounts.cliCodeLogin': 'Войти по коду CLI',
  'accounts.delete': 'Удалить',
  'accounts.confirmDelete': 'Подтвердить удаление',
  'accounts.loginSuccess': 'Вход выполнен',
  'accounts.loginFailed': 'Не удалось войти',
  'accounts.statusUnavailable': 'Не удалось получить результат входа от DSH. Проверяем ещё раз…',
  'accounts.planPrefix': 'Тариф: ',
  'accounts.planQuota': 'Квота тарифа',
  'accounts.refreshQuota': 'Обновить квоту',
  'accounts.refreshing': 'Обновление…',
  'accounts.notReadyQuotaHint': 'Вход ещё не выполнен; квота загрузится после входа.',

  'models.hint': 'Нажмите на модель, чтобы показать или скрыть её в селекторе моделей DSH',
  'models.search': 'Поиск моделей…',
  'models.refresh': 'Обновить каталог',
  'models.refreshing': 'Обновление каталога…',
  'models.empty': 'В каталоге ACP для этого аккаунта пока нет моделей. После входа нажмите «Обновить каталог».',
  'models.otherFamily': 'Прочее',
  'models.notInCatalog': 'Нет в текущем каталоге',
  'models.allHiddenWarn': 'Если скрыть все модели, Antigravity исчезнет из селектора моделей.',
  'models.familyAriaSuffix': ' модели',

  'advanced.hint': 'Эти настройки применяются сразу после сохранения, без перезапуска DSH.',
  'advanced.acpBackend.label': 'Вариант запуска ACP',
  'advanced.acpBackend.auto': 'Авто',
  'advanced.acpBackend.standalone': 'Отдельный сервер (agy_acp_server)',
  'advanced.acpBackend.cli': 'Официальный CLI (agy acp)',
  'advanced.acpBackend.desc.auto': 'Использует отдельный ACP-сервер из кэша (1.5.2), а если он отсутствует — установленный официальный agy CLI, автоматически подбирая подходящий способ входа.',
  'advanced.acpBackend.desc.standalone': 'Запускает только отдельный agy_acp_server из локального кэша (пакет ACP Registry).',
  'advanced.acpBackend.desc.cli': 'Всегда запускает установленный единый официальный CLI (agy acp), даже если в кэше есть отдельный сервер.',
  'advanced.proxyUrl.label': 'Адрес исходящего прокси',
  'advanced.proxyUrl.placeholder': 'http://127.0.0.1:7890 (пусто — наследовать прокси хоста)',
  'advanced.proxyUrl.desc': 'Поддерживаются HTTP/HTTPS/SOCKS5; localhost / 127.0.0.1 / ::1 всегда обходятся.',
  'advanced.agentMode.label': 'Режим сессии (agentMode)',
  'advanced.agentMode.placeholder': 'Пусто — использовать значение по умолчанию, например auto / plan / accept-edits',
  'advanced.agentMode.desc': 'Применяется только к новым или восстановленным сессиям ACP.',
  'advanced.agyCliPath.label': 'Путь к официальному agy CLI',
  'advanced.agyCliPath.placeholder': 'Пусто — искать в AGY_CLI_BIN, PATH и каталогах установки по умолчанию',
  'advanced.resumeSessions.label': 'Восстанавливать сессии между запусками (resumeSessions)',
  'advanced.resumeSessions.desc': 'Подключает прежние сессии ACP через session/resume после перезапуска или освобождения по простою.',
  'advanced.autoSwitchAccountOnQuota.label': 'Автопереключение аккаунта при исчерпании квоты',
  'advanced.autoSwitchAccountOnQuota.desc': 'При ошибке 429 / RESOURCE_EXHAUSTED автоматически переключаться на другой аккаунт с максимальным остатком квоты и повторять текущий шаг.',
  'advanced.idleRecycleMs.label': 'Таймаут освобождения по простою (мс)',
  'advanced.idleRecycleMs.desc': 'По умолчанию 900000 (15 минут), диапазон 0–3600000; 0 отключает автоматическое освобождение.',
  'advanced.cancelGraceMs.label': 'Период ожидания после отмены (мс)',
  'advanced.cancelGraceMs.desc': 'По умолчанию 30000, диапазон 0–60000; 0 — освобождать сразу после отмены.',
  'advanced.invalidRange': 'Введите целое число в допустимом диапазоне.',

  'quota.window5h': '5 ч',
  'quota.windowWeekly': 'Еженедельно',
  'quota.windowDefault': 'Квота',
  'quota.resetSoon': 'Скоро сбросится',
  'quota.resetMin': 'Сброс через {m} мин',
  'quota.resetHourMin': 'Сброс через {h} ч {m} мин',
  'quota.resetHour': 'Сброс через {h} ч',
  'quota.resetDayHour': 'Сброс через {d} дн. {h} ч',
  'quota.creditsAria': 'Баланс AI Credits',
  'quota.creditsLabel': 'AI Credits',
  'quota.loading': 'Загрузка…',
  'quota.loadingQuota': 'Загрузка квоты…',
  'quota.queryFailed': 'Ошибка запроса',
  'quota.notProvided': 'Недоступно',
  'quota.noData': 'Данные о квоте не предоставлены',
  'quota.disabled': 'Отключено',
  'quota.disabledWindow': 'Окно недоступно',
  'quota.unknown': 'Неизвестно',
  'quota.readFailed': 'Сбой',
  'quota.reading': 'Загрузка',
  'quota.otherGroup': 'Прочая квота',
  'quota.popoverTitle': 'Квота Antigravity',
  'quota.refresh': 'Обновить',
  'quota.close': 'Закрыть',
  'quota.remainingSuffix': ' осталось',
  'quota.noBuckets': 'Нет окон квоты',
  'quota.fallbackHint': 'Общая группа квоты',
  'quota.accountLabel': 'Аккаунт',
  'quota.accountShortNumber': 'Акк. {number}',
}

export type TranslateFn = (key: string, params?: Record<string, string | number>) => string

function formatTemplate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_match, name: string) =>
    params[name] === undefined ? `{${name}}` : String(params[name]),
  )
}

export function createStaticTranslator(lang: 'zh' | 'en' | 'ru' = 'ru'): TranslateFn {
  const dict = lang === 'en' ? CLIENT_LOCALE_EN : lang === 'ru' ? CLIENT_LOCALE_RU : CLIENT_LOCALE_ZH
  const fallback = lang === 'ru' ? CLIENT_LOCALE_EN : CLIENT_LOCALE_ZH
  return (key, params) => formatTemplate(dict[key] ?? fallback[key] ?? key, params)
}

export function registerClientLocales(locale: ClientLocaleServiceLike | undefined): () => void {
  if (!locale || typeof locale.register !== 'function') return () => undefined
  const disposers: Array<() => void> = []
  try {
    disposers.push(locale.register(CLIENT_LOCALE_NS, 'zh', CLIENT_LOCALE_ZH))
  } catch { /* пропуск повторной или неподдерживаемой регистрации */ }
  try {
    disposers.push(locale.register(CLIENT_LOCALE_NS, 'en', CLIENT_LOCALE_EN))
  } catch { /* пропуск повторной или неподдерживаемой регистрации */ }
  try {
    disposers.push(locale.register(CLIENT_LOCALE_NS, 'ru', CLIENT_LOCALE_RU))
  } catch { /* пропуск повторной или неподдерживаемой регистрации */ }
  return () => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* ignore */ }
    }
  }
}

function resolveLangFromService(locale: ClientLocaleServiceLike | undefined): 'zh' | 'en' | 'ru' {
  const active = locale?.getSnapshot?.()?.active ?? locale?.getLocale?.()?.active
  if (!active) return 'ru'
  const tag = active.toLowerCase()
  if (tag.startsWith('zh')) return 'zh'
  if (tag.startsWith('en')) return 'en'
  return 'ru'
}

export function useClientTranslator(locale?: ClientLocaleServiceLike): TranslateFn {
  const subscribe = React.useCallback(
    (onStoreChange: () => void) => (typeof locale?.subscribe === 'function' ? locale.subscribe(onStoreChange) : () => undefined),
    [locale],
  )
  const getSnapshot = React.useCallback(() => {
    const snap = locale?.getSnapshot?.() ?? locale?.getLocale?.()
    return `${snap?.active ?? 'ru'}:${snap?.revision ?? 0}`
  }, [locale])

  React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  return React.useMemo(() => {
    const lang = resolveLangFromService(locale)
    const fallback = createStaticTranslator(lang)
    const bound = typeof locale?.bind === 'function' ? locale.bind(CLIENT_LOCALE_NS) : undefined
    return (key, params) => {
      if (bound) {
        try {
          const translated = bound(key, params)
          if (translated && translated !== key) return formatTemplate(translated, params)
        } catch {
          // 回退内置词典
        }
      }
      return fallback(key, params)
    }
  }, [locale, getSnapshot()])
}
