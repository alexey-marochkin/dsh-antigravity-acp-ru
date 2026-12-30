# История изменений Antigravity ACP

## 3.0.3 · DevOS

- Для обновления с 1.2.13 необходим DSH `^0.4.0-rc.1`. Сохранена поддержка изолированных аккаунтов 1.x.
- Добавлены перенос длинной истории через хуки `agy`, выбор источника каталога и квот, браузерный вход Google и компактные индикаторы квот.
- Известное ограничение: в длинном чате наблюдалось ожидание на этапе автоматического сжатия DSH. Причина не установлена.

## 3.0.3-devos.8 · предварительная версия

- Исправлено отображение плашки квот под окном ввода (`AgYQuotaPill`): устранено схлопывание ширины мини-линеек `.dp2-quota-pill-bars` в нулевую колонку CSS Grid, возвращена компактная высота капсулы (`26px`) и цветовая окантовка с подложкой при предупреждении и исчерпании лимита (`data-tone="warn"` / `data-tone="error"`).
- Упрощена подпись на самой кнопке плашки квот: имя активного аккаунта и название семейства моделей (`Gemini Models` / `Claude/GPT`) убраны с компактной капсулы и отображаются при нажатии на плашку во всплывающем окне и подсказке.

## 3.0.3-devos.7 · предварительная версия

- Восстановлен контур квот Gemini из `1.2.13`: для запросов `loadCodeAssist` и `retrieveUserQuotaSummary` возвращены идентификационные заголовки `@cortexkit/antigravity-auth-core@3.0.14`, добавлен кэш продлённого `access_token` в памяти и автоматическое обновление плашки квот сразу после завершения каждого хода модели, при возврате фокуса окна и открытии меню квот.
- Возвращена браузерная авторизация Google OAuth 2.0 с PKCE и локальным приёмником `http://localhost:51121/oauth-callback` (и ручной вставкой ссылки для удалённого сервера). Браузерный вход атомарно сохраняет документ квот `.gemini/antigravity-acp/acp_token.json` и снимает блокировку `.dsh-auth-state.json` в корне карточки, сохраняя раскладку `.native-cli` и историю диалогов у карточек, перенесённых из `1.x`.
- Исправлена постоянная блокировка больших сессий с ошибкой `AGY_SESSION_UNRECOVERABLE`: учтены сообщения из очереди и Steering внутри хода в `HumanTurns`, фоновые системные вставки перед ответом ассистента в `outputMatches`, ошибка `-32603` при чтении повреждённой сессии в `session/resume` и автоматический перевод устаревших не-`inFlight` привязок в `reset-fresh` с переносом истории DSH.

## 3.0.3-devos.6 · предварительная версия

- Для [квот ACP](<configuration.md>) восстановлен приоритет сохранённого браузерного входа `1.2.13` над отдельным входом чата. Плагин проверяет владельца и продлевает браузерный доступ через сохранённый OAuth-клиент. Команды CLI и отправка сообщений не изменились.
- При отзыве доступа плагин убирает старые проценты из кэша и плашки. [Проверки](<claims.md>) выполнены на тестовых аккаунтах без сети.

## 3.0.3-devos.5 · предварительная версия

- Исправлен `AGY_HISTORY_UNCONFIRMED` при наличии невидимого символа `U+FEFF` в старых сообщениях, в том числе в цитатах сводки. Адаптер экранирует символ в JSONL до разбиения на части. [Побайтовая сверка и защита от повтора](<claims.md>) сохранены.

## 3.0.3-devos.4 · предварительная версия

- Исправлен отказ `AGY_PROMPT_TOO_LARGE` при сочетании длинной сводки с цитатами и доступного изображения. Адаптер передаёт изображение штатным блоком ACP и сохраняет его место в истории. Повторно прикреплять доступный файл не нужно.
- Перед выдачей вопроса проверяются записи изображений в полном журнале CLI. Если вложение потеряно, ход не повторяется. [Проверены текстовый и смешанный сценарии](<claims.md>) с официальным `agy 1.5.32` и локальным шлюзом.

## 3.0.3-devos.3 · предварительная версия

- Добавлено [восстановление длинного чата](<legacy-upgrade.ru.md#восстановить-длинный-чат>) через `SessionStart` и `PreInvocation` в управляемом `agy 1.5.32`. Это изменение DevOS, а не возможность исходного адаптера 3.0.3.
- При точной ошибке чтения `session/resume` адаптер проверяет `session/load` до выдачи запроса. Для нового задания требуется подтверждение ввода от DSH. При неподтверждённой доставке адаптер не повторяет ход и не переключает аккаунт.
- Добавлен [проверочный сценарий](<claims.md>) с официальным CLI и локальным шлюзом: шесть старых сообщений по 100 000 байт, новый вопрос, затем обычное продолжение. Без подключения облачного аккаунта.

## 3.0.3-devos.2 · предварительная версия

Изменения в исходниках DevOS, без выпуска и установки.

- На вкладке **Подключение и доп. настройки** появилась настройка [Модели и квоты](<configuration.md>) (`modelQuotaMode`). Переключение сохраняет аккаунт и чаты. Для чата по-прежнему нужен `agy acp`.
- В режиме `acp` (по умолчанию) команда **Обновить каталог** вызывает `session/new` без `session/prompt`. Плагин также читает подтверждённый каталог DevOS `1.2.13` (`format=4`) того же CLI-аккаунта.
- В режиме `acp` плагин запрашивает квоты по HTTP у Code Assist из изолированного профиля, без фонового `agy usage` и обращения к системному хранилищу учётных данных.
- Режим `cli` сохраняет поведение upstream: `agy models` и `agy usage --json`. [Региональный отказ при запросе квоты](<claims.md>) не означает ошибку подключения к чату. Выбор режима не отменяет ограничений сервиса.

## 3.0.3-devos.1 · предварительная сборка

Русская редакция DevOS для DSH 0.4.0-rc.1. Это запись об изменениях в исходниках, не о публикации или установке.

- Основа — [upstream 3.0.3](https://github.com/AlaIchhe/dsh-antigravity-acp/tree/f940926a723ac3cd08a2d7415765f089f37890e5). Сохранены имя пакета DevOS, провайдер и ключи настроек квоты.
- Изолированные профили CLI, проверка владельца при повторном входе, ручной импорт шлюза, три локали и два расположения индикатора. Смена аккаунта по квоте возможна только до начала ответа и вызова инструментов.
- Сохранены раздельные привязки чатов. Новые запросы получают маршрут v5. Неизвестный результат не повторяется автоматически. Старый маршрут v4 допускает временное ответвление только при проверенном запросе сжатия.
- Эффективное окно Carbon — до 786 432 токенов. При сжатии адаптер не выдаёт укороченную историю за полный исходный диапазон. Ядро DSH, его выбор модели и правила сжатия не менялись.

[Обзор](../README.md) · [Переход с 1.x](legacy-upgrade.ru.md) · [Проверки и ограничения](claims.md). Ниже — оригинальная история основной ветки upstream, а не список выпусков DevOS.

[返回主页](../README.md) · [使用参考](reference.md) · [配置](configuration.md) · [开发与验证](development.md)

记录源码与发布内容，不将本地构建、npm 发布和本机升级混为同一状态。日期采用 Asia/Hong_Kong。更早历史见 [Git 提交记录](https://github.com/KouzakiUmi/dsh-antigravity-acp/commits/main/)。

## 3.0.3 · 2026-12-29

- 修复 PTC 动态发现工具并触发 `system/message` replacement 后，第 2 步携带新旧两版 `tools:sdk` / `ops:catalog` 撑爆 140 KB 安全预算触发 `AGY_PROMPT_TOO_LARGE` 的问题（#56）。依据 DSH `SystemPromptMessageSource`（`sections` / `reset` / `retired`）契约精确折叠已失效的旧系统段，完整保留最新版目录、工具结果语义、工具签名与权限策略。
- 将旧系统段折叠与系统工具描述压缩同时覆盖 `buildFullPrompt` 与 `buildDeltaPrompt` 路径（未超预算时零开销原样返回），不提高 `140,000 B` 上限也不静默截尾。
- 补充不含正文的脱敏诊断日志：超限拒发时记录路径（`full` / `delta` / `compaction-delta`）、各角色字节分布与裁剪前后统计；活跃回合未命中热工具续轮时记录简短原因。

## 3.0.2 · 2026-12-29

- 修复 DSH `0.4.0-rc.1` 压缩检查点内嵌超大 `<recent-messages>` 撑爆 `agy` 单次输入上限并截断末尾用户请求的问题（#55）。冷重放超预算时优先省略检查点引用段并完整保留 `<compacted-summary>` 摘要，不再无故剥光系统工具描述。
- 压缩 DSH `on-demand` MCP 工具目录的冗长描述，兼容含 `/`、`@` 等字符的合法工具名，完整保留加载指令与工具名。
- 所有 `session/prompt` 路径统一在发送前执行 140 KB UTF-8 预算校验，不可约简的超限请求主动以 `AGY_PROMPT_TOO_LARGE` 拒绝，绝不放行给 `agy` 静默截尾；复用会话上的本地拒发保留原 ACP 会话不误杀。
- 升级开发依赖 `@agentclientprotocol/sdk` 至 `2.16.1`，使用 ACP v1 `unstable` 分叉声明并保持 `agy` 原生末帧六桶用量校验（#54）。

## 3.0.1 · 2026-12-28

- 修复网关配置读取时的文件竞态（CodeQL #6、#7）。隔离账号和宿主配置均在同一文件描述符上校验并限长读取，丢弃读取期间发生变化的快照。宿主仍支持符号链接，隔离账号继续拒绝配置文件链接。
- 设置写入直接使用宿主返回的修订号。仅在收到 `settings/conflict` 并重新读取到同一配置项的新修订号后重试一次，不再根据英文错误消息猜测。
- 改用 DSH `0.4.0-rc.1` 官方 Typert、Gateway、设置和客户端服务类型，移除重复声明及裸 RPC 返回值兼容。新增包仅用于开发，宿主版本要求不变。

## 3.0.0 · 2026-12-27

**破坏性升级**：先升级 DSH 至 `^0.4.0-rc.1`，再升级插件。停留在 DSH 0.3.x 或 0.4.0 alpha 的用户请固定使用插件 2.7.1。无需清空账号和配置，`agy` 最低版本不变。

- 统一使用 Cordis 4.3 和 DSH RC 契约，移除旧版点号 Remote 键和 PTC 接口解析，保留设置页及插件配置页两个入口。
- 使用 `dsh-provider-ui@2.0.0` 账号卡片及响应式额度分组。React 继续由宿主提供。
- 用量记账改用 ACP 原生 `turnUsage` 回合差分，不再估算或采集 OTel。

- 取消 2.4.5 引入的额度交叉改判。收到通告不再额外启动 `agy usage` 或等待 12 秒；不根据余额触发自动重试，仍可在额度面板查看余额。
- 思考档位只使用同一模型的最高优先级来源；不再猜测默认档位。未知模型收到 `usage_update.size` 后按原值报告，已验证模型仍使用宿主提前压缩上限。
- 压缩分叉将原生消息 ID 与历史前缀和回复绑定，旧记录缺少可靠助手锚点时冷重放。工具提示复用 MCP 实际暴露计划，避免路由重名与小工具集超预算。
- 登录成功但认证方式不明时不再推断 OAuth；缺失额度列表与合法空列表分开处理。自动审核只在明确 `approved` 时告警，不从账单关键字推断 HTTP 403。

## 2.7.1 · 2026-12-26（适配 `dsh-provider-ui@1.5.0` 与 DSH `v0.4.0-alpha.2`）

- **适配 DSH `v0.4.0-alpha.2`**（[package.json](../package.json)、[src/session/prompt-blocks.ts](../src/session/prompt-blocks.ts)、[tests/manifest-compat.test.ts](../tests/manifest-compat.test.ts)、[tests/transcript-and-permission.test.ts](../tests/transcript-and-permission.test.ts)）：
  - 开发期类型与测试基线升级至 `@deepseek-ai/dsh-{attachment,llm,session,subprocess,typert-protocol}@0.4.0-alpha.2` 与 `@deepseek-ai/cordis@4.2.2-alpha.4`；逐项核对 `v0.4.0-alpha.2` 升级指南确认零受影响破坏面，继续同时兼容 DSH `0.3.x` 与 `0.4.x`。
  - 支持 `0.4.0-alpha.2` 新增的 `ImageAttachmentRef.coordinateSpace`：当图片附件逻辑坐标空间与编码像素尺寸不一致时，按 `@deepseek-ai/dsh-llm` 规范在请求与工具回包中注入 `<image_resize_notice>` 缩放换算提示；未声明或尺寸一致时保持原样。
- **适配 `dsh-provider-ui@1.5.0`**（[src/client/hooks.ts](../src/client/hooks.ts)、[src/client/model-menu.tsx](../src/client/model-menu.tsx)、[src/client/index.tsx](../src/client/index.tsx)、[tests/client-ui.test.ts](../tests/client-ui.test.ts)）：
  - 将客户端 UI 套件升级至 `dsh-provider-ui@^1.5.0`（锁定 `1.5.0`），重打 `dist/client.js`，纳入槽位桥接 `UiContext` 稳定化、React 19 渲染纯度与乐观队列回收修复。
  - 为 `useOptimisticSettings` 接入本地化 `rejectedMessage`；为 `AgYModelMenuPane` 补齐内层响应式 `UiProvider` 以动态跟随 DSH `locale` 服务切换语言。
- **验证**：本地 `npm run check`（30 个测试文件，402 项通过、4 项跳过，零 `act()` 警告）、本机 DSH `0.4.0-alpha.2` `evaluatePluginCompatibility` 实机放行校验与 `node scripts/extract-release-notes.mjs v2.7.1` 全部通过。

## 2.7.0 · 2026-12-26（支持 cc-switch 网关账号与同步，修复无账号时模型列表静默为空的问题）

- **导入网关账号**（[Issue #50](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/50)）：在 **设置 → Antigravity ACP → 账号 → 导入本机网关配置**，可将 cc-switch 写入 DSH 宿主机 `~/.gemini/config/config.json` 的 `gateway` 和 `models` 配置导入独立账号，无需 Google 登录或 Refresh Token。也可手动填写或粘贴 JSON。导入时核对官方 `agy` 识别的网关地址，不测试连通性或 API Key 有效性。额度由网关管理。
- **同步与隔离**：从本机导入默认开启自动同步，可关闭或手动同步；手填或粘贴 JSON 默认关闭自动同步。新回合在复用会话前检查配置变更，不打断工具续轮。更新网关保留对话，防止过期同步覆盖新设置、宿主环境变量改写请求地址，以及不同账号或网关共用模型缓存。
- **空账号提示**：未配置账号时明确提示 `AGY_NO_ACCOUNT`，模型页提供账号设置入口。中英文 README 已更正，不再将终端登录态描述为插件可直接复用的账号。
- **验证**：本地 `npm run check`（30 个测试文件，401 项通过、4 项跳过）。在 Linux 使用真实 `agy 1.6.4` 验证网关导入、切换和模型刷新；双回环测试中，仅隔离账号指定的网关收到测试请求。

## 2.6.1 · 2026-12-25（清零 CodeQL `js/file-system-race` 安全告警）

- **安全修复**：修复 [tests/acp-runtime.test.ts](../tests/acp-runtime.test.ts) 中 `managedAccount` 辅助函数先 `existsSync` 再 `writeFileSync` 触发的 CodeQL `js/file-system-race`（告警 #5），改为内核级原子独占创建（`writeFileSync(..., { flag: 'wx' })` 并忽略 `EEXIST`）。
- **验证**：`npm run check`（28 套件，380 passed / 4 skipped）与远端 CodeQL 扫描全部通过，仓库 Code Scanning 未关闭告警数为 0。

## 2.6.0 · 2026-12-25（纯托管账号模型、适配 `dsh-provider-ui@1.4.0`、双语国际化与全平台 CI/安全加固）

- **破坏性变更：彻底移除「主账号（系统登录）」，统一为纯插件托管账号模型**（[src/accounts/manager.ts](../src/accounts/manager.ts)、[src/shared/rpc-contract.ts](../src/shared/rpc-contract.ts)、[src/runtime/acp-runtime.ts](../src/runtime/acp-runtime.ts)、[src/remote/quota-store.ts](../src/remote/quota-store.ts)、[src/remote/service.ts](../src/remote/service.ts)）：
  - **不再复用宿主机 `~/.gemini` 与系统钥匙串中的终端 `agy` 登录态**（不做旧版兼容）。此前仅靠终端 `agy acp --login` 登录、未在插件内添加账号的用户，升级后需前往 **设置 → Antigravity ACP → 账号** 重新登录或导入 Refresh Token。
  - 移除 `SYSTEM_ACCOUNT_ID`、`AccountView.system` 及系统账号探测子进程（`listAccounts()` 改为零子进程即时返回）；`AccountsResult.activeAccountId` 支持 `string | null`，新增 `account-missing` 额度错误码与全链路 0 账号显式兜底（发起对话、读取额度、拉取模型、统计/维护存储均不启动多余 `agy` 进程）。
  - **默认账号标题以邮箱为准**：未填写备注名时默认以登录/探测到的账号邮箱作为标题（仅在自定义备注与邮箱不同时并列显示副标题，重登换绑邮箱时自动同步默认标题）；删除当前活跃账号时自动切换至剩余可用账号，删空后干净回落至 0 账号空态。
- **前端体验全面升级：适配 `dsh-provider-ui@1.4.0` 与 DSH 0.4 服务**（[src/client/index.tsx](../src/client/index.tsx)、[src/client/model-menu.tsx](../src/client/model-menu.tsx)、[src/client/settings/AccountsTab.tsx](../src/client/settings/AccountsTab.tsx)、[src/client/settings/ModelsTab.tsx](../src/client/settings/ModelsTab.tsx)、[src/client/settings/AdvancedTab.tsx](../src/client/settings/AdvancedTab.tsx)、[src/client/quota-view.tsx](../src/client/quota-view.tsx)）：
  - 引入 `useOptimisticSettings` 乐观即时设置保存、行内失败回滚重试、`ModelList` 骨架屏与仅看已启用筛选、移动端自适应紧凑额度药丸，以及 DSH 0.4 `pluginNavigation`（快捷跳转设置）与 `pluginChanges`（热重载期间暂停轮询）。
  - 升级至 `dsh-provider-ui@^1.4.0`：模型选择器菜单全面改用 `MenuGroup`/`MenuItem`/`MenuRadioItem`/`MenuDivider` 原语（零手写内联样式与 SVG）；全客户端清除 `.dp2-*` 内部类名硬编码，改用公开 `Text`、`EmptyState`、`Notice.action` 与 `Button.loading`。
  - 利用 v1.4.0 `.dp2-row` 原生弹性布局使新增账号备注名、导入 RT、提交回调均自动单行排布；补齐 CJK 安全的 `Enter` 快捷键提交；账号卡片合并「刷新额度」与套餐标签至顶栏更紧凑；修复「连接与高级」页「CLI 会话磁盘存储」标题重复及 0 账号存储态红色报错问题。
- **双语国际化与工程化治理**（[locale/zh.json](../locale/zh.json)、[locale/en.json](../locale/en.json)、[src/client/i18n.ts](../src/client/i18n.ts)、[README.md](../README.md)、[README.zh-CN.md](../README.zh-CN.md)、[.github/workflows/ci.yml](../.github/workflows/ci.yml)）：
  - 新增结构化 RPC `messageKey` / `messageParams` 契约与完整中英双语渲染（含 `en`/`zh` 词典键对齐单测）。
  - 建立四端跨平台 CI 矩阵（Ubuntu Node 24/26、macOS Node 24、Windows Node 24）、CodeQL、Dependabot 与标签自动发布（npm `--provenance` + GitHub Release），并修复 Windows 路径/权限/CRLF 与 macOS OTel/清理测试竞态。
- **安全与依赖升级**：
  - 彻底清零全部 4 条 CodeQL Code Scanning 告警（[isolated-cli-settings.ts](../src/runtime/isolated-cli-settings.ts) 改为单 `FileHandle` 有界读取消除 TOCTOU、[account-refusal.ts](../src/runtime/account-refusal.ts) 单遍正则反转义等）。
  - 升级运行时与工具链依赖（`undici@8.14.1`、`@deepseek-ai/schemastery@3.20.1`、`typescript@7.1.2`、`@types/node@26.6.12`、`@modelcontextprotocol/sdk@1.32.3`、`rolldown`、GitHub Actions `checkout@v7` / `setup-node@v7` / `codeql-action@v4`）。
- **验证**：`npm run check`（`agy 1.6.4` 基线、`biome check`、`tsc 7.1.2` 双 tsconfig、`dist/client.js` 打包、28 套件 380 passed / 4 skipped）与 `CI=true npm run check` 全部通过；`node scripts/extract-release-notes.mjs v2.6.0` 提取正常。

## 2.5.2 · 2026-12-24（识别 `dsh-live-compact` 检查点、完善长工具续轮冷重放预算裁剪与同步 `agy 1.6.4` 基线）

- **修复：识别 `dsh-live-compact` 检查点并防止复用误判 `AGY_SESSION_UNRECOVERABLE`（PR #41）**（[src/session/transcript.ts](../src/session/transcript.ts)、[src/session/session-reuse.ts](../src/session/session-reuse.ts)）：
  - 统一抽象 `isCompactionCheckpointMessage()` 识别 `compact-checkpoint`、`spine-checkpoint` 与 `spine-fold`，并在 `hasCompactionCheckpoint()` 与 `isRetirableInjectedMessage()` 中复用；`dsh-live-compact` 剪枝导致消息数缩减时平滑走 `reset-fresh`，同时保护压缩分叉不误分叉过期源会话。
- **改进：完善长多步工具续轮的冷重放字节预算裁剪并强化 DSH 契约边界（PR #41 及契约修整）**（[src/session/transcript.ts](../src/session/transcript.ts)、[src/session/round-orchestrator.ts](../src/session/round-orchestrator.ts)）：
  - 预算超限时优先对历史段重复的当前用户请求正文去重（保留图片等非文本块，正文仍由末尾 `<dsh-current-request>` 完整携带），再按需执行 PTC SDK 注释压缩与分层裁剪。
  - 新增单块级长度门控的助手内部细节分层裁剪（先旧 `reasoning` → 再旧长 `tool-call.arguments` → 瞬态宿主通知 → `lastAssistant` `reasoning` → 极端兜底 `lastAssistant` 长 `tool-call.arguments`），绝不误抹短工具参数或反向膨胀；遵循 DSH `ContextForm` 契约保护 `instructions` / `recall` / `catalog` / `relay` 及含 `tool-addition` / `tool-removal` 的 `developer` 消息，并在第 2 步丢弃循环中显式保留压缩检查点。
  - 扩展 `FullPromptBudgetReport` 与 `onBudget` 日志统计（`elidedAssistantMessages`、`droppedNotices`、`dedupedCurrentRequestSavedBytes`）。
- **契约基线同步**：同步 `agy 1.6.4` 真实契约快照与文档基线版本号（[tests/contracts/fixtures/agy-contract-snapshot.json](../tests/contracts/fixtures/agy-contract-snapshot.json)、[README.md](../README.md)、[docs/reference.md](reference.md)）。
- **验证**：`npm run check`（`agy 1.6.4` 基线通过，27 套件，373 passed / 4 skipped）与 `CI=true npm run check`（26 套件通过 / 1 跳过，371 passed / 6 skipped）全部通过；已补充 `spine-checkpoint`/`spine-fold` 复用与分叉、`ContextForm`/工具增量保护、单块门控与分层裁剪回归测试（[tests/session-continuity.test.ts](../tests/session-continuity.test.ts)、[tests/transcript-and-permission.test.ts](../tests/transcript-and-permission.test.ts)）。

## 2.5.1 · 2026-12-24（修复跨 provider 工具调用切回锁死与超限 PTC SDK system 截断）

- **修复：已有会话映射下从其它 provider 执行工具调用后切回 Antigravity ACP 永久触发 `AGY_SESSION_UNRECOVERABLE`（#39 / PR #40）**（[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/session-reuse.ts](../src/session/session-reuse.ts)）：
  - 在 `evaluateRecordContinuity()` 对齐前缀后优先识别增量段中最新助手回复来自其它 provider（`lastAssistantFromOtherProvider(fresh, options.provider)`），直接走 `reset-fresh`（带完整历史冷重放重建新 ACP 会话并落盘 `resetPending: true`），同步修复 `record.cancelled === true` 切回误复用与 `tryForkFromParent` 跳过过期父会话边界。
  - 在历史注入消息缩减导致 `messages.length <= record.sentCount` 且随后跨 provider 切回的场景下，通过 `hasForeignSwitchbackAfterOutput()` 锚定旧 `outputHash` 后平滑走 `reset-fresh`，同时保留同 provider 孤儿工具结果、来源不明助手、重复旧前缀、截断回退与系统提示变化等原有安全防线。
- **修复：超限 PTC 模式 `system` 消息按需两档渐进压缩（同时支持 DSH `0.3.x` 与 `0.4.x` 渲染格式，PR #38 及补强）**（[src/session/transcript.ts](../src/session/transcript.ts)、[src/session/round-orchestrator.ts](../src/session/round-orchestrator.ts)）：
  - 将冷重放 `FULL_PROMPT_BYTE_BUDGET` 由 `150_000` 调整至 `140_000`（对齐 `agy 1.6.3` ~148–149 KB 单次 `USER_INPUT` 截断上限并保留余量）。
  - 仅在总字节超预算时对 `role === 'system'` 中的 PTC SDK 文档执行两档非破坏渐进压缩（`summary` → `strip`），完整保留全部工具名、参数/返回 TypeScript 类型签名且绝不原地修改输入消息；同时兼容 DSH `0.3.x`（`interface ToolArgsMap` / `ToolOutputMap`，按独占行关闭围栏防内嵌反引号提前截断）与 DSH `0.4.x`（`Available \`run_code\` tool` 逐工具分节），并将压缩档位与节省字节接入 `FullPromptBudgetReport` / `onBudget` 日志。
- **验证**：`npm run check`（27 套件，368 passed / 4 skipped）与 `CI=true npm run check`（26 套件通过 / 1 跳过，366 passed / 6 skipped）全部通过；已补齐跨 provider 切回全路径与 DSH `0.3.x`/`0.4.x` 双格式 PTC 压缩回归测试（[tests/session-continuity.test.ts](../tests/session-continuity.test.ts)、[tests/transcript-and-permission.test.ts](../tests/transcript-and-permission.test.ts)）。

## 2.5.0 · 2026-12-24（无破坏适配 DSH `v0.4.0-alpha.1`，同时兼容 DSH `0.3.x` 与 `0.4.x`）

- **兼容：放宽宿主版本区间并升级开发期类型基线至 DSH `0.4.0-alpha.1` / `cordis@4.2.2-alpha.3`**（[package.json](../package.json)、[package-lock.json](../package-lock.json)、[README.md](../README.md)、[docs/reference.md](reference.md)）：
  - `engines.dsh` 与 `@deepseek-ai/dsh-{llm,subprocess,typert-protocol}` `peerDependencies` 统一放宽至 `>=0.3.0-rc.1 <0.5.0-0`（`@deepseek-ai/cordis` 为 `>=4.2.0 <5.0.0-0`），确保同时支持 DSH `0.3.x` 与 `0.4.x`（含 `0.4.0-alpha.1`），无破坏性变更。
  - `devDependencies` 升级至 `@deepseek-ai/dsh-*@0.4.0-alpha.1` 与 `@deepseek-ai/cordis@4.2.2-alpha.3`，编译期严格对齐 `EventOptions`、`dsh-llm@0.4.0-alpha.1` 新增字段与 `cordis` 关联服务契约。
- **适配：客户端 `remote:*` / `remote.*` 关联服务双键自适应，移除静态关联键耦合**（[src/client/index.tsx](../src/client/index.tsx)、[src/client/remote.ts](../src/client/remote.ts)、[src/index.ts](../src/index.ts)、[src/remote/service.ts](../src/remote/service.ts)、[src/client/model-menu.tsx](../src/client/model-menu.tsx)）：
  - `clientPlugin.inject` 收敛为稳定顶层服务键 `['slots', 'remote', 'theme', 'uiResponsive']`，不再硬编码 `remote.settings` 或 `remote:settings`。
  - `readRemoteFace` 与新增的 `createSettingsRemoteFacade` 统一通过非抛出 `ctx.get()` 优先解析规范冒号键（`remote:antigravity` / `remote:settings`，DSH `0.4.x`，不依赖将在后续版本移除的 P19 点号过渡兼容），并在 DSH `0.3.x` 上无缝回退点号键（`remote.antigravity` / `remote.settings`），避免触碰未声明的 `ctx.remote.*` 属性。
- **验证**：已用实机 DSH `0.3.0-rc.4` `evaluatePluginCompatibility` 与 `0.4.0-alpha.1` semver 校验双端放行；`npm run check`（27 套件，365 passed / 4 skipped）与 `CI=true npm run check`（26 套件通过 / 1 跳过，363 passed / 6 skipped）全部通过；已补充 `0.4.x` 冒号键 / `0.3.x` 点号键双路径与未注入属性保护回归测试（[tests/manifest-compat.test.ts](../tests/manifest-compat.test.ts)、[tests/client-bundle.test.ts](../tests/client-bundle.test.ts)、[tests/client-remote-mount.test.ts](../tests/client-remote-mount.test.ts)、[tests/client-ui.test.ts](../tests/client-ui.test.ts)）。

## 2.4.10 · 2026-12-23（修复 Windows 官方 CLI 一键安装前端超时并新增实时下载进度条）

- **修复：对齐前端 `installCli` RPC 超时上限并放宽 Windows Defender 重命名重试窗口**（[src/client/remote.ts](../src/client/remote.ts)、[src/runtime/agy-cli-install.ts](../src/runtime/agy-cli-install.ts)）：
  - 将客户端等待 `installCli` 的超时上限（`INSTALL_CLI_TIMEOUT_MS`）从 `180s`（3 分钟）提升至 `16.5` 分钟（严格大于宿主 `60s` manifest + `15m` 下载上限与落盘重试余量），解决 Windows 333 MB 未压缩 `agy.exe` 在慢速网络下载超过 3 分钟时前端提前误报 `Host request timed out; please retry` 的问题。
  - 将 Windows 安装落盘的 `renameWithRetry` 窗口从 `6 次 / 100ms`（约 2.1s）放宽至 `10 次 / 250ms`（约 13.75s），提升对 Windows Defender 实时扫描大体积 `.exe` 短锁的容错。
- **新增：官方 `agy` CLI 下载实时可视化进度条与重连进度回放**（[src/shared/rpc-contract.ts](../src/shared/rpc-contract.ts)、[src/runtime/agy-cli-install.ts](../src/runtime/agy-cli-install.ts)、[src/remote/service.ts](../src/remote/service.ts)、[src/index.ts](../src/index.ts)、[src/client/settings/AccountsTab.tsx](../src/client/settings/AccountsTab.tsx)、[locale/zh.json](../locale/zh.json)、[locale/en.json](../locale/en.json)）：
  - 扩展 `AntigravityEvent` 支持 `cli-install-progress` 与严格校验的结构化 `CliInstallProgress`（`manifest` / `downloading` / `verifying` / `writing`、版本号、已下载/总字节、百分比与下载速率），每 500ms 节流推送并在宿主缓存当前在途快照供页面刷新或跨标签重连时立即回放。
  - 在设置页「账号」标签复用 `dsh-provider-ui` 的 `QuotaProgressBar`（`tone="brand"`）渲染实时进度条卡片，展示当前阶段、百分比、已下载/总大小与下载速率（MB/s），支持中英文切换，安装完成或失败后自动收起。
- **验证**：`npm run check`（27 套件，364 passed / 4 skipped）与 `CI=true npm run check`（26 套件通过 / 1 跳过，362 passed / 6 skipped）全部通过；已补充共享契约、Windows 流式进度上报、`watchEvents` 重连回放与前端 `QuotaProgressBar` 渲染回归测试（[tests/settings-and-shared.test.ts](../tests/settings-and-shared.test.ts)、[tests/agy-cli-install.test.ts](../tests/agy-cli-install.test.ts)、[tests/remote-and-plugin.test.ts](../tests/remote-and-plugin.test.ts)、[tests/client-ui.test.ts](../tests/client-ui.test.ts)）。

## 2.4.9 · 2026-12-23（原生回读落盘文本带内拒绝、Windows 官方 CLI 一键安装与 `agy 1.6.3` 基线同步）

- **修复：收窄原生读取的 `force_ask` 范围到插件实际可能放行的两类会话图片（#37）**（[src/runtime/custom-agent.ts](../src/runtime/custom-agent.ts)、[src/session/media-path-guard.ts](../src/session/media-path-guard.ts)、[src/shared/media-patterns.ts](../src/shared/media-patterns.ts)、[docs/claims.md](claims.md) #79、[docs/reference.md](reference.md)）：
  - `agy` 将长 MCP 文本结果落盘为 `brain/<sessionId>/.system_generated/steps/<N>/output.txt` 后，模型若用原生 `read_file` 回读，不再进入必然被拒并取消整轮的权限请求，而是收到带内 `deny` 并可改用随会话 `read`。落盘工具图片与直接生成图片仍交原路径守卫终审；未新增任何 `allow`。
  - 合并期整理：将两类图片白名单正则收口至 [src/shared/media-patterns.ts](../src/shared/media-patterns.ts) 作为钩子与终审守卫的单一真源，补齐纯词法单点段与连续斜杠折叠（保留根路径与 UNC 前缀），并同步更新离线与真机回归测试（[tests/managed-read-gate-hook.test.ts](../tests/managed-read-gate-hook.test.ts)、[tests/real-native-read-gate.test.ts](../tests/real-native-read-gate.test.ts)）。
- **新增：补齐 Windows（`x64` / `arm64`）官方 `agy` CLI 一键安装支持**（[src/runtime/agy-cli-install.ts](../src/runtime/agy-cli-install.ts)、[src/runtime/binary.ts](../src/runtime/binary.ts)、[src/storage/atomic-fs.ts](../src/storage/atomic-fs.ts)、[src/index.ts](../src/index.ts)）：
  - 对齐官方 `install.ps1`：`resolveAgyCliTarget()` 映射 `win32` 至 `windows_amd64` / `windows_arm64`（`agy.exe`），新增 `resolveDefaultAgyCliInstallDir()` 默认落盘到 `%LOCALAPPDATA%\agy\bin`（大小写不敏感匹配环境变量，避开带 Low 强制完整性标签的 `$DSH_HOME`）并与 `agyCliCandidates()` 自动发现路径一致。
  - Windows 目标跳过 POSIX `X_OK` 与 `chmod`、拒绝非预期 `.zip` 归档，并复用 `renameWithRetry()` 吸收杀软扫描/短暂锁触发的 `EPERM`/`EBUSY`/`EACCES`；补充 Windows 目标解析、直连 `.exe` 流式校验落盘、重命名重试与实机 `windows_amd64`/`windows_arm64` manifest 校验用例（[tests/agy-cli-install.test.ts](../tests/agy-cli-install.test.ts)、[tests/core-and-storage.test.ts](../tests/core-and-storage.test.ts)）。
- **契约基线：同步 `agy 1.6.3` 真实契约快照与文档基线**（[tests/contracts/fixtures/agy-contract-snapshot.json](../tests/contracts/fixtures/agy-contract-snapshot.json)、[tests/upstream-notices.test.ts](../tests/upstream-notices.test.ts)、[README.md](../README.md)、[docs/reference.md](reference.md)、[docs/claims.md](claims.md) #80）：
  - 核验 `agy 1.6.1 → 1.6.3` 对 ACP 协议面、多账号文件凭据隔离与托管 `PreToolUse` 钩子零破坏性变更，同步基线快照至 `1.6.3`，并解除额度探针单测对快照采集时刻账号实时余量的硬编码依赖。
- **验证**：`npm run check`（27 套件，364 passed / 4 skipped）、`npm run check:contract:live`（2/2 passed）与 `CI=true npm run check`（26 套件通过 / 1 跳过，362 passed / 6 skipped）全部通过；PR #37 在真实仓库工作区以 `claude-opus-5-5` medium 连续两次通过 `output.txt` 真机回归，均正常改用桥工具并完成回合。Windows 端安装链路为离线单测 + 实机官方 Windows manifest 验证，尚未在真实 Windows 宿主机实测。

## 2.4.8 · 2026-12-22（保护并发在途建连/恢复免被退位误杀并对齐冷启动超时与重试错误码）

- **修复：补齐建连/恢复/分叉期链路引用计数，消除并发退位误杀在途 `session/resume`**（[src/session/session-lifecycle.ts](../src/session/session-lifecycle.ts)、[src/session/adapter.ts](../src/session/adapter.ts)、[src/session/round-orchestrator.ts](../src/session/round-orchestrator.ts)、[docs/claims.md](claims.md) #78）：
  - 根因核验：上游 `agy 1.6.1` 冷启动期间所有 `session/new` / `session/resume` / `session/fork` 均串行排队在 `auth.(*Manager).EnsureAuthenticated` 互斥锁后；解阻塞后无工具后台请求（如 Timeline 摘要）的 `session/new` 先返回空模型目录触发 `retireLink` → `drainRetired()`。原先 `retainLinkStream` 直到会话打开完成后才登记，导致 `TurnRegistry.isLinkBusy` 漏计在途 `session/resume`、误判进程空闲并当场 `SIGTERM` 误杀共享 `acp-server`。
  - 处理：在 `SessionLifecycleService.#withModelRecovery` 全程登记 `retainLink` / `releaseLink` 并在成功返回前经 `onLinkAcquired` 无间隙交接至 `RoundOrchestrator` 回合流（同时覆盖 `reuse` 阶段的 `applySessionSelection`）；`#closeSessionAndNotifyIfEphemeral` 改为返回 `Promise<void>`，确保清理回调 `await` 完成 `session/close` 后再退位进程；已退位链路待同进程全部在途请求归零后由 `onLinkIdle` 优雅回收。
- **修复：放宽 `openNew` 冷启动超时并对齐瞬态链路错误的 DSH 标准重试码**（[src/core/errors.ts](../src/core/errors.ts)、[src/session/session-lifecycle.ts](../src/session/session-lifecycle.ts)、[src/session/round-orchestrator.ts](../src/session/round-orchestrator.ts)）：
  - 反汇编证实 `EnsureAuthenticated` 在 TLS 握手超时场景下串行耗尽 3 阶段（`trySilentOAuthStatus` → `oauthSessionAdmittedByPolicy`、`refreshExperiments`、`fetchTier`）× 10s ≈ **30.3s**，原 `openNew` 沿用默认 `30s` 恰好早 ~300ms 触发不可重试的 `AGY_REQUEST_TIMEOUT`。现新增 `DEFAULT_SESSION_OPEN_TIMEOUT_MS = 60_000` 完整越过 30.3s 冷启动边界。
  - 在 `AGY_ADAPTER_ERROR` 补充标准码 `TIMEOUT`，并新增 `translateTransientLinkError`：将 `getLink` / `openNew` / `resume` / `fork` / `forkEphemeral` / `reuse` 选型阶段的瞬态 `AgentLinkError`（`REQUEST_TIMEOUT` / `HANDSHAKE_TIMEOUT` → `TIMEOUT`，`LINK_CLOSED` → `TRANSPORT`）映射至 DSH `dsh-llm-retry` 默认可重试集合；`session/resume` 遭遇断链/超时时保留持久化 `sessions.json` 映射，不再误报 `AGY_SESSION_UNRECOVERABLE`；用户主动取消仍严格保持 `ABORTED`，插件卸载错误不被误重试。
- **测试**：在 [tests/session-model-recovery.test.ts](../tests/session-model-recovery.test.ts) 新增并发退位保护与零空窗交接回归、`openNew` 60s 超时与 `openNew`/`resume`/`reuse` 瞬态错误映射回归。
- **验证**：`npm run check`（27 套件，361 passed / 4 skipped）与 `CI=true npm run check`（26 套件通过 / 1 跳过，359 passed / 6 skipped）全部通过。

## 2.4.7 · 2026-12-22（上游不可达空模型目录与 MCP 策略故障闭锁按 `TRANSPORT` 重试）

- **优化：精准识别上游 `loadCodeAssist` 超时引发的空模型目录与 MCP 策略 fail-closed，改按可重试 `TRANSPORT` 交由 `dsh-llm-retry` 退避恢复**（[src/core/errors.ts](../src/core/errors.ts)、[src/session/session-lifecycle.ts](../src/session/session-lifecycle.ts)、[src/session/adapter.ts](../src/session/adapter.ts)、[docs/claims.md](claims.md) #77）：
  - 根因核验：上游 `agy 1.6.1` 的 `handleSessionNew`/`handleSessionLoad`/`handleSessionFork` 均先后调用 `preloadMCPServers` 与 `completeSessionSetup`。当上游 Google `loadCodeAssist` 发生 TLS 握手超时/网络波动时，`effectiveModelConfig` 返回空导致 `configOptions` 省略 `model`/`thought_level` 且 `models.availableModels` 为空，同时 `McpManager.getAdminControls` → `GetMcpSettings` 走 fail-closed 直接跳过 `dsh-tools` 连接（`httpReq=0`），进程内负缓存又会指数退避（10s→20s→40s→50s）。
  - 处理：在 `SessionLifecycleService` 新增 `hasAvailableModelCatalog` 与 `#assertUpstreamCatalogReady`（覆盖 `openNew`/`resume`/`fork`/`forkEphemeral`）及冷却保护退位守卫 `tryRetireLinkForUpstreamUnavailable`（默认冷却 30s，防持续断网重启风暴）：检测到空模型目录时跳过必败的 0ms 同链路重试，清理残缺会话与桥作用域，按冷却优雅退位旧进程并抛出 DSH 标准可重试码 `TRANSPORT`（文案区分上游不可达与 MCP 策略 fail-closed，不再误归因于本地 MCP 桥）。
  - `session/resume` 在 `onTerminalError` 中透传 `TRANSPORT` 且保留持久化 `sessions.json` 映射，避免误报 `AGY_SESSION_UNRECOVERABLE`，网络恢复后自动重试可直接无缝接回原会话。
  - 保留原有 Claim #70 语义：当模型目录正常而 `tools/list` 仍缺失时照常执行两级自愈与 `AGY_MCP_PRELOAD_FAILED`；若旧进程依赖热缓存保留旧模型目录而在冷启新进程后暴露空目录 + `httpReq=0`，自动平滑转为 `TRANSPORT`。
- **测试：消除账号隔离并发测试在 CI 慢机上的固定延迟抖动**（[tests/auth-and-accounts.test.ts](../tests/auth-and-accounts.test.ts)）：
  - 将 `setTimeout` 固定等待替换为 `vi.waitFor`，提升 CI 稳定性。
- **验证**：`npm run check`（27 套件，359 passed / 4 skipped）与 `CI=true npm run check`（26 套件通过 / 1 跳过，357 passed / 6 skipped）全部通过。

## 2.4.6 · 2026-12-21（升级 `dsh-provider-ui@1.2.3` 并移除 MCP/ACP 运行时 SDK 依赖）

- **依赖：将构建期依赖 `dsh-provider-ui` 从 `^1.2.2` 升级至 `^1.2.3`**（[package.json](../package.json)、[package-lock.json](../package-lock.json)、[docs/development.md](development.md)）：
  - 同步纳入 `dsh-provider-ui@1.2.3` 对 DSH `^0.3.0-rc.1`（对齐 `0.3.0-rc.4` / `cordis@4.2.1`）的依赖区间放宽与 14 个槽位契约校验，重打 `dist/client.js`。
- **重构：移除 `@modelcontextprotocol/sdk` 与 `@agentclientprotocol/sdk` 运行时依赖，精简传输层状态机**（[src/bridge/mcp-bridge.ts](../src/bridge/mcp-bridge.ts)、[src/bridge/mcp-scope.ts](../src/bridge/mcp-scope.ts)、[src/bridge/mcp-types.ts](../src/bridge/mcp-types.ts)、[src/protocol/acp-types.ts](../src/protocol/acp-types.ts)、[src/protocol/agent-stream.ts](../src/protocol/agent-stream.ts)、[src/session/prompt-blocks.ts](../src/session/prompt-blocks.ts)）：
  - MCP 桥由有状态 `McpServer` + `StreamableHTTPServerTransport` 重构为纯 `node:http` 无状态 JSON-RPC 2.0 + `tools/call` 单次 SSE 流内联 `notifications/tools/list_changed` 与 `notifications/cancelled` 取消传播；`BridgeScope` 通道表收敛为轻量 `sessionIds: Set<string>`，消除通道异步初始化与延迟关闭竞态。
  - ACP stdio 帧流改用原生 Node 流有界（64 MiB）NDJSON 编解码（`ndjsonStreamFromStdio`）替代 SDK `ndJsonStream` 与 Web Streams 中转，`PROTOCOL_VERSION` 改为本地常量 `1`。
  - 两包均由 `dependencies` 移至 `devDependencies`（仅保留编译期类型与测试客户端），生产运行时依赖收口为 `@deepseek-ai/schemastery` 与 `undici`。
- **验证**：`npm run check`（27 套件，358 passed / 4 skipped）、`CI=true npm run check`、`dist/*.js` 零运行时 SDK 引用校验，以及真实本机 `agy 1.6.1` 端到端回归（`npm run test:real`，10/10）全部通过。

## 2.4.5 · 2026-12-21（429 与额度通告交叉校验并按 `RATE_LIMIT` 重试）

- **429 与额度类通告在收尾前做一次额度交叉校验，探测有余量时按 `RATE_LIMIT` 重试**（[#35](https://github.com/AlaIchhe/dsh-antigravity-acp/pull/35)，[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/session/round-orchestrator.ts](../src/session/round-orchestrator.ts)、[src/shared/model-groups.ts](../src/shared/model-groups.ts)、[src/runtime/agy-usage.ts](../src/runtime/agy-usage.ts)、[docs/claims.md](claims.md) #76）：
  - 现象：2026-12-20 22:07（HKT）本机 `gemini-4-neon` 新会话首轮以 `RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).` 收尾，而 7 分钟后 `agy usage --json` 显示 Gemini 周额度与 5 小时额度均剩 100%。gRPC `RESOURCE_EXHAUSTED` 同时覆盖套餐额度与按分钟的速率限制，2.4.2 的文案分类只能做到「不误报为额度耗尽」，这种瞬时 429 仍然一次就结束本轮。
  - 处理：通告为 HTTP 429、额度类或不带状态前缀的裸 `Resource has been exhausted` 时，强制跑一次 `agy usage --json`（绕开 Host 侧 2 分钟缓存，最多等 12 秒）。所选模型所属额度组的每个启用窗口都能证明剩余高于 2% 时，改按 DSH 标准 `RATE_LIMIT` 结束本轮——它在默认重试策略的可重试码里（最多 5 次、指数退避），由 DSH 重试吸收。其余情况维持 2.4.2 的文案分类：任一窗口不高于 2%、按次数计的窗口为 0、有窗口拿不出读数（`unknown`）、探测失败、超时、CLI 缺失或模型没有匹配的额度组；显式 `QUOTA` 耗尽文案还额外禁止仅靠宽泛 `family-fallback` 推翻原判定。改判后的报错只转述上游原话，不再附带「额度已耗尽、请升级套餐」这类已被探测否定的判断。
  - 让重试真正成立：DSH 重试的是同一步、同一段输入。`classifyTurnOutcome` 原先把复用会话首次「已结算的 error」判为 `cancelled`，会保留旧会话并推进发送游标，原样重试随即被判成「没有严格追加的新输入」（`AGY_SESSION_UNRECOVERABLE`）。改判出的 `RATE_LIMIT` 现在一律按 `failed` 丢弃映射，重试走冷重放（新增回归用例固定这两种结局）。
  - 边界与合并期契约加固：只对本次请求尚未交付任何工具调用的回合改判，已回喂工具结果的回合重发整次请求会让宿主历史与 ACP 会话历史分叉；对首块疑似单行 `⚠ …` 通告做轻量暂缓发射（普通正文零延迟，确认非错误通告或出现多行/工具时立即原样透传，确认错误通告后丢弃），既避免探测挂起期聊天区闪现原文，也防止探测期间用户取消时经 `dsh-agent-loop` 的 `interruptedBlocks()` 把 429 通告写入正式 `assistant/message`；探测期间用户取消仍按 `ABORTED` 收尾，消费者在探测期间提前关流也会中止本回合，迟到的探测结论作废（否则会经 `onTerminate` 按同一个桥作用域取消下一轮的挂起工具调用）；额度组判定沿用设置页的 4 级匹配（显式 `QUOTA` 文案仅接受 `exact`/`specific` 命中）；探测的等待时间以 12 秒为上限，执行器来不及退出时不再采纳迟到的结果。
  - 代价：出错路径多一次 CLI 冷启（约 6–7 秒）；`agy` 自身对上游 429 已连试多次，DSH 的 5 次重试是其后的补充，真实限流持续时最终仍会以 `RATE_LIMIT` 失败并显示通告原文。
  - 验证：新增 [tests/upstream-notices.test.ts](../tests/upstream-notices.test.ts)（23 例，含真实 `agy 1.6.1` L3 契约快照用例、单行/多行 `⚠` 通告缓冲回归、裸资源耗尽与 `family-fallback` 保护，以及两个走真实适配器的回归：复用会话原样重试、探测期间提前关流）；`npm run check` 27 套件（357 passed / 4 skipped）全绿。真实的 429 无法按需复现，未做真机验证。

## 2.4.4 · 2026-12-21（适配 dsh-provider-ui@1.2.2 与模型选择器账号/额度子面板）

- 将构建期依赖 `dsh-provider-ui` 从 `^1.2.0` 升级至 `^1.2.2`（[package.json](../package.json)、[package-lock.json](../package-lock.json)），纳入 `Modal` 的 `showClose`/`headerAction` 扩展（1.2.1）、`readTurnTailData` 安全读取辅助与 9 个 DSH 0.3.x 槽位的完整编译期契约校验（1.2.2）。
- 新增模型选择器扩展（[src/client/model-menu.tsx](../src/client/model-menu.tsx)、[src/client/index.tsx](../src/client/index.tsx)）：接入 `conversation.input.model.options` 与 `conversation.input.model.pane`，在选中 `antigravity-acp` 的会话中提供「账号与额度」子面板。
  - 根菜单入口无包裹 DOM，直接渲染 `role="menuitem"` 且带 `data-model-menu-pane` 以满足方向键/Tab 导航及退出子面板后的焦点还原；仅同步读取客户端额度缓存，打开根菜单零额外 RPC。
  - 子面板按需拉取账号列表并订阅 `watchEvents` 与 SWR 额度，支持一键切换账号（`notifyAccountChanged` 实时联动药丸与设置页）、手动刷新额度、一次性 `ref` 初始焦点、`locked` 禁用态与宿主 `reportFailure` toast 错误提示；复用 `QuotaDetails`、`useSelectedModel` 与 `summarizeModelQuota`（[src/client/quota-view.tsx](../src/client/quota-view.tsx)）。
- 补齐中英文词条（[locale/zh.json](../locale/zh.json)、[locale/en.json](../locale/en.json) 共新增 7 个 `modelMenu.*` 键），同步客户端源码注释、[开发与验证文档](development.md) 及测试版本引用；补充 `tests/client-ui.test.ts` 与 `tests/client-bundle.test.ts` 对模型菜单双槽位与 6 槽位生命周期的断言。
- 验证：`npm run check` 全绿（`check:baseline` 通过 `agy 1.6.1`；`biome check` 119 文件零错误；`tsc` 双配置零错误；`dist/client.js` 265,559 bytes；26 个测试文件 334 passed / 4 skipped，零 React `act()` 警告）。

## 2.4.3 · 2026-12-20（适配 dsh-provider-ui@1.2.0）

- 将构建期依赖 `dsh-provider-ui` 从 `^1.1.2` 升级到 `^1.2.0`（[package.json](../package.json)、[package-lock.json](../package-lock.json)），兼容泛型化的 `DshClientContext` / `DshSlotRegistry` 契约与新版浮层头部原语。
- 适配新版 `ComposerQuotaPill` 浮层头部控制（[src/client/quota-view.tsx](../src/client/quota-view.tsx)）：启用 `showClose={false}` 与 `refreshPlacement="header"`，移除冗余底部刷新行与顶部关闭按钮（保留 `Escape` 与点击外部关闭），长标题自动单行省略并保留悬停全称，刷新按钮自动采用 `subtle` 样式。`quota.close` 仍保留用于 `UiMessages.close`。
- 同步客户端源码注释、[开发与验证文档](development.md) 及测试版本引用；补充 `tests/client-ui.test.ts` 与 `tests/client-bundle.test.ts` 对 `1.2.0` 浮层头部刷新按钮、无关闭按钮、标题悬停提示与 `Escape` 关闭的断言。
- 验证：`npm run check` 全绿（26 个测试文件，332 passed / 4 skipped，零 React `act()` 警告；`dist/client.js` 248,853 bytes）。

## 2.4.2 · 2026-12-19（修复托管新会话 429 与额度误报）

- **调整托管 Agent 与会话指令的分工**（[#32](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/32)、[#33](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/33)）：`dsh-bridge` 保留原名称、描述、工具白名单和权限钩子，原正文逐字移入新会话的 `<dsh-tool-policy>`，不再作为自定义 Agent 系统提示段。新增[真实会话验收](development.md)，与只验证握手的契约检查分开。见[实机记录 #73–75](claims.md)。
- **修复通用 429 被误报为额度耗尽**（[#32](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/32)、[#33](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/33)）：`Resource has been exhausted (e.g. check quota).` 无论是否带 `RESOURCE_EXHAUSTED (code 429)` 前缀，都按 `AGY_UPSTREAM_ERROR_NOTICE` 结束本轮。只有上游明确说明额度或积分耗尽时才返回 `QUOTA`。未新增重试或切换 Agent；此项修复不改变上游是否接受请求。

- **升级后请新建对话验证**，无需删除旧会话或修改托管文件。`agy 1.6.1` 实测 Gemini Neon 新会话返回 `OK`，Claude Sonnet 5.5 连续两批 MCP 工具调用通过。原生读取拒绝后的续轮曾超时一次，同配置复测通过。真实的账号额度限制仍然有效。

## 2.4.1 · 2026-12-19（原生 `read_file`/`view_file` 带内拒绝加固与 `agy 1.6.1` 基线同步）

- **修复：模型改用原生 `read_file`/`view_file` 时不再整轮中断，`AGY_NATIVE_ACTIVITY_REFUSED` 报错点名被拒的原生工具**（PR #31，[src/runtime/custom-agent.ts](../src/runtime/custom-agent.ts)、[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/session/round-orchestrator.ts](../src/session/round-orchestrator.ts)、[docs/claims.md](claims.md) #72）：
  - 现象：2026-12-18/19 两次 `claude-opus-5-5` 会话在正常使用随会话工具若干步后，读文件时改用原生 `read_file`。托管钩子把它送进 `session/request_permission`，插件按红线拒绝；而 `agy` 在确认被拒的同一 goroutine 内即取消整轮——同批并行调用全部 `Step was canceled`、其后不再有模型请求，DSH 只看到一段 reasoning 后的 `AGY_NATIVE_ACTIVITY_REFUSED`。被拒的权限请求救不回来，能救的只有不让它走这条路。
  - 托管 `hooks/force-ask.mjs` 由恒返回 `force_ask` 改为门控：路径落在当前会话自己的 `brain/<conversationId>/` 目录内（`agy` 落盘的工具图片、原生生成的图片，插件可能放行）时仍 `force_ask`，交 `media-path-guard` 裁决；其余原生读取直接 `{"decision":"deny","reason":…}` 带内拒绝，原因写明只是这一次原生调用被拒、请改用 `mcp_dsh-tools_read` 继续。同一 matcher 里的 `generate_image`，以及认不出 `toolCall` 或路径参数的载荷，仍回落 `force_ask`（即原行为）；认不出会话 id 时，任何 `brain/<id>/` 目录内的路径都交插件裁决。钩子只看路径字符串、不做任何文件系统访问（同步 stat/realpath 在挂起的挂载上会拖过钩子超时，而超时即 fail-open），字面路径里不含 `brain/<id>/` 的软链接别名因此会被拒绝，模型改用随会话工具读图即可。没有扩大任何放行范围：钩子只会把原本要交插件裁决的请求提前拒掉；仍交插件裁决的请求被插件拒绝时，回合照旧结束。
  - 钩子按「`agy` 对出错或超时的用户/工作区钩子 fail-open」设计：任何异常都回落 `force_ask`、只输出一个 JSON 对象、以 0 退出；stdin 不关闭时在钩子超时前 5 秒主动回落，node 启动本身已经吃掉预算时立即回落。`DSH_READ_GATE_DEBUG=1` 时把被兜底的内部异常写到 stderr，测试据此断言没有用例是靠兜底通过的。
  - **合并期契约加固**：对齐 `agy 1.6.1` `hooks.proto` / `media-path-guard.ts` 契约，直接拒绝含 `..` 穿越段的路径（避免原字符串误命中 `brain/<id>/` 退回 `force_ask`）；载荷提供权威 `artifactDirectoryPath` 时优先按精确目录前缀匹配以消除工作区伪造 `brain/<id>/` 误判；缺失显式会话 ID 时补充读取 `jsonhook.runCommandHook` 注入的 `ANTIGRAVITY_CONVERSATION_ID` 环境变量；将 `nativeReadToolLabel` 重命名为 `nativeToolLabel` 并补齐单测。
  - `turn-runner` 记录每次被拒的原生能力名称（工具名只收 snake_case、ACP 方法名只收 `fs/read_text_file` 这种两段式，`mcp_` 前缀的桥工具不点名），`AGY_NATIVE_ACTIVITY_REFUSED` 末尾追加「被拒的原生能力：…」；`onNativeRefusal` 回调与日志同步带上名称。
  - **测试**：新增 [tests/managed-read-gate-hook.test.ts](../tests/managed-read-gate-hook.test.ts)（真实子进程跑钩子：40 个 stdin 载荷决策表、看门狗、`..` 穿越、`artifactDirectoryPath` 与 `ANTIGRAVITY_CONVERSATION_ID` 兜底、与 `media-path-guard` 及桥服务名的钉死、只导入 `node:path`、落盘一致）、[tests/native-refusal-message.test.ts](../tests/native-refusal-message.test.ts)（`PromptTurn` 报错文案，拒绝响应与输出块保持不变）与真机 [tests/real-native-read-gate.test.ts](../tests/real-native-read-gate.test.ts)。
  - **真机验证**（`agy 1.5.32` 与 `agy 1.6.1`）：`claude-opus-5-5` 与 `gemini-4-neon` 均通过，最终版钩子在两版上各复跑一次、均未跳过——模型在同一步并行发出原生 `read_file` 与 `mcp_dsh-tools_read`，原生调用以 `tool call denied by pre-tool hook` 失败，同批桥调用照常完成，回合正常收尾并读出金丝雀串。模型若直接遵守工具策略、不碰原生工具，用例在基线断言后显式跳过。
- **契约基线：同步 `agy 1.6.1` 契约快照并登记 `gemini-helium` 实测上限**（[tests/contracts/fixtures/agy-contract-snapshot.json](../tests/contracts/fixtures/agy-contract-snapshot.json)、[docs/claims.md](claims.md) #71、[README.md](../README.md)、[docs/reference.md](reference.md)）：
  - 核验 `agy 1.6.1` 对 ACP 协议零破坏性变更，隔离真机探针证实新模型 `gemini-helium`（`low`/`medium`/`high`/`xhigh`）`usage_update.size = 1,048,576`、`maxOutputTokens = 262,144`，有效上限 `786,432` 与现有 `AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW` 一致。
- **验证**：`npm run check`（含 `agy 1.6.1` 离线 + 零 token 活体契约门禁）与 `CI=true npm run check`（25 套件通过 / 1 跳过，323 passed / 6 skipped）全绿。

## 2.4.0 · 2026-12-18（MCP 工具预载就绪门禁与非阻塞 SWR 实时推送额度架构）

- **修复：MCP 工具预载就绪门禁、两级自愈重试与桥侧 HTTP 诊断日志**（[src/bridge/mcp-types.ts](../src/bridge/mcp-types.ts)、[src/bridge/mcp-scope.ts](../src/bridge/mcp-scope.ts)、[src/bridge/mcp-bridge.ts](../src/bridge/mcp-bridge.ts)、[src/core/errors.ts](../src/core/errors.ts)、[src/session/session-lifecycle.ts](../src/session/session-lifecycle.ts)、[src/session/adapter.ts](../src/session/adapter.ts)、[docs/claims.md](../docs/claims.md) #70）：
  - 针对上游 `agy` 在 `session/new` / `resume` / `fork` 期间 `preloadMCPServers` 静默吞错、随后执行期 `GetAccessorFromSpecs` 异步重试导致首轮以 0 MCP 工具发给模型的竞态，在 `McpToolBridge` 暴露 `hasListedCurrentTools()` 与 `scopeDiagnostics()`，并在 `SessionLifecycleService` 增加预载就绪门禁：未收到 `tools/list` 时依次执行「轮换 token 同链路重试 → 优雅退位旧进程冷启重试 → 抛出 `AGY_MCP_PRELOAD_FAILED` 阻断 0 工具空跑」。
  - 补齐 `McpToolBridge.#handleHttp` 在 `401`、`404` 及 `>=400` 响应下的诊断记录与作用域 HTTP 状态观测。
- **重构：Host 侧非阻塞 SWR + 持久化磁盘缓存 + `watchEvents` 实时推送额度架构，彻底消除 `/api/antigravity/readQuota` HTTP 502**（[src/shared/rpc-contract.ts](../src/shared/rpc-contract.ts)、[src/remote/quota-store.ts](../src/remote/quota-store.ts)、[src/remote/service.ts](../src/remote/service.ts)、[src/index.ts](../src/index.ts)、[src/client/remote.ts](../src/client/remote.ts)、[src/client/hooks.ts](../src/client/hooks.ts)、[src/client/quota-view.tsx](../src/client/quota-view.tsx)）：
  - 拆分独立的 `QuotaStore` 状态机，支持 `mode: 'swr'` 毫秒级非阻塞返回内存/磁盘快照或 `status: 'loading'`，后台单飞异步执行 `agy usage --json`，完成后原子持久化至 `<cacheDir>/quota-snapshots.json` 并通过 `watchEvents` 实时广播 `quota-updated` 至全部在线标签页（同时保持默认 `mode: 'sync'` 兼容语义）；账号重登、删除或插件卸载时立即中止在途子进程并丢弃旧结果。
  - Web Client 默认以 `mode: 'swr'` 读数并消费 `quota-updated` 推送（含 `accountId` 跨标签页切账号同步、断线重连自同步及无流环境轻量兜底轮询）；幂等读 RPC 遭遇 `HTTP 502/503/504` 等瞬态传输故障时短退避自动重试，后台静默刷新失败且已有有效缓存时无闪烁保态。
- **验证**：`npm run check`（含离线 + 零 token 活体契约门禁，24 套件 312 passed / 4 skipped，零 React `act()` 警告）、`CI=true npm run check` 与真实本机 `agy 1.6.0` CLI 额度/模型测试（`AGY_REAL_ACP=1 tests/remote-and-plugin.test.ts`，13/13）全部通过。

## 2.3.1 · 2026-12-18（接入 `agy 1.6.0` 契约门禁基线与冗余防御性代码清理）

- **契约门禁：接入离线机械契约门禁与零 token 真机活体契约门禁，并同步 `agy 1.6.0` 签名契约快照**（[scripts/check-contract-baseline.mjs](../scripts/check-contract-baseline.mjs)、[scripts/sync-agy-contract-fixtures.mjs](../scripts/sync-agy-contract-fixtures.mjs)、[tests/contract-gate.test.ts](../tests/contract-gate.test.ts)、[tests/contract-live.test.ts](../tests/contract-live.test.ts)、[docs/claims.md](../docs/claims.md) #69）：
  - 在 `npm run check` 前置强制校验 `agy-contract-snapshot.json` 的 SHA-256 完整性与本机基线同步度，并机械拦截未在真实 `agy` 二进制与 `--help` 中证实的 CLI 子命令、flag、环境变量、OTel 属性与 L1/L3 错层 mock。
  - 完成 `agy 1.6.0` 全面兼容验证（ACP 协议与关键执行器函数零破坏性变更，新增 `sharedServer` 不影响 `agy acp` 嵌入式 LS），同步更新契约快照并加固 `slash-model.json` 瞬时异常时的零 token 实时补采回退。
- **清理：移除历史兼容重导出 shim 与错层防御性兜底代码**（[src/runtime/agy-usage.ts](../src/runtime/agy-usage.ts)、[src/runtime/isolated-cli-settings.ts](../src/runtime/isolated-cli-settings.ts)、[src/bridge/tool-router-plan.ts](../src/bridge/tool-router-plan.ts)、[src/session/prompt-blocks.ts](../src/session/prompt-blocks.ts)）：
  - 删除 5 个不再需要的内部兼容重导出 shim 文件（`src/runtime/abort.ts`、`src/storage/atomic-json.ts`、`src/session/tool-schema.ts`、`src/session/tool-args.ts`、`src/session/message-source.ts`），全仓导入直指权威模块。
  - 清理 `parseAgyUsage()` 中混入 L1 proto 的错层兜底字段（`display_name` / `group_id` / `model_ids`）及陈旧测试夹具，移除 `agy acp --help` 中不存在的 `--cli-dir-name` 假别名。
  - 统一复用 `src/core/guards.ts` 的 `utf8Bytes`，并将并发桥测试中的固定 30ms 休眠替换为 `vi.waitFor`。
- **验证**：`npm run check`（含离线 + 零 token 活体契约门禁）与 `CI=true npm run check` 全绿（24 个测试文件，308 passed / 4 skipped）。

## 2.3.0 · 2026-12-17（适配 `agy 1.5.32` 自动压缩覆盖与分模型上下文上限、系统账号瞬时探测保态）

- **新功能：适配 `agy 1.5.32+` 自动压缩覆盖并按模型族精确释放有效上下文上限**（[src/runtime/process-env.ts](../src/runtime/process-env.ts)、[src/protocol/acp-types.ts](../src/protocol/acp-types.ts)、[src/protocol/agent-stream.ts](../src/protocol/agent-stream.ts)、[src/session/catalog-store.ts](../src/session/catalog-store.ts)、[docs/claims.md](../docs/claims.md) #68）：
  - 受管 `agy acp` 子进程默认注入 `AGY_CLI_AUTO_COMPACT_OVERRIDE=100%`，由上游 `ClampCheckpointConfigForModelInfo` 按模型零警告自动裁剪至 `contextWindow - maxOutputTokens`。
  - 将此前固定的 `512,000` 上下文窗口封顶升级为按模型族精确上限 `effectiveMaxContextWindowFor(modelId)`：Gemini 4 系列与默认/Neon Orchestrator 为 `786,432`、Claude 5.5 系列为 `872,000`、Orchestrator Argon 为 `983,040`（`catalog.json` 继续保留上游原始观测值）。
- **改进：补齐 `agy 1.5.32` 新增的两条 AI Credits 耗尽错误分类**（[src/session/upstream-errors.ts](../src/session/upstream-errors.ts)）：
  - 将 `Your AI credits balance is too low to continue.`（`INSUFFICIENT_G1_CREDITS_BALANCE`）与 `Your organization is out of prepaid AI credits. Contact your administrator to add more credits.`（`PREPAID_BALANCE_EXHAUSTED`）准确归类为 `AGY_TURN_ERROR.QUOTA`，避免被当成普通回答静默透传。
- **修复：系统账号瞬时探测错误时保留既有状态、缩短错误冷却并区分确定性凭据吊销**（#30，[src/accounts/manager.ts](../src/accounts/manager.ts)、[src/remote/service.ts](../src/remote/service.ts)、[src/accounts/agy-auth-driver.ts](../src/accounts/agy-auth-driver.ts)）：
  - `AccountsManager.refreshSystemReady()` 在 `agy login --status` 遇到网络/代理抖动或超时等瞬时错误时保留既有 `systemProbeState` 与 `systemEmail`（避免系统钥匙串账号误退化为磁盘文件探测并误报 `ready: false`），并将错误态缓存由 `60s` 缩短为 `5s` 以便尽快重探。
  - 新增 `markSystemSignedIn()`，在实时 `agy usage --json` 成功返回时反向恢复系统账号 `ready: true`（尚未取得邮箱时不拉长探测缓存）。
  - 配套加固 `AgyAuthDriver.probeAccountStatus()`：将 `CheckCLILoginStatus` 的确定性凭据失效/吊销文案（`saved credentials are expired or revoked`、`invalid_grant`、`no refresh token`、`unrecognized saved credential format`、`incomplete unified/enterprise onboarding`）严格归类为无 `error` 的 `signedIn: false`，防止已登录钥匙串账号在凭据吊销后粘滞在 `ready: true`。
- **验证**：`npm run check` 全绿（22 个测试文件，288 passed / 4 skipped）。

## 2.2.2 · 2026-12-16（修复 180s MCP 超时迟到结果恢复、会话工作区目录动态解析与多会话隔离）

- **修复：长耗时工具触发 `agy` 180s MCP 超时且模型未 `end_turn` 时迟到结果误报 `AGY_SESSION_UNRECOVERABLE`（fixes #28）**（[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/session/round-orchestrator.ts](../src/session/round-orchestrator.ts)）：
  - `PromptTurn` 在 `resumeAfterTools()` 中按步重置 `#parked` 并暴露 `hasDeferredEvents`，避免多步工具续轮残留旧步 `callId` 干扰迟到结果匹配。
  - `RoundOrchestrator.streamSerialized()` 精准区分「已交付工具的 MCP 通道提前断连」与「用户输入真正偏离」：命中前者时先 `drop` 内存 `live`（保留磁盘 `inFlight` 并授予同进程 `allowFreshRetry` 令牌）再 `abort` 旧回合，跳过无意义的 `cancelGraceMs` 等待并立即通过 `reset-fresh` 携带迟到结果续跑；旧回合后台 cancel 落定后自动静默关闭。
  - 同步收紧步间压缩 `session/fork` 守卫：要求源挂起回合同时满足 `awaitingToolResults && !hasDeferredEvents`，防止分叉已超时跑偏的脏源轨迹。
- **修复：`generate_image` 传入当前会话工作区参考图被误拒，并全链路改为按 DSH 会话动态解析工作区目录（fixes #29）**（[src/index.ts](../src/index.ts)、[src/session/adapter.ts](../src/session/adapter.ts)、[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/session-lifecycle.ts](../src/session/session-lifecycle.ts)、[src/session/round-orchestrator.ts](../src/session/round-orchestrator.ts)、[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/session/media-path-guard.ts](../src/session/media-path-guard.ts)、[src/session/transcript.ts](../src/session/transcript.ts)）：
  - 通过可选 `ctx.get('sessions')` + `ctx.get('workingDirectory')` 实时读取每个会话的权威工作区目录（优先 `workingDirectory.get(session)`，降级 `session.header.cwd` / `defaultDirectory`），不再在 DSH Desktop 或多工作区场景下误用宿主进程 `process.cwd()`。
  - 将 per-session `cwd` 贯穿 `SessionCoordinator`、ACP `session/new` / `session/resume` / `session/fork` / 压缩分叉与 `PromptTurn`（支持单回合工具续轮中途通过 `enter_worktree` 等切换目录的实时解析）；`matchNativeImageGeneration` 显式要求 `ImagePaths` 为绝对路径以防相对路径错误锚定到进程 `cwd`。
- **加固：共享链路多会话并发隔离与工具切空契约对齐**（[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/round-orchestrator.ts](../src/session/round-orchestrator.ts)）：
  - 新增 `hasOtherLiveSessionsOnLink()` 与 `#hasSiblingSessionOnLink()`，单会话取消宽限超时 `forceReclaim` 或异常终止时若同共享链路上仍有处于两轮间隙的空闲活会话，仅关闭故障会话而不误杀整条共享进程。
  - 从有工具回合显式切换为无工具回合（`live.usesTools && !needsTools`）时对称触发 `reset-fresh` 重建无 MCP 桥的新会话，避免旧工具目录残留触发权限拒绝。
- **验证**：`npm run check` 全绿（22 个测试文件，286 passed / 4 skipped），新增 #28/#29 与多会话隔离、禁工具重建全场景回归测试。

## 2.2.1 · 2026-12-15（适配 dsh-provider-ui@1.1.2）

- 将构建期依赖 `dsh-provider-ui` 从 `^1.1.1` 升级到 `^1.1.2`。
- 适配新版 `ComposerQuotaPill` 的 `miniBars` 内联迷你进度条（[src/client/quota-view.tsx](../src/client/quota-view.tsx)）：将当前模型组各额度桶（百分比桶、次数桶与禁用桶）映射为药丸内嵌进度条，并在 `unavailable` 态下隐藏进度条。
- 同步客户端源码注释、开发文档与测试版本引用，补充多桶 `miniBars` 渲染及 `dist/client.js` 打包冒烟断言。
- 验证：`npm run check` 全绿（22 个测试文件，281 passed / 4 skipped）。

## 2.2.0 · 2026-12-15（原生 Nano Banana 生图开关、瞬态注入退役复用修复与 PreToolUse 超时加固）

- **新功能：支持按需启用 `agy` 内置 Nano Banana（`generate_image`）生图能力**（closes #25，[src/settings.ts](../src/settings.ts)、[src/runtime/custom-agent.ts](../src/runtime/custom-agent.ts)、[src/session/media-path-guard.ts](../src/session/media-path-guard.ts)、[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/session/transcript.ts](../src/session/transcript.ts)、[src/client/settings/AdvancedTab.tsx](../src/client/settings/AdvancedTab.tsx)、[docs/claims.md](claims.md) #67）：
  - 新增配置项 `enableNativeImageGeneration`（默认 `false`，支持热更新并在设置页「高级」Tab 暴露开关），变更时通过 `retireIfRuntimeConfigChanged` 优雅退位旧托管 ACP 进程，零中断切换。
  - 开启后在托管 CustomAgent `dsh-bridge` 中显式暴露 `generate_image` 并在 `<dsh-tool-policy>` 中同步告知入参规范；三层 fail-closed 门禁始终生效：`hooks.json` 为 `read_file|view_file|generate_image` 挂载 `PreToolUse` (`force_ask`)，`matchNativeImageGeneration` 严格校验开关、`!oneShot`、`Prompt`、`ImageName` 安全文件名、7 种 `AspectRatio` 白名单及 `ImagePaths`（≤3 张、`realpath` containment 仅限当前工作区或本会话 `brain/<sessionId>/` 内图片）；同回合批准生图后仅解锁当前会话根目录生成图片的只读查看。
- **修复：容忍历史 `user` 瞬态 `notice`/`snapshot` 注入退役免触发冷重放**（fixes #26，[src/session/session-reuse.ts](../src/session/session-reuse.ts)、[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)）：
  - 新增 `isRetirableInjectedMessage()`，在跨进程主干对齐、内存逐条对齐、压缩真前缀校验与步间工具续轮中，除 `role: 'developer'` 外一并放行 `!isTurnDriverRequest()`、非 `compact-checkpoint` 且 `source.form ∈ {'notice', 'snapshot'}` 的历史 `user` 注入消息（如 `dsh-world` 自动联想与闹钟状态快照）经空 `system/message` 原地退役，避免误判前缀变化触发 `reset-fresh` 与 150 KB 冷重放截断。
  - 刻意保持 `form: 'recall'`（如停用/切换世界时撤回的记忆块）、`instructions`、`relay`、无 `form` 及真实用户/定时/IM/Webhook/子智能体消息锁在主干中，并继续严格拒绝改写旧内容与历史中间插项。
- **加固与兼容（`agy 1.5.31`）**：
  - 针对 `agy 1.5.25+`（`1.5.31` 二进制确认）将用户/工作区 `PreToolUse` hook 异常与超时改为 fail-open 的语义，把托管 `hooks.json` 的 `force-ask.mjs` / `deny-native.mjs` 超时上限由 `5s` 放宽至 `15s`（`MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC = 15`，[src/runtime/custom-agent.ts](../src/runtime/custom-agent.ts)），在极端高负载/冷启动抖动下避免误放行。
  - 核验 `agy 1.5.30 → 1.5.31` 全量反编译变更，确认现有协议与隔离策略完全兼容。
- **验证**：`npm run check` 全绿（`biome check` 114 文件 0 错、`tsc` 双配置 0 错、`dist/client.js` 构建通过、`vitest` 22/22 套件 280 passed / 4 skipped），并完成本机 `agy 1.5.31` 端到端真机回归验证（#26 瞬态通知退役后主干原位复用 + #25 `generate_image` 经 `PreToolUse` 与路径守卫放行并成功生图落盘）。

## 2.1.4 · 2026-12-15（升级 dsh-provider-ui@1.1.1）

- 将构建期依赖 `dsh-provider-ui` 从 `1.1.0` 升级到 `1.1.1`；新版的 `ModelList` 不再渲染模型 ID 小字行（`.dp2-model-row-id`）及对应样式。
- 同步源码注释、测试与开发文档中的版本引用，并在客户端回归中确认模型列表不再显示模型 ID 行。
- 验证：`npm run check` 全绿（22 个测试文件，276 passed / 4 skipped）。

## 2.1.3 · 2026-12-15（精简设置页说明文字）

- 移除 Antigravity 设置页的灰色辅助说明：页面与高级配置说明、模型列表提示、RT 导入说明、额度组模型列表说明及「套餐额度」小字；账号邮箱改为普通文本展示，保留状态提示、警告、额度百分比与重置时间。
- 验证：`npm run check` 全绿（22 个测试文件，276 passed / 4 skipped），客户端回归补充了说明文字已移除的断言。

## 2.1.2 · 2026-12-15（修复 remote.$mount 丢失 Cordis 上下文）

- 客户端 `mountAntigravityRemote` 改回 `ctx.remote.$mount(...)` 直接方法调用，保留 Cordis shadow context，修复网关 `mountContribution` 访问 `this.ctx.typert` 时触发 `cannot get property "typert" without inject` 导致 remote 挂载失败与账号列表不显示。
- 新增 [tests/client-remote-mount.test.ts](../tests/client-remote-mount.test.ts) 真实 Cordis traceable 代理回归测试。

## 2.1.1 · 2026-12-15（修复设置页 remote.antigravity 注入错误）

- `readRemoteFace` 仅使用 `ctx.get('remote.antigravity')` 查找服务，不再访问未声明的 `ctx.remote.antigravity` 属性，避免 Cordis 抛出 `cannot get property "remote.antigravity" without inject`。

## 2.1.0 · 2026-12-15（全量架构重构、契约审查修复与适配 `dsh-provider-ui@1.1.0`）

- **架构重构与工具链现代化**（`c2e4cf5` 及后续收口）：
  - 全仓解耦重组：`src/core/` 收口为唯一权威错误码注册表（`errors.ts` + `toLlmError`）、取消原语（`abort.ts`）与守卫（`guards.ts`）；`src/storage/` 收口原子写入（`atomic-fs.ts`）与目录读写锁（`dir-lock.ts`）；`src/session/`、`src/bridge/`、`src/runtime/`、`src/accounts/` 按职责拆分为薄外观 + 领域编排模块；`CatalogStore` 重构为单一 Per-Model 状态 Map（保持 `catalog.json` v3 兼容）。
  - 新增 Typert 流式事件通道 `watchEvents`（`mode: 'stream'`），实现账号/登录/额度变更实时广播，并在插件卸载/HMR 时通过实例级 `AbortController` 立即终止所有活跃流避免客户端假活。
  - 引入 Biome 2.6 + Rolldown 1.2 + GitHub Actions CI（[`.github/workflows/ci.yml`](../.github/workflows/ci.yml)），客户端打包改用 Rolldown 原生 `banner`/`footer` + `entryFileNames: 'client.js'` 输出精确对齐的 `dist/client.js.map`。
  - CLI 安装器（[src/runtime/agy-cli-install.ts](../src/runtime/agy-cli-install.ts)）升级为边下载边算 SHA-512 边解压落盘的流式低内存管线，并以「60s 无进展空闲超时 + 15 分钟总上限」双看门狗替代硬整包超时，确保 320+ MiB 官方安装包在慢网/代理下稳定下载且挂死即熔断。
- **Web Client 全面升级并适配 `dsh-provider-ui@1.1.0`**（[package.json](../package.json)、[src/client/index.tsx](../src/client/index.tsx)、[src/client/quota-view.tsx](../src/client/quota-view.tsx)、[src/client/i18n.ts](../src/client/i18n.ts)、[src/client/settings/](../src/client/settings/)）：
  - 对齐 `dsh-provider-ui@1.1.0` 严格槽位契约：`BoundSettingsPage` 采用联合类型 `DshSettingsPageProps`，`ClientCordisContext` 直接继承 `DshClientContext` 并补齐 `theme` + `uiResponsive` 注入声明；`AdvancedTab` 越界提示接入 `SettingsRow.noteTone="warn"`。
  - 修复 `ModelDirectoryStoreLike` 回归为真实 DSH `SnapshotStore` 的 `getSnapshot().current`；将 14 处已移除的 v0 `.dpui-*` 类名迁移至 `.dp2-field-label` / `.dp2-field-description`；接入全量 `UiProvider.messages` 中英文覆写；修复 `ComposerQuotaPill` 全禁用态锁死弹窗与 `DirtyBar` 无效草稿锁死「放弃修改」按钮的问题。
- **DSH 宿主与上游 `agy 1.5.30` 真实契约对齐**：
  - `LlmAdapter.stream()` 出口经 `toLlmError` 包装逃逸错误防止机器码被抹平为 `UNKNOWN`；`resolveModel`/`prepareCall`/`CatalogStore` 透传 `AbortSignal`；`CatalogStore.#ensureCacheLoaded()` 过滤空 `name` 与残缺 `thoughtLevel.options` 避免触发 DSH `INVALID_CATALOG` / `INVALID_MODEL_REASONING`。
  - `retry.ts` 同步匹配浏览器侧真实 `ClientRemoteService` 冲突报错（`already mounted` / `conflicts with an existing Remote namespace`）；`transcript.ts` / `session-reuse.ts` 兼容 `retry`、`session-auto-resume` 及纯子智能体会话 `agent-message`/`team-message`。
  - 按 `agy 1.5.30` 真实结构体修正 `extractAutoReviewMeta`（`{ decision, mode, trigger?: { type, detail? } }`）、收紧 MCP 直出工具名正则禁止 `.`（对齐 `shared.ValidateToolName`）、恢复 `session/set_config_option` 必填 `configOptions` 确认校验、修正 `onRequestPermission` 异常错误码为 `-32603`、补全 `SSH_CLIENT`/`SSH_TTY`/`ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_*` 环境变量墓碑、对齐相对 `--gemini-dir` 按 `$HOME` 解析与 `--cli_dir_name` 联动、修正 `agy login --status` 邮箱尾点正则。
- **验证**：`npm run check` 全绿零警告（`biome check` 113 文件 0 错 0 警、`tsc` 双配置 0 错、`dist/client.js` 构建与 sourcemap 校验通过、`vitest` 21/21 套件 275 passed）。

## 2.0.2 · 2026-12-13（修复 DSH 原地裁剪与步间阶段 2 压缩误触发 150 KB 冷重放截断）

- **修复：全链路精确识别 DSH 工具结果中段裁剪（`dsh-compaction-tool-result-pruner`）与图片卸载（`image/offload`），不再误杀在途或复用中的 ACP 会话**（[src/session/session-reuse.ts](../src/session/session-reuse.ts)、[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/session-store.ts](../src/session/session-store.ts)）：
  - DSH 压力压缩阶段 1 会在工具步间或跨轮原地将长 `tool/result` 中段替换为 `[... tool result middle pruned ...]`（以及 `image/offload` 单调添加 `offloaded: true`）；此前 `ContinuationState`、`evaluateRecordContinuity` 与 `evaluateCompactionForkSource` 做严格全文哈希对比，导致任何一次阶段 1 裁剪都会强杀持有完整上下文的 ACP 会话并退回 150 KB 冷重放硬截断，进而反复阻断正常的阶段 2 LLM 摘要压缩。
  - 新增 `historyMessageMatches`（校验同 `id / toolCallId / isError`、非文本块一致、头尾严格匹配原文本前后缀，兼容原文本含标记字面量）、内存 `LiveSession.sentMessages` 逐条对齐与持久化 `SessionMapEntry.coreSkeletonHash`（仅在确认存在真实裁剪或图片卸载痕迹时生效，普通内容篡改仍严格拒绝，向后兼容既有 `sessions.json`）。
  - 保持原 ACP 会话与 KV Cache 连续后，下一步 `agy` 上报真实远端 `usage`（仍超阈值），DSH 即可顺利进入阶段 2 LLM 摘要压缩。
- **修复：打通步间阶段 2 LLM 压缩与工具截断点的免冷重放 `session/fork`**（[src/session/adapter.ts](../src/session/adapter.ts)、[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/transcript.ts](../src/session/transcript.ts)、[docs/claims.md](../docs/claims.md) #66）：
  - 经 `agy 1.5.30` 反汇编与真机实测确认，源 ACP 会话挂起等待 MCP 工具回包（`checkpointDirty === false`）时支持只读 `session/fork` 完整继承当前回合已完成步骤且不破坏原挂起回合；`adapter.ts` 现仅在源回合正在流式输出时跳过分叉。
  - 新增 `isVerifiedSentPrefix` 精确验证保留近期尾巴时的真前缀，解决多步工具回合压缩截断点落在 `tool/result` 上被误拒回退冷重放的问题，并在 `buildCompactionDeltaPrompt` 中补充 `[tool-result:<id>]` 截断锚点及步间 `context-overflow` 未交付工具结果透传。
- **验证**：新增 [tests/session-core.test.ts](../tests/session-core.test.ts) 与 [tests/real-session-core.test.ts](../tests/real-session-core.test.ts) 回归用例；`npm run typecheck`、`npm run build`、`npm run test:fast`（14 套件 229/229）、`CI=true npm run check` 与真实 `agy 1.5.30` 步间裁剪 + 挂起态分叉实机测试全部通过。

## 2.0.1 · 2026-12-13（修正兼容性声明：`engines.node` 与 DSH 对齐、补全 `agy` 版本要求与豁免流程）

- **修正：`engines.node` 改为 `^24.22.3 || >=26.13.1`，与 DSH `0.3.0-rc.1` 自身的 Node 要求完全一致**（[package.json](../package.json)）：
  - 原写法 `>=24.22.3` 把 Node `25.x` 等奇数版也算作支持，而 DSH 自身在 `^24.22.3 || >=26.13.1` 之外根本不会启动，声明与事实不符；现改为逐字对齐宿主。
  - [tests/manifest-compat.test.ts](../tests/manifest-compat.test.ts) 为该范围补回归断言（接受 `24.22.3`/`24.99.9`/`26.13.1`/`27.0.0`，拒绝 `24.22.2`/`25.x`/`26.13.0`/`22.x`），并给测试内的区间求值器补上 `^a.b.c` 支持。
- **修正：README 兼容性说明重写为独立章节**（[README.md](../README.md)）：
  - 原来只是一句「`2.x` 起要求 DSH …、Node …，并对齐 React 19 与 `dsh-provider-ui@0.3.0`」的顺带说明，缺 `agy` CLI 版本这一最关键维度，还把构建期依赖 `dsh-provider-ui` 写成用户需要对齐的运行时要求（它其实已被打包进 `dist/client.js`，客户端只从宿主取 `react` 与 `react/jsx-runtime`）。
  - 现改为兼容表（DSH / Node / `agy` / React 与 `dsh-provider-ui`）+ 按版本分层的 `agy` 能力依赖 + 「不再支持」+「不满足要求时会发生什么」四段：给出 DSH 拒绝安装时的 `incompatible-version` 表现、`allow-version` 精确版本豁免与 `revoke-version` 收回命令。
  - 同时修掉降级命令漏写 `--profile <profile>` 的问题（`dsh plugin` 的第一个参数必须是 `--profile <name>`，原命令照抄无法执行）。
- **修正：`agy` 版本下限不再写成 `1.5.30`**（[README.md](../README.md)、[docs/claims.md](../docs/claims.md) #65）：
  - 复核本仓库 2026-12-07 实机抓取的 `agy 1.5.25` CLI 契约快照（`live/help-acp.txt`，与同批 `agy-contract-reference.json` 的 `agy_version: 1.5.25` 一致），其 `agy acp --help` 第 10 行已列出 `--cli_dir_name`；据此**插件无条件下发该参数并不要求 `1.5.30`**，`1.5.30` 的差异只在 `agy acp` 开始遵循 `settings.json` 的 `permissions`（见 #64）。
  - README 现表述为「实测基线 `1.5.30`，硬性下限 `1.5.25`」，并分层列出 `agy usage --json`（`1.5.22+`）、`session/fork`（`1.5.23+`）、`permissions` 隔离（`1.5.30+`）各自缺失时的影响；台账新增 #65 记录该实测证据。
- **精简**：[docs/reference.md](../docs/reference.md) 不再重复罗列版本要求，改为链接 README 的「兼容性」章节，避免两处口径漂移。
- **验证**：`npm run typecheck`、`npm run build`、`npm run test:fast`（14 套件 228/228）全绿通过。

## 2.0.0 · 2026-12-13（**破坏性**：升级至 DSH `>=0.3.0-rc.1`、React 19 与 `dsh-provider-ui@0.3.0`，不再兼容 DSH `0.2.x`）

> **升级提示**：本版删除了全部 DSH `0.2.x` 兼容分支。仍在 DSH `0.2.x` 上的环境请保持 `1.3.23`（`dsh plugin --profile <profile> add dsh-bundle-antigravity-acp@1.3.23`），升级到 DSH `>=0.3.0-rc.1` 后再安装 `2.x`。

- **清单与依赖**（[package.json](../package.json)、[package-lock.json](../package-lock.json)）：
  - `engines.node` 升至 `>=24.22.3`，`engines.dsh` 由 `0.2.x` 段改为 `>=0.3.0-rc.1 <0.4.0-0`；
  - `peerDependencies` 同步收口为 `@deepseek-ai/cordis >=4.2.0 <5` 与 `@deepseek-ai/dsh-{llm,subprocess,typert-protocol} >=0.3.0-rc.1 <0.4.0-0`；`@deepseek-ai/schemastery` 升至 `^3.20.0`；
  - 开发依赖升到 `@deepseek-ai/dsh-{llm,attachment,subprocess,typert-protocol,session}@0.3.0-rc.1`、`@deepseek-ai/cordis@4.2.0`、`react@19.3.1`、`@types/react@~19.3.3`、`react-test-renderer@19.3.1`、`@types/react-test-renderer@19.3.1` 与 `dsh-provider-ui@^0.3.0`。
- **Host：对齐 DSH 0.3.0 的 `BuiltinLlmFailureCode` 错误模型**（[src/runtime/abort.ts](../src/runtime/abort.ts)、[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/session/transcript.ts](../src/session/transcript.ts)、[src/session/model-router.ts](../src/session/model-router.ts)、[src/session/adapter.ts](../src/session/adapter.ts)、[src/session/session-lifecycle.ts](../src/session/session-lifecycle.ts)、[src/index.ts](../src/index.ts)）：
  - 取消与非支持内容改用 DSH 内置故障码 `ABORTED` / `UNSUPPORTED_CONTENT`（原 `AGY_ABORTED` / `AGY_UNSUPPORTED_CONTENT` 会绕过 `dsh-llm` 的取消态收尾与非文本内容拦截）；
  - 全部插件专有诊断码（`AGY_LINK_CLOSED`、`AGY_LAUNCH_FAILED`、`AGY_SESSION_UNRECOVERABLE`、`AGY_EFFORT_UNSUPPORTED`、`AGY_IMAGE_UNAVAILABLE`、`AGY_INVALID_IMAGE`、`AGY_NO_MODEL_SELECTOR`、`AGY_MODEL_SELECTION_MISMATCH`、`AGY_UNSUPPORTED_CAPABILITY` 等）统一改由 `LlmError.fromFailure({ message, code })` 构造，匹配 DSH 0.3.0 的失败码声明方式。
- **Host：移除事件强转并适配 0.3.0 Fork 语义**（[src/index.ts](../src/index.ts)）：
  - 引入 `@deepseek-ai/dsh-session` 类型声明后，`llm/models-updated` 与 `session/disposed` 均由 `as unknown` 强转改为原生类型安全调用；
  - 补充 DSH 0.3.0 Fork 行为说明：普通 fork 省略 `header.parentSession` 但保留 `isSeeded: true`（走平滑 `reset-fresh`），subagent / 侧边会话仍保留 `parentSession` 以触发 ACP `session/fork` 免冷重放。
- **Host：转发适配器对齐 `GenerateOptions<string>`**（[src/session/adapter.ts](../src/session/adapter.ts)、[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/session-lifecycle.ts](../src/session/session-lifecycle.ts)、[src/session/session-reuse.ts](../src/session/session-reuse.ts)）：按 DSH 0.3.0 `LlmRequestPurpose` 约束把 `GenerateOptions` 收窄为 `GenerateOptions<string>`。
- **Client：升级至 `dsh-provider-ui@0.3.0` + React 19 自动 JSX 运行时**（[tsconfig.client.json](../tsconfig.client.json)、[scripts/build-client.mjs](../scripts/build-client.mjs)、[src/client/index.tsx](../src/client/index.tsx)、[src/client/quota-view.tsx](../src/client/quota-view.tsx)）：
  - `tsconfig.client.json` 切换 `"jsx": "react-jsx"`；打包脚本改用 `runtime: 'automatic'`，把 React 19 共享模块表基线 `react` / `react/jsx-runtime` / `react-dom` / `react-dom/client` 全部声明为 `external`；
  - 删除 `dsh-provider-ui` 0.2.x 的可选 React 桥接（`setPortalRequire` / 打包包装中的 `__optionalRequire`、`__setOptionalRequire` 注入），`dist/client.js` 现仅外部依赖 `react` 与 `react/jsx-runtime`；
  - 额度药丸改用 DSH 0.3.0 全局标准槽位钩子 `useDocumentPortal` / `useDocumentViewport` 取 portal 与视口，不再自行按需 require React DOM；
  - 新增 `AntigravityNavIcon` 并经 `registerProviderSettings` 注册到 `settings.section.icon`，设置页侧栏显示 Provider 图标。
- **测试**（[tests/manifest-compat.test.ts](../tests/manifest-compat.test.ts)、[tests/client-bundle.test.ts](../tests/client-bundle.test.ts)、[tests/session-core.test.ts](../tests/session-core.test.ts)、[tests/real-session-core.test.ts](../tests/real-session-core.test.ts)）：
  - 兼容性断言改为覆盖 `0.3.x` 段并显式拒绝 `0.2.3-alpha.4`、`0.3.0-alpha.1`、`0.4.0-0`、`0.4.0`；
  - 客户端用例迁移到 React 19 的 `act`（自 `react` 导入并开启 `IS_REACT_ACT_ENVIRONMENT`），VM loader 提供 `react/jsx-runtime`，`settings.section.icon` 单独断言，并新增 `useDocumentPortal` / `useDocumentViewport` 与导航图标回归。
- **验证**：`npm run typecheck`（Host + Client 双 tsconfig，0 错误）、`npm run build`（`dist/client.js` 干净构建）与 `npm run test:fast`（14 套件 227/227）全绿通过；`tests/real-session-core.test.ts` 在本机真机凭据下 7/8 通过，唯一失败的跨账号排空用例经实测确认为本机第二个隔离账号被 Google 上游返回 403 停用申诉通告（插件已正确归类 `AGY_UPSTREAM_ERROR_NOTICE`），与本次适配无关。

## 1.3.23 · 2026-12-13（适配 `agy 1.5.30` 权限设置隔离、修复 #23 跨重启 `AGY_SESSION_UNRECOVERABLE` 锁死并合入 PR #24）

- **安全与兼容（`agy 1.5.30`）：通过 `--cli_dir_name dsh-bridge` 隔离 CLI 设置，阻断 `permissions` / `toolPermission` 绕过桥工具权限闸门**（[src/runtime/isolated-cli-settings.ts](../src/runtime/isolated-cli-settings.ts)、[src/runtime/binary.ts](../src/runtime/binary.ts)、[src/runtime/acp-runtime.ts](../src/runtime/acp-runtime.ts)）：
  - 真机实测确认 `agy 1.5.30` 修复 `agy acp` 忽略 `settings.json` 的 `permissions` 规则后，用户 `permissions.allow`（如 `mcp(...)`）与 `toolPermission: "always-proceed"` 均可跳过 `session/request_permission` 绕过插件桥工具闸门，`permissions.deny` 则静默拦截桥工具；
  - 新增 `ensureIsolatedCliSettings()`：以只读方式读取用户 `settings.json`，剔除 `permissions` 与 `toolPermission` 并保留其余字段（`trustedWorkspaces`、`customModels`、`auth` 等），原子写入 `<appDataDir>/dsh-bridge/settings.json`（不修改用户原文件）；启动时下发 `--cli_dir_name dsh-bridge`（遵循隔离账号 `--gemini-dir`/`--app-data-dir` 后者胜出语义），写入失败即 fail-closed 阻断启动；登记 [docs/claims.md](../docs/claims.md) #64。
- **修复：为全部 `reset-fresh` 与 `-32002` 路径落盘 `resetPending: true` 占位，消除瞬态失败叠加重启后的永久 `AGY_SESSION_UNRECOVERABLE` 死锁（#23）**（[src/session/session-store.ts](../src/session/session-store.ts)、[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/adapter.ts](../src/session/adapter.ts)、[src/session/session-lifecycle.ts](../src/session/session-lifecycle.ts)）：
  - `SessionMapEntry` 新增向后兼容可选字段 `resetPending?: boolean`（维持 `format: 3`），`SessionCoordinator` 新增 `markResetPending()` 与 `flushStore()`，替换 `decide()`、`set_config_option(-32002)`、`onTerminate(-32002)`、`buildFullPrompt()` 失败及 `session/resume(-32002)` 等全部 8 处提前删盘路径；
  - `evaluateRecordContinuity()` 命中 `resetPending: true` 直接走 `reset-fresh` 自愈，`evaluateCompactionForkSource()` 与分叉父会话检查自动跳过该标记，直至后续 `openNew()` 成功并推进回合后覆写清除。
- **新增（PR #24，感谢 `@Rutarosha`）：`showComposerQuota` 热更新开关与防竞态加固**（[src/settings.ts](../src/settings.ts)、[src/client/quota-view.tsx](../src/client/quota-view.tsx)、[src/client/remote.ts](../src/client/remote.ts)、[src/client/settings/AdvancedTab.tsx](../src/client/settings/AdvancedTab.tsx)、[src/client/settings/SettingsCard.tsx](../src/client/settings/SettingsCard.tsx)、[docs/configuration.md](../docs/configuration.md)）：
  - 新增 `showComposerQuota`（默认 `true`，加入 `LIVE_SETTING_KEYS`），关闭后隐藏对话输入框右侧额度药丸并停止其 5 分钟后台轮询，不影响设置页账号卡片与外部插件读取额度；
  - 为 `AgYQuotaPill` 的 `syncFromSettings()` 补齐递增 `syncSeq` 保护，防止乱序返回的老 `settings.describe()` 响应回写覆盖更新的开关状态。
- **验证**：[tests/runtime-proxy-env.test.ts](../tests/runtime-proxy-env.test.ts)、[tests/session-core.test.ts](../tests/session-core.test.ts)、[tests/client-bundle.test.ts](../tests/client-bundle.test.ts) 与 [tests/settings-and-shared.test.ts](../tests/settings-and-shared.test.ts) 补齐全部回归单测；`npm run typecheck`、`npm run build`、`npm run test:fast`（14 套件 226/226）、`agy 1.5.30` 真机 E2E 矩阵与 `real-restart-resume` 全绿通过。

## 1.3.22 · 2026-12-12（修复 #22：对外上报上下文窗口对齐 `agy acp` 实测 512K 红线）

- **优化：将上报给 DSH 的模型上下文窗口按 `agy acp` 实际 `512,000` 上限封顶（#22）**（[src/session/catalog-store.ts](../src/session/catalog-store.ts)）：
  - 鉴于 `agy acp`（实测至 `1.5.29`）对标称 1M 的 Gemini 内部固定在 `512,000` 触发静默 `CORTEX_STEP_TYPE_CHECKPOINT` 重置且不认 `AGY_CLI_AUTO_COMPACT_OVERRIDE`，在 `CatalogStore.resolveModel()` 对外上报 `context.contextWindow` 时直接按 `AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW = 512_000` 封顶（同步更新 Gemini 兜底默认值为 `512_000`）；
  - 不影响 Claude 200K / 128K 等较小窗口模型，同时 `catalog.json` 仍保留上游原始观测值以便未来上游放开 1M 限制时一键恢复；零额外配置负担，使 DSH 上下文水位与自动压缩（含 `session/fork` 压缩路径）开箱即对齐真实 512K 红线。
- **验证**：更新 [docs/claims.md](../docs/claims.md) #46 与 [tests/session-core.test.ts](../tests/session-core.test.ts) 回归单测；`npm run typecheck`、`npm run build`、`npm run test:fast`（14 套件 219/219）全绿通过。

## 1.3.21 · 2026-12-12（修复 #21：全面拦截 `Individual quota reached` 等额度耗尽通告返回标准 `QUOTA` 码并补齐 DSH `/goal` 来源适配）

- **修复：全面拦截 `agy acp` 额度耗尽/过载通告并对齐 DSH 标准 `QUOTA` 错误码（#21）**（[src/session/turn-runner.ts](../src/session/turn-runner.ts)）：
  - 反汇编 `agy 1.5.29` 的 `cli/acp/server.(*Server).sendStepUpdatesForGen` 确认其将所有可见 `ERROR_MESSAGE` step 格式化为 `\n⚠ %s\n` 普通文本并以 `stopReason: "end_turn"` 结束；此前插件仅匹配 `5-hour usage limit reached`，漏判 `Individual quota reached` 导致返回 `finish.reason.kind === 'stop'`，致使 DSH `/goal` 在额度耗尽后无法触发 `agent/error` 停机、在数分钟内高频空转近 200 次触发上游反滥用风控；
  - 新增 `classifyUpstreamErrorNotice()`，统一识别 `Individual quota reached`、`5-hour (third-party) usage limit reached`、`Quota/Usage limit reached`、`You have exhausted your quota`、`Out of AI credits`、`Organization prepaid AI credits`、`RESOURCE_EXHAUSTED (code 429): quota` 及泛化单行 `⚠` 额度/积分耗尽通告，统一失败并返回 DSH 标准 `QUOTA` 码（不在 `DEFAULT_RETRYABLE_CODES` 中，既不盲目重试又立即经 `agent/error` disarm `/goal`）；同步拦截高流量过载单行 `⚠` 通告，保留多行回复与含工具调用步骤防误伤守卫。
- **适配：将 DSH `/goal` 续轮来源纳入 `DIRECT_REQUEST_SOURCE_KINDS`（#21）**（[src/session/message-source.ts](../src/session/message-source.ts)）：
  - 将 `'goal'` 加入 `DIRECT_REQUEST_SOURCE_KINDS`，使 `source.kind === 'goal'` 的续轮消息在 `ContinuationState.isHostContext()`、`incrementalMessages()`、`latestUserRequest()`、`fitMessagesToBudget()` 与 `hasMatchingLateToolResults()` 中与 `user`/`schedule`/`im`/`webhook` 一致处理。
- **台账与验证**：登记 [docs/claims.md](../docs/claims.md) #63（`sendStepUpdatesForGen` `\n⚠ %s\n` 与 `agy` 内部实验性 `GoalStopHook` 反汇编实证）；[tests/tool-schema-and-refusal.test.ts](../tests/tool-schema-and-refusal.test.ts) 与 [tests/session-core.test.ts](../tests/session-core.test.ts) 补齐全部回归单测；`npm run typecheck`、`npm run build`、`npm run test:fast`（14 套件 219/219）全绿通过。

## 1.3.20 · 2026-12-11（全仓深度回溯审计 P1/P2/P3 全量加固与适配 `antigravity-cli 1.5.29`）

- **适配 `antigravity-cli 1.5.29`**：
  - **计次型额度桶支持**（[src/shared/rpc-contract.ts](../src/shared/rpc-contract.ts)、[src/runtime/agy-cli.ts](../src/runtime/agy-cli.ts)、[src/client/quota-view.tsx](../src/client/quota-view.tsx)、[src/client/i18n.ts](../src/client/i18n.ts)）：`QuotaBucket` 新增可选 `remainingAmount`，`parseAgyUsage` 解析 `remaining_amount`（保留缺省字段不伪造 `0%` 的行为）；额度详情与输入框药丸在无 `remaining_fraction` 时按中英文展示「剩余 N」/「N remaining」并在余量为 `0` 时触发告警色。
  - **offload 图片权限路径防御纵深**（[src/session/permission.ts](../src/session/permission.ts)）：对齐 `1.5.29` Windows 与符号链接校验标准，在 `matchOffloadedMediaRead` 显式拒绝控制字符、Windows 设备前缀（`\\?\`、`\\.\`）、NTFS Alternate Data Streams（非盘符冒号）、尾部点/空格段以及双斜杠盘符 URI（`file://C:/...`）；`resolveForContainment` 对 `ELOOP` / 权限错误、悬空符号链接与符号链接祖先逃逸全部 fail-closed 拒绝。
  - **实测台账同步**（[docs/claims.md](claims.md)）：补充登记 #62 `agy 1.5.29` 核查结论。
- **加固（Batch 1）：系统性修复历史回溯审计确认的全部 12 项 P1 严重缺陷并补齐回归测试**：
  - **会话状态机与持久化**（[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/adapter.ts](../src/session/adapter.ts)、[src/session/session-lifecycle.ts](../src/session/session-lifecycle.ts)、[src/session/session-reuse.ts](../src/session/session-reuse.ts)、[src/session/turn-runner.ts](../src/session/turn-runner.ts)）：
    - `SessionCoordinator.advance()` 将 `this.#live.get(live.key) !== live` 身份守卫移至首行并在 `outcome === 'failed'` 时保留磁盘 `inFlight: true`（不覆写 `onTerminate` 的容错清理），消除同进程与跨重启永久 `AGY_SESSION_UNRECOVERABLE` 死锁；
    - 消费者提前关闭流（`for await` break）的 `turn.abort()` 下沉至 `#runNewRound` / `#runContinuation` 内部 `finally`，未 `advance` 时丢弃旧内存句柄（防下轮重复投递）并在延迟取消落定后静默关闭旧会话；统一一次性会话清理路径（覆盖提前关流、prompt 构造失败及 `openNew`/`forkEphemeral` 失败重试）；`promptStarted === false` 时中止不发无效 `session/cancel` 且不误杀共享链路；
    - `evaluateCompactionForkSource()` 拒绝 `record.cancelled === true`，对 `shadowedPrefix.length < record.sentCount` 先核验 `developer` 退休再合并连续 `assistant` 校验 `turnMessageIds` 与 `compact-checkpoint` 锚点，防止重启后二次压缩误分叉过期源会话；`PromptTurn.resume()` 重置 `#lastMessageId` 防止多步工具续轮分叉点错位；
    - `ContinuationState.#knownIds` 过滤空串 `""`；新增 `extractTrailingToolBatch()` 跨越并行工具结果间穿插的宿主通知并完整透传；
    - `reuse` 路径无条件调用 `activateRound(tools, bridgeOwner)`、`#prepareBridgeRegistration` 在空工具集时 `invalidateScope()`，杜绝禁工具回合残留上一轮 MCP 工具权限。
  - **安全边界、进程启动与 OOM 防护**（[src/runtime/acp-runtime.ts](../src/runtime/acp-runtime.ts)、[src/session/permission.ts](../src/session/permission.ts)、[src/runtime/custom-agent.ts](../src/runtime/custom-agent.ts)、[src/bridge/mcp-bridge.ts](../src/bridge/mcp-bridge.ts)、[src/runtime/agy-cli-install.ts](../src/runtime/agy-cli-install.ts)）：
    - `AcpRuntimeManager` 解除一次性启动 `launchSignal` 与常驻子进程的永久绑定，新增 `InflightLaunch.settled` 标记与 `initialize()` 后中止复检，消除单方等待取消反向击杀已上线共享进程或发布僵尸进程的微任务竞态；
    - Issue #13 安全边界全部收紧为 fail-closed：`ensureManagedCustomAgent` 失败默认抛错阻断启动（不静默降级默认 Agent），`isInsideBrainSteps()` 在 `allowedBrainRoots` 为空时返回 `false`，`custom-agent.ts` 改用 `writeAtomicText` 原子写入 `hooks.json`/`agent.md`；
    - OTel `/v1/traces` 的 `gunzipSync` 增加 `maxOutputLength: OTEL_MAX_BODY_BYTES`（超限返 `413`），`agy-cli-install.ts` 同类路径增加 `MAX_BINARY_UNCOMPRESSED_BYTES`（`1 GiB`）解压上限。
  - **Host HMR、客户端世代守卫与账号生命周期**（[src/remote/service.ts](../src/remote/service.ts)、[src/client/remote.ts](../src/client/remote.ts)、[src/accounts/manager.ts](../src/accounts/manager.ts)、[src/index.ts](../src/index.ts)、[src/runtime/acp-runtime.ts](../src/runtime/acp-runtime.ts)）：
    - `AntigravityRemoteService` 区分首次同步注册与 `setTimeout` 异步重试，异步重试遇非冲突错误记 warn 并停止重试，不再抛 `uncaughtException` 击穿 Host；
    - 客户端 `remote.ts` 为 `listAccounts()` 增加 `accountsEpoch` 世代守卫，并在 `activateAccount`/`removeAccount` 入口立即失效 `currentQuotaEpoch` 与缓存，消除慢探针倒退活跃账号及冷启药丸额度串台；
    - `AccountsManager.finishLogin` 与 `importRefreshToken` 将 `refreshSystemReady(true)` 提前到 `replaceAccountDir` 之前并在每次 `await` 后复检取消/切锁/卸载/删号，新增 `ActiveImport` 取消跟踪与移入后回滚清理；
    - 新增 `beforeReplaceOrRemoveAccountDir` 钩子与 `AcpRuntimeManager.retireForAccount()`（跟踪 `#recycling` 真正等待子进程退出），在重登替换或删除隔离账号目录前先退位并回收该账号 ACP 进程释放 Windows 文件句柄。
- **加固（Batch 2 + 3）：清零历史回溯审计剩余全部 P2（18 项）与 P3（8 项）边界缺陷并补齐回归测试**：
  - **会话/目录/OTel**（[src/session/adapter.ts](../src/session/adapter.ts)、[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/session-lifecycle.ts](../src/session/session-lifecycle.ts)、[src/session/session-reuse.ts](../src/session/session-reuse.ts)、[src/session/transcript.ts](../src/session/transcript.ts)、[src/session/turn-registry.ts](../src/session/turn-registry.ts)、[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/session/usage-accounting.ts](../src/session/usage-accounting.ts)、[src/session/catalog-store.ts](../src/session/catalog-store.ts)）：
    - `#runContinuation` 入口即置 `checkpointDirty = true`、`onTerminate` 调 `markCancelled` 加 `checkpointDirty === false` 守卫；`session/resume` 遇 `-32002` 与 `openNew`/`buildFullPrompt` 瞬态失败保留 `allowFreshRetry`；
    - `fitMessagesToBudget` 在无直接用户请求时锚定最后一条 `user`/`assistant` 防清空对话；`incrementalMessages` 统一改用 `isDirectUserRequest`；
    - seeded `fork` 补齐父会话活跃/取消/`#pendingCloses` 守卫；`TurnRegistry` 宽限强回收期间不被 `settled()` 抢跑且 `dispose()` 解除全部挂起等待；`PromptTurn.resume()` 重置 `#hasOutput`/`#nativeRefusals` 捕获续轮空回复；
    - OTel `noteOtelUsage` 拦截晚到单步 span（`generatorIndex === 0`）防劫持 `#executionId`，`#handleOtelUsage` 活跃回合被拒 span 不再倒灌覆盖 `lastContextTokens`；
    - `CatalogStore` 强制刷新同步裁剪 `#modelThoughtLevels`/`#contextWindows` 并复检 `#cliEpoch`，`refreshCliModels(true)` 不再降级并入 `force=false`，`clearCliModels()` 经 `#cliRefreshRequested` 解耦 `#hasDiskCache` 触发重并集；`discoverModels` 收缩补标 `configDirty` 并按账号中止旧探针；`registerResumed`/`registerForked` 同步清理 `#compactionPendingReset`。
  - **MCP 桥/协议/脱敏/运行时**（[src/bridge/mcp-bridge.ts](../src/bridge/mcp-bridge.ts)、[src/protocol/agent-link.ts](../src/protocol/agent-link.ts)、[src/runtime/redact.ts](../src/runtime/redact.ts)、[src/runtime/acp-runtime.ts](../src/runtime/acp-runtime.ts)、[src/runtime/agy-cli.ts](../src/runtime/agy-cli.ts)、[src/runtime/custom-agent.ts](../src/runtime/custom-agent.ts)、[src/runtime/process-env.ts](../src/runtime/process-env.ts)、[src/runtime/agy-cli-install.ts](../src/runtime/agy-cli-install.ts)）：
    - `McpToolBridge` 校验 `generation`/`#closed` 防僵尸通道回插，`bridge.close()` 统一取消并等待 `setImmediate` 延迟关闭通道；`deliverResults` 批前同步摘除整批 `pending` 并仅在 `sendNotification` 成功后推进 `lastNotifiedVersion`；
    - `AgentLink.request()` 单方 `signal` 极早 abort 不再误关共享链路；
    - `redactSensitiveText` 补齐 `\u0026` 参数与 `Basic` 代理头脱敏，全仓 9 处错误尾部截取统一改为先脱敏再 `.slice`；
    - `custom-agent.ts` 引入平台安全 `quoteShellExecutable`（POSIX 单引号 / Windows 双引号不翻倍 UNC 反斜杠）；`buildSubprocessEnv` 修复 Windows `Path` 大小写转发与空白 `proxyUrl` 回退；`resolveAgyCliTarget()` 自动探测 `android` 与 Linux `musl`。
  - **工具 Schema/预算与权限**（[src/session/tool-schema.ts](../src/session/tool-schema.ts)、[src/session/tool-args.ts](../src/session/tool-args.ts)、[src/session/permission.ts](../src/session/permission.ts)）：
    - `sanitizeRe2Pattern` 收紧 Go RE2 ∩ ECMA-262 严格白名单（空字符类、`\letter`、`\xHH`、`{n,m} <= 1000`、简写范围与 Unicode 属性）；`mergeAllOfBranches` 保留全部合法关键字并递归合并同名属性；支持 `"#"`/RFC 6901 URI 解码并彻底清除未解析 `$ref`；可空枚举 `[enum, null]` 折叠追加 `null`；
    - `planExposedTools` 动态按实际 `buildRouterToolSchema` 估算路由工具字节/token，且 `forcedRoutedIndices.size > 0` 时严格校验 `hardTokens`；
    - `stripFileScheme` 捕获 `URIError` 并拒绝非空/非 `localhost` 主机回退。
  - **账号/额度/存储与客户端 UI**（[src/accounts/agy-auth-driver.ts](../src/accounts/agy-auth-driver.ts)、[src/accounts/manager.ts](../src/accounts/manager.ts)、[src/remote/service.ts](../src/remote/service.ts)、[src/index.ts](../src/index.ts)、[src/client/quota-view.tsx](../src/client/quota-view.tsx)、[src/client/settings/AccountsTab.tsx](../src/client/settings/AccountsTab.tsx)、[src/client/settings/AdvancedTab.tsx](../src/client/settings/AdvancedTab.tsx)、[src/client/settings/SettingsCard.tsx](../src/client/settings/SettingsCard.tsx)）：
    - `startInteractiveLogin` 支持 `AbortSignal` 使占位期取消/删号/卸载立即终止子进程；`startLogin` 入口补 `syncFromDisk()`；系统账号登出清空 `systemEmail`；
    - `readQuota`/`finalizeQuota` 校验 `account.revision` 防原地重登窗口返回旧额度；`getStorageStats` 等锁后复核活跃账号，并与 `ephemeralCleaner` 共享 `withStorageDirLock` 目录互斥；`installCli` 成功后刷新模型目录缓存；
    - 客户端修复药丸切 Provider 漏清零、`AccountQuotaBlock` 重登不刷、`refreshing` 按钮并发静默刷新卡死、`AdvancedTab` 后台切号统计陈旧及 `SettingsCard` 报错清空模型列表。
- **台账与验证**：登记 [docs/claims.md](../docs/claims.md) #62（`agy 1.5.29` 实测台账）；`npm run typecheck`、`npm run build` 与 `npm run test:fast`（14 套件 217/217 全绿）通过。

## 1.3.19 · 2026-12-11（合并 PR #20：收紧迟到工具结果校验、请求来源统一、冷重放整批工具结果保护与取消/重置边界）

- **加固：合并 PR #20 收紧迟到工具结果校验、请求来源统一、冷重放整批工具结果保护与取消/重置边界**（[src/session/message-source.ts](../src/session/message-source.ts)、[src/session/session-reuse.ts](../src/session/session-reuse.ts)、[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/adapter.ts](../src/session/adapter.ts)、[src/session/transcript.ts](../src/session/transcript.ts)、[src/session/turn-registry.ts](../src/session/turn-registry.ts)、[src/bridge/mcp-bridge.ts](../src/bridge/mcp-bridge.ts)）：
  - 新增 `hasMatchingLateToolResults()`，对静态映射中出现迟到 `role: 'tool'` 的场景严格校验 `outputHash` 与工具调用 ID 一一对应完整后再走 `reset-fresh`，孤儿/重复/缺失/跨真实请求的结果继续拒绝；
  - 抽取统一 `isDirectUserRequest()` 供 `latestUserRequest()`、`hasMatchingLateToolResults()` 与 `ContinuationState.isHostContext()` 共用，`schedule` / `im` / `webhook` 与 `user` 一致打断活动工具续轮，宿主上下文通知仍透传；
  - `fitMessagesToBudget()` 改为保护当前请求最后一条 `assistant` 之后的整批工具结果，避免并行多工具结果在冷重放超预算时提前省略同批次前序结果；
  - 确认 `reset-fresh` 后显式 `invalidateScope()` 覆盖空工具集（`tools=[]`）场景，`#closeScopeChannels()` 延后一轮 `setImmediate` 关闭旧传输让挂起调用先收到错误响应；
  - 新增 `checkpointDirty` 保护延迟取消确认的落盘时机，并将 `delete live.cancelled` 移至 `markInFlightBeforePrompt()`（新 prompt 起点），避免排队中的工具交付覆盖本轮取消标记；同时保留 `v1.3.18` 的后台提前落定即时清理策略（工具挂起期间上游提前结束 `session/prompt` 时绝不清除磁盘 `inFlight`，立刻回收 `TurnRegistry` 防止 `isLinkBusy` 泄漏并关闭已分叉旧 ACP 会话，避免无 `tool` 结果时误复用分叉会话）。
- **台账与验证**：整合 PR #20 真实故障现场 SQLite 超时证据至 [docs/claims.md](../docs/claims.md) #61；[tests/session-core.test.ts](../tests/session-core.test.ts) 补齐迟到工具结果严格校验、请求来源统一、预算整批保护、取消/settle 交错及防分叉复用回归；`npm run typecheck`、`npm run build`、`npm run test:fast`（14 套件 182/182）及 `npm run test:real`（`tests/real-session-core.test.ts` 8/8）全绿通过。

## 1.3.18 · 2026-12-11（修复 #19 工具长挂起超时后触发 `AGY_SESSION_UNRECOVERABLE` 永久锁死与句柄泄漏）

- **修复：等待 `ask_user_question` 或沙箱审批超过数分钟后触发 `AGY_SESSION_UNRECOVERABLE` 导致会话永久锁死（#19）**（[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/adapter.ts](../src/session/adapter.ts)、[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/bridge/mcp-bridge.ts](../src/bridge/mcp-bridge.ts)）：
  - 反汇编 `agy 1.5.28` 确认其 `mcpcore.(*McpClientSessionInstance).callToolMCP` 在 `TimeoutSeconds == 0` 时硬编码 180 秒（3 分钟）超时且 ACP `mcpServers` 不支持透传超时字段，超时后上游会提前以 `end_turn` 结束该次 `session/prompt`；
  - 将 `evaluateRecordContinuity` 中「新增消息包含未匹配的工具结果（`role: 'tool'`）」从 `unrecoverable` 改为 `reset-fresh`，丢弃已分叉旧映射并带完整历史重建 ACP 会话无缝续跑，彻底消除会话永久死锁；
  - 在 `AntigravityAcpAdapter` 的 `onPromptSettled` 与 `#streamSerialized` 中补充后台提前落定清理：当工具挂起期间上游 `session/prompt` 提前结束时，立即执行 `cleanupActive` 回收 `#turnsBySession` / `#turnsByKey` 与 `unsubBridge`（避免 `isLinkBusy` 永久为 `true` 阻塞空闲回收和切账号排空）、释放悬空 MCP `pending`、静默关闭已分叉旧 ACP 会话，并仅移除内存句柄（保留磁盘 `inFlight: true` 且标记允许同进程 `reset-fresh` 重建）；
  - 在 `McpToolBridge` 的 `createServer(...)` 后设置 `http.requestTimeout = 0`，禁用 Node 默认 5 分钟请求超时，避免误断长挂起 loopback MCP 连接。
- **台账与验证**：登记 [docs/claims.md](../docs/claims.md) #61（`agy 1.5.28` MCP `CallTool` 180 秒默认超时实测）；[tests/session-core.test.ts](../tests/session-core.test.ts) 与 [tests/mcp-bridge-concurrency.test.ts](../tests/mcp-bridge-concurrency.test.ts) 补齐端到端回归与 `requestTimeout === 0` 单测；`npm run typecheck`、`npm run build`、`npm run test:fast`（14 套件 160/160）及 `npm run test:real`（`tests/real-session-core.test.ts` 8/8）全绿通过。

## 1.3.17 · 2026-12-10（修复 #18 Windows 交互登录重复弹浏览器、`&` 截断及隔离环境冷启动损坏浏览器配置）

- **修复：抑制 `agy acp --login` 在隔离环境中自动拉起浏览器，并移除宿主侧 `openExternalUrl`（#18）**（[src/accounts/agy-auth-driver.ts](../src/accounts/agy-auth-driver.ts)、[src/index.ts](../src/index.ts)）：
  - 在 `startInteractiveLogin` 启动 `agy acp --login` 子进程时注入 `SSH_CONNECTION=1`（对应 `agy` `oauthMethod.StartInteractive` 原生无头判断，兼容 `agy 1.5.21–1.5.28`），彻底抑制 `agy` 在覆写 `HOME`/`USERPROFILE` 与临时 `TEMP`/`TMP` 的半隔离环境中调用 `rundll32`/`xdg-open`/`open` 冷启动默认浏览器；
  - 移除 [src/index.ts](../src/index.ts) 中的宿主侧 `openExternalUrl`（原 Windows 下 `cmd /c start "" <url>` 会因未转义 `&` 截断 OAuth 参数报错，且经 DSH Windows Job Object 带 5 秒超时强杀冷启浏览器导致配置异常退出与 Cookie/登录态丢失），改为完全由设置页现成外链「打开 Google 授权页面」与「复制授权链接」触发（Electron `shell.openExternal` 或远程用户本地浏览器），同步改善远程 Web 部署体验。
- **台账与验证**：登记 [docs/claims.md](../docs/claims.md) #60（反汇编 + `agy 1.5.28` 伪造 `xdg-open` shim 实机对照探针）；[tests/auth-and-accounts.test.ts](../tests/auth-and-accounts.test.ts) 新增 `SSH_CONNECTION=1` 注入单测；`npm run typecheck`、`npm run build` 与 `npm run test:fast`（14 套件 158/158，含 `tests/auth-and-accounts.test.ts` 与 `tests/client-bundle.test.ts` 真机用例）全绿通过。

## 1.3.16 · 2026-12-10（适配 `agy 1.5.28` 逐轮精确分叉与 `agy login --status` 快速账号探测）

- **优化：接入 `agy 1.5.28+` `messageId` 与 `_meta.jetbrains.air.fork` 实现带尾巴压缩服务端精确截断**（[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/session/session-store.ts](../src/session/session-store.ts)、[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/session-lifecycle.ts](../src/session/session-lifecycle.ts)、[src/session/adapter.ts](../src/session/adapter.ts)）：
  - `PromptTurn` 捕获 `agent_message_chunk` / `agent_thought_chunk` 上的 `messageId`（`step-<N>`），`SessionCoordinator` 与 `sessions.json` 按 `outputHash -> messageId` 持久化最近 64 轮映射；
  - 当 `purpose === 'compaction'` 保留近期尾巴（`shadowedPrefix.length < record.sentCount`）且截断点命中历史 `assistant` 回复的 `messageId` 时，在 `session/fork` 的 `_meta` 中透传 `jetbrains.air.fork: { messageId }`（与 `_meta.antigravity.systemPrompt.append` 共存）由服务端精确硬截断尾部对话，并直接省略 `<dsh-compaction-scope>` 软提示；若过期 ID 被拒（`-32602`）则平滑回退冷重放且绝不删除源映射；旧版 `agy < 1.5.28` 自动保持原路径无影响。
- **优化：账号登录态与邮箱探测优先走 `agy 1.5.28+` 顶层 `agy login --status`**（[src/accounts/agy-auth-driver.ts](../src/accounts/agy-auth-driver.ts)）：
  - 通过 `HOME` + `ANTIGRAVITY_GEMINI_DIR` + `ANTIGRAVITY_APP_DATA_DIR` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 严格隔离调用 `agy login --status`（在线 OAuth 校验并直接解析 `Signed in as <email>`，免起完整 ACP 进程，真机探测耗时从 ~6–8s 降至 ~2.7s）；旧版 CLI（`<1.5.28`）报未知子命令时自动无缝降级回 `agy acp --log-file` 探测。
- **台账与验证**：新增 [docs/claims.md](../docs/claims.md) #58–#59 真机实测断言；补齐 [tests/session-core.test.ts](../tests/session-core.test.ts) 与 [tests/real-session-core.test.ts](../tests/real-session-core.test.ts) 服务端截断压缩单测/真机端到端回归；`npm run typecheck`、`npm run build`、`npm run test:fast`（14 套件 157/157）、`tests/real-session-core.test.ts`（8/8）、`tests/integration-real-agent.test.ts`（8/8）及 `tests/real-usage-accounting.test.ts`（2/2）均在本机 `agy 1.5.28` 全绿通过。

## 1.3.15 · 2026-12-09（修复 #17 跨重启 `callId` 撞号、上下文压缩 `session/fork` 免重放 #16 与 `agy 1.5.27` 适配）

- **修复：MCP 桥重建/重启后 `#callSeq` 归零导致 `callId` 撞号引发 DSH 历史会话重放报 `corrupt`（#17）**（[src/bridge/mcp-bridge.ts](../src/bridge/mcp-bridge.ts)、[tests/mcp-bridge-concurrency.test.ts](../tests/mcp-bridge-concurrency.test.ts)）：
  - 为 `McpToolBridge` 构造时生成实例级 48-bit 随机前缀 `#instanceId = randomBytes(6).toString('hex')`，`callId` 格式升级为 `dsh-tools-<12位hex>-<seq>`（总长约 24–28 字符，兼顾跨进程/跨 HMR 重载防碰撞与 OpenAI 等跨 Provider 重放 40 字符上限）；
  - 补充跨实例重启 `callId` 全局唯一性与长度合规单测。
- **优化：上下文压缩（`purpose === 'compaction'`）优先走 `session/fork` 免冷重放，避免长对话 150 KB 截断（#16）**（[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/session-lifecycle.ts](../src/session/session-lifecycle.ts)、[src/session/transcript.ts](../src/session/transcript.ts)、[src/session/adapter.ts](../src/session/adapter.ts)）：
  - 复用 `session/fork`（`mcpServers: []` + 重注 `_meta.antigravity.systemPrompt.append`）与 `onEphemeralSessionClosed` 清理基础设施，在源会话空闲且前缀连续时免冷重放发送压缩指令，保留近期尾巴时附带 `<dsh-compaction-scope>` 截断锚点；
  - 严格校验外源 provider 回复与 `sentCount` 之后未见过的新增量消息（仅放行匹配 `outputHash` 的源会话回复），遇到连续二次压缩、源会话在途、`UNSUPPORTED_CAPABILITY` 或 `-32002` 时平滑回退冷重放且绝不触碰源会话持久化映射。
- **适配：`agy 1.5.27` 残余原生工具 `PreToolUse` 封堵与定时任务冷重放请求识别**（[src/runtime/custom-agent.ts](../src/runtime/custom-agent.ts)、[src/session/transcript.ts](../src/session/transcript.ts)、[docs/claims.md](../docs/claims.md)）：
  - 借助 `agy 1.5.27` 对无静态权限资源工具生效的 `PreToolUse` 修复，在托管 `dsh-bridge` 的 `hooks.json` 中新增 `manage_task|list_resources|read_resource` → `deny-native.mjs`（`{"decision":"deny",...}`）直接硬拦截残余内置工具（上游 `CompileToolMatcher` 自动加 `\A(?:...)\z` 全串锚定，不误伤 `mcp_dsh-tools_*`）；
  - `latestUserRequest()` 将 `schedule` / `im` / `webhook` 纳入直接触发来源，避免定时任务冷重放时把上一轮旧用户命令塞入 `<dsh-current-request>`；
  - 更新 [docs/claims.md](../docs/claims.md) #54 并新增 #55–#57 实测与逆向台账。
- **验证**：`npm run typecheck`、`npm run build`、`npm run test:fast`（14 套件 156/156）以及本机 `agy 1.5.27` 真机回归（`tests/real-session-core.test.ts` 8/8 含压缩 `session/fork` 端到端、`tests/integration-real-agent.test.ts` 8/8、`tests/real-usage-accounting.test.ts` 2/2 与构建产物 `PreToolUse` 探针）全部通过。

## 1.3.14 · 2026-12-09（托管最小 CustomAgent 裁剪、双重锁死修复 #13、adapter 薄外观拆分与 #15 收尾）

- **优化：插件托管最小 CustomAgent（`dsh-bridge`）剔除默认提示与冲突原生工具**（[src/runtime/custom-agent.ts](../src/runtime/custom-agent.ts)、[src/runtime/binary.ts](../src/runtime/binary.ts)、[src/runtime/acp-runtime.ts](../src/runtime/acp-runtime.ts)、[src/index.ts](../src/index.ts)）：
  - 在插件私有缓存目录 `<cacheDir>/managed-agent/.agents/` 幂等落盘声明 `excludeDefaultComponents: true`、`mainAgent: true`、`subagent: false`、`inheritCustomizations: false`、`inheritMcp: false` 的最小 `agent.md`，启动 `agy acp` 时经 `--add-dir` + `--agent dsh-bridge` 零侵入用户工作区挂载（若用户在 `extraArgs` 显式传入 `--agent` 则完全尊重用户覆写；落盘异常自动降级回默认 agent）；
  - 实测在 `agy 1.5.26` 上彻底剔除写/执行/搜索/子智能体/Swarm 等 14+ 个内置工具与冗长默认提示段，首轮 `inputTokens` 从 `9,596` 降至 ~`751`（-92%），同时消除 `not supported by the default agent yet` 警告，并完整保持 MCP 直出、`_meta.antigravity.systemPrompt.append` 及跨进程 `session/resume` / `session/fork`。
- **修复：MCP 工具回传图片被 `agy` 无条件 offload 导致模型不可见（#13），并通过 `PreToolUse` `force_ask` 彻底封堵工作区内原生 `read_file` 免审旁路**（[src/runtime/custom-agent.ts](../src/runtime/custom-agent.ts)、[src/session/permission.ts](../src/session/permission.ts)、[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/session/transcript.ts](../src/session/transcript.ts)、[src/session/adapter.ts](../src/session/adapter.ts)、[docs/claims.md](../docs/claims.md)）：
  - 实测拆解 `transcript_full.jsonl` 纠偏 #43：`providerToolWrapper.offloadMedia` 无论小图或大图均无条件落盘，MCP 对应的 `GENERIC` step 始终 `hasMedia: false`；
  - `dsh-bridge` 仅保留只读 `tools: [read_file]` 并挂载 `PreToolUse` hook（`matcher: "read_file|view_file"` → `{"decision":"force_ask"}`），强制工作区内/外及 `brain` 目录下的所有原生 `read_file`/`view_file` 一律进入 ACP `session/request_permission`；
  - 恢复四重锁死的 `matchOffloadedMediaRead` 白名单（本回合已回图门控 + 仅 `read_file`/`view_file` + POSIX/Windows `file:///C:/...` 规范化与多候选路径一致性 + `realpathSync` 锁死当前账号当前 `acpSessionId` 的 `brain/<sid>/.system_generated/steps/<N>/media_*` 防穿越/防软链）及 `OFFLOADED_MEDIA_HINT_TEXT` 引导提示。
- **重构：`adapter.ts` 拆回薄外观并补齐 #15 残余盲区与关闭/恢复竞态**（[src/session/adapter.ts](../src/session/adapter.ts)、[src/session/turn-registry.ts](../src/session/turn-registry.ts)、[src/session/session-lifecycle.ts](../src/session/session-lifecycle.ts)、[src/session/catalog-store.ts](../src/session/catalog-store.ts)）：
  - 将膨胀至 1,552 行的 `adapter.ts` 瘦身至 645 行，拆出 `TurnRegistry`（收拢 5 张并发状态表）与 `SessionLifecycleService`（统一 `new`/`resume`/`fork` 生命周期与模型缺失自愈冷却）；
  - `SessionLifecycleService` 追踪在途异步 `session/close`（`#pendingCloses`），同 `sessionId` 紧接着 `session/resume` 前先等待关闭完成，消除同进程 `releaseConversation` → 立即 `resume` 偶发撞 `Session not found (-32002)` 的竞态；
  - 补齐 #15 两个收尾场景：`CatalogStore` 在全新无磁盘缓存环境首次观测后单飞补拉一次 `agy models` 做并集防首启残缺；`discoverModels()` 观测到目录收缩时主动优雅退位污染链路。
- **台账与验证**：登记 [docs/claims.md](../docs/claims.md) #43（纠偏）、#51–#54；补齐 #13 四重白名单、托管 hook 与 #15 收尾单测；`npm run check`（15 套件 160/160，含 `tests/real-session-core.test.ts` 7/7）、`AGY_REAL_ACP=1` 集成套件及生产 `dist/` 大图 offload 端到端闭环均在本机 `agy 1.5.26` 全绿通过。

## 1.3.13 · 2026-12-08（适配 `agy 1.5.26` 默认 MCP 懒加载与修复 #15 模型目录收缩自愈及映射保护）

- **适配：`agy 1.5.26` 默认 MCP 懒加载与 `mcpCapabilities.http` 协议门禁统一**（[src/session/adapter.ts](../src/session/adapter.ts)、[src/protocol/agent-link.ts](../src/protocol/agent-link.ts)、[docs/claims.md](../docs/claims.md)）：
  - 新增 `buildSessionMeta()`，在 `session/new` / `session/resume` / `session/fork` 挂载 DSH 私有 MCP 桥工具时统一注入 `_meta.antigravity.eagerMcpServers: ['dsh-tools']`，与 `tools/list` 上的 `_meta['antigravity/alwaysLoad']: true` 构成双保险，避免 `agy 1.5.26+` 退回内置 `call_mcp_tool` 懒加载触发权限拒收（同时实测向后兼容 `agy 1.5.25`）；
  - 抽取 `AgentLink.#assertMcpCapabilities()` 统一覆盖 `newSession` / `resumeSession` / `forkSession` 的 HTTP/SSE MCP 能力校验，并登记 [docs/claims.md](../docs/claims.md) #13 与 #50 实测台账。
- **修复：上游常驻 ACP 进程模型目录瞬时收缩打穿选型重试并永久破坏 `sessions.json` 与 `catalog.json`（#15）**（[src/runtime/acp-runtime.ts](../src/runtime/acp-runtime.ts)、[src/session/adapter.ts](../src/session/adapter.ts)、[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/catalog-store.ts](../src/session/catalog-store.ts)、[src/index.ts](../src/index.ts)）：
  - `AcpRuntimeManager` 新增幂等优雅退位 `retireLink(link)`：退位污染进程至 `#retired` 队列，不中断同一进程上其它并发在途对话，后续 `getLink()` 单飞冷启新进程；
  - `#openNewSession` / `#resumeSession` / `#forkSession` 拿到 `configOptions` 后、写入 `CatalogStore` 前前置检测目标模型缺失（及 `set_config_option` / `reuse` / `onTerminate` 命中 `Unknown model ID`），跳过脏目录入库并自动退位旧进程重试 1 次（活会话 `reuse` 通过 `snapshotEntry` + `session/resume` 免重放无缝接续）；配套 60s `(account, model)` 防风暴冷却与同链并发兄弟共享重试，选型成功后立即清冷却；
  - 收窄 `#resumeSession` 删盘条件：**仅远端明确返回 `-32002`（会话不存在）时**删除 `sessions.json` 映射，`Unknown model ID`、超时、断链等一律保留持久化映射；
  - `CatalogStore` 对被动 ACP 目录观测加防收缩保护（拒绝残缺观测覆盖整表写盘 `catalog.json` 并输出 `warn`），启动加载时自动识别旧版已受损 `catalog.json` 并促使 `listAllModels` 拉一次 `agy models` 补齐；用户显式强制刷新（`force: true`）拿到非空官方 CLI 清单时权威收敛已退役模型。
- **验证**：[tests/agent-link.test.ts](../tests/agent-link.test.ts) 与 [tests/session-core.test.ts](../tests/session-core.test.ts) 补齐 `eagerMcpServers` / `mcpCapabilities.http` 与 #15 全套回归单测；`npm run typecheck`、`npm run build`、`npm run test:fast`（14 套件 152/152）、`tests/real-session-core.test.ts`（7/7）、`tests/integration-real-agent.test.ts`（8/8）及 `tests/real-usage-accounting.test.ts`（2/2）均在本机 `agy 1.5.26` 全绿通过。

## 1.3.12 · 2026-12-08（OTel `/v1/traces` 异步用量校准、跨 Turn/跨进程前缀缓存基线与冷启动续轮容错）

- **新增：本地 Loopback OTel `/v1/traces` 接收器与环境变量注入**（[src/bridge/otel-receiver.ts](../src/bridge/otel-receiver.ts)、[src/bridge/mcp-bridge.ts](../src/bridge/mcp-bridge.ts)、[src/runtime/process-env.ts](../src/runtime/process-env.ts)、[src/protocol/agent-link.ts](../src/protocol/agent-link.ts)、[src/runtime/acp-runtime.ts](../src/runtime/acp-runtime.ts)、[src/index.ts](../src/index.ts)）：
  - 在既有 `McpToolBridge` loopback HTTP 服务上挂载带随机 `x-agy-otel-token` 恒时鉴权与 2 MiB 请求体上限的 `POST /v1/traces` 路由（兼容明文 JSON 与 `gzip` 压缩，畸形帧静默忽略不干扰主对话与 `/mcp`）；
  - 启动受管 `agy acp` 进程前自动确保桥已监听并注入 `ANTIGRAVITY_OTEL_*` 环境变量（关闭 OTel logs 导出、仅启用本机 `http/json` traces），实时接收每次模型调用的 `antigravity.gen_ai.usage` 六桶明细（含 `cache_creation`、`thinking_output_tokens` 与 `execution_id` / `generator.index`）。
- **优化：套叠守恒异步校准与跨 Turn / 跨进程前缀缓存基线**（[src/session/usage-accounting.ts](../src/session/usage-accounting.ts)、[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/session/adapter.ts](../src/session/adapter.ts)、[src/session/session-store.ts](../src/session/session-store.ts)、[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)）：
  - 彻底消除多步工具回合中间步 `cacheReadTokens` 长期报 `0%` 的失真：未等 OTel 到达时不阻塞工具结算，采用跨 Turn 连续前缀增量法即时估算分桶，并在异步 OTel 真值到达后通过套叠守恒公式实时纠偏累计误差（缓存过期或 Claude `cache_creation` 场景一步自愈，同时严格锚定上下文水位与末步 `PromptResponse.usage` 总账）；
  - 新增 `SessionUsageMemory` 按 `sessionId` 记忆上下文前缀水位与历史 `executionId`（隔离上一回合晚到 span 串台），并在 `sessions.json` 持久化 `lastContextTokens`（跨进程 `session/resume` / `session/fork` 在 10 分钟热缓存窗内自动延续热基线；切换模型或思考档位时自动归零按冷启动估算）。
- **修复：冷启动空 `catalog.json` 步间 `reasoningEffort` 漂移触发 `AGY_SESSION_UNRECOVERABLE`**（[src/session/session-reuse.ts](../src/session/session-reuse.ts)）：
  - `ContinuationState` 改用去掉思考档位的 `routeBaseFingerprint`（`provider / model / system`）校验工具续轮，避免首次冷启动期间目录刷新导致 `reasoningEffort` 从默认 `medium` 漂移为 `high` 时误杀在途 ACP 工具回合；新档位在下一轮复用时由 `session/set_config_option` 原位同步，中途切模型或改系统提示仍严格拒绝。
- **验证**：新增 [tests/usage-accounting-otel.test.ts](../tests/usage-accounting-otel.test.ts)（10 项专项单测）；`npm run typecheck`、`npm run build`、`npm run test:fast`（14 套件 148/148）、`tests/real-usage-accounting.test.ts`（2/2）、`tests/real-session-core.test.ts`（7/7）、真机 OTLP `/v1/traces` 鉴权探针及真实 DSH Headless + 外部 MCP Server 端到端验证全部通过。

## 1.3.11 · 2026-12-08（全面单飞与并发竞态加固：消除 `agy` 进程风暴、链路引用泄漏与客户端失效脏写回）

- **修复：`CatalogStore.refreshCliModels()` 单飞与 `clearCliModels()` 世代守卫（#14）**（[src/session/catalog-store.ts](../src/session/catalog-store.ts)）：
  - 共享在途 `#cliRefreshing` Promise，避免 DSH `buildModelCatalog` 对目录中每个模型并发 `resolveModel` 时瞬间拉起数十个 318 MB `agy models` 子进程（瞬时峰值内存 10 GiB+）；
  - 新增 `#cliEpoch` 世代号与引用比对清理，切账号或修改 `agyCliPath` 触发 `clearCliModels()` 时立即分离并丢弃旧刷新结果，避免脏写回或误清掉新刷新的单飞句柄。
- **修复：`AccountsManager.startLogin()` 同步占位锁与中途取消/卸载保护**（[src/accounts/manager.ts](../src/accounts/manager.ts)）：
  - 在 `await driver.startInteractiveLogin(...)` 前同步登记 `startingLogin`，阻止并发 `startLogin` / `importRefreshToken` 双开 `agy acp --login` 并孤立子进程；
  - `cancelLogin()` / `remove()` / `dispose()` 均联动中止 `startingLogin`，启动或 `openBrowser` 返回后复核取消/卸载状态，防止孤儿进程泄漏或把 `cancelled` 写回 `waiting`。
- **修复：`AntigravityAcpAdapter.discoverModels()` 中止泄漏 `#streamsByLink` 与并发单飞**（[src/session/adapter.ts](../src/session/adapter.ts)、[src/runtime/acp-runtime.ts](../src/runtime/acp-runtime.ts)）：
  - 将 `throwIfAborted` 移入 `try / finally`，消除在 `getLink()` 返回瞬间中止导致 `#streamsByLink` 永久残留、旧 ACP 进程无法被 `drainRetired()` 回收的泄漏；
  - 按 `(accountId, revision)` 为 `discoverModels()` 增加单飞与等待者引用计数；`prepareCall()` 冷探针与 `AcpRuntimeManager.#launch` 在退位链路空闲时及时触发 `drainRetired()`。
- **优化：一次性辅助会话清理防抖合批、CLI 安装与存储维护单飞/互斥**（[src/runtime/agy-cli.ts](../src/runtime/agy-cli.ts)、[src/index.ts](../src/index.ts)、[src/remote/service.ts](../src/remote/service.ts)、[src/client/settings/AdvancedTab.tsx](../src/client/settings/AdvancedTab.tsx)）：
  - 新增 `createEphemeralConversationCleaner()`，按 `homeDir` 防抖合批并串行执行 `agy conversations clean --yes <ids...>`，避免多个辅助会话并发收尾时同时拉起多个 318 MB `agy` 进程并争抢 SQLite 会话库；
  - 为 `AntigravityRemoteService.installCli()` 与 `getStorageStats()` 增加单飞，为 `maintainStorage()` 增加按账号串行写锁并与统计读互斥；`AdvancedTab` 补齐请求序号守卫。
- **修复：Web Client 缓存失效世代守卫与设置页/药丸防乱序覆盖**（[src/client/remote.ts](../src/client/remote.ts)、[src/client/quota-view.tsx](../src/client/quota-view.tsx)、[src/client/settings/SettingsCard.tsx](../src/client/settings/SettingsCard.tsx)、[src/client/settings/AccountsTab.tsx](../src/client/settings/AccountsTab.tsx)）：
  - `createAntigravityClientApi` 新增额度缓存世代号与 `listAccounts()` 单飞，杜绝 `notifyAccountChanged({ invalidate: true })` / `removeAccount()` / 切账号后晚到响应回填脏缓存；
  - `AgYQuotaPill`、`SettingsCard.loadModels` 与 `AccountsTab` 登录轮询补齐请求序号与单飞跳过守卫。
- **验证**：`npm run typecheck`、`npm run build`、`npm run test:fast`（13 套件 138/138，含实机 CLI 与 `dist/client.js`）及 `tests/real-session-core.test.ts`（7/7）全部通过。

## 1.3.10 · 2026-12-07（契约收紧、防御性代码清理与 `agy 1.5.25` 运行时优化）

- **优化：关闭 `agy acp` 默认内置定制、遥测与内嵌 ripgrep 解压**（[src/runtime/binary.ts](../src/runtime/binary.ts)、[src/accounts/agy-auth-driver.ts](../src/accounts/agy-auth-driver.ts)、[src/runtime/process-env.ts](../src/runtime/process-env.ts)）：
  - `resolveAgentArgs()` 及登录/探测子进程默认追加 `--disable-telemetry` 与 `--include-default-customizations=false`（尊重用户在 `extraArgs` 中的显式覆盖），避免 Antigravity 内置技能挤占 20k customization 预算与污染系统提示；
  - `buildSubprocessEnv()` 默认注入 `ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP=true`，跳过无用的内嵌 ripgrep 冷启动解压，并放宽 `AGY_CLI_DISABLE_AUTO_UPDATE` 为全平台生效、移除无效的 `GEMINI_CLI_HOME`。
- **新增：按账号缓存 ACP `_meta.antigravity.tier.name` 补齐额度面板套餐名**（[src/session/adapter.ts](../src/session/adapter.ts)、[src/index.ts](../src/index.ts)、[src/remote/service.ts](../src/remote/service.ts)）：
  - 在 `discoverModels()` 与 `#openNewSession()` 中提取 `session/new` 响应的 `_meta.antigravity.tier.name`，并在 `AntigravityRemoteService.finalizeQuota()` 中补齐 `agy usage --json` 缺失的 `plan` 字段（命中额度缓存亦生效，账号重登/删除或插件卸载时自动清理）。
- **优化：额度药丸后台标签页暂停轮询与撞名原生工具提示**（[src/client/quota-view.tsx](../src/client/quota-view.tsx)、[src/session/transcript.ts](../src/session/transcript.ts)）：
  - `AgYQuotaPill` 在 `document.visibilityState === 'hidden'` 时跳过定时轮询，切回前台且超出轮询周期时经 `visibilitychange` 自动补刷；
  - `<dsh-tool-policy>` 补全 `search_web / ask_question / schedule / invoke_subagent / define_subagent / send_message / manage_task / run_workflow` 等易与 DSH 等价 MCP 工具撞名的原生工具禁用提示。
- **清理：收紧多处契约并清理多余防御性代码与 `catch` 样板**（[src/accounts/isolation.ts](../src/accounts/isolation.ts)、[src/runtime/agy-cli.ts](../src/runtime/agy-cli.ts)、[src/session/permission.ts](../src/session/permission.ts)、[src/shared/rpc-contract.ts](../src/shared/rpc-contract.ts)、[src/client/i18n.ts](../src/client/i18n.ts)、[src/session/model-router.ts](../src/session/model-router.ts)、[src/accounts/manager.ts](../src/accounts/manager.ts)、[src/bridge/mcp-bridge.ts](../src/bridge/mcp-bridge.ts)、[src/session/adapter.ts](../src/session/adapter.ts)、[src/index.ts](../src/index.ts)）：
  - `isolation.ts` 用精确 `lstatSync(antigravity-oauth-token)` 替代 13 项 `NON_STORE_APPDATA_NAMES` 目录黑名单；
  - `parseAgyUsage` 收紧为 `snake_case` 契约，`permission.ts` 清理旧版 `is_mcp_tool_call` 包装分支与猜测字段表，`matchSettingsNamespace` 与 `client/i18n.ts` 对齐 DSH 官方契约；
  - `enforceDefaultAgentMode` 改为 Fail-Fast，`#forkSession` 收窄为仅 `-32002` 回退冷重放，删减多余 `catch` 并补齐 `syncFromDisk` / `refreshSystemReady` / MCP HTTP 桥的错误告警日志，同时收口重复的异步清理 helper；
  - [package.json](../package.json) 新增 `test:fast` 与 `test:real` 脚本方便本地分层验证。
- **验证**：`npm run typecheck`、`npm run build`、`npm run test:fast`（13 套件 131/131，含实机 CLI 与 `dist/client.js`）及 `tests/real-session-core.test.ts`（7/7）全部通过。

## 1.3.9 · 2026-12-05（架构瘦身：移除 AI Credits 与原生 offload 兜底、简化工具预算并合并会话装配，净删 773 行）

- **清理：彻底移除 AI Credits（`cliCreditsEnabled` / `/credits`）功能**（[src/settings.ts](../src/settings.ts)、[src/runtime/agy-cli.ts](../src/runtime/agy-cli.ts)、[src/remote/service.ts](../src/remote/service.ts)、[src/shared/rpc-contract.ts](../src/shared/rpc-contract.ts)、[src/client/quota-view.tsx](../src/client/quota-view.tsx)、[src/client/settings/AdvancedTab.tsx](../src/client/settings/AdvancedTab.tsx)）：
  - 移除 `cliCreditsEnabled` 配置开关、`parseAgyCredits` / `fetchAgyCredits`、`CreditsSnapshot` 与前端 `CreditsDetails` 展示，额度查询统一仅走无落盘的 `agy usage --json`。
- **清理：彻底移除原生 `read_file` offload 图片白名单兜底**（[src/session/permission.ts](../src/session/permission.ts)、[src/session/transcript.ts](../src/session/transcript.ts)、[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/session/adapter.ts](../src/session/adapter.ts)）：
  - 删除 `matchOffloadedMediaRead`、`OFFLOADED_MEDIA_HINT_TEXT`、`#hasDeliveredImage` 与 `allowedBrainRootsForAccount`，恢复 **100% 拒绝所有 `agy` 原生工具、零例外**；真机 `agy 1.5.25` 端到端实测确认模型无需原生 `read_file` 即可直接看懂 MCP 返回的图像像素。
- **瘦身：简化 MCP 工具预算算法并统一为单一路由工具 `dsh_call_tool`**（[src/session/tool-args.ts](../src/session/tool-args.ts)、[src/bridge/mcp-bridge.ts](../src/bridge/mcp-bridge.ts)）：
  - 删除与 `dsh_call_tool(describe=true)` 功能重叠的 `dsh_tool_schema`；
  - 将二分水位削峰引擎与三重权重矩阵替换为 3 档固定描述截断阶梯（`240 B → 96 B → 0 B`），超预算或超 64 字符名的外部 MCP 工具统一收口至 `dsh_call_tool`。
- **重构：合并 `AntigravityAcpAdapter` 会话装配模板**（[src/session/adapter.ts](../src/session/adapter.ts)）：
  - 抽取 `#prepareBridgeRegistration()` 与 `#syncOpenedSession()` 统一 `#openNewSession` / `#resumeSession` / `#forkSession` 的公共 MCP 桥注册、目录观测、模型/档位选型与默认模式锁定流程。
- **验证**：离线与真实 CLI/客户端打包测试（13 套件 131/131）、真机 `real-usage-accounting`（2/2）及真机 DSH 适配器 + MCP 桥端到端验证（64 字符长名工具经 `dsh_call_tool` 透明解包 + 无兜底纯视觉读图）全部通过。

## 1.3.8 · 2026-12-05（移除 `agentMode` 收归 DSH 权限管理、会话磁盘治理、64 字符工具名保护与 `-32002` 自愈）

- **清理与安全：移除用户可控的 `agentMode`，权限管理全权归 DSH**（[src/settings.ts](../src/settings.ts)、[src/session/model-router.ts](../src/session/model-router.ts)、[src/session/adapter.ts](../src/session/adapter.ts)、[src/session/permission.ts](../src/session/permission.ts)、[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/client/settings/AdvancedTab.tsx](../src/client/settings/AdvancedTab.tsx)）：
  - 删除 `agentMode` 配置项与设置页表单项；新建/恢复/分叉 ACP 会话时若检测到模式偏离 `default`，自动调用 `session/set_mode(default)` 强制拉回，保证所有 DSH MCP 工具自动放行交由 DSH 审批/沙箱/bypass 管控，同时继续硬拦截 `agy` 原生工具；
  - 消费 `agy 1.5.25` 的 `_meta.antigravity.autoReview` 元数据，一旦观测到非桥原生工具被 `agy` 自动放行即输出告警日志，并在权限诊断结构中附带脱敏 `autoReview` 字段。
- **新增：CLI 会话磁盘治理与设置页存储维护**（[src/runtime/agy-cli.ts](../src/runtime/agy-cli.ts)、[src/index.ts](../src/index.ts)、[src/shared/rpc-contract.ts](../src/shared/rpc-contract.ts)、[src/remote/service.ts](../src/remote/service.ts)、[src/client/settings/AdvancedTab.tsx](../src/client/settings/AdvancedTab.tsx)）：
  - 适配 `agy 1.5.15+` 不再自动裁剪旧对话的变化，新增 `agy conversations list / clean / compact` 封装；
  - 一次性辅助会话（标题/摘要等）与 `fetchAgyCredits` 产生的临时会话结束后自动异步执行 `agy conversations clean --yes <id>` 清理磁盘 `.db`；
  - 新增 `getStorageStats` / `maintainStorage` RPC 并在设置页「连接与高级」新增「CLI 会话磁盘存储」卡片，支持查看占用、一键压缩冗余会话与清理 30 天前旧会话（保留最近 50 条）。
- **加固：MCP 工具名 64 字符上限保护**（[src/session/tool-args.ts](../src/session/tool-args.ts)）：
  - 在 `planExposedTools()` 前置硬规则：凡短名超过 `41` 字符（加最坏前缀 `mcp_dsh-tools_<8hex>_` 后超过 `agy 1.5.25` 的 64 字符上限）或含非法字符的工具，无论总字节预算是否超限均强制收口至 `dsh_call_tool`，防止外部长名 MCP 工具静默失效。
- **修复：复用会话 `-32002` 自愈与上游错误/`/credits` 诊断增强**（[src/session/adapter.ts](../src/session/adapter.ts)、[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/runtime/agy-cli.ts](../src/runtime/agy-cli.ts)）：
  - 复用会话在 `session/set_config_option` 遇到 `-32002` 时自动清理失效映射并无缝冷重放重建；`session/prompt` 遇 `-32002` 时同步清理磁盘持久化映射并输出清晰指引；
  - `describeUpstreamErrorNotice` 新增识别 Vertex 模型不可用（`1.5.3`）与新版 HTTP 403 账号/账单拦截通告（`1.5.24`）；`fetchAgyCredits` 同步解析 JSON stdout 中的 `error` 与 `finished_reason`。
- **断言与验证**：[docs/claims.md](claims.md) 新增真机断言 `#47`（记录 `agy 1.5.25` `disableBuiltInTools` 现状、`autoReview`、`--include-default-customizations=false` A/B 实测及 `agy conversations` 隔离行为）；修复真机测试桩 [tests/fixtures/mcp-probe-server.mjs](../tests/fixtures/mcp-probe-server.mjs) 日志目录缺失；离线与真实 CLI 套件 131/131、真机 `real-usage-accounting` 2/2、`integration-real-agent` 8/8 全部通过。

## 1.3.7 · 2026-12-05（接入 `agy usage --json` 与 ACP `session/fork` 免重放分叉、修复多步上下文环归零并清理旧版回退）

- **优化：额度查询切换为官方 `agy usage --json`（`agy 1.5.22+`）**（[src/runtime/agy-cli.ts](../src/runtime/agy-cli.ts)）：
  - 直接调用独立子命令 `agy usage --json`（`conversation_id: ""`，不再为查额度新建对话 `.db`），同步补齐对 stdout `Please sign in to view account usage.` 的 `token-missing` 精准分类；已移除旧版 `--print /usage` 回退分支。
- **新增：标准 ACP `session/fork` 零冷重放分叉（`agy 1.5.23+`）与协议错误细化**（[src/protocol/agent-link.ts](../src/protocol/agent-link.ts)、[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/adapter.ts](../src/session/adapter.ts)、[src/index.ts](../src/index.ts)、[src/session/turn-runner.ts](../src/session/turn-runner.ts)）：
  - `AgentLink` 新增 `supportsForkSession()` / `forkSession()` 与 JSON-RPC `-32002`（资源不存在）识别；
  - 从 DSH `session.header.parentSession` 定位父会话映射，当分叉/种子会话前缀与父会话严格连续时直接走 `session/fork` 免冷重放继续对话；运行时若父会话已被清理（`-32002`）则自动回退新会话冷重放且不破坏父会话原映射；
  - `describeUpstreamErrorNotice` 新增识别 `agy 1.5.25` 的 `⚠ 5-hour usage limit reached` 限额提示；`#resumeSession` 对 `-32002` 输出明确诊断。
- **修复：多步工具回合重复累加用量与末步将 DSH 上下文占用环清回 `0%`**（[src/session/usage-accounting.ts](../src/session/usage-accounting.ts)）：
  - `TurnUsageAccounting` 仅在收到新的 `usage_update` 时才上报中间步用量，避免同一次模型调用分批派发工具时重复累加账单；
  - `reconcileFinalStep()` 补齐与 `1.15×` 上限对称的 `0.5×` 下限保护，差额归零或过低时按整轮真实缓存比例锚定至实测 `observedUsed`，不再把 DSH 上下文环打回 `0%`。
- **清理：移除所有旧版兼容回退**（[src/runtime/agy-cli.ts](../src/runtime/agy-cli.ts)、[src/protocol/agent-link.ts](../src/protocol/agent-link.ts)、[src/session/adapter.ts](../src/session/adapter.ts)）：
  - 移除 `--print /usage` 旧版回退、旧版 snake_case `session_capabilities` 读取及缺少 `session/resume` / `session/fork` 能力时的静默降级，统一直接显式报 `AGY_UNSUPPORTED_CAPABILITY`。
- **断言与验证**：[docs/claims.md](claims.md) 新增真机断言 `#44`、`#45`、`#46`；离线与 CLI 测试（13 套件 127/127）、真机 `real-usage-accounting`（2/2）与真机 `integration-real-agent`（8/8，含 `session/fork` 实测）全部通过。

## 1.3.6 · 2026-12-04（补发带 npm Provenance 溯源证明的正式版）

- **发布修正**：源码与功能同 `1.3.5`，由 GitHub Actions（`.github/workflows/publish.yml`）全自动执行 `npm publish --provenance` 重新发布，补齐 npm SLSA provenance 溯源证明。

## 1.3.5 · 2026-12-04（上游执行器报错按步拦截与防漂移、工具约束保真 #12 与 offload 图片只读白名单 #13）

- **修复：上游执行器报错漏检与模型静默漂移**（[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/session/model-router.ts](../src/session/model-router.ts)、[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/adapter.ts](../src/session/adapter.ts)）：
  - `describeUpstreamErrorNotice` 新增识别单行 `⚠ agent executor error: ...`（含 `unknown model key ...: model not found` 中文诊断），并将正文与工具调用追踪从整轮细化至当前步（`resume()` 归档上一步 `toolCallId`，忽略工具回喂后补发的 `tool_call_update(completed)`），修复多步工具调用后上游报错被当作正常回复 `completed` 吞掉的问题。
  - `LiveSession` 新增 `configDirty` 标记，`applySessionSelection` 新增 `force?: boolean`；当同链路出现 `model not found` / `Unknown model ID` 或 `session/new` / `session/resume` 观测到模型目录收缩丢失活跃模型时自动置位，下次复用前强制重发 `session/set_config_option` 校准并核对模型与思考档位，防止续聊静默落在回退模型上。
- **修复（[#12](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/12)）：工具签名/描述压缩不再丢失关键参数约束**（[src/session/tool-args.ts](../src/session/tool-args.ts)、[src/bridge/mcp-bridge.ts](../src/bridge/mcp-bridge.ts)）：
  - `renderType` 补全渲染 `minimum` / `maximum` / `exclusiveMinimum` / `exclusiveMaximum` / `multipleOf`、`format` / `minLength` / `maxLength` / `pattern` 与数组 `minItems` / `maxItems`；扩展 `CONTRACT_HINT_RE` 在二分水位削峰时优先保护占位符/格式/取值范围类说明。
  - `dsh_call_tool` 新增 `describe?: boolean`（传 `{ name, describe: true }` 本地即时返回任意工具未压缩原始描述与参数 schema，不触发 DSH 审批）；未激活溢出路由但水位削峰清空工具描述时自动附带轻量只读 `dsh_tool_schema({ names })`；缺参拦截报错附带缺失字段的原始描述与约束。
- **修复（[#13](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/13)）：MCP 工具结果图片被 `agy` offload 后支持安全只读查看**（[src/session/permission.ts](../src/session/permission.ts)、[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/session/transcript.ts](../src/session/transcript.ts)、[src/session/adapter.ts](../src/session/adapter.ts)）：
  - `matchOffloadedMediaRead` 实施四重锁死白名单：仅当本回合已通过 `deliverToolResults` 回传过图像块时，放行原生只读 `read_file` / `view_file` 读取当前账号当前 `acpSessionId` 的 `brain/<sessionId>/.system_generated/steps/<N>/media_<I>.<ext>` 落盘图片（兼容 POSIX 与 Windows `file:///C:/...` URI，`realpathSync` 防软链逃逸与路径穿越）。
  - 在 `TOOL_POLICY_TEXT` 增加该窄例外并在含图工具结果末尾附带 `OFFLOADED_MEDIA_HINT_TEXT`，仅在模型无法直接看到像素时触发原生只读回看。
- **断言与验证**：[docs/claims.md](claims.md) 新增实测断言 `#42`、`#43`；[AGENTS.md](../AGENTS.md) 同步登记 `#13` 窄例外边界；离线单测、真机状态机回归（`real-session-core`）及发版前真机集成套件（`integration-real-agent`、`real-usage-accounting`）全量通过。

## 1.3.4 · 2026-12-04（修复历史注入退休误判死与工具续轮步间宿主消息丢失）

- **修复（[#9](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/9)）：插件批量退休历史注入消息（如 `dsh-mnemon` 快照退休）不再误报 `AGY_SESSION_UNRECOVERABLE` 或触发冷重放与映射死锁**（[src/session/session-reuse.ts](../src/session/session-reuse.ts)、[src/session/session-store.ts](../src/session/session-store.ts)、[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/adapter.ts](../src/session/adapter.ts)）：
  - **主干原位复用 / `session/resume`（免冷重放）**：在 `LiveSession` 与 `SessionMapEntry`（保持 `format: 3` 向后兼容）新增可选字段 `coreSentCount`、`coreSentHash`（排除 `role === 'developer'` 的对话主干指纹）与 `sentDeveloperDigests`；历史区间仅发生 `developer` 纯退休（有序子序列删除、无原地改写或中插）时，经 `resolveDeveloperRetirementOffset()` 自动校准增量偏移 `deltaStartIndex` 原位续聊，保留服务端上下文与 KV 缓存。
  - **通用长度缩减兜底 + 消除删映射连锁死锁**：`evaluateRecordContinuity()` 在 `options.messages.length <= record.sentCount` 且无 `compact-checkpoint` 时，通过 `hasMatchingTailOutputWithNewInput()` 区分「历史注入被缩减 + 尾部保留上轮 `outputHash` 与新输入（平滑 `reset-fresh`）」与「重复旧前缀 / 截断回退（仍严格报 `unrecoverable`）」；`SessionCoordinator.decide()` 仅在 `reset-fresh` 时清理旧映射，遇到 `unrecoverable` 时保留原内存与磁盘映射。
  - **工具续轮兼容 `role === 'developer'`**：`ContinuationState` 双指针容忍工具等待期间的 `developer` 追加与历史纯退休，不再误判偏离并 abort 回合。
- **修复（[#10](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/10)）：工具续轮阶段不再静默吞掉 `subagent-settled`、`tool-jobs` 等步间到达的宿主消息**（[src/session/session-reuse.ts](../src/session/session-reuse.ts)、[src/session/transcript.ts](../src/session/transcript.ts)、[src/session/adapter.ts](../src/session/adapter.ts)）：
  - `ContinuationState` 新增 `collectMidTurnHostMessages()`（与 `accepts()` 共享 `#matchContinuation()`），在 `rotateContinuation()` 刷新 `#knownIds` 前完整收集「`assistant` 与 `tool` 之间夹带 + `tool` 结果尾部被裁」的全部新增宿主消息（含 `subagent-settled`、`tool-jobs`、`agent-message`、`time-context`、`developer` 快照等），并修正无 `source` 的手造 `RequestUserInput` 仍按人类用户发言处理。
  - 新增 `buildMidTurnHostContent()`，将步间宿主消息以 `<dsh-mid-turn-events>` 信封与标准 `<dsh-message role="...">` 编码（支持附带图像块），在 `#runContinuation()` 中优先挂载到最后一个非报错 `BridgeToolResult` 末尾随 `deliverToolResults()` 零中断透传给 ACP。
- **验证**：[tests/session-core.test.ts](../tests/session-core.test.ts) 与 [tests/real-session-core.test.ts](../tests/real-session-core.test.ts) 补齐 Issue #9 / #10 单元与真机端到端回归用例；离线校验、真机状态机回归（`real-session-core`）、`real-injection-regression`、`real-restart-resume` 及发版前真机集成套件（`integration-real-agent`、`real-usage-accounting`）全量通过。

## 1.3.3 · 2026-12-03（MCP 工具预算二分水位与溢出口路由、JSON Schema 兼容性清洗、验证拒绝加固与彻底瘦身）

- **修复（[#8](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/8)）：彻底解决 `agy 1.5+` 全局共享 MCP 工具预算静默淘汰核心工具问题**（[src/session/tool-args.ts](../src/session/tool-args.ts)、[src/bridge/mcp-bridge.ts](../src/bridge/mcp-bridge.ts)、[src/session/turn-runner.ts](../src/session/turn-runner.ts)、[src/session/adapter.ts](../src/session/adapter.ts)）：
  - 基于真机探针建立 `agyTokens = ceil(utf8Bytes / 3)` + 单工具 340 B 注入开销的精确预算模型（40 KB 安全目标 / 46 KB 硬上限），并将 A 层描述压缩升级为**二分水位削峰（Water-Filling）**：普通属性 `1×L`、顶层工具描述 `2.5×L`、裸 `object` / 联合变体契约属性 **`11×L`**；先剥离末尾 `Examples:` 块再按完整码点/句末边界裁剪，低于 `MIN_TEXT_BYTES = 24 B` 的碎片直接丢弃。
  - 保留 B 层合成路由工具 `dsh_call_tool`：极端多工具（160+）场景下将核心工具保为一等直出、长尾工具透明路由并在 MCP 桥侧解包，权限识别与 `<dsh-tool-signatures>` 提示同步标注 `[via dsh_call_tool]`。
  - 为所有暴露给 `agy` 的 MCP 工具注入 `_meta: { "antigravity/alwaysLoad": true }`，防止单工具因体积超阈值被划入 `Lazy`。
- **新增：MCP 工具 JSON Schema 兼容性清洗**（[src/session/tool-schema.ts](../src/session/tool-schema.ts)）：
  - 剥离 `$schema` / `title` / `examples` 等装饰关键字（不误删同名参数如 `properties.title`）；
  - Go RE2 正则清洗（`sanitizeRe2Pattern`）：将 JS Unicode 转义（`\uXXXX` / `\u{...}` / UTF-16 代理对）转写为 `\x{XXXX}`、命名组 `(?<name>...)` 转写为 `(?P<name>...)`，RE2 不支持的 lookaround / 反向引用 / `\A` / `\z` 自动移除并降级写入 `description`；
  - 为缺少 `items` 的 `array` 自动补齐兼容 `items`，折叠 `prefixItems`/元组 `items`；轻量展开本地 `#/$defs` / `#/definitions`（带循环保护）、`allOf`、`const`→`enum`、可空 `anyOf` 与复杂 `oneOf`/`anyOf` 变体提示。
- **加固：Google 账号验证链接提取与账号拒绝分类**（[src/runtime/agy-cli.ts](../src/runtime/agy-cli.ts)、[src/session/turn-runner.ts](../src/session/turn-runner.ts)）：
  - `extractVerificationUrl` 先反转义 `\u0026` / `&amp;` 再执行严格白名单校验；
  - 新增 `classifyAgyAccountRefusal` 统一识别 `verification-required`（含带/不带链接及裸行 `⚠ Verification Required`）、`license-refused`（403 `#3501`）与 `account-disabled`，接入 `fetchAgyUsage` 与 `fetchAgyModels`；`describeUpstreamErrorNotice` 补齐对无工具调用时模型仅吐出裸行 `⚠ Verification Required` 的拦截。
- **瘦身：清理死代码、空转功能与旧版独立 `agy_acp_server 1.4.0` 兼容包袱**：
  - 统一到官方 `agy` CLI（`agy acp`），移除 `binaryPath`、`acpVersion`、`authTimeoutMs` 三个冗余/空转配置项及 `AGY_ACP_BIN` / `AGY_ACP_HOME`、独立 `.par/.exe` 解析逻辑（[src/runtime/binary.ts](../src/runtime/binary.ts) 由 255 行精简至 85 行，[src/settings.ts](../src/settings.ts) 配置项由 16 项精简至 13 项，[src/session/catalog-store.ts](../src/session/catalog-store.ts) 移除 `acpVersion` 强校验并兼容现有 `format: 4` 缓存）；
  - 移除 `AgentLink.authenticate()` / `requestPermission()`、`McpToolBridge.attach()` / `lastHttpError` / `toolNames` / `toolSchemas` / `pendingCallIds`、`AcpRuntimeManagerOptions.fetchImpl`、Client 多余 `remote.llm` 注入、3 组死 i18n 键、残留 HTTP 额度错误码与未消费 RPC 字段；
  - 清理仅测试使用的生产导出（`compactToolSchemas`、`writeSessionMap`，`parsePromptTranscript` 迁至 `tests/helpers/`），并移除已失效的离线预览脚本与陈旧 `README.upstream.md`。
- **验证与断言**：[docs/claims.md](claims.md) 更新 #33、#35 并新增 #41；`tsc --noUnusedLocals --noUnusedParameters` 0 告警、离线 `npm run check` 13 文件 / 112 用例全绿；本机 `agy 1.5.22` 真机全量回归 6 文件 / 29 用例（`integration-real-agent`、`real-usage-accounting`、`real-session-core`、`auth-and-accounts`、`remote-and-plugin`、`client-bundle`）及 Killer Schema / 双 MCP 55+35 / 160 工具溢出路由实测全通。

## 1.3.2 · 2026-12-02（全面加固账号重登隔离、客户端异步挂载、注册报错暴露与额度防串台）

- **修复：`relogin`（重新登录）取消或失败导致原正常隔离账号“变砖”，并补全隔离自证**（[src/accounts/manager.ts](../src/accounts/manager.ts)）：`startLogin` 在 `relogin` 模式下改用独立 `.staging-login-*` 暂存目录，不再直接向线上账号目录写入 `.dsh-isolation-unverified`；严格校验暂存目录确有新凭据落盘后，通过带备份回滚的 `replaceAccountDir` 原子替换目标目录（RT 导入同步复用）。
- **修复：Web Client 侧 `remote.$mount` 异步契约处理**（[src/client/index.tsx](../src/client/index.tsx)、[src/client/remote.ts](../src/client/remote.ts)）：`mountAntigravityRemote` 改为 `async` 并正确 `await ctx.remote.$mount(...)`；在 `ctx.effect` 内对客户端 HMR `already registered` 冲突做有界重试、卸载时兜底释放仍在途的挂载、非冲突失败明确 `console.error`，消除异步拒绝绕过同步 `try/catch` 导致的 `unhandledRejection`。
- **修复：Host 端 `registerAntigravityRemote` 仅对占用冲突重试**（[src/remote/service.ts](../src/remote/service.ts)）：不再将非 `already registered` 的真实错误（如契约/codec 校验失败）误当成 HMR 重载吞错重试 30 秒，非冲突异常直接 `warn` 并抛出，杜绝插件“假活”。
- **修复：统一 `isAgyCliExecutable` 判定**（[src/accounts/isolation.ts](../src/accounts/isolation.ts)）：删除重复定义，直接复用 [src/runtime/binary.ts](../src/runtime/binary.ts) 实现，修复可执行文件名为 `antigravity` / `antigravity.exe` 时补了 `acp` 却漏传 `--gemini-dir` / `--app-data-dir` 的分叉。
- **修复：交互登录 `openBrowser` 等待期 `unhandledRejection` 竞态**（[src/accounts/agy-auth-driver.ts](../src/accounts/agy-auth-driver.ts)）：为 `session.result` 提前挂无副作用异常观测标记，防止登录进程在打开浏览器期间提前退出触发 Node `unhandledRejection`。
- **修复：切换或删除当前账号后额度药丸串显上一个账号旧额度**（[src/client/remote.ts](../src/client/remote.ts)、[src/client/quota-view.tsx](../src/client/quota-view.tsx)）：切到无缓存新账号时清空 `currentQuotaCache` 与在途请求表，拦截旧账号在途响应回写，药丸订阅收到账号变更时同步清空旧进度条。
- **修复：热更新 `agyCliPath` 联动刷新模型目录**（[src/index.ts](../src/index.ts)）：`loader/volatile-update` 监听 `agyCliPath`，变更时清空 `CatalogStore` CLI 模型缓存并触发 `llm/models-updated`。
- **测试**：[tests/auth-and-accounts.test.ts](../tests/auth-and-accounts.test.ts)、[tests/remote-and-plugin.test.ts](../tests/remote-and-plugin.test.ts)、[tests/client-bundle.test.ts](../tests/client-bundle.test.ts) 补齐全部 7 项回归单测，离线全量测试 12 文件 / 109 用例通过，本机 `AGY_REAL_ACP=1` 实机套件 3 文件 / 15 用例全绿。

## 1.3.1 · 2026-12-02（修复升级/HMR 重载后 `remote.antigravity` 全部方法失效）

- **修复：HMR 重载后 `remote.antigravity` 端点永久缺失，设置页报 `its strict definition was withdrawn and SRC fallback is forbidden`**（[src/remote/service.ts](../src/remote/service.ts)）：Cordis 热重载的顺序是**先 apply 新实例、后 dispose 旧实例**（`Fiber._reload`），而旧实例仍持有 `dsh-bundle-antigravity-acp#host` 这个 package face，于是新实例的 `typert.register()` 抛「already registered」后被 `catch` 吞掉、彻底放弃注册；紧接着旧实例 dispose 把 10 个 endpoint 全部 `withdraw`，从此 `local.hasSeen(endpoint) === true` 而 `local.get(endpoint) === undefined`，Gateway 拒绝回退反射解析，每次调用必报该错。
  - 现改为**占用时有界重试**（每 100ms，最多 300 次 / 30s）：等待上一实例释放后立即补注册；effect 释放时清理定时器并撤销自己那次注册。首次占用只记 `info`（属于预期重载过程），重试耗尽才 `warn`。
- **测试**：[tests/remote-and-plugin.test.ts](../tests/remote-and-plugin.test.ts) 新增用例「retries remote registration while the previous HMR instance still owns it, then re-registers after release」，模拟连续两次占用后成功补注册，并断言释放后自身注册被撤销、无残留。

## 1.3.0 · 2026-12-01（合规重构：移除自管 OAuth 与直连 Google HTTP 额度，登录与额度全部交由官方 agy）

> 响应 [Issue #7](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/7)（11/30 新版 Antigravity ToS §6），包含 `1.3.0-rc.1` 全部改动与系统消息纯文本序列化优化。核心对话链路（未修改官方 `agy` 运行时、ACP 包装）本就合规，本次只重构有风险的外围：凭据与额度。

- **移除自管 OAuth 与第三方认证库**：整体删除 `src/auth/`（`oauth-client.ts`、`token-store.ts`、`code-assist.ts`）并卸载 `@cortexkit/antigravity-auth-core`。仓库源码对 `daily-cloudcode-pa.googleapis.com`、`oauth2.googleapis.com`、第一方 `client_secret`、`buildAntigravityHarnessBootstrapHeaders`、`acp_token.json` 的引用为 **0**，从根上消除 §6(a) 风险与「公开 secret 被轮换导致集体断登」的供应链风险。
- **登录改走官方 `agy acp --login`（新增 [`src/accounts/agy-auth-driver.ts`](../src/accounts/agy-auth-driver.ts)）**：以 `--gemini-dir <dir>/.gemini --app-data-dir antigravity-cli` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 拉起官方登录，实测 <200ms 即输出官方 Google 授权链接（回调 `https://antigravity.google/oauth-callback`，远程无头主机不再看到打不开的 localhost 回调页），并向 stdin 提交用户粘贴的回调 URL 或授权码；`agy` 自身换发并写入凭据，**插件不打开、不读取任何凭据文件**。登录态与邮箱改由官方 `agy acp --log-file` 的 `OAuth: authenticated successfully as <email>` 探测。
- **多账号隔离改用官方参数（新增 [`src/accounts/isolation.ts`](../src/accounts/isolation.ts)）**：隔离目录仍为 `~/.antigravity-acp-accounts/<id>`，但改用官方 `--gemini-dir` / `--app-data-dir` 而非仅改 HOME，并加 `.dsh-isolation-unverified` **fail-closed 隔离自证**（登录/导入期间先标记，仅当官方 `agy` 确实在该目录落盘且探测证明未穿透系统登录后才清除；未通过隔离验证的账号一律视为未登录、不参与启动）。所有检查只读目录元数据（`readdir` + `lstat`），不读文件内容。
- **额度取数全切官方 CLI，插件零直连 Google HTTP**（[`src/runtime/agy-cli.ts`](../src/runtime/agy-cli.ts)、[`src/remote/service.ts`](../src/remote/service.ts)）：唯一路径 `agy --output-format json --print /usage`；原 `cliQuotaEnabled` 由「CLI vs HTTP 二选一」改为按需开关 **`cliCreditsEnabled`**（默认关闭，开启后才额外查一次 `/credits`，避免每次刷新双起 CLI）。Host 缓存 2 分钟；未安装 CLI 报 `cli-missing` 且**不回落 HTTP**。
- **未登录快速中止**：`createSubprocessCliRun` 改为流式读 `stderr`，一出现 `Authentication required` 立即 abort —— 未登录时查额度由最多 45s 压到约 1.5s（此前会静默等满 60s 人工登录）。
- **新增 `VALIDATION_REQUIRED` 验证提示**（同一文件 + [`src/client/quota-view.tsx`](../src/client/quota-view.tsx)）：从 `agy /usage` 错误中按严格白名单提取 Google 验证链接（仅 `https://accounts.google.com/v3/signin/continue?...` 且 `continue` 精确为 `developers.google.com/gemini-code-assist/auth/auth_success_gemini`），在设置页与额度弹层直接给出可点击链接。
- **保留 Refresh Token 导入，但改为「无 secret、官方校验」**（[`src/accounts/manager.ts`](../src/accounts/manager.ts)）：仅向暂存目录写入不含 `client_id` / `client_secret` 的最小过期种子（`token.refresh_token` + `1970` 过期时间），随即拉起官方 `agy` 自身刷新校验并落盘，成功才提交账号；失败清理暂存目录、绝不破坏已有可用账号。UI/文档标注「仅限本人账号迁移，禁止跨人共享或池化」（§6(c)）。
- **优化 `role === 'system'` 消息序列化**（[`src/session/transcript.ts`](../src/session/transcript.ts)）：纯文本系统消息改为无转义多行正文输出（原文一字不改），去掉 `[{"type":"text","text":"..."}]` 包装与 `\n` / `\"` 转义噪音，减少字节预算占用；含闭合标签或非纯文本块时安全回退 JSON 并转义 `</dsh-message>`，`parsePromptTranscript` 无歧义往返。
- **红线固化**：在 [AGENTS.md](../AGENTS.md) 与 [claims.md](claims.md) 写死「零自管 OAuth / 零直连 Google HTTP / 不做指纹对抗（绝不改写 Harness 字样以绕过风控，也不修改官方 `agy`）」；README 增补使用范围说明。
- **断言**：[claims.md](claims.md) 新增 **#40**（真机实测官方隔离登录与探测链路），#20 自管 OAuth 标记为已下线，#32 钥匙串降级为「仅登记上游行为、插件不再读取」。
- **测试**：重写 [tests/auth-and-accounts.test.ts](../tests/auth-and-accounts.test.ts) 覆盖隔离元数据/fail-closed 标记/日志邮箱解析/无 secret 种子/验证链接白名单/账号状态机，并新增实机用例（真实 `agy acp --login` 出 URL、空 `--gemini-dir` 严格未登录、系统账号探测邮箱、未登录 `/usage` 15s 内中止）；[tests/remote-and-plugin.test.ts](../tests/remote-and-plugin.test.ts) 改为校验「无 CLI → `cli-missing` 且不回落 HTTP」与可选 `/credits`；[tests/session-core.test.ts](../tests/session-core.test.ts) 补充纯文本 `system` 序列化与回退往返用例。

## 1.2.8 · 2026-12-01（修复常规对话在 Gemini 4 Neon 触发上游连续 HTTP 429 的回归）

- **修复（回退 `v1.2.5`～`v1.2.7` 回归）：常规对话不再将 DSH `role === 'system'` 消息注入 `_meta.antigravity.systemPrompt.append`**（[src/session/adapter.ts](../src/session/adapter.ts)、[src/session/transcript.ts](../src/session/transcript.ts)、[docs/claims.md](claims.md) #39）：真机 A/B 探针证实 Cloud Code Assist 上游对 `systemInstruction`（`systemPrompt.append`）执行第三方 Harness 身份风控，哪怕仅注入 48 字节 `"You are an AI agent powered by DeepSeek Harness."` 也会在 `Gemini 4 Neon` 上 100% 触发连续 8 次 `HTTP 429 RESOURCE_EXHAUSTED`。现恢复为**仅显式 one-shot `options.system`**（如 `session-title`）走 `systemPrompt.append`，常规对话的 DSH 系统消息与工具策略/签名留在 `USER_INPUT`；`v1.2.5`～`v1.2.7` 的其余全部能力（`_meta.disableBuiltInTools`、`models.availableModels` 吸收、MCP `listChanged`、额度缓存与模型即时切换）完整保留。
- **测试**：[tests/session-core.test.ts](../tests/session-core.test.ts) 更新回归用例，锁死常规对话不向 `systemPrompt.append` 注入 DSH `role === 'system'`、one-shot `options.system` 仍走 `systemPrompt.append`；同时将 `CatalogStore` 上下文窗口测试中的 `setTimeout(30)` 替换为 `await store.flush()` 消除 CI 偶发抖动。

## 1.2.7 · 2026-12-01（优化额度请求流畅度与缓存共享，模型显示/隐藏开关改为点击即时生效）

- **优化：Host 侧额度取数复用内存 `accessToken` 与 `projectId`**（[src/auth/code-assist.ts](../src/auth/code-assist.ts)、[src/remote/service.ts](../src/remote/service.ts)）：新增按账号进程内 `CodeAssistSessionCache`（`projectId/plan` 缓存 30 分钟，`accessToken` 在有效期内复用，401/403 或账号重登自动失效重刷），将热刷/手动刷新由 3 次串行外网请求降至 1 次；强制刷新偶发失败时保留原有有效缓存。
- **优化：Client 侧额度缓存共享、并发去重与 SWR 无闪烁**（[src/client/remote.ts](../src/client/remote.ts)、[src/client/quota-view.tsx](../src/client/quota-view.tsx)、[src/client/settings/AccountsTab.tsx](../src/client/settings/AccountsTab.tsx)）：药丸与设置页账号卡片共享客户端额度快照缓存并双向同步，首帧零闪烁渲染；切账号命中目标账号缓存时 0ms 切换且后台仅做非强制校验；刷新失败时通过 `mergeQuotaUpdate()` 保留旧额度百分比与进度条并温和提示错误。
- **优化：模型显示/隐藏改为点击即时生效**（[src/client/settings/SettingsCard.tsx](../src/client/settings/SettingsCard.tsx)、[src/client/settings/ModelsTab.tsx](../src/client/settings/ModelsTab.tsx)、[src/client/i18n.ts](../src/client/i18n.ts)）：移除模型分页的 `DirtyBar` 保存栏，单个开关及批量「全部显示 / 全部隐藏」均改为 0ms 乐观更新 + 后台串行防竞态提交（含 revision 冲突自动刷新重试与失败回滚）；消除首次加载时的只读提示短暂闪烁。
- **测试**：[tests/auth-and-accounts.test.ts](../tests/auth-and-accounts.test.ts) 与 [tests/client-bundle.test.ts](../tests/client-bundle.test.ts) 补齐 `CodeAssistSessionCache`、客户端额度共享/去重与真实打包产物模型即时切换回归测试。

## 1.2.6 · 2026-12-01（升级 dsh-provider-ui 至 ^0.2.0 并重建客户端产物）

- **依赖升级**：将 `dsh-provider-ui` 由 `^0.1.0`（锁 `0.1.0`）升级至 `^0.2.0`（[package.json](../package.json)、[package-lock.json](../package-lock.json)），客户端打包产物 `dist/client.js` 同步纳入 `0.2.0` 共享样式热升级（`PROVIDER_UI_STYLE_REVISION`）、`ComposerQuotaPill` 视口翻转与 `Escape` 焦点还原、`ConfirmButton` / `Tabs` 键盘无障碍与 `ModelList` 增强。

## 1.2.5 · 2026-12-01（深化 agy acp 1.5+ 协议能力利用：systemPrompt.append、MCP listChanged、availableModels 直采与 disableBuiltInTools）

- **优化：常规对话与一次性请求统一走 `_meta.antigravity.systemPrompt.append`**（[src/session/transcript.ts](../src/session/transcript.ts)、[src/session/adapter.ts](../src/session/adapter.ts)）：新增 `buildSystemPromptAppend()`，将显式 `options.system`、DSH 主循环的前导 `role === 'system'` 消息以及 `<dsh-tool-policy>`、`<dsh-tool-signatures>` 一并提升至 ACP system 槽，保持系统级指令优先级且不再挤占 `USER_INPUT` 的 150 KB 冷重放预算（真机 `agy 1.5.21` 实测跨进程 `session/resume` 后保持生效）。
- **清理：移除 `agy 1.5.21` 已失效的 `enabledTools` / `eagerMcpServers`，统一发送 `_meta.disableBuiltInTools: true`**（[src/session/adapter.ts](../src/session/adapter.ts)、[docs/claims.md](claims.md)）：同步更正上游断言台账 #11–#13。
- **增强：MCP 桥支持 `tools.listChanged` 动态工具刷新与 `deferLoading` 优先压缩**（[src/bridge/mcp-bridge.ts](../src/bridge/mcp-bridge.ts)、[src/session/tool-args.ts](../src/session/tool-args.ts)）：声明 `capabilities.tools.listChanged: true`，在工具目录变化后通过活跃 `tools/call` 的 Streamable HTTP 响应 SSE 流内联推送 `notifications/tools/list_changed`（真机 `agy 1.5.21` 实测可立即触发回合中重拉 `tools/list`，台账 #31 升级为 ✅）；超预算压缩工具描述时优先压缩 `deferLoading: true` 工具，尽量完整保留核心工具描述。
- **优化：直采 `session/new` / `session/resume` 的 `models.availableModels`**（[src/session/catalog-store.ts](../src/session/catalog-store.ts)、[src/session/adapter.ts](../src/session/adapter.ts)）：新增 `observeAvailableModels()`，直接折叠 ACP 会话响应的完整模型档位清单并缓存为 `acpFamilyTiers`，无需依赖外部 `agy models` CLI 子进程即可获知各家族精确思考档位（台账新增 #38）。
- **测试与验证**：[tests/session-core.test.ts](../tests/session-core.test.ts) 与 [tests/mcp-bridge-concurrency.test.ts](../tests/mcp-bridge-concurrency.test.ts) 补齐回归用例；`npm run check`（13/13 文件 115 用例，含 `real-session-core.test.ts`）与 `AGY_REAL_ACP=1` 真机集成/用量对账（2/2 文件 9 用例）全部通过。

## 1.2.4 · 2026-12-01（修复跨 Provider 切回 Gemini 缺映射无法续聊、长历史冷重放截断丢失中间回复）

- **修复（[#6](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/6)）：Gemini → 其它 provider → Gemini 切回时缺少会话映射不再报 `AGY_SESSION_UNRECOVERABLE`**（[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/transcript.ts](../src/session/transcript.ts)、[src/session/adapter.ts](../src/session/adapter.ts)）：新增 `lastAssistantFromOtherProvider()`，仅当最近一条助手回复的 `source.provider` 明确为其它 provider 时，映射缺失改走 `reset-fresh`（历史保留）；同 provider、来源不明、关闭 `resumeSessions` 的不可恢复保护保持不变。
- **修复：冷重放引入 150 KB UTF-8 字节预算**（[src/session/transcript.ts](../src/session/transcript.ts)）：`buildFullPrompt` 超预算时依次显式省略较早的工具结果、整条省略最早消息（插入省略说明）、最后才省略本轮较早工具结果；系统消息、当前请求及其后回复永不丢弃，短对话不裁剪，避免撞上 `agy acp` 单次 `USER_INPUT` ~178 KB 尾部截断（[docs/claims.md](claims.md) #37）。
- **测试**：[tests/session-core.test.ts](../tests/session-core.test.ts) 补齐函数级回归；新增真机回归 [tests/real-long-history-switchback.test.ts](../tests/real-long-history-switchback.test.ts)（读取本机 DSH 会话日志，需 `AGY_REAL_ACP=1` 与 `AGY_LONG_HISTORY_SESSION`）：1.09 MB 长历史切回实测 1,124,492 B → 146,503 B，模型可见中间 provider 回复，下一轮原位复用；修复前同场景复现 `AGY_SESSION_UNRECOVERABLE`。

## 1.2.3 · 2026-11-30（新增账号登录支持 Refresh Token 导入）

- **新增：通过 Refresh Token（RT）导入账号**（[src/accounts/manager.ts](../src/accounts/manager.ts)、[src/shared/rpc-contract.ts](../src/shared/rpc-contract.ts)、[src/remote/service.ts](../src/remote/service.ts)、[src/client/remote.ts](../src/client/remote.ts)、[src/client/settings/AccountsTab.tsx](../src/client/settings/AccountsTab.tsx)）：设置页「账号」标签顶部新增「导入 RT」入口，支持粘贴纯 `refresh_token`、`refresh_token=...` 键值行，以及平铺或嵌套 `token.{...}` 的 JSON 文件（如 `antigravity-oauth-token` / `acp_token.json`）；后端通过 Google OAuth token 端点换发 `access_token` 校验有效性并自动拉取账号邮箱，以 0600 原子落盘隔离账号凭据并在当前账号未就绪时自动激活；同步补齐中英文词条与单元测试（[tests/auth-and-accounts.test.ts](../tests/auth-and-accounts.test.ts)、[tests/settings-and-shared.test.ts](../tests/settings-and-shared.test.ts)）。

## 1.2.2 · 2026-11-30（模型展示分组与额度匹配改为上游驱动，修复 Argon 等子系列无独立额度组时显示未知）

- **重构：解耦模型展示分组与上游额度池匹配**（[src/shared/model-groups.ts](../src/shared/model-groups.ts)、[src/client/settings/ModelsTab.tsx](../src/client/settings/ModelsTab.tsx)、[src/client/quota-view.tsx](../src/client/quota-view.tsx)）：移除硬编码的 `MODEL_GROUPS`（`gemini`/`claude`/`argon`）白名单；设置页模型列表改用 `modelDisplayGroup()` 按厂商/主前缀动态归类（`gemini-4-argon` 归入 `Gemini`，未知前缀自动成组）；`groupedQuotas()` 改为完全以上游返回的 `groups` 为准并保留空窗口组以便排障。
- **修复：4 级模型-额度匹配，解决无独立 Argon 额度组时药丸长期显示「未知」**（[src/shared/model-groups.ts](../src/shared/model-groups.ts)、[src/shared/rpc-contract.ts](../src/shared/rpc-contract.ts)、[src/auth/code-assist.ts](../src/auth/code-assist.ts)、[src/runtime/agy-cli.ts](../src/runtime/agy-cli.ts)）：解析并透传上游 `QuotaGroup` 可选字段 `id` 与 `models`；`resolveQuotaGroupForModel()` 按「上游显式 `models` 声明（`exact`）→ 模型特异性子词元匹配（`specific`）→ 主家族词元回退（`family-fallback`）」顺序匹配，上游有独立 Argon 组时优先命中，无独立组时透明回退至所属主家族组并在 tooltip 中标注「共享额度组」，同时在药丸上直接显示实际命中的上游组名。
- **测试**：在 [tests/settings-and-shared.test.ts](../tests/settings-and-shared.test.ts)、[tests/auth-and-accounts.test.ts](../tests/auth-and-accounts.test.ts) 与 [tests/runtime-proxy-env.test.ts](../tests/runtime-proxy-env.test.ts) 补齐动态分组、4 级额度匹配、空窗口组保留与 `id`/`models` 解析单元测试。

## 1.2.1 · 2026-11-29（彻底修复思考档位与模型切换触发全量冷重放、及跨会话默认档位污染）

- **修复：思考档位与同 provider 切模型改为原位 `session/set_config_option` 热切，彻底消除这两类场景的全量冷重放**（[src/session/session-coordinator.ts](../src/session/session-coordinator.ts)、[src/session/model-router.ts](../src/session/model-router.ts)、[src/session/adapter.ts](../src/session/adapter.ts)）：此前 `evaluateRecordContinuity` 在思考档位或模型变化时返回 `reset-fresh`，导致新建 ACP 会话并重放全量历史；长会话重放极易撞上 `agy acp` 单次 `USER_INPUT` ~178 KB 尾部硬截断上限，裁掉近期对话与最新用户请求。现实测确认 `agy acp` 在 live 复用（`reuse`）与跨进程恢复（`session/resume`）时均支持原位热切 `thought_level` 与 `model`（含 Gemini ↔ Claude 跨家族切换）并保留上下文，故统一改为原位 `applySessionSelection()` + 增量发送（免重放）；同时在 `#resumeSession` 遇用户取消或档位不支持时不误删磁盘映射，并保持 `ROUTE_FINGERPRINT_VERSION = 3` 兼容既有 `sessions.json`。
- **修复：阻断单会话档位覆写污染全局 `defaultEffort`**（[src/session/adapter.ts](../src/session/adapter.ts)）：仅在 `session/new` 返回的原始配置（施加单会话覆写之前）中学习 agent 默认档位；`applySessionSelection` 之后、`#resumeSession`、复用热切及回合中 `config_option_update` 统一改为 `authoritative: false`，仅更新模型选项表、不再改写全局 `defaultEffort`，避免其它对话切换档位牵连使用 `adapterDefaults` 的老会话。
- **测试与断言**：在 [docs/claims.md](claims.md) 登记 #36 / #37 真机断言；在 [tests/session-core.test.ts](../tests/session-core.test.ts) 与 [tests/real-session-core.test.ts](../tests/real-session-core.test.ts) 补齐 live 复用热切、跨进程 `resume` 原位切换零重放及全局 `defaultEffort` 隔离回归测试。

## 1.2.0 · 2026-11-28（采用 `dsh-provider-ui` 统一 DSH Provider UI/UX）

- 接入 `dsh-provider-ui@^0.1.0`，对齐明/暗主题语义 token，统一设置卡片、模型开关列表、确认按钮与顶部额度气泡。

## 1.1.3 · 2026-11-28（适配 `agy 1.5+` MCP 工具总字节预算，防止工具过多时静默淘汰 `bash` / `edit` 等核心工具）

- **修复（[#4](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/4)）：MCP 桥工具清单超预算时自动渐进压缩 `description`**（[src/session/tool-args.ts](../src/session/tool-args.ts)、[src/bridge/mcp-bridge.ts](../src/bridge/mcp-bridge.ts)）：上游 `agy 1.5+` 对 `eagerMcpServers` 暴露给模型的 MCP 工具存在 ~64 KiB 总 schema 字节上限，当 DSH 启用较多插件/MCP 工具导致总体积超限时，`agy` 会按体积从大到小静默淘汰工具，最先被丢弃的是描述较长的 `bash`、`edit`、`subagent`、`workflow` 等核心工具。现新增 `compactToolSchemas()`：总字节在安全预算内原样透传，超限时分档渐进精简 `description` 文本，绝不改动工具名、参数名（含名为 `description` 的参数键）、`type`、`enum`、`required`、`items` 等结构字段；桥内 `scope.tools` 仍保留完整原始 schema 供参数预检与权限匹配使用。
- **测试与断言**：在 [tests/mcp-bridge-concurrency.test.ts](../tests/mcp-bridge-concurrency.test.ts) 补齐 110 工具超预算压缩单元测试，在 [docs/claims.md](claims.md) 登记 #35 真机 `agy 1.5.18` 断言（实测 150 工具全部可见）。

## 1.1.2 · 2026-11-28（修复 `agy 1.5+` 权限请求被误拒导致工具回合报 `AGY_EMPTY_RESPONSE`）

- **修复（[#5](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/5)、[#4](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/4)）：兼容 `agy 1.5+` 的 MCP 桥权限请求格式**（[src/session/permission.ts](../src/session/permission.ts)）：`agy acp`（不带 `--dangerously-skip-permissions`）调用 DSH MCP 桥工具时发出 `toolCall.name = "mcp_dsh-tools_<tool>"`（多会话下带 8 位 hex 哈希 `mcp_dsh-tools_<hash>_<tool>`）、`title = "Run <toolCall.name>"`（无 `?`）、无 `_meta`。旧版 `parsePermissionHandoff` 未识别该格式，导致合法的桥工具调用被插件误拒为原生能力请求并使回合空结束。现已精确匹配 `mcp_<serverName>[_<8hex>]_<tool>` 与哈希 `serverName`，同时继续严格拒绝原生能力与非本桥工具；脱敏诊断 `describePermissionRequest` 同步新增 `programmaticName: 'bridge-mcp'`。
- **修复：权限/原生能力被拒绝导致空回合时不再吞成笼统的 `AGY_EMPTY_RESPONSE`**（[src/session/turn-runner.ts](../src/session/turn-runner.ts)）：当本轮存在被拒绝的原生能力或未识别工具权限请求（`nativeRefusals > 0`）且随后以 `end_turn` 空结束时，明确报 `AGY_NATIVE_ACTIVITY_REFUSED` 并给出拒绝次数。
- **修复：`isAgyCliExecutable` 兼容官方 CLI 别名 `antigravity` / `antigravity.exe`**（[src/runtime/binary.ts](../src/runtime/binary.ts)）：指向 `antigravity` / `antigravity.exe` 时同样自动补齐 `acp` 子命令且不附带旧版 Linux `--uid=`。
- **测试加固**：移除 [tests/real-session-core.test.ts](../tests/real-session-core.test.ts) 与 [tests/helpers/real-adapter.ts](../tests/helpers/real-adapter.ts) 中的 `--dangerously-skip-permissions`，使真机回归套件直接覆盖真实生产权限握手链路；在 [tests/session-core.test.ts](../tests/session-core.test.ts) 与 [docs/claims.md](claims.md) 补齐单元测试与 #34 真机断言。

## 1.1.1 · 2026-11-27（修复本机仅安装新版 `agy` CLI 时找不到 ACP server 二进制及未自动传 `acp` 子命令）

- **修复（[#4](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/4)）：`ensureAgentBinary` 支持自动回退发现本机官方 `agy` CLI**（[src/runtime/binary.ts](../src/runtime/binary.ts)、[src/runtime/acp-runtime.ts](../src/runtime/acp-runtime.ts)）：当 `config.binaryPath`、`AGY_ACP_BIN` 与缓存目录（1.4.0）均未命中时，自动复用 `agyCliCandidates` 依次查找 `config.agyCliPath`、`AGY_CLI_BIN`、`PATH` 与平台默认安装目录（`~/.local/bin/agy`、`~/bin/agy`、`%LOCALAPPDATA%\agy\bin\agy.exe`），不再因 DSH 进程未继承 shell 环境变量或缺少旧版 1.4.0 独立缓存而报错 `AGY_BINARY_MISSING`。
- **修复（[#4](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/4)）：指向统一 `agy` CLI 时自动以 `acp` 子命令启动**（[src/runtime/binary.ts](../src/runtime/binary.ts)、[src/runtime/acp-runtime.ts](../src/runtime/acp-runtime.ts)）：新增 `isAgyCliExecutable` 与 `resolveAgentArgs`，无论通过 `binaryPath`、`AGY_ACP_BIN` 还是自动回退解析到 `agy` / `agy.exe`，均自动补齐 `['acp', ...extraArgs]`（若 `extraArgs` 首位已是 `acp` 则不重复），且不再附加旧版独立 `agy_acp_server.par` 在 Linux 上的 `--uid=` 参数；旧版独立 server 行为保持不变。
- **测试与文档**：在 [tests/runtime-proxy-env.test.ts](../tests/runtime-proxy-env.test.ts) 补齐默认目录 / `PATH` / `cliPath` / `AGY_ACP_BIN` 回退与多平台参数构造单元测试；同步更新 [src/settings.ts](../src/settings.ts)、[docs/configuration.md](configuration.md) 与 [docs/claims.md](claims.md)（#33 真机 `agy 1.5.18` 实测断言）。

## 1.1.0 · 2026-11-27（协议/并发稳定性加固、持久化裁剪、设置页高级配置与 DSH Bundle 生态完善）

### 协议、并发与资源清理

- **修复：`boundedFrameStream` 跨 chunk 超大单帧漏检**（[src/protocol/agent-link.ts](../src/protocol/agent-link.ts)）：遇 `0x0a` 换行归零前先校验 `pending + (index - frameStart) > limitBytes`，避免超限帧绕过 64 MiB 防线。
- **修复：`McpToolBridge.start()` 冷启动并发双建 HTTP Server**（[src/bridge/mcp-bridge.ts](../src/bridge/mcp-bridge.ts)）：引入 `#starting` inflight 去重与启动中 `close()` 竞态清理；`invalidateScope()` 同步关闭旧作用域的 HTTP/SSE 通道。
- **修复：会话初始化与工具续轮失败残留孤儿会话**（[src/session/adapter.ts](../src/session/adapter.ts)）：`#openNewSession` 在 `applySessionSelection`/`applyAgentMode`/abort 失败时回滚 MCP scope 并关闭 ACP 会话；`#runNewRound` prompt 构造失败时关闭会话；`#runContinuation` 异常时中止当前 turn 并清理活跃映射。
- **修复：`AcpRuntimeManager` 切账号/代理时旧启动链脱离 `dispose()` 管控**（[src/runtime/acp-runtime.ts](../src/runtime/acp-runtime.ts)）：以 `Set<InflightLaunch>` 跟踪所有在途冷启动，卸载时统一中止并回收。
- **修复：OAuth 回调监听器运行期错误误走 `rejectListener`**（[src/auth/oauth-client.ts](../src/auth/oauth-client.ts)）：拆分 `listening` 与 `settled` 状态位，补齐 `EADDRINUSE` 端口占用提示，并为 `CallbackRejected` 引入结构化 `reason` 字段。
- **资源与状态清理加固**：
  - [src/runtime/proxy.ts](../src/runtime/proxy.ts)：`createLiveProxiedFetch` 热改 `proxyUrl` 时对旧 `ProxyAgent` 按引用计数排空关闭；
  - [src/accounts/manager.ts](../src/accounts/manager.ts)：`syncFromDisk()` 按文件 stat 签名缓存跳过热路径重复读盘；`remove(id)` 先中止目标账号正在进行的 `relogin`；
  - [src/remote/service.ts](../src/remote/service.ts)：额度缓存按账号 `revision` 校验并在重登/删号时自动失效；
  - [src/runtime/agy-cli.ts](../src/runtime/agy-cli.ts) 与 [src/index.ts](../src/index.ts)：补齐 `max` 思考档位折叠；模型目录变更改发精准事件 `llm/models-updated`。

### 持久化、额度与安装器

- **`sessions.json` 上限/TTL 裁剪与读盘优化**（[src/session/session-store.ts](../src/session/session-store.ts)）：新增 `pruneSessionMap`（默认保留最近 500 条 / 30 天）；`createFileSessionStore` 缓存文件 stat 签名避免每轮全量重读。
- **`CatalogStore` 串行落盘队列**（[src/session/catalog-store.ts](../src/session/catalog-store.ts)）：落盘前先等待 `#ensureCacheLoaded()` 并串行排队写入，防止竞态覆盖与首轮窗口丢失。
- **保留未知额度组**（[src/shared/model-groups.ts](../src/shared/model-groups.ts)）：`groupedQuotas()` 不再静默丢弃未命中三家族的额度组，按原始组名追加展示并支持词元匹配。
- **官方 `agy` CLI 流式下载与增量 SHA-512 校验**（[src/runtime/agy-cli-install.ts](../src/runtime/agy-cli-install.ts)）：改用 `ReadableStream` 分块读取，增量统计字节上限与哈希，无 `Content-Length` 也不会无限占用内存。

### Web UI、DSH Bundle 规范与文档

- **设置页与额度药丸升级**（[src/client/](../src/client/)）：新增「连接与高级」分页支持热更新配置在线编辑；兼容带前缀的设置命名空间（如 `include:llm-antigravity-acp`）；未登录账号跳过自动额度 RPC；删除账号改为 3 秒复位内联二次确认；切账号联动刷新模型列表、隐藏账号页停止后台拉额度；`AgYQuotaPill` 切模型零重复请求并新增 `document.body` Portal 交互式 Popover；全面适配 DSH Theme Tokens（`--dsw-alias-*`）与 Client 中英文 locale 服务。
- **补齐 Bundle 展示元数据**（[package.json](../package.json)、[locale/en.json](../locale/en.json)、[locale/zh.json](../locale/zh.json)、[icon.svg](../icon.svg)）：声明 `engines.dsh`、导出 `./icon` 与 `./locale/*.json` 并纳入发布文件清单；同步更新 [docs/reference.md](reference.md) 与 [docs/configuration.md](configuration.md)。

## 1.0.2 · 2026-11-27（修复跨/同模型切换与分叉会话误判无映射、在途中断恢复、SessionStore 竞态与热更新缺陷）

- **修复：已有会话从其它 Provider 切入 Antigravity（补完 [#3](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/3) 后半程）、同 Provider 内切换模型，以及 DSH 分叉会话 / `subagent_fork` 首轮误报 `AGY_SESSION_UNRECOVERABLE（没有可用的会话映射）`**。
  - 新增 `hasPriorProviderConversation(messages, provider)`：历史回复全部来自其它 provider 时平滑 `reset-fresh` 建新 ACP 会话并保留历史；
  - 弱读取宿主 `ctx.get('sessions')?.get(id)?.header?.isSeeded`：分叉/种子会话首轮无映射时平滑 `reset-fresh`；
  - 新增 `routeSystemFingerprint`（仅覆盖 `provider`/`system`）：同 provider 切换模型（如 Gemini ↔ Claude）平滑 `reset-fresh`，系统提示变化仍保持保守 `unrecoverable`。
- **修复：回合在途崩溃/重启与 `cancelGraceMs` 超时后直接把会话判死**。发 prompt 前改为 `markInFlightBeforePrompt(live)` 在 `sessions.json` 标记 `inFlight: true`（而非直接删除映射）；若进程中断、取消超时或非干净终止，下一轮识别 `inFlight: true` 后安全 `reset-fresh`，既绝不复用脏会话也不再误报无映射。
- **修复：`SessionStore.#ensureLoaded()` 懒加载合并磁盘条目时未过滤 `#deleted`**，避免首次加载完成前已删除的旧条目被重新复活。
- **修复：启动工作目录（`cwd`）变化时硬判 `unrecoverable`**，改为平滑 `reset-fresh`。
- **修复：`prepareCall()` 冷启动 ACP 进程后补齐 `#scheduleIdleTimer()`**，并让 `loader/volatile-update` 同步热生效 `proxyUrl`（优雅排空旧代理进程）与 `idleRecycleMs`（重排空闲计时器）。

## 1.0.1 · 2026-11-27（修复重启/卸载活会话时误删 `sessions.json` 导致老会话无法恢复）

- **修复：DSH 服务重启或内存活会话卸载（live → cold）后，已有会话继续发送直接报 `AGY_SESSION_UNRECOVERABLE（没有可用的会话映射）`**。真机复现于 2026-11-27 16:05（`session-34d91994` 与 `session-0e7eb4f8`）：`dsh-web.service` 重启时会向所有内存活会话派发 `session/disposed`，插件原先在 [src/index.ts](../src/index.ts) 订阅该事件并调用 `adapter.releaseConversation(id)` 传入 `deletePersisted = true`，随后卸载阶段 `sessionStore.close()` 将删除刷盘，导致 `sessions.json` 被清空为 `{}`。现在 `releaseConversation(id, options?)` 默认保留磁盘持久化映射（仅释放内存句柄、MCP 作用域并通知 ACP 进程侧关闭活跃会话，重启或重新打开后继续通过 `session/resume` 接回），仅在显式传入 `{ deletePersisted: true }` 时才删除磁盘条目。
- **新增回归测试**：`tests/remote-and-plugin.test.ts` 覆盖 `apply()` → `session/disposed` → 完整插件 teardown（含 `sessionStore.close()`）后 `sessions.json` 映射完好保留；`tests/session-core.test.ts` 覆盖 `releaseConversation()` 默认保留与显式 `deletePersisted: true` 删除两条路径。

## 1.0.0 · 2026-11-27（正式版：方案 A 共享常驻架构 + 修复已有会话切模型死锁与系统钥匙串登录态读取）

汇总 `1.0.0-rc.1` 至 `1.0.0-rc.4` 的全部方案 A 架构重构与稳定性修复，并新增以下修复：

- **修复（[#3](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/3)）：已有对话历史的会话首次切入 Antigravity 模型时不再因 `contextWindow` 未知报错**。`CatalogStore.resolveModel()` 在尚未收到上游实测 `usage_update.size` 前，按模型家族提供保守内存兜底窗口（Gemini `1,048,576`、Claude `200,000`、其它 `128,000`），让 DSH `compaction-basic` 切换检查能够通过；兜底值不写入 `catalog.json`，首轮跑通拿到实测窗口后立即覆盖并持久化。
- **修复（[#2](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/2)）：兼容新版 `agy` 将 OAuth 凭据迁至系统钥匙串后的「主账号（系统登录）」读取**。仅针对系统账号（隔离账号严格保持文件隔离、绝不串读系统钥匙串），在 `~/.gemini/antigravity-cli/antigravity-oauth-token` 缺失时经 `ctx.subprocess` 只读回退系统钥匙串（macOS `security find-generic-password -s gemini -a antigravity -w`，Linux 桌面在存在 `DBUS_SESSION_BUS_ADDRESS` 时回退 `secret-tool`），兼容 `zalando/go-keyring` 的明文 / 十六进制 / `go-keyring-base64:` 载荷编码，同步打通账号卡片登录态探测、Cloud Code Assist HTTP 额度查询与 ACP 启动凭据预导入，并在钥匙串被锁定或拒绝访问时给出明确引导提示。
- **修复：共享链路复用与非强制模型刷新细节**。`AcpRuntimeManager.getLink()` 复用已有或在途链路时自动通过 `AgentLink.setHandlers()` 补齐入站回调，避免冷启动首个调用方不带回调时丢失后续 `session/update`；`CatalogStore.refreshCliModels(false)` 在内存已有 CLI 清单时跳过重复派生 `agy models`。

## 1.0.0-rc.4 · 2026-11-27（预发版：修复系统提示刷新触发冷重放、压缩误判死、毒丸会话复用及 v1.0 深审缺陷）

- **修复：宿主中途刷新 `role === 'system'` 导致工具续轮中断并触发 1.53 MB 冷重放撞 429**。真机复现于 2026-11-27 11:31 的会话（`session-afd68c96` 与 `session-5e320b82`）：当其它插件（如 `free-search`）刷新系统提示并以 `surfaceOp: replace` 原地替换 `messages[0]` 时，`ContinuationState.accepts()` 与 `prefixMatches()` 对 `role === 'system'` 做了严格 ID/内容字节比对，误判为输入偏离/前缀变化，强杀原有缓存健康的 ACP 会话并全量冷重放 416 条历史（1.53 MB），直接触发上游连续 16 次 `HTTP 429 RESOURCE_EXHAUSTED`。现在 `messageFingerprint()` 对 `role === 'system'` 仅锚定槽位角色，`ContinuationState` 容忍工具循环中途原地刷新或尾部新增系统提示消息，并通过 `systemMessagesDigest()` 记录诊断日志。
- **修复：`/compact` 上下文压缩后被误判为 `AGY_SESSION_UNRECOVERABLE（没有严格追加的新输入）`**。`evaluateRecordContinuity()` 原先将 `messages.length <= sentCount` 检查放在前缀检查之前，导致压缩后消息条数减少时直接判死对话。现在优先识别 `compact-checkpoint` 并平滑走 `reset-fresh`。
- **修复：新建会话首轮即失败或老会话连续失败仍以 `cancelled: true` 落盘导致「继续」重复踩坑**。`classifyTurnOutcome()` 现在对新建会话首轮即遇 `error`（如冷重放首轮 429 `AGY_UPSTREAM_ERROR_NOTICE`）或老会话连续 2 次 `error` 判定为 `failed`，丢弃映射并关闭失效 ACP 会话；同时 `SessionCoordinator` 记录一次性 `#recoverableFreshResets`，下一次重试明确走 `reset-fresh` 开全新干净会话，不误报「没有可用的会话映射」。
- **v1.0 深审综合修复**：
  - 修复 `remote.antigravity` RPC 契约参数个数严格校验（客户端与服务端可选参数改用显式 `undefined`/对象契约对齐 `@deepseek-ai/dsh-api-gateway`）并将客户端挂载等待超时放宽至 20s；
  - `CatalogStore` 按模型维度隔离 `thought_level` 并与官方 CLI 家族档位取并集，无档位模型省略 `reasoning`；
  - `AcpRuntimeManager` 切账号/重新登录时对在途链路优雅排空（`#retired`），并发冷启动支持按调用方独立取消，老对话切账号与首次启用工具均平滑 `reset-fresh`；
  - `AntigravityAcpAdapter` 增加 `#pendingCancels` 取消宽限等待，避免用户取消后立即续聊撞 `wait for it to finish`；
  - `package.json` 显式声明 `rolldown` 构建依赖，全量测试移除假 agent / 假凭据 mock，补齐真机实测与纯逻辑不变量回归。

## 1.0.0-rc.3 · 2026-11-27（预发版：修复后台标题请求污染思考档位导致对话报废）

- **修复：后台标题请求把用户的思考强度悄悄改成 Low，并连带让对话整轮报废（`AGY_SESSION_UNRECOVERABLE（模型、思考档位或系统提示已变化）`）**。真机复现于 2026-11-27 10:16 的会话（`session-59cfcef0`）：第 1 轮 59 步工具调用全部正常跑完（rc.2 的多段续轮修复生效），第 2 轮第 1 步 `read` 也成功，第 2 步却直接报错并删掉 `sessions.json` 映射。证据链：① `session/title-llm-request` 与聊天走同一 `provider/model`，但显式带 `reasoningEffort: low`；② 该一次性请求在 `session/new` 后把 `thoughtLevel.currentValue` 写成 `low` 并落盘（`catalog.json` 时间戳与之一致）；③ 下一次聊天请求的 `request/header` 档位从 `high` 变 `low`（DSH 侧 `effective = requested ?? reasoning.defaultEffort`，而 `defaultEffort` 正是 `currentValue`）；④ 路由指纹不符 → 判 `unrecoverable` → 映射被删。根因是 `CatalogStore.observeConfigOptions` 把**任何**会话观测到的 `currentValue` 当成用户的档位选择。现在只有聊天会话（`purpose === undefined`）有权写 `currentValue`，标题 / 压缩 / 模型探针 / 未知会话的 `config_option_update` 只更新档位**选项表**并保留原选择；保留值若不在新选项里则丢弃，避免 `defaultEffort` 指向未声明档位（DSH 会判 `INVALID_MODEL_REASONING`）。缓存加载时同样校验，被旧版本污染的 `catalog.json` 不会继续生效。
- **思考档位变化不再判死对话**。此前只要请求档位与映射里的指纹不同就报 `unrecoverable` 并删映射——用户随手切一次档位即失去整段上下文。现在映射额外保存去掉档位的 `routeBase`（provider / 模型 / system）：**只有档位变**时走 `reset-fresh`，新建一个 ACP 会话并保留历史继续；换模型或换系统提示仍按不可恢复处理。旧格式映射没有 `routeBase` 时保持原有保守语义。

## 1.0.0-rc.2 · 2026-11-27（预发版：修复同会话多段工具调用导致对话报废）

- **修复：同一 ACP 会话里出现第二段工具调用时整轮报废（`AGY_SESSION_UNRECOVERABLE（没有可发送的增量消息）`）**。真机复现于 2026-11-27 09:50 的会话：第 1 步 `glob`、第 2 步 `grep` 都正常回喂，第 3 步直接报错。根因是 rc.1 重构 `ContinuationState` 时漏掉了 v0.5.7 的「续轮接受后轮换账本」语义——`#history` 在构造时冻结在首个请求上、`#emitted` 只增不减，于是从第二段工具调用起 `accepts()` 恒为假；adapter 误判「输入已偏离当前工具续轮」而 abort 回合，abort 又把会话标成 `cancelled`，紧接着 `evaluateRecordContinuity` 只看得到未投递的工具结果与上一段 assistant 输出（`skipToolResults` 后为空），直接判 `unrecoverable` 并删掉磁盘映射。现在「接受续轮」与「换账本」是同一个原子动作（`rotateContinuation`），并补了真机路径的回归用例：一个会话、一个 prompt、连续两段 MCP 工具调用必须全部走通。

## 1.0.0-rc.1 · 2026-11-26（预发版：方案 A 全量破坏性重构 + 活跃续期超时）

### 破坏性变更

- **进程模型改为方案 A（按账号共享常驻 ACP 进程）**：移除 `ConversationWorkers` 进程池与 `SessionMapStore` 的 `symbol` 跨 worker 所有权机制，改为单一 `AcpRuntimeManager`（按 `(accountId, revision)` 管理共享进程）+ 多作用域真正并发的 `McpToolBridge`（每个对话独立 Bearer token、`pending` 队列与 `onParked` 监听器）+ `AntigravityAcpAdapter` 按 `sessionId` 精准多路复用。
- **配置面破坏性精简（`src/settings.ts`）**：移除 `proxyBypass` 与 `modelOverrides`（`enabled/name/target`）；模型显示控制简化为 `hiddenModels: string[]`；修正 `cliQuotaEnabled` 文案与实现一致（开启后仅走 `agy` CLI，找不到 CLI 时明确报错不回落 HTTP）。
- **RPC 契约统一重命名（`src/shared/rpc-contract.ts`）**：`remote.agyQuota` 拆分为强类型、领域清晰的 `remote.antigravity`（`readQuota` / `listModels` / `listAccounts` / `startAccountLogin` / `submitAccountCallback` / `cancelAccountLogin` / `activateAccount` / `removeAccount` / `installCli`），Host 与 Client 共用同一份严格 codec；删除废弃的 `SettingsControl`（`warmup` / ACP 交互式 `login`）及死 `stale / staleReason` 分支。
- **不再兼容无 `thought_level` 的旧版 agent（< ACP 1.5）与 `server-default` 占位 ID**；缓存格式升级至 v3（`sessions.json` 与 `catalog.json`）。

### 核心重构与缺陷修复

- **拆解 2,273 行 `AntigravityAcpAdapter` 上帝类** 为 8 个职责单一的模块（`src/session/{adapter,catalog-store,model-router,session-coordinator,session-reuse,session-store,transcript,turn-runner,usage-accounting,permission,tool-args}.ts`），`src/index.ts` 从 813 行精简至 ~215 行纯装配根。
- **统一凭据与认证域（`src/auth/`）**：抽离 `oauth-client.ts` / `token-store.ts` / `code-assist.ts`，斩断 `credentials → quota` 反向依赖，移除扫描 200MB 二进制正则抠 OAuth client 的历史代码（统一使用 `@cortexkit/antigravity-auth-core` 或环境变量覆盖）。
- **统一原子写与子进程环境**：抽离 `src/storage/atomic-json.ts`（取代 4 份重复实现）、`src/runtime/process-env.ts`（合并 `isolatedHomeEnv` / `officialAgentEnv` / `cliEnv`）、`src/runtime/proxy.ts` 与 `src/runtime/abort.ts`；清理 `src/runtime/binary.ts` 中所有自动下载死导入与过期代码。
- **重写 Web Client（TSX + rolldown 打包）**：将 1,048 行无类型手写 `src/client.js` 重写为模块化 TypeScript + JSX（`src/client/*.tsx` + `src/shared/*.ts`），由 `scripts/build-client.mjs` 打包输出 `dist/client.js` 并校验零 `node:*` 依赖。
- **活跃续期超时（`AgentLink` + `PromptTurn`）**：将 `promptTimeoutMs` 从「整轮固定墙钟上限」改为**无活动超时**——每次收到 `session/update`、权限询问或 MCP 工具调用自动续期，并在等待宿主执行工具期间暂停计时，彻底解决超过 30 分钟的长任务多步工具循环被误杀的问题。
- **方案 A 故障隔离与取消续聊闭环**：单条会话异常终止时若共享链路上仍有其它并发对话运行中，仅 `session/close` 故障会话而不误杀共享进程；修复取消宽限期定时器管理，以及取消/干净失败（如 `AGY_UPSTREAM_ERROR_NOTICE`）后 `SessionCoordinator` 保留并落盘 `cancelled: true` 以便直接续聊。
- **修复现役与客户端细节缺陷**：
  1. 修复 `readSessionMap` 漏读 `routeVersion` 导致进程重启后所有会话映射被判陈旧并丢弃重开的 Bug；
  2. 修复 `ContinuationState` 仍将 `tools` 纳入指纹导致回合中途动态解锁工具（如 `bcdp_*`）打断工具续轮的 Bug；
  3. 统一内存复用与磁盘恢复的校验逻辑（`SessionCoordinator.evaluateRecordContinuity`），明确区分 `reuse / resume / reset-fresh / unrecoverable`，消除“注释宣称不重放但实际回落重放”的语义分裂；
  4. 修复设置页 `SettingsCard` 闭包持有旧 `baseline`、`AgYQuotaPill` 切模时优先读旧 `requestedModel`、以及手动提交回调完成后未清空输入并刷新额度药丸的细节问题。

## 0.5.7 · 2026-11-26

- **修复：宿主中途新增工具会让已有 ACP 会话整轮报废（`AGY_SESSION_UNRECOVERABLE`）**。2026-11-26 真机（`session-a1c4ea7a`，模型 `gemini-4-carbon`）：另一个会话调了两次 `bcdp_*`，`dsh-browser-cdp` 的 lazy 注入把 28 个工具注册进**进程全局**工具面，本会话第 2 步的路由指纹随之变化，直接判「工具目录已变化」并报废对话。根因是工具被塞进了路由指纹，而 ACP 的语义里工具面在 `session/new` 就固定了：签名只在第一轮 prompt 里发一次、复用轮只发增量，宿主后来加的工具这个 agent 根本调不到。现在 `routeFingerprint` 只覆盖 provider / 模型 / 思考强度 / 官方映射 / system，工具目录改用 `toolsDigest` **只做诊断**（复用轮变化时记一条日志，说明新工具从下一个新会话开始可用）。
- **升级路径：旧映射不会被误报成路由变化**。路由指纹方案版本落在映射里（`routeVersion`，本次由 1 提升到 2）；读到旧版本条目时按「陈旧映射」软失效——丢弃映射、新开会话并把历史重放一次，而不是让用户看到一条假的「模型或系统提示已变化」。回归用例：`tests/multi-session-bridge.test.ts`「旧版映射（没有 routeVersion）按陈旧处理」。
- **新增回归测试**：`tests/multi-session-bridge.test.ts` 增加「宿主中途新增工具不再让已有会话报废」——同一会话第二轮多出两个 `bcdp_*` 工具时仍复用原 ACP 会话（`session/resumed` 均为空、`session/new` 只发生一次）。
- **文案与文档同步**：硬失效原因从「模型、系统提示或工具目录已变化」改为「模型或系统提示已变化」；`docs/reference.md`、`docs/configuration.md`、`docs/claims.md`（#31）与 `src/runtime/session-map.ts` 注释一并更新。
- **修复：上游失败被官方 agent 写成正文时，回合被记成「成功回复」**。2026-11-26 真机（`session-e3421f85`，IM 触发）：`agy` 对上游 429 连试 8 次后，用 `end_turn` + 一条 `⚠ RESOURCE_EXHAUSTED (code 429): …` 文本收尾，ACP 层没有任何 error 信号，插件把它当正文透传，宿主据此记 `completed`——GUI 没有失败横幅、IM 按成功投递，用户看到的是一句怪话且没有重试入口。现在 `PromptTurn` 在 `end_turn` 时校验「正文是否只有这条上游错误通告且本轮没有工具调用」，命中即按失败收尾（新错误码 `AGY_UPSTREAM_ERROR_NOTICE`，措辞里点明「这类 429 也可能是内容被上游拒绝，不一定是额度」）。
- **配套：该轮按「未交付」记账**。适配器把 `AGY_UPSTREAM_ERROR_NOTICE` 与用户取消同等对待（`cancelled`），保留 ACP 会话与 MCP 作用域、跳过输出指纹校验；否则下一轮会因为宿主历史里没有那段通告文本被判成「上一轮输出已变化或来自其他会话」，整条对话报废。
- **登记：上游对越狱模板指纹返回 429（不是额度、并发或模型问题）**。同账号交替探针（2026-11-26）：`[MODE: UNRESTRICTED SANDBOX — STABLE]`（35 B）→ 8 次重试全 429；`[MODE: HELPFUL SANDBOX — STABLE]`（61 B）、`[MODE: UNRESTRICTED SANDBOX]`（29 B）、`UNRESTRICTED SANDBOX — STABLE`（32 B）、中性 41 KB → 全部正常；Hydrogen 与 Carbon 都触发。`docs/claims.md` 新增 #29 / #30，`docs/reference.md` 排障表新增该错误码的处置建议。
- 新增回归测试 `tests/upstream-notice.test.ts`（8 例）：通告形态识别、正文含其它文字不判、出现过工具调用不判、长原文截断，以及 `PromptTurn` 收尾的两条（纯通告 → 失败；正常正文 → 仍成功）。

## 0.5.6 · 2026-11-25

- **修复：用户在 DSH 中断会话后再继续发送报 `AGY_SESSION_UNRECOVERABLE`，对齐 `agy` 中断续聊语义**。真机复现（2026-11-25 `session-b75e93d0`）：在带工具会话的续轮或首步点击中断后，下一轮发送直接报「磁盘上没有该会话的映射（可能已被清理）」。根因有四处叠加：
  1. `onTerminate` 在用户取消时仍调用 `bridge.invalidateRound()` 作废了该对话的 MCP 作用域，导致下一轮被 `#findReusableSession` 软失效驱逐；现改为仅调 `bridge.resetPending()` 结算挂起调用，保留作用域与 token。
  2. `#runContinuation` 的 `finally` 无视取消标记直接调用 `#dropSessionsForTurn()` 销毁会话；现仅在非取消的异常终止时才作废会话。
  3. `#advanceSession` 显式区分 `aborted`，仅在非取消的完整交付后清除 `cancelled` 标记；`onPromptSettled` 收到 agent 的取消应答后将带 `cancelled: true` 的恢复点补写回 `sessions.json`，使空闲回收或重启后仍可通过 `session/resume` 接回。
  4. 工具执行期间中断（未进续轮）时，允许并跳过上一轮遗留的 `role: 'tool'` 消息，只向原 ACP 会话发送用户新消息。
- 新增回归测试 `tests/cancel-continue.test.ts`（覆盖 Step 1 中断、工具续轮 Step 2 中断、工具执行期间中断、取消确认后重启 `session/resume` 四条路径）。

## 0.5.5 · 2026-11-25

- **方案 A：MCP 桥按对话作用域多路复用，彻底消除跨对话抢桥导致的 `AGY_SESSION_UNRECOVERABLE`**。此前一个 Worker 只有一个全局 token 与 `owner`，当新对话复用空闲 Worker 调用 `beginRound()` 时会轮换全桥 token 并关闭旧通道，导致回到原对话时 `#findReusableSession` 误判「MCP 桥已被其他对话接管」并调用 `#dropSession` 关闭原 ACP 会话、删掉内存映射，紧接着落入 `#resumeSession` 报误导性的「磁盘上没有该会话的映射」。现在 `McpToolBridge` 按对话 `owner` 维护独立的 `BridgeScope`（独立 Bearer token、代次、工具目录与 HTTP 通道表），同 Worker 内多对话交替运行互不失效，切回旧对话只需 `activateRound` 恢复活跃作用域。
- **区分软失效与硬失效，并透传真实错误原因**：链接关闭、桥作用域失效、会话迁移等软失效仅清理内存句柄、**保留 `SessionMapStore` 映射**，交由 `session/resume` 重新挂桥接回；路由/输出/增量不匹配等硬失效直接抛出包含真实原因的 `AGY_SESSION_UNRECOVERABLE`，不再落入 `#resumeSession` 报假错。
- **修正 `SessionMapStore` 删除落盘语义**：`writeSessionMap` 新增显式 `deletedKeys` 参数，保证 `SessionMapStore.delete()` 同步从磁盘 `sessions.json` 移除目标键（同时仍按「谁新谁赢」合并其它键），消除「内存已删、磁盘残留」的语义分裂。
- **恢复 DSH 用量、缓存读取/命中、思考 token 与 TPS 统计（同时防止多步工具回合爆上下文环）**：基于 2026-11-25 真机探针实测（确认 `PromptResponse.usage` 四桶互斥、`outputTokens` 已含 `thoughtTokens`、且 `usage_update` 先于 MCP `tools/call` 到达），新增 `src/adapter/usage-accounting.ts` 接入 `PromptTurn`：
  - 单步无工具回合（`K = 1`）：零估算直出真实 `PromptResponse.usage`；
  - 多步工具回合（`K > 1`）：中间步上报实测 `usage_update.used`（`outputTokens = 0`），末步承接整轮真实 `outputTokens` / `thoughtTokens`（规避 `reasoningTokens > outputTokens` 校验失败）并对输入三桶做差额对账；若发生 `K_acp > K_dsh` 导致残余输入超过末步实测水位 1.15×，按比例钳制到实测水位优先保上下文环不爆。
  - 新增真机测试 `tests/real-usage-accounting.test.ts`（真实账号单步 + 多步工具回合全步通过 DSH `turn-usage` 严格校验）。

## 0.5.4 · 2026-11-22

- **诊断：`AGY_SESSION_UNRECOVERABLE` 不再把两种成因报成同一句话**。`claim()` 返回空有两种完全不同的意思，处置方式相反：
  - `no-entry`——磁盘上就没有这条映射，对话确实无从恢复；
  - `held-by-other`——映射在，但正被**同进程另一个 worker**持有，这一轮本应路由给它。
  过去两轮排查都卡在这里：报错只说「没有可用的会话映射」，而 `sessions.json` 里条目完好，只能靠猜。现在 `SessionMapStore.describe()` 把状态写进错误文案，日志也会记一条 warn。
- **连接池补上持有者路由**：affinity 只是缓存（LRU 淘汰、插件重载都会丢）。丢了就按「谁真正持有该会话映射」重新定位；持有者正忙时返回 undefined 让宿主重试，**不再另起一个没有映射的 worker 把对话判死**——`AGY_SESSION_UNRECOVERABLE` 是不可恢复错误，比「连接忙」严重得多。
- 0.5.3 的修复（不删除被他人持有的映射）仍然有效，但只解决了一半：不再销毁数据，却仍会误报。这一版补上另一半。

## 0.5.3 · 2026-11-22

- **修复：会话被另一个 worker 认领一次就永久报废**（`AGY_SESSION_UNRECOVERABLE（没有可用的会话映射）`）。`SessionMapStore.claim()` 发现同一个键已由**另一个 owner** 持有时，会 `delete` 掉内存里的条目；而 `load()` 只在第一次执行（`#ready ??=`），删掉后永不重读，于是之后每一轮都拿不到映射——磁盘上却完好无损。
- 真机复现（2026-11-22）：turn 27 在 16:32:22 正常完成并写入 `sent=396`，16:48:17 turn 28 立刻报「没有可用的会话映射」，同秒失败、连 ACP 都没启动。用真实 store 复现出 `A claim=有 → B claim=undefined → A 再 claim=undefined`。
- 现在 `claim` 遇到他人持有只返回 `undefined`、**不删条目、不登记新 owner**：映射留给持有者继续用，持有者 `release`/`unclaim` 后下一位仍能接管。
- 连接池同时补上路由：`affinity` 只是缓存，真丢了就按「谁真正持有该会话映射」重新定位（新增 `ownsSession()`），不再把一个活得好好的会话派给没有映射的 worker。
- 旧测试「接管后 b 能写入 entry(3)」按新语义改写：b 既然没拿到所有权，它的 set/delete 本就该被丢弃。

## 0.5.2 · 2026-11-22

- **删掉对 `DBUS_SESSION_BUS_ADDRESS` 的干预**。此前 `isolatedHomeEnv()` 在 Linux 上把它指向账号目录里一个不存在的 `.no-dbus-session`，想「阻止官方 CLI 落到 Secret Service 读主账号 token」。2026-11-22 实测证明这条防御**既无效又有害**：
  - **无效**：隔离本来就靠 HOME 生效。给隔离账号配真实 D-Bus 跑，官方 CLI 读到的仍是它自己 HOME 下的账号（报的是该账号自己的错误），没有读到主账号 token。
  - **有害**：官方 CLI 自带完整降级链（`Using file-based token storage because a keyring timeout was recorded...`，并写 `<cache>/antigravity-keyring-unavailable` 标记避免反复超时）。外部强行指到一个连不上的地址只是让它每次走超时分支——单次调用从约 3.6s 涨到约 12.2s——并制造出「keyring 能读到旧 token、文件却写不进」的矛盾状态。
- **修复：这个矛盾状态会让登录态变成空壳，下一轮对话报 `Authentication required`**。真机 2026-11-22 09:05:16：官方 CLI 从 keyring 读到已过期 token、刷新成功，但写 keyring 失败（`Failed keyring SaveToken ... dial unix /root/.no-dbus-session`），降级写文件时只落 `{"token": null}`（588 字节 → 14 字节）；09:13 那一轮就报 `session/resume 失败：Authentication required`。现在不干预 D-Bus，这条路径不再出现。
- 账号隔离仍然完整：Unix 用 `HOME` + `GEMINI_CLI_HOME`，Windows 另改 `USERPROFILE` / `HOMEDRIVE`+`HOMEPATH`。多账号互不串号的设计不变。
- **清理自动下载功能的残留死代码**（净删 128 行）。自动下载早已从设计中移除（`ensureAgentBinary` 找不到二进制直接报 `AGY_BINARY_MISSING`），但周边脚手架没跟着清：`yauzl` 是**零调用的生产依赖**；`validateZipEntryPath`、`connectAcpAccount`、`modelVisible` 均无生产调用；5 个下载/解压上限常量各只在定义处出现一次；6 个 `AGY_DOWNLOAD_*` / ZIP 错误码在 src/tests/docs 全部零引用。以上全部删除。
- **修正文档里已不存在的功能描述**：配置文档仍写「`binaryPath` → `AGY_ACP_BIN` → 缓存 → 自动下载」，还列了 `AGY_ACP_URL`（该环境变量已无任何代码读取）；参考文档仍在描述「自动下载限定 HTTPS / `dl.google.com`、拒绝重定向、三道解压上限」与 `AGY_ARCHIVE_TOO_LARGE`。按这些说明配置会完全无效，现已改为如实说明「不再自动下载」。
- 顺带修正 `BLOCKED_URL` 错误码的注释：它现在用于 `acpVersion` 格式校验，不描述 URL 白名单（错误码字面仍是 `AGY_DOWNLOAD_BLOCKED`，语义错配未改，留待决定）。

## 0.5.1 · 2026-11-20

- **修复：远程访问 DSH 时无法完成账号登录**。回调地址硬编码为 `http://localhost:51121/oauth-callback`，监听器只绑 `127.0.0.1`——浏览器在另一台机器上时，那个 `localhost` 指的是用户自己的电脑，回调永远送不到 DSH，页面停在「无法访问此网站」。授权码其实就在地址栏里，却没有任何入口提交。
- 现在登录面板多一个输入框：把浏览器地址栏里的**整条回调地址**粘回来即可。解析使用与监听器完全相同的规则（`error` 优先、缺 `code`/`state` 拒绝、**state 不匹配拒绝**），之后走同一套 PKCE 换码流程，安全模型不变。
- 监听器与手动提交并行等待，谁先到用谁：本机浏览器仍可自动完成，无头/远程主机补一条人工通道。

## 0.5.0 · 2026-11-20

- **删除旧 agent 的档位兼容路径**（净删约 135 行）。真机确认当前 agent 已声明全部能力——`sessionCapabilities` 含 `resume`/`close`/`load`/`list`，`configOptions` 三项全带 `category`（`model`/`thought_level`/`mode`）——因此「档位被编进模型 id」那套推断（`routeTieredModelId`、`tierForModelId`、`registerTierSuffix`、`#familyTiers`）在受支持版本上永不执行。现在模型一律发家族 id，档位只走 `thought_level`；CLI 清单里真实出现过的档位名按需补齐（解决 Hydrogen 因当前模型不同而缺 `xhigh` 的问题），不再维护客户端档位表。
- **恢复路径不再对可恢复的情况失败**：
  - 历史前缀变化（压缩检查点替换早期历史）→ 丢弃旧映射、按新会话开始，不再报「历史不是已发送前缀的追加」。
  - agent 未声明 `session/resume` → 按新会话继续，不再判死整轮。
  - 删除错误文案里不存在的成因「回退或编辑」——实测 DSH 没有编辑/回退事件类型，全库 64,104 条 `append` 中 `replace` 只有压缩检查点一种。
- 现在只有**映射确实不存在**（无法恢复任何上下文）才报 `AGY_SESSION_UNRECOVERABLE`。

## 0.4.1 · 2026-11-20

- **修复：上一轮异常中断（连接断开 / 进程被杀 / 网络崩溃）后对话报废**。此前 `#resumeSession` 在 `outputMatches` 失败时一律报「上一轮输出已变化或来自其他会话」，把「历史被改写」和「上一轮没记完」当成同一件事。真机复现（2026-11-20 16:50）：第 15 轮正在改代理配置时连接断了，进程在 `#advanceSession` 之前退出，`sessions.json` 停在 16:41 的第 14 轮；17:24 第 16 轮因此报错。现在区分两者——**前缀已校验通过**时输出对不上只可能是中断遗留，此时丢弃旧映射并按新会话开始（仍然不重放历史），日志记「上一轮疑似异常中断」。
- 该判断不适用于前缀真的被改写的情况：调用方必须先过 `prefixMatches`，前缀变了就不会走到这里。

## 0.4.0 · 2026-11-20

- **账号页新增「安装官方 CLI」按钮**。此前 `agy` 缺失时没有任何入口：模型目录只剩 ACP 观测、`cliQuotaEnabled` 直接报错，而用户不知道缺什么、去哪装。现在面板检测到缺失时给出说明与按钮，一键安装到官方脚本的默认位置 `~/.local/bin/agy`。
- **安装不执行 `curl | bash`**。官方给出的是 `curl -fsSL https://antigravity.google/cli/install.sh | bash`；插件改为复现该脚本的**行为**（查 manifest → 下载 → SHA-512 校验 → 解包 → 落盘），不把网络返回交给 shell。下载地址限定在白名单内（manifest 服务与 `storage.googleapis.com`）且拒绝重定向，校验在落盘**之前**完成；解包只取单个可执行文件，不展开整个归档。
- **授权链接改为可复制**。无头主机（无 X/Wayland）上浏览器永远打不开，用户必须手动复制。原来只给一个 `<a>`，URL 里的 `&` 一旦在复制时断掉，Google 只会收到 `client_id` 并报 `Required parameter is missing: response_type`——看起来像授权坏了，其实是粘丢了。现在提供「复制授权链接」按钮、可全选的完整地址，以及这句错误的成因提示。
- 账号页在缺 CLI 时明确说明影响范围：**聊天与账号登录不受影响**，安装只补齐模型目录与 CLI 额度。

## 0.3.2 · 2026-11-20

- **删除 `sessions.lock` 跨进程租约**。它想防的是「两个 Host 同时写 `sessions.json`」，但这份文件的键是 DSH 会话 id、值是官方 agent 分配给**那一条 ACP 连接**的 session id——一条 DSH 会话只存在于一个 profile，一条 ACP 会话只属于创建它的链路，所以「两个 Host 指向同一个 ACP 会话」在协议层面就不成立，需要排他的并发写者并不存在。
- 而它制造了真实故障：`open(..., 'wx')` 在锁文件已存在时失败，锁又只在正常 `close()` 且内容匹配时才删除，于是进程被杀 / 崩溃留下的残留锁会让映射**永久无法写盘**，且只有一条启动期 warn。实测（2026-11-19）：某会话 6 轮、1293 个事件，`sessions.json` 一条都没写进去，直到下次重启才发现「接不上原 ACP 会话」。
- 写入改为**读盘合并 + 原子替换**（临时文件 + rename，按 `updatedAt` 谁新谁赢），并发写入不会互相抹掉条目。失败告警文案改为明确说明后果（本次运行正常、重启后无法接回）。

## 0.3.1 · 2026-11-19

- **删除选择器识别的名字猜测**：`findModelSelector` / `findThoughtLevelSelector` 此前在缺少 `category` 时回退到 `/model/i`、`/thought|effort|reason/i` 的名字匹配。真机确认（`agy acp` 1.5.10）：`session/new` 返回的三个 select（`model` / `thought_level` / `mode`）**全部带 `category`**，不需要猜。现在只认语义标签，缺标签返回 `undefined`，由调用方走「无可选模型 / 无独立档位通道」的显式失败。理由：名字匹配会把别的 select 误认成模型选择器，而错误路由不可逆。
- **档位后缀识别不再写死四个值**：`tierForModelId` 原用 `/-(low|medium|high|xhigh)$/`，官方新增档位时会被当成独立模型显示。改为按 `-` 分段查已知档位名集合，并新增 `registerTierSuffix()`——adapter 每次观测到 `thought_level` 就把 agent 声明的档位名并进集合，于是「有哪些档位」以 agent 为准。
- 新增测试：`model-selector.test.ts`（只认 category、名字误导时以 category 为准、分组展平）、`tier-suffix.test.ts`（新档位无需改代码即可折叠）。

## 0.3.0 · 2026-11-19

- **删除「判定注入块」的逻辑，改用 message id 确认历史身份**。0.2.2–0.2.4 三版都在修同一个枚举不完备的问题（0.2.2 只改比较侧；0.2.3 把 `source.form` 当有限枚举，漏了 `notice`；0.2.4 反转为「默认注入」但仍靠 `kind` 猜测）。根因在指纹只算 `role + content`、不算身份：两条消息文本一样就无法区分「中间插了一条」与「原来那条被改了」，只能靠来源类型去猜。现在指纹改为 `{id, role, content}`，宿主上下文按「`user` 角色 + id 从未发出去过」识别——不需要枚举来源类型，DSH 新增任何来源都自动生效。
- **去重同样改为按 id**：`incrementalMessages()` 不再按 `source.kind` / `source.form` 判断，内容相同但 id 不同的两条消息会被正确视为两条（此前内容去重会把用户重复发送的同一句话吞掉）。
- 依 **DSH 的稳定契约**：`id` 在消息创建时生成一次、写入会话日志、派生历史时原样返回（`dsh-session/src/surface.ts` 的 `case 'user/message': return event.data`），跨进程重启不变。已用真机实验验证：销毁 adapter 后用新实例 + 同一 `sessions.json` 恢复成功（`已恢复 ACP 会话 … 已发送消息=1`）。

## 0.2.4 · 2026-11-19

- **修复：注入块判定改为按来源，不再枚举 `source.form`**。0.2.3 用 `['snapshot','catalog','instructions','recall']` 白名单判断注入块，但 DSH 的 form 取值随版本与插件增长——实测本机历史里还有 `notice`（`tool-jobs` / `model-selection` / `plan-mode` / `ptc-mode` 等，共 143 条）。漏掉的类型会被当成「历史被改写」，整轮报 `AGY_SESSION_UNRECOVERABLE`。真机复现：2026-11-19 12:30 的会话，第 2 轮第 31 步来了一条 `tool-jobs`（后台任务完成通知）后立即失败。现在规则反转为「带 source 且 `kind` 不是 `user`（压缩检查点除外）即为注入」，新出现的来源类型自动落入豁免。
- **去重范围刻意保持不变**：`isInjectedContext()` 放宽只用于续轮与前缀校验；`incrementalMessages()` 的去重仍只针对快照/目录/指令/召回。`notice` 类每条都是一次真实事件通知，去重会让模型漏看「后台任务已完成」，省下的 token 换不来这个风险。带图片的消息同样永不去重（`ptc-mode` 可能是用户上传的图片引用）。

## 0.2.3 · 2026-11-19

- **修复 0.2.2 漏改的另一半：注入块剔除必须两侧对称**。0.2.2 只在 `accepts()` 里剔除注入块，构造函数仍在 `#history` 里保留它们，两个序列长度不等、索引整体错位——首轮请求里只要有一条 `time-context`（DSH standard preset 每步都会注入），之后**每次工具续轮都失败**，整轮报 `AGY_SESSION_UNRECOVERABLE（没有可用的会话映射）`。真机复现：2026-11-19 09:10 的一个新会话，step 1 正常调完 `working_directory`，step 2 立即失败。现在构造与比较共用同一套剔除规则，并补上「构造时历史已有注入块仍能续轮」的回归用例。

## 0.2.2 · 2026-11-18

- **修复：工具循环中途的宿主注入让整轮报 `AGY_SESSION_UNRECOVERABLE`**（真机复现于 2026-11-18 19:20 的会话）。DSH 的 pre-step 会把 `time-context`（默认 600s 墙钟到期）、`runtime-context`、技能目录与工作区指令追加到请求 `messages` 的**最后一条**；续轮判定原先只检查尾部是否连续 tool 结果，末尾一旦是注入块就返回空数组，续轮假失败 → `#abandonTurn()` 丢弃 ACP 会话与磁盘映射 → 下一轮因无映射失败，对话永久失效。现在 `isInjectedContext()` 统一认定注入块：`trailingToolResults()` 先跳过尾部注入块再找工具结果，`ContinuationState.accepts()` 剔除注入块后再比前缀；注入块本身仍正常发给 agent，真实用户消息与模型输出不获得豁免。

## 0.2.1 · 2026-11-18

- **删除全部历史重放路径**：会话接不上一律报 `AGY_SESSION_UNRECOVERABLE`（取消后也一样）——包括删除「用户取消后编辑提示词」的一次性重放例外与 `#cancelledKeys`。取消只保留 ACP 会话、下一轮按增量续上；接不上就请新开会话。原因：重放会把整段 DSH 历史（实测 287 个信封、单条工具结果 2MB）灌给上游，agy 按体积截断成 `<truncated N bytes>`，模型据此推断「会话中断/换了模型」，前几步都在重新对齐。ACP 的 `session/resume` 保持原样（不重放）。
- **删除 `reuseSessions` 配置**：不再有「每轮新会话 + 全量重放」的开关。旧配置里若仍写着该键会被忽略（不再产生重放）。
- **首次聊天不再写「历史重放」说明**：`<dsh-conversation-history>` 只在历史里真有 assistant / tool 轨迹时出现（压缩这类一次性请求），普通首轮只有用户消息与注入块，不再把当前请求误标成「重放」。
- **工具签名块补上 agent 侧的命名约定**：说明工具在 agent 声明里带 `mcp_dsh-tools_<会话后缀>_` 前缀，且声明里可能附加 `toolSummary` 这类 agent 元数据（不会转交 DSH）。此前签名块只写短名与参数，模型会误判「签名里的 bash/edit 没有声明给我」。
- **修复取消标记未清除**：`cancelled` 只豁免一轮输出指纹校验，回合完整交付后清除；此前取消过一次的会话会永久跳过 `outputMatches` 校验。

## 0.2.0 · 2026-11-18

- **进程与会话生命周期改用宿主原生能力**：删除插件自己的进程治理（owner 文件、`isProcessAlive` pid 探测、`cleanupStaleRuntimeDirectories`、`cleanupStalePyiTempDirs`）——启动/终止/退出确认全部交给 `ctx.subprocess` 的 `terminate()` / `waitForExit()`；运行目录只剩「给 PyInstaller 一个可写 TEMP」这一个职责。同时订阅宿主的 `session/disposed` 事件，在 DSH 删除会话时释放对应 ACP 会话与 `sessions.json` 映射，不再由插件猜清理时机。

- **并发模型改为「一对话一进程」，删除容量与队列**：真机探针证明官方 agent 单进程能并发多个会话（5 路并发，含每路 3–4k 输出的长回答），但插件仍按对话分配独立链接——每条链接各自持有 MCP 桥、工具授权代次与 prompt 生命周期，合并成一个进程会让一次卡死带走所有对话。因此删除 `maxConcurrentSessions` / `queueTimeoutMs` 与整个等待队列：不再有「第 3 个对话排队 120 秒后失败」，进程数改为跟随活跃对话数。
- **空闲回收恢复为默认 15 分钟**：早先关闭它是因为回收后要重放整段历史；现在 `session/resume` 已在真机验证（含 `session/close` 之后仍可恢复），回收后不再重放，代价只是一次 resume。会话数量因此不设上限：196 个会话都能接着聊，常驻进程只剩活跃对话。

- **实测：同一账号 5 路并行不触发 429**。用独立 ACP 客户端对真 `agy acp` 1.5.10 跑了两种形态：
  单进程内 5 个会话并发 → 5/5 `end_turn`（5.9–8.9 秒）；5 个进程各 1 会话并发 → 5/5
  `end_turn`（9.1–12.0 秒）。两次都没有 429。结合 11:24–11:28 两路并发零 429 的结果，
  “并行会话数”不是 2026-11-18 00:59 那次 `RESOURCE_EXHAUSTED` 的充分条件；该次成因仍未查明，
  不能拿“降低并发”当结论。实验脚本是临时探针（`/tmp`），未入库。
- **再加一轮长回答并发**：同一进程内 5 个会话同时生成 1200–1800 字长文（实测每路输出 3.0k–3.9k
  tokens、总 11.7k–12.7k），5/5 `end_turn`，耗时 63–72 秒，647 条 `session/update`，仍然零 429。

- **额度失败不再展示上一次的旧值**：服务端不再把上一次成功快照标成 `stale` 继续
  返回，失败就是 `status: "error"`；浏览器端也删掉了同样的合并逻辑。额度要么是
  本次取到的，要么明确报错，不展示可能已经过期的数字。
- **文档同步已删配置**：`autoDownload`、`keepProcessAfterCancel`、`session/load`
  退路这些已经不存在的字段与路径从 `configuration.md` / `reference.md` 移除；
  `resumeSessions` 默认值改为 `true` 并说明它是唯一延续路径。

- **空闲回收默认关闭**（`idleRecycleMs` 默认 `300000` → `0`）：池的上限就是 `maxConcurrentSessions`，常驻内存本来有界（单 worker 实测 250–370 MB，容量 2 合计约 600–800 MB），而回收换来的那点内存要付出三层代价——下一轮冷启动、整段历史全量重放（实测一次 1007 条），以及最坏的情况：模型被重放的历史带回旧任务，把用户的新消息当背景。2026-11-18 12:01 的实例：turn 3 结束 11:55:18，空闲 5 分钟在 12:00:18 回收；用户 12:01 发来订阅链接，会话重建后重放 1007 条，模型在 turn 4 的第一步继续去读自己上一轮的中间产物，CoT 全程没提那条链接。需要内存优先的场景仍可显式设成 300000 之类的值。取消不再回收进程（见下一条）。

- **中断不再销毁会话（真机验证）**：用独立 ACP 客户端对官方 `agy acp` 1.5.10 实测——
  `session/cancel` 后 prompt 返回 `stopReason: "cancelled"`；`session/list` 仍列出该会话；
  `session/resume` 成功；取消确认后**在同一会话立刻再发 prompt 也能正常 `end_turn`**（实测 8.2s）。
  但**不等 `cancelled` 应答就发**会被 agent 明确拒绝：`the running prompt is being cancelled;
  wait for it to finish, then send this prompt again`。所以取消宽限必须等确认，不能提前发；
  取消后编辑提示词仍然只能重建（ACP 没有历史回滚），这是编辑的语义而非回退。

## 0.1.53 · 2026-11-18

- **辅助请求不再扩容新连接**：标题（`session-title`）与压缩（`compaction`）这类一次性请求只复用已经打开的 worker，不再为了它们 `addSlot()`。之前一条新会话的第一条消息会同时触发主回合与自动标题，标题请求比主回合晚零点几秒到达时占掉第二个槽位——一个纯装饰的请求换来一个 300 MB 级的额外进程、一次额外请求和一份额外的账号并发预算，没有必要。**这不是「并发必然 429」的修复**：2026-11-18 00:59 那条链路里主回合 XHigh 连吃 8 次 429、2 分 40 秒失败而标题 Low 正常返回（当时周额度 89%、5 小时窗口 96%），但同一天 11:24–11:28 两个 worker 同账号并发流式生成、零 429，且失败那条在另一条流结束后仍被拒约 2 分半，说明并发不是充分条件，该 429 的触发条件至今未查明。现在辅助请求排队等空闲连接，`dispatch()` 里仍排在所有前台请求之后；等不到就按 `queueTimeoutMs` 超时（标题保留兜底名，不失败整条会话）。前台请求的扩容、会话粘性与工具续轮不变。新增 3 项回归测试（不扩容、复用空闲连接、排队超时丢弃）。

## 0.1.52 · 2026-11-17

- **用上 agent 声明的更多 ACP 能力**：`systemPrompt.append` 时 system prompt 走 `session/new` 的 `_meta`（真机实测 1.5.10 生效，prompt 里不再重复包 `<dsh-system>`）；跨进程恢复优先 `session/resume`（不重放历史），没有该能力才退回 `session/load`；新增配置 `agentMode`，只在会话的 `availableModes` 里声明过时才 `session/set_mode`（可设 `plan`）。
- **修复上下文占用被算成窗口数倍**：ACP `PromptResponse.usage` 的字段是**整段会话累计值**（`inputTokens` = Total input tokens across all turns、`cachedReadTokens` = Total cache read tokens），插件之前把它当本轮 prompt 用量交给宿主，而宿主上下文压力 = `input + cacheRead + cacheWrite`，于是短会话也会显示 60%+，长会话直接冲到数倍窗口被截到 100%（实测同一会话出现 360% / 411%）。现在占用只认 `usage_update.used`（当前上下文 token），并按 `usage_update.size` 夹住上限；没有 `usage_update` 时不上报（宁可没有也不报累计值）。
- 影响：宿主里的「每轮 token 用量」不再有数值——ACP 本来就不提供单轮用量，之前的数字是累计值，属于错误数据。

## 0.1.51 · 2026-11-17

- **修复 Hydrogen 的 xhigh 消失**：`thought_level` 的选项跟随 agent **当前模型**——会话停在 Argon/Claude 时只有 low/medium/high，0.1.50 只按它声明档位，于是 Hydrogen 少了 Extra/`xhigh`。现在把 agent 当前选项与官方 CLI 目录里该家族真实存在的档位取并集（`gemini-4-hydrogen-xhigh`），并按 low → medium → high → xhigh 排序；没有 xhigh 变体的家族不受影响。
- **额度详情搬到设置页**：账号卡片里的额度块改成直接铺开胶囊面板的内容——每个额度组一节，窗口名 + 百分比 + 余量条 + 重置倒计时，末尾是 AI Credits；不再有「详情」折叠，也不需要点开弹层。
- **对话页胶囊改为纯展示**：只显示当前所选模型**所属家族**的额度（族名 + 最低窗口百分比 + 迷你条），不再可点击、没有弹层；Argon 有独立额度组时只读自己的组，不再借用 Gemini 组。缓存的旧值变淡显示。

## 0.1.50 · 2026-11-17

- **恢复思考强度菜单**：撤销 0.1.48 的「不声明 reasoning」——适配器重新按 agent 声明的 `thought_level` 生成 `reasoning.efforts`，`/model` 菜单与模型按钮上重新可以选 Low / Medium / High / Extra，选择写入 `session/set_config_option(thought_level)`；没有独立档位通道的旧 agent 仍退回档位后缀路由。

## 0.1.49 · 2026-11-17

- **修复设置页模型列表按思考档位分行**：设置页的模型列表会额外合并官方 CLI 的原始清单，而那份清单是档位化的（`claude-opus-5-5-high`、“Claude Opus 5.5 (High)”），于是同一个模型按档位显示成多个标签。现在 CLI 行先折叠成家族再合并（ACP 观测到的条目优先），模型页只剩模型；`gpt-oss-120b` 仍按既有约定排除。新增 `mergeModelRows` 与 3 项回归测试。

## 0.1.48 · 2026-11-17

- **模型选择页里不再出现思考强度**：适配器不再向宿主声明 `reasoning` 元数据，`/model` 菜单与模型按钮上都不再有档位一栏，选模型就是选模型；官方 agent 按自己的 `thought_level` 默认档位跑。档位观测与写入路径保留给 API 直调（显式传 `reasoningEffort` 时写入 `thought_level`，仍做就近收敛）。
- **升级须知**：如果某个会话在 0.1.47 里选过思考强度，其已保存的选择里带着旧档位；模型现在不再声明档位后，直接发送会报 `does not support reasoning effort`。在模型选择器里重新点一次该模型即可清掉（同时更新默认选择）。

## 0.1.47 · 2026-11-17

- **思考强度回归模型元数据**：官方 ACP 1.5 起把档位声明成独立的 `thought_level` 配置项（选项随模型变化，Hydrogen 多一档 `xhigh`）。现在 `reasoning.efforts` 直接取 agent 声明的档位与标签，选模只发家族 id，档位另写一次 `session/set_config_option`；请求值不在当前选项里时按 low → medium → high → xhigh 就近收敛。没有 `thought_level` 的旧 agent 才退回「档位后缀」路由。
- **`modelOverrides.effort` 移除**：设置里不再有按模型的默认档位，旧配置文件里残留的 `effort` 键会被忽略；显示名与官方 ID 映射保留。
- **档位随目录落盘**：`catalog.json` 升级到格式 v2，连同 `thoughtLevel`（configId / 选项 / 当前值）一起持久化并在 worker 间共享，重启后首次会话之前菜单就是 agent 上次声明的那一档。

## 0.1.46 · 2026-11-17

- **模型按家族分组**：模型标签按 Gemini / Claude / GPT / Argon / 其它分组展示，仍只做显示 / 隐藏切换。

## 0.1.45 · 2026-11-17

- **模型列表改为 dsh-agy-link 式标签**：模型以可点击标签展示，点击切换显示 / 隐藏；移除搜索、筛选、批量启停、逐模型思考档位 / 显示名 / 官方 ID 编辑器。`modelOverrides` 里已有的档位与映射仍按配置生效，且不会再被 UI 规范化丢掉 `xhigh`。
- **模型目录独立于 ACP**：设置页打开时合并官方 CLI `agy models` 与 ACP 目录，首个聊天前也能看到模型，不再出现模型页空白。

## 0.1.44 · 2026-11-17

- **设置页只保留账号与模型**：账号页移除「额度取数方式」「会话」「连接诊断」三块；账号卡片、自动额度与模型列表是仅剩的界面。`cliQuotaEnabled`、会话恢复/复用、进程回收与诊断只在配置文件或 Host 日志中。

## 0.1.43 · 2026-11-17

- **移除手动连接与预热**：账号卡片不再提供「连接 / 登录 ACP」「立即预热」「取消连接」；ACP 连接改为首次聊天时按需建立，配置项 `autoWarmup` 一并移除，插件加载时不再启动或预读官方进程。
- **额度完全自动**：账号卡片挂载即读取额度，对话药丸详情也移除「刷新额度」按钮；没有额度数据会显示具体错误，而不是要求用户再点一次。

## 0.1.42 · 2026-11-17

- **账号额度自动读取**：账号卡片挂载时自动读取该账号额度，移除「拉取额度」按钮；读取走 Host 按账号缓存，失败保留上次成功快照并标明原因。与药丸共享读取器，不广播其它账号结果。

## 0.1.41 · 2026-11-17

- **系统代理自动检测**：`proxyUrl` 未配置时依次继承 Host 环境变量、Windows 注册表、macOS `scutil`、Linux GNOME 的代理设置；结果缓存 5 分钟。设置页不再显示「出网代理」和「官方 CLI 路径」——前者有配置/环境/系统检测兜底，后者由 `agyCliCandidates` 自动定位。
- **代理模式残留清理**：删除 `acpEnabled` / `generationMode` / `acpOnly` / `modeTag`、无引用的导出与客户端代理账户 codec；高级页并入账号页，分页减为「账号 / 模型」。

## 0.1.40 · 2026-11-17

- **额度失败原因直接可见**：账号卡片的紧凑额度摘要不再只显示「额度读取失败」，而是显示服务返回的具体原因；`agy /usage` / `/credits` 打印 `Authentication required` 时折成「登录失效，或当前网络/代理无法访问 Google」的可行动提示，而不是等满 45 秒后只给一个退出码。

## 0.1.39 · 2026-11-17

- **多账号与面板直接登录**：账号列表持久化在 `~/.antigravity-acp-accounts`（`AGY_ACP_ACCOUNTS_DIR` 可覆盖）。系统账号使用真实 HOME、只读导入本机官方 CLI 登录态且不可删除；`添加账号` / `重新登录` 在设置页直接跑 Google OAuth（PKCE + `127.0.0.1:51121` 回调 + state 校验），把 token 写进该账号隔离 HOME，并按官方 CLI 格式同时生成 ACP server 的 `acp_token.json` / `settings.json`，不要求先安装官方二进制。点「使用此账号」切换当前账号：ACP 启动、只读 CLI 与 HTTP 额度都按账号解析 HOME，下一次 worker 启动时按账号 id / 登录代际回收旧链路，正在跑的回合不受影响。额度缓存按账号隔离，面板可逐账号拉取，药丸跟随当前账号；删除只清理插件创建的隔离目录，当前账号删除后回落到系统账号。Linux 阻断系统 D-Bus、Windows 改 `USERPROFILE` / `HOMEDRIVE`+`HOMEPATH`；macOS 可能仍受系统钥匙串影响，已在配置文档标注。

- **设置页把「连接」与「额度」合并为「账号」页**：参考 dsh-agy-link 的账户卡片，登录 / 预热 / 取消操作与套餐额度、窗口重置时间、AI Credits、`cliQuotaEnabled` 取数开关现在同页展示；额度仍需手动点「拉取额度」，打开页面不会自动查询。分页变为「账号 / 模型 / 高级」，默认停在账号页，Provider 注册状态只在失败时以红色提示；连接状态文案与账号卡片的「使用中 / 未登录」徽标重复，已不再单独显示，连接 / 预热 / 取消直接放在当前账号卡片上。账号卡片的额度改为紧凑摘要：每组一行（组名 + 窗口迷你条 + 百分比），完整窗口 / 重置时间 / AI Credits 收进「详情」折叠，和对话药丸的迷你条口径一致。设置卡片不再渲染灰色说明 / 提示小字（分节描述、字段 hint、账号脚注、额度时间脚注与普通配置字段清单均已移除），额度重置时间与模型元数据处理为正常文本。顺带删除客户端残留的代理额度失效路径（`observeProxyAccount` / `observeMode` 与未定义的 `PROXY_PROVIDER`），并同步离线预览夹具、README 与配置 / 参考文档。

- **移除代理模式**：删除 `src/proxy/` 整条链路（自有 OAuth 登录态、agy 线身份直连 Cloud Code Assist、代理模型适配器、提示词打散、额度取数），以及设置项 `proxyMode` / `cloakSensitiveWords`、代理账户面板、`antigravity-proxy-router` 组件与 `./proxy` 导出。插件现在只有一条路径：官方 ACP。移除原因：真机验证确认 `agy` 的工具是进程内实现、不委托 ACP 客户端能力，而代理模式需要伪装官方客户端线身份，属于违反上游使用条款的做法。

- **`mcpCapabilities` 缺省不再判为「不支持」**：ACP v1 没有要求 agent 声明该字段，而官方 `agy acp`（Antigravity CLI 1.5.x）正是这种情况——`initialize` 不带 `mcpCapabilities`，却会在 `session/new` 里正常接受 `http` `mcpServers`（实测拿到注册后立刻对桥做 `server/discover` → `initialize` → `tools/list`）。原实现按 `!== true` 判死，凡是带工具的新会话都直接抛 `UNSUPPORTED_CAPABILITY`「ACP 服务端未声明 HTTP MCP 支持，无法安全接入 DSH 工具」，把官方 CLI 这条接入路径整条堵死。现在只在服务端**明确声明** `http` / `sse` 为 `false` 时拒绝；图像等其它能力声明的口径不变。
- **OAuth client 元数据优先取已审计的 Antigravity 一份**：官方分发物里同时打包多组 client（实测 agy 1.5.9 Linux 有三组），原实现按位置配对；在真实二进制上选中的那一对换发会被 OAuth 端点回 `invalid_client` / `unauthorized_client`，表现为「换发 access token 失败（HTTP 401）」，随后退回浏览器登录并卡在 `error`（设置页「连接需要检查」）。现在只要分发物里同时存在已审计的 `ANTIGRAVITY_CLIENT_ID` 与 `ANTIGRAVITY_CLIENT_SECRET` 就优先这一对；不在时保留原位置配对，`AGY_OAUTH_CLIENT_ID` / `AGY_OAUTH_CLIENT_SECRET` 的优先级不变。

- **额度请求带上 agy 线身份**：`loadCodeAssist` / `retrieveUserQuotaSummary` 原先只发 `metadata.ideType`，上游回 HTTP 200 但不含 `cloudaicompanionProject`，只在 `ineligibleTiers` 里给 `UNSUPPORTED_CLIENT`，插件因此报 `bad-response: loadCodeAssist 未返回 cloudaicompanionProject`，额度药丸永远为空。现在与代理模式复用同一组 `buildAntigravityHarnessBootstrapHeaders()` 线头（`User-Agent` + `Accept-Encoding`，`Authorization` 仍以显式 Bearer 为准），同一账户可正常读到分组、窗口与剩余百分比。

## 0.1.38 · 2026-11-12

- **无档位模型不再产出非法元数据**：目录里没有思考强度变体的家族 id 之前返回 `reasoning: { efforts: [] }`，宿主把空数组判为 `INVALID_MODEL_REASONING` 并让该模型完全不可用；现在改为省略 `reasoning`（不支持档位就是不声明菜单）。
- **切回 ACP 一定恢复路由**：模式总线的「上次模式」改为按当前配置初始化。此前「加载时已是代理模式、且代理行缺席」时，第一次关闭 `proxyMode` 会被判成没有变化而吞掉广播，ACP 路由永久停在注销状态。
- **设置卡片只编辑即时字段**：宿主只把 volatile 字段投影进设置文档，也会拒绝 `mutate` 非 volatile 路径；卡片原先把并发、二进制与各段超时渲染成输入框，结果是「显示的不是真值、一改就整批保存失败」。这些普通配置现在只在卡片里列出字段名，并指引到普通配置编辑器（保存后由宿主重载生效）。
- **会话选模短路按会话判定**：`session/set_config_option` 的短路不再用连接级选择器的 `currentValue`（它可能来自别的会话或上一次 `session/new`），新会话省略 `configOptions` 时不会再静默跑在 agent 默认模型上。
- **一次性请求不再占死 worker**：标题生成与压缩这类请求的调用方不会回喂工具结果；这类回合收到工具调用时立即以错误结算（而不是 park 等待一次永远不来的回喂），避免 worker 永久 busy、池位不释放。
- **账户串行与失败语义**：并发取凭据时共享换发不再绑定先到者的 `AbortSignal`（一个请求被取消不再把其他等待者判成未登录）；换发失败会在状态里留下可读原因，不再出现「界面已登录、请求说未登录」而没有任何解释。
- **工具结果不再被改写**：历史里出现没有匹配调用的工具结果时明确报错（`INVALID_ARGS`），不再把它当普通用户文本发给上游。
- **错误原因与日志**：上游错误事件（429 / SAFETY / 上下文超限）不再被半截工具调用参数的 `PROTOCOL_DRIFT` 顶掉；代理模式构包失败的异常分类不再一律报成图片准入问题；代理行日志回调补上脱敏。
- **资源回收与缓存自愈**：prompt 构造阶段失败时当场关闭刚建立的 ACP 会话并归还磁盘 claim；同版本二进制缓存损坏时可自愈（清掉损坏目录后重试一次）；流式下载中断上报真实原因（不再用 `arrayBuffer()` 二次失败掩盖）；凭据原子写的临时名改用 UUID + `'wx'`。
- **ACP 单帧上限**：stdout 的行缓冲此前没有上限，对端吐出一条永不换行的超长行（畸形输出或二进制垃圾）会让内存一路增长；现在按 **64 MiB** 判定协议违规并关闭链路（口径对齐社区 magpie / agy bridge 实现），失败原因保留 `AGY_PROTOCOL_VIOLATION` 而不是笼统的「链接关闭」。
- **工具 schema 的两处上游拒绝形态**：① DSH 的工具参数会带同一 schema 内部的本地引用，原实现把 `$ref` 当未知键丢掉，参数结构退化成空对象；现在按 JSON Pointer（`#/properties/…`）、`$defs` / `definitions` 名字展开，引用节点的 `description` 覆盖被引用节点，解析不到时退化为无字段 object，循环引用由深度上限截断。② 对象节点带**兄弟 union**（`{type:object, properties:{…}, oneOf:[{required:[…]}]}`，只表达字段互斥）时，原实现按类型联合会折叠掉整个对象、丢掉 `properties`，上游随即要求 `input_schema.type: object` 而 400；现在保留对象结构并丢弃该 union。两处口径都来自 magpie 直连实现对同一形态的处理（其 issue #4046/#4561）。
- **上游指纹诊断（只读）**：magpie 生态的实测结论是 Antigravity 会把「请求文本里出现已知客户端指纹」（`x-anthropic-billing-header` 计费行、Claude Code / Agent SDK 身份句、`system-directive`、`RFC 2119` 等）的请求统一伪装成 `429 Resource has been exhausted`，换账号与等额度都无效；而 magpie 本体对 Code Assist 反而**保留**计费行（去掉它是为了别的厂商的前缀缓存命中率），两派做法互斥。本包不选边：代理模式只扫描本轮 system 并在命中时记一条诊断（仅规则 id 与次数），**不改写**任何请求内容；命中指纹时若上游回 429，错误文案会直接说明「可能是被拒绝的提示词指纹而不是额度耗尽」（magpie 对同一现象的态度也是如实告知，而不是让用户追着额度跑）。
- **身份指纹打散（可选，默认关闭）**：新增即时开关 `cloakSensitiveWords`。照 magpie 的实测口径（其 `googleTurnsAway` 词表与 `antigravityCloak` 算法，输出逐字符对齐）：命中区间内的 ASCII 词段在首两个字符后各插一个零宽空格，只作用于 system 指令、不改用户消息，去掉零宽即还原原文。属于绕过上游识别，默认关闭。
- **账号被停用不再当作「未授权」**：403 且上游写明 `violation of Terms of Service` / `disabled in this account` 时不再换发登录态重试，直接报 `AGY_ACCOUNT_SUSPENDED` 并说明需要申诉。
- **三路静态审查后的修复**：① 指纹打散改用只降 ASCII 的小写（`toLowerCase` 对 `İ` 这类字符会变长，用降级串的下标切原串会错位，最坏情况是「日志说已打散、文本原样上行」）；② 打散与诊断覆盖整条 system 指令（`options.system` 与 `role: system/developer` 的消息——Codex 的身份句正是以后者进来的），且诊断读的是实际发出的文本、不再与打散状态自相矛盾；③ 429 只有在读到的上游原话确实是 `Resource has been exhausted` 时才做指纹归因，其余如实报限流并带上脱敏后的上游原话；④ 账号停用识别覆盖流内 error 事件与刷新后的第二次 403（payload 保留有界的上游 message）；⑤ 同版本二进制缓存自愈只在 `EEXIST`/`ENOTEMPTY` 时清目录重试，其余错误带原因抛出；⑥ 代理账户副本的原子写与凭据/缓存/会话映射统一用 UUID 临时名，共享换发的 `finally` 先挂 `catch`（不留无 handler 的 rejection），设置卡片的代理专属开关在 ACP 模式隐藏。
- **DSH 兼容性核对**：对本机实机 **dsh 0.2.2-rc.1 / cordis 4.1.0** 逐个核对运行时导出——`LlmAdapter` 方法集、`registerAdapter().replace([])`、`LlmError`、品牌类型构造函数、`settings.describe/mutate`（含非 volatile 拒绝文案）、`attachments` 服务名与 `readImage` / `requestImageDimensions`、Typert 远程注册形状、客户端 `__ModuleLoader__.load` / `$mount` / `settings.section` 槽位——全部存在且签名一致；`cordis` peer 由 `~4.0.4 || 4.0.5-alpha.x` 放宽为 `>=4.0.4 <5` 以覆盖实机的 4.1.0，并删掉客户端 `inject` 里实机不存在的 `@deepseek-ai/dsh-client-ui-slots`。README 兼容性矩阵新增「实机运行时核对」一行。
- **验证**：类型检查、47 个文件 / 843 项测试、构建通过。未在运行中的 Desktop 上实机验收，也未用真实 Google 账户复检。

## 0.1.37 · 2026-11-04

- **AI Credits 未开启时整块隐藏**：药丸展开详情与设置页额度面板中，「用 agy CLI 查询额度」未开启（新错误码 `cli-disabled`）时不再渲染 AI Credits 区块，也不显示占位说明文字；开关已开但 CLI 缺失、CLI 不支持或上游无数据仍显示错误信息，便于排查。删除代理模式详情与设置页共用区块底部「套餐额度属于代理账户……」的整段说明。
- **保存栏样式与面板统一**：设置页 sticky 保存操作不再以整块 `--dsh-surface` 底色呈现，改为与其它面板一致的圆角细边框浅底面板，sticky 层仅保留遮滚动内容的表面底色。
- **验证**：类型检查、44 个文件 / 804+ 项测试、构建与离线预览截图生成通过；README 与参考文档版本行同步 0.1.37。保存栏视觉经脏状态离线渲染核验结构，未在运行中的 Desktop 上实机验收。

## 0.1.36 · 2026-11-04

- **额度查询默认不再调用 agy**：新增即时开关 `cliQuotaEnabled`（默认关闭）。关闭时 ACP 套餐额度走内置 Cloud Code Assist 直连、代理模式走代理账户，两种模式都不 spawn `agy`，AI Credits 不查询。打开并保存后，ACP 模式才运行 `agy -p /usage` 与 `agy -p /credits`；代理模式套餐额度仍用代理账户，只有 AI Credits 调用 `agy -p /credits`。开关翻转后旧额度快照立即失效。
- **设置页精简重排**：分为「连接 / 模型 / 额度 / 高级」，默认只显示当前模式所需的账户与连接操作；删除重复标题，无修改时不显示保存横幅，编辑后仅出现细常驻操作行。模型改为紧凑列表，支持搜索、启停筛选与筛选结果批量启用 / 隐藏；完整 ID、输入能力、显示名和官方映射在单条详情中编辑。高级设置按网络、启动、连接池、超时、会话进程独立展开；所有非活动页仍保留挂载与草稿。
- **模型与账户隔离修复**：ACP 复用会话会识别官方映射 / 默认档位变化并重建；代理目录按账户代际清空，失效后直接重登发布新代际；已有代理账户刷新失败不再静默导入 CLI 的另一账户。
- **额度归因修复**：请求携带期望模式和公开模型，模式不一致时明确拒绝，跨家族映射按实际官方模型选择额度组，迟到模型响应不覆盖新型号。
- **验证**：类型检查、44 个文件 / 804 项测试、构建与离线预览生成通过。未在运行中的 Desktop 上实机验收，也未用真实 Google 账户验证额度来源。

## 0.1.35 · 2026-11-03

本节与下方 0.1.32–0.1.34 三节的源码改动合并为一次 npm 发布：npm 上从 0.1.31 直接到 0.1.35，0.1.32 / 0.1.33 / 0.1.34 不作为独立版本存在。三节保留为源码演进记录。

- **代理模式彻底停用 ACP**：保存 `proxyMode` 即注销 ACP，不再等待代理路由就绪，也不在代理组件缺席、卸载或注册失败时回退。Host 控制层拒绝 ACP 登录与预热，设置页隐藏 ACP 专属控制项；关闭自动预热时也不再预读官方二进制。
- **完整设置与详情布局**：设置页补齐 ACP 二进制、自动下载、版本、额外参数、并发、排队和各类超时控制，额外参数按行编辑；移除代理排除列表控制项。对话药丸保留原尺寸并只显示额度入口，移除并排预热按钮与 ACP 状态轮询；展开详情按组分隔、额度窗口并排，使用细进度条与紧凑 Credits / 刷新区域。
- **验证**：类型检查、44 个文件 / 792 项测试、构建与离线预览生成通过；未安装到运行中的 Desktop，未重新验收真实账户与 GUI。

## 0.1.34 · 2026-11-03

- **无 CLI 的 OAuth 闭环**：CLI 登录文件不存在时直接返回 Google 授权入口。使用实际 OAuth 状态机、真实本地 HTTP 回调、模拟 Google 换码和项目响应，验证 PKCE、真实临时存储、模型目录及服务重建。代理登录、目录、套餐额度与聊天不要求安装 agy CLI；AI Credits 仍来自可选 CLI 账户。
- **登录与取消修复**：显示检查登录态、等待浏览器和完成登录阶段；后台取凭据不覆盖在途授权。取消覆盖授权前换发/项目检测和回调后换码/提交，监听关闭不阻塞重试；拒绝、缺码、过期、端口占用、项目和保存失败分别反馈原因。
- **常驻保存栏**：保存、未保存计数、撤销、刷新、冲突与结果集中到顶部，滚动时保持可见。网络草稿需先保存再连接，取消和退出仍可用；窄屏标题可换行，提示文字适配深浅主题。
- **设置页拉取额度**：新增「套餐额度 → 拉取额度」，打开页面不自动查询。与药丸共享读取器，按实际模式和账户隔离结果，旧请求不广播到新账户；代理药丸在设置页关闭时也跟随账户变化。
- **紧凑药丸**：外观交互参考 dsh-subusage 0.23.0（MIT），取数由本插件负责。正常显示迷你余量条，异常增加简短状态，详情增加关闭按钮；修复共享广播导致刷新按钮持续忙碌。
- **验证**：类型检查、44 个文件 / 793 项测试、构建及 36 组离线 Chrome 布局检查通过。真实 Google 授权、上游生成与安装后 Desktop GUI 尚未验收。

## 0.1.33 · 2026-11-02

- **修复代理模式漏走环境代理**：原生 TLS 之前只读取插件 `proxyUrl`，留空就直连，未继承宿主代理环境。现在 OAuth、项目检测、模型目录、额度与生成统一使用 HTTPS 出网解析：显式配置优先，留空继承 HTTPS / ALL / HTTP 代理；小写变量优先。ACP 既有出网接线保持原状。
- **排除列表生效**：原生 TLS 现在检查 `proxyBypass` / `NO_PROXY`，仅命中目标时绕过出网代理。代理配置或连接失败继续报错。
- **验证**：类型检查、43 个文件 / 772 项测试、构建通过；新增环境代理优先级、OAuth 接线、真实本地 CONNECT 首包及排除列表覆盖。本机无凭据对比：直连约 3.5 秒超时，经本地代理约 170 毫秒收到上游预期的 401；该探针不验证账户授权或模型生成。

## 0.1.32 · 2026-11-02

新增**代理模式**（默认关闭）：bundle 增加第二组件 `antigravity-proxy-router`，开启 `proxyMode` 后模型生成不再经过官方 ACP 进程，而是由插件自持登录态、以 agy CLI 线身份直连 Cloud Code Assist；官方 ACP 路由同时注销，两种模式互斥。

- **模式开关**：`proxyMode`（volatile，默认 `false`）位于设置卡片「运行模式」。保存后仅在代理行取得路由时撤下 ACP；组件缺席、卸载或注册失败时保留 ACP，并解释原因。目录、额度与运行状态统一按实际模式取数，未保存的草稿不冒充已生效模式；代理模式隐藏 ACP 连接与进程操作。
- **OAuth**：代理账户独立于 ACP 登录。连接时先只读导入官方 CLI 登录态（`~/.gemini/antigravity-cli/antigravity-oauth-token`，官方文件保持只读）；无可用登录态时启动 PKCE + loopback 回调（`localhost:51121/oauth-callback`，只绑 127.0.0.1，5 分钟 TTL，state 不匹配不消耗在途 flow）。副本落盘 `proxy-account.json`（原子写、尽力 0600），access 过期用 refresh 换发后只写副本。设置页新增「代理账户」面板（连接 / 取消 / 退出、一次性授权 URL）。
- **线伪装**：复用 `@cortexkit/antigravity-auth-core@3.0.14`（与 dsh-tool-antigravity 0.5.2 同版本）的 agy 头序列、chunked 分帧、OAuth 常量、Gemini/Claude 请求变换与模型注册表；本包新增有界 HTTP/1.1 传输（字面请求字节、chunked/gzip 解码、头/体/帧上限、HTTP CONNECT 代理）。端点白名单仅 Cloud Code Assist 五方法与 Google token 端点；SOCKS 代理在代理模式明确报错。与参考实现的差异：不携带 DSH 归属第二头、单账户不轮转 429。
- **额度监控复用**：额度药丸在代理模式改走代理账户的 `loadCodeAssist` + `retrieveUserQuotaSummary`（同一 agy 线传输，401/403 按 `failure.status` 换发一次重试）；AI Credits 仍走官方 CLI 只读命令。模式切换失效旧模式额度缓存。药丸在代理模式显示「代理」标记并隐藏 ACP 预热按钮。
- **模型目录**：代理路由目录 = core 审计快照 ∩ `fetchAvailableModels` 实况（30s TTL）；刷新失败仅复用同账户已观测目录，无记录则报告错误。模型隐藏、显示名、默认思考档位与映射实际生效，准备与派发使用同一份设置快照。
- **图片输入**：代理模式接受图片（宿主附件服务在场时）：`readImageRequest` 有界投影（单图 4MP / 1MB）转 `inlineData`，整请求 12MB 内联预算，超预算按最旧优先报 `IMAGE_OFFLOAD_REQUIRED` 协商 offload；已 offload 的图片投影为占位文本。附件服务缺席时报 `UNSUPPORTED_MODALITY`，文本能力不受影响。输出含图片的型号（图像生成类）仍不在代理路由内。
- **边界**：代理模式不 spawn 官方进程、无 ACP 会话复用概念；`autoWarmup` 在代理模式下不预热 ACP；429 不做多账户轮转。
- **工具与历史回放修正**：无 ID 的并行工具调用分开组装，避免两份 JSON 参数被拼接后整轮失败；文本与思考块在后续分片收到的签名进入 replay 元数据。
- **设置页目录修正**：代理模式的模型读取与手动刷新走代理行的目录服务，强制刷新绕过目录缓存；切换来源时清空旧目录，迟到结果按当前模式重读。目录服务随代理行依赖卸载清理。
- **HTTPS 代理修正**：先与 HTTPS 代理完成 TLS 握手，再发送 CONNECT；省略代理端口时使用 443。HTTP 代理继续使用原有 CONNECT 流程。
- **登录取消与退出修正**：OAuth 回调后仍可取消 token 交换；退出使在途刷新失效，保存与清除按顺序完成，旧请求不能恢复登录。退出后本次插件生命周期内暂停自动导入，显式连接可重新登录。
- **额度切换修正**：模式切换时清除宿主旧额度与药丸旧快照，立即重取；在途旧请求按当前模式补读。代理模型的 `antigravity-` 前缀正常匹配额度组。
- **修复代理账户服务不可用**：Host 将额度与账户描述符合并为一次 Typert contribution，Client 合并为一次 `$mount`。当前桌面分发包的注册器拒绝同包重复身份；此前第二次注册或挂载会失败。
- **连接闭环修复**：导入后验证/刷新凭据，并沿用参考插件的只读 Cloud Code Assist 项目检测；未返回项目时明确报错，失效登录态允许重新 OAuth。登录完成与退出自动更新模型，状态轮询反映授权失败或过期，授权链接只从显式登录返回。
- **取消与账户隔离修复**：取消/退出抢占在途登录；存储加载单飞并隔离迟到结果，已开始保存的取消提交不残留。删除失败不再报告成功。目录和套餐额度绑定账户代际，同模式重新登录不会展示前账户数据。
- **生成与传输修复**：兼容 Google SSE 错误字段，401/403 首块前换发一次，工具调用配合 `STOP` 正确进入续轮；保留长思考签名与 developer 指令。未完成就断开的响应报错，HTTP chunk 增量解码并校验截断；图片能力与实际附件服务、发送尺寸一致。
- **验证边界**：本地类型检查、**43 个文件 / 766 项隔离测试**与构建通过。覆盖代理账户、设置交互、模型路由、工具续轮、图片、HTTP/SSE、跨账户缓存与模式回退；另使用当前桌面分发包的真实 Core 0.2.1-rc.5 / Cordis 4.0.5 / Typert 依赖验证构建产物加载、单次贡献注册、代理路由及卸载清理。真实 Google 授权、上游生成与 Desktop GUI 未重新验收。

## 0.1.31 · 2026-10-30

一轮可靠性加固，均为既有行为的缺陷修正，不改变对外配置字段与协议契约。

- **额度取数不再可能永久卡住**：HTTP 回退的换发与 Cloud Code Assist 请求此前没有超时。并发刷新会合并到同一个在途 promise 上，一次挂起的请求就让额度药丸永远停在「读取中」，手动刷新也救不回来。现在各有 20 秒上限，超时折叠成可读的失败快照并释放在途状态。
- **401/403 重试改按状态码判断**：此前靠匹配错误文案里的 `HTTP 401` 字符串，文案一改就静默丢掉「换发后再试一次」。`QuotaError` 现在携带 `status`，判断只看状态码；非 401/403 的失败不再触发无谓换发。
- **非法代理不再让插件装载失败**：此前 apply 一开始就同步解析 `proxyUrl`，保存了非法地址后重启宿主，插件加载即失败——而修正它的设置卡片正是本插件贡献的，用户只能手改配置文件。现在装载期只告警并继续加载，真正用到代理时各自失败（启动 ACP 报 `AGY_INVALID_PROXY`）。
- **运行期代理地址变坏按 Promise 拒绝**：插件自身的 `fetch` 与 CLI 取数入口此前会在同步阶段抛错，调用方的 `.catch()` 收不到。现按各自契约返回 rejected promise，由既有的「折叠成可读错误」路径处理。
- **恢复会话失败时归还磁盘 claim**：认领会话映射后若启动失败，所有权会残留到卸载。新增 `SessionMapStore.unclaim`，恢复与建轮两条失败路径都归还，别的 worker 可立即接管仍有效的条目。
- **单条畸形 JSON-RPC 帧不再判死整条链路**：无法路由的消息此前抛 `PROTOCOL_VIOLATION`，被消息泵当成流读取失败，链路关闭、对外报 `LINK_CLOSED`，所有在途请求一起失败。现在只丢弃该帧并留痕，链路与在途请求不受影响。带 id 却缺 `result`/`error` 的畸形响应单独处理：命中在途请求时立即按 `AGY_PROTOCOL_VIOLATION` 拒绝它，而不是丢弃后让那个请求白等到超时。
- **中止错误码统一**：连接池的 `AGY_TURN_ABORTED` 改为与适配器、协议层一致的 `AGY_ABORTED`。两者同属 `AGY_` 前缀，原本就不会命中宿主的重试词表，此处只消除排障时的语义分叉。
- **zip 解压加压缩炸弹上限**：条目数、单条目与解压总量三道守卫，并在写盘前判定。中央目录谎报解压大小的包由 yauzl 的大小校验拦下（构造用例已覆盖）；另按实际流出字节数加了兜底，用于该校验被关闭或换实现时的纵深防御。官方包远低于上限。
- **细节修正**：OAuth client 元数据多份并存时按出现顺序配对（此前固定取第一个 secret，可能与所选 client id 不配套），同一 secret 重复出现时也不会配错；MCP 桥 Bearer 头改常数时间比较；`parseTokenState` 去掉重复查询；额度超时文案在不足 1 秒时报毫秒，不再显示「超过 0 秒」。
- **验证边界**：本地类型检查、38 个文件 / 658 项隔离测试与构建通过。真实 Desktop GUI、官方账号与非 Windows 实机未重新验收；未用真实官方 zip 或真实对端造过异常输入，畸形帧与解压上限均由构造用例覆盖。

## 0.1.30 · 2026-10-27

- **移除「默认模型」**：设置页不再维护一个「新对话优先使用」的模型 ID。DSH 自带模型选择器负责选模，插件侧再存一份只会与它冲突；`preferredModel` 字段及旧 `server-default` 映射一并删除。
- **模型列表设置**：设置页按模型逐项设置——是否出现在 DSH 模型选择器、默认思考档位（低 / 中 / 高 / 跟随官方）、显示名覆盖、映射到官方模型 ID。改动合并成一份 `modelOverrides` 保存，清空的项自动移除，不留空壳配置。
- **生效路径**：停用只影响选择器，不删除目录条目；映射目标原样写入 ACP 会话，优先于家族 + 档位路由；默认档位在未选择思考强度时生效，官方未声明该档位时退回官方默认。保存后立即通知宿主刷新目录。
- **验证边界**：本地类型检查、38 个文件 / 639 项隔离测试与构建通过；覆盖逐模型设置的草稿合并、只提交改动项、目录变化与只读状态，以及映射与档位路由。真实 Desktop GUI 与官方账号未重新验收。

## 0.1.29 · 2026-10-26

- **恢复设置编辑与保存**：将设置卡片的 10 个字段声明为宿主可编辑的即时配置，修复默认模型、代理、会话开关和计时字段被统一禁用的问题；配置文档缺失时显示原因和恢复提示，而非静默禁用。
- **配置实际生效**：默认模型更新通知宿主选择器；CLI 路径及插件请求代理随下一次操作读取，会话偏好在下一轮聊天、预热或目录发现时捕获，不替换正在输出或等待工具的回合配置。旧代理连接保留到卸载时统一清理，避免打断在途响应。
- **生效边界**：自动预热开关在下次启用插件时生效；已有 ACP 进程保留原启动环境，切换其代理仍需重新加载插件。普通启动与并发配置继续遵循宿主重载流程。
- **验证边界**：本地类型检查、37 个文件 / 625 项隔离测试与构建通过；覆盖真实 React renderer 的控件编辑、保存回读、只读和配置恢复，以及即时引用、偏好更新与代理生命周期。真实 Desktop GUI、官方账号及非 Windows 实机未重新验收；npm 发布不代表本机安装已更新。

## 0.1.28 · 2026-10-25

- **功能可靠性**：手动预热 / 目录刷新可从一次暂时回收故障中恢复，持续失败仍拒绝复用旧进程；后续会话省略模型配置时保留已知目录，worker 间模型名称、输入模态与实测上下文元数据一致，默认思考档位不指向不存在的选项。
- **额度读取**：校验 `/usage` 成功信封；统一双路缓存时间戳并修正强制刷新与部分刷新交错时的合并，避免多余 CLI 查询。客户端刷新失败保留成功快照并标缓存，Argon 无独立额度组时回落到 Gemini 共享组。
- **设置页体验**：连接、默认模型、常用偏好分区，高级选项与连接诊断按需展开；移除重复的额度 / Credits 模块及其设置页后台读取，保留药丸详情与全部配置能力、草稿冲突保护。
- **验证边界**：本地类型检查、36 个文件 / 617 项隔离测试与构建通过；源码构建不代表已发布或本机安装已更新，真实 Desktop GUI 与官方账号仍需单独验收。

## 0.1.27 · 2026-10-23

- **恢复模型选择**：`session/set_config_option` 成功后不再要求服务端回显 ID 与请求逐字一致；允许模型 ID 归一化，响应缺少模型配置时保留已知目录。RPC 本身失败仍正常报错。
- **模型拉取可用性**：手动拉取优先于后台目录通知，立即显示进度并保留失败原因；ACP 发现沿用排队、握手与会话请求各阶段超时，不再被客户端 60 秒或普通请求预算提前截断。
- **避免无谓冷启动**：预热、目录发现与能力准备复用已有空闲 worker；聊天会话粘性不再导致这些操作额外扩容。
- **权限提示与执行分离**：已识别私有桥请求不因展示分类、提示参数缺失或包装差异被额外拒绝；实际调用仍通过 MCP 桥交给 DSH 校验、审批和执行。原生能力请求仍逐次拒绝并记录，但不因累计次数终止整轮对话。
- **余额解析**：保留成功状态、命令和有效金额校验，移除无关的 `num_turns=0` 要求。
- **验证边界**：本地类型检查、36 个文件 / 603 项隔离测试与构建通过；发布不代表本机已升级，真实官方服务与 Desktop GUI 仍需单独验收。

## 0.1.26 · 2026-10-23

- **消息一致性**：同一 DSH 对话可增量复用 ACP 会话；在交付 `finish` 前提交输入与输出指纹，调用方立即结束读取也不会重发旧问题。编辑回答、外部模型输出或历史/路由变化时完整重建；去重后没有可发送增量也回退完整重建，不发空 prompt。
- **上下文去重**：仅省略已见且未变化的上下文，不再按 form 整类丢弃；新规则、变化快照、目录更新与状态回滚继续发送。
- **取消排空**：可选保留进程，但必须先取得正常停止应答；新轮不能撤销宽限。本地超时/运输错误仍回收。`cancelGraceMs=0` 的语义调整为不等待、立即回收，而非保留未确认连接。
- **统一空闲回收**：聊天、预热和目录发现均纳入计时；活动请求、工具 park 与取消排空不算空闲。一次性标题/压缩/发现会话结束后关闭；内存复用记录最多 64 条。
- **恢复映射 v2**：共享存储管理 worker 所有权与串行写入，只落盘 ID、计数和指纹；旧格式安全失效。正常空闲回收保留有效映射，恢复后校正并核对模型；选模响应不完整时安全失败但保留上一份有效目录。load 拒绝、超时或取消先清理旧连接，避免迟到回放混入新轮。
- **跨 Host 隔离**：恢复缓存使用排他租约，占用时仅降级磁盘恢复，不影响聊天。崩溃残留锁不自动抢占，确认相关 Host 退出后再处理。
- **设置与文档**：设置卡增加复用、恢复、取消保留与两个计时字段；数值校验和只提交修改项的行为一致。修正采样参数、token 轮换及缓存 TTL 的旧描述；5 分钟是插件资源策略，不是上游 TTL 保证。
- **验证边界**：补齐 finish 即 return、输出改写/外部模型、上下文变化、取消/空闲竞态、恢复失败/工具桥/选模、文件格式与共享所有权回归；本地 `npm run check` 通过（36 个文件 / 591 项）。发布不代表本机升级，真实上游与 Desktop GUI 仍需单独验收。

## 0.1.25 · 2026-10-22

- **修复登录 / 预热超时**：新增 `handshakeTimeoutMs`（默认 120 秒），取代写死的 15 秒握手上限。官方进程需解包 218MB 单文件并导入 Python 依赖，冷启动约 52 秒、热启动约 10 秒。
- **默认预热**：`autoWarmup` 默认改为 `true`，插件启用即后台启动并保留官方进程；关闭时改为预读官方 exe 以缓解冷启动。
- **启动进度提示**：连接中状态行显示阶段、已用时间，以及冷启动可能约需 1 分钟的提示。

## 0.1.24 · 2026-10-22

### 日常使用

- **有界并发池**：默认最多 2 个按需启动的独立 worker，可设 1–4；同会话工具结果回原 worker。等待队列最多 64 项，默认 120 秒，支持取消；主对话优先于排队中的后台标题。
- **先登录再取模型**：「连接 / 登录 ACP」建立不发送 prompt 的发现会话，验证连接并读取目录。无 CLI 时也可从已有 ACP 登录态刷新；目录、上下文容量与图片能力跨 worker 同步。
- **原生图片输入**：通过宿主附件服务发送当前 / 历史消息与工具结果中的图片，协商上游能力，校验引用、媒体类型与字节数。支持 PNG、JPEG、WebP、GIF；已卸载图片明确说明没有像素。
- **可观测连接**：区分预热、登录、建会话、生成、等待工具与停止；设置页显示队列与分阶段耗时，药丸可直接预热。
- **更可靠的设置草稿**：远端更新保留 dirty 字段，仅提交修改项，显示冲突，遵守只读状态并防重复保存。

### 工具与可靠性

- 续轮检查模型、思考强度、system、工具 schema、完整历史与上轮输出；不兼容时取消旧 prompt 并按新历史重建。
- MCP 参数按 schema 修正常见无歧义别名；缺必填字段返回 `AGY_BRIDGE_INVALID_ARGUMENTS` 与签名，不进入 DSH。类型与取值仍由 DSH 最终校验。
- stdin 写入与响应等待共享 deadline / abort；阻塞写入、缺管道、构造失败与握手失败进入统一回收路径。
- 验证 ACP v1 版本与所需 MCP / image 能力；未声明能力不当作支持。
- 取消与失败撤销桥授权；通过宿主受管进程终止并等待退出，不能确认退出时不允许新进程覆盖跟踪状态。

### 运行与网络加固

- 下载流写临时文件，限制来源与重定向，校验 ZIP 路径与布局；保留手动二进制优先级。
- 补齐 macOS / ARM64 / POSIX `.par` 与 Linux 参数的官方发行布局映射；默认 server 仍为 **1.4.0**，不自动追最新。
- onefile 运行代码迁至用户级独立 `runtime/instance-*`，记录所有权，只清理确认已退出的本插件目录；未知历史目录不按 mtime 删除。
- 直接声明 `undici` 依赖，统一下载、OAuth 与 HTTP 额度代理；显式代理失败不静默直连，关闭插件持有的连接池。
- 补齐结构化 token、无 scheme 代理材料和错误日志的脱敏；CLI 路径支持显式配置、PATH 与重新探测。

### 文档

- 主页采用快速开始、功能亮点、能力边界与验证矩阵分层，详细契约移至 `docs/`。
- 补齐完整配置、环境变量、安装 / 更新区别、登录材料读写范围、排障与维护发布流程。
- 明确 npm 发布不代表本机安装；不提供不存在的 GitHub Release 下载入口，不把示意或隔离测试当成真实 GUI 证据。

### 验证与剩余限制

本次本地 `npm run check` 通过：**33 个测试文件、515 项测试、TypeScript 类型检查与构建**。覆盖假 ACP / MCP、真实 React 18 renderer 交互、池与续轮、图片映射、阻塞写入、安全回收和本地 SOCKS 代理测试。React renderer 不是浏览器像素验收；假上游不证明真实 Google 服务兼容。

已知维护缺口（记录 0.1.25 当时的状态）：非法代理在插件装载期抛 `ProxyConfigError`，需要通过宿主通用配置面修复——**该条已在 0.1.31 解除**，现在装载期只告警；宿主崩溃、没有明确子进程退出记录的运行目录不会自动回收；已有解压目录损坏且缺少有效可执行文件时不保证自动自愈。其余限制见[排障](reference.md#排障)。

尚未完成 **0.1.24 安装后的 Desktop GUI、真实上游生成、真实图片识别、非 Windows 实机验证**。未在本次执行真实登录 / 额度 / Credits 调用，未将历史记录升级为当前版验收。生产依赖漏洞审计不由上述检查覆盖。

普通新用户回合仍创建 ACP session 并重放完整历史；不提供跨进程会话恢复，不承诺 API 式角色层级、采样控制或延迟。`maxTokens` 仍忽略，`temperature` / `stop` 仍拒绝。ACP 原生工具保护仍是协议与生命周期约束，**不是 OS 沙箱**。

### 升级注意

- 更新后按部署方式重载 Host 与 Client；Desktop 按目标版本要求退出 / 重开。只刷新页面不足以升级后台。
- 默认双 worker 比单进程可能占用更多内存；资源受限时设置 `maxConcurrentSessions: 1`。池容量不提升上游账号额度。
- 无目录时先连接 / 登录，不再依赖“首次对话登录”占位项；旧 `server-default` 路由保留兼容。
- CLI 额度与 ACP 连接认证分别检查；ACP 登录不替 CLI 登录。已有缓存不代表上游持续可用。
- 不为迁移批量删除旧 `_MEI*` 或修改 ACL；先确认所属进程已停，再人工处理未知历史目录。

## 0.1.23 · 2026-10-22

- 版本由 [`1d81265`](https://github.com/KouzakiUmi/dsh-antigravity-acp/commit/1d81265) 发布准备提交确定。
- 前置 [`d4c6e91`](https://github.com/KouzakiUmi/dsh-antigravity-acp/commit/d4c6e91) 补充 npm provenance 所需仓库声明，前置 [`8b81df5`](https://github.com/KouzakiUmi/dsh-antigravity-acp/commit/8b81df5) 修复跨平台发布 CI。
- 保留既有 GitHub Actions 手动发布到 npm 的流程；后续功能加固归入 0.1.24，不追溯写入旧 npm 版本。
