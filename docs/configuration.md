# Настройки Antigravity ACP

Для [предварительной версии DevOS](<../README.md>) `3.0.3-devos.6` действуют настройки из [схемы](<../src/settings.ts>). Дополнения к справочнику upstream:

| Ключ | По умолчанию | Назначение |
|---|---|---|
| `modelQuotaMode` | `acp` | Источник каталога моделей и квот: `acp` или `cli`. Не меняет способ отправки сообщений |
| `autoSwitchAccountOnQuota` | `true` | Повтор на другом готовом OAuth-аккаунте только после явного отказа по квоте до полезного вывода и действий. Не действует при [загрузке длинной истории](<legacy-upgrade.ru.md#восстановить-длинный-чат>) |
| `quotaPillPlacement` | `input-right` | Показывать индикатор рядом с вводом или в нижней панели `composer-dock` |
| `quotaPillStyle` | `bars` | Полосы, строка `inline` или компактный вид `compact` |
| `acpBackend` | `cli` | Скрытая настройка совместимости с 1.x. `auto` означает CLI. При явном `standalone` плагин не запускается |

## Модели и квоты

Откройте **Настройки → Antigravity ACP → Подключение и доп. настройки → Модели и квоты**. Выбор сохраняется сразу, не меняет активный аккаунт и не сбрасывает чаты. В обоих режимах чат работает через `agy acp`. Значение `acp` не включает отдельный сервер `standalone`.

| `modelQuotaMode` | Действие **Модели → Обновить каталог** | Источник квоты OAuth-аккаунта |
|---|---|---|
| `acp` (по умолчанию) | `session/new` в `agy acp` без `session/prompt` | Как в DevOS 1.x: HTTP-запросы к Code Assist — `loadCodeAssist`, затем `retrieveUserQuotaSummary` |
| `cli` (как в upstream) | `agy models` | `agy usage --json` |

В режиме `acp` плагин может прочитать подтверждённый каталог DevOS `1.2.13` (`format=4`) только для того же CLI-аккаунта. Для запроса квоты он использует только изолированный профиль аккаунта, не обращается к системному хранилищу учётных данных (`keyring`) и не запускает `agy usage` в фоне.

Порядок выбора входа для квот `acp`: браузерный OAuth в корне карточки, прежняя запись CLI в том же корне, затем отдельный профиль `.native-cli`. Плагин переходит к следующей записи только при отсутствии предыдущей. Для [входа из 1.x](<legacy-upgrade.ru.md>) он проверяет адрес владельца в Google. Продление возможно только для браузерной записи с сохранённым OAuth-клиентом. Режим `cli` не использует этот механизм.

[Ошибка чтения квоты](<claims.md>) не означает, что квота исчерпана или чат недоступен. Смена режима не отменяет региональные ограничения сервиса.

## Справочник upstream

Ниже — исходная конфигурация upstream. Для DevOS см. [переход с 1.x](<legacy-upgrade.ru.md>) и [подключение аккаунта](<DETAIL.ru.md>).

[返回主页](../README.md) · [使用与排障](reference.md) · [开发与验证](development.md)

以下以 [`src/settings.ts`](../src/settings.ts) 的 `Config` 为唯一来源。字段位于 `llm-antigravity-acp` 插件配置根级。设置页提供「账号」「模型」「连接与高级」三页，可直接在线编辑 `hiddenModels` 及全部可热更新字段（`proxyUrl`、`agyCliPath`、`resumeSessions`、`showComposerQuota`、`enableNativeImageGeneration`、`idleRecycleMs`、`cancelGraceMs`）；其余启动期静态字段在配置文件中维护。

## 配置清单

| 字段 | 默认值 | 可热更新 | 作用与限制 |
|---|---|---|---|
| `hiddenModels` | `[]` | 是 | 不出现在 DSH 模型选择器中的模型 ID 列表；隐藏不影响进行中的会话。 |
| `agyCliPath` | 未设置 | 是 | 官方 `agy` CLI 路径；留空依次查 `AGY_CLI_BIN`、PATH 与平台默认目录。 |
| `proxyUrl` | 未设置 | 是 | 显式出网代理（如 `http://127.0.0.1:7890`）；留空继承宿主代理，宿主未配置时直连。支持 HTTP/HTTPS、SOCKS5/SOCKS5H，始终自动绕过 `localhost`/`127.0.0.1`/`::1`。 |
| `resumeSessions` | `true` | 是 | 跨进程通过 `session/resume` 接回原 ACP 会话；映射存于 `$DSH_HOME/cache/antigravity-acp/sessions.json`（格式 v3）。 |
| `showComposerQuota` | `true` | 是 | 在对话输入框右侧显示 Antigravity 额度药丸；关闭后隐藏药丸并停止其 5 分钟后台定时轮询（不影响设置页账号卡片及外部插件读取额度）。 |
| `enableNativeImageGeneration` | `false` | 是 | 允许模型按需调用 `agy` 内置 Nano Banana（`generate_image`）生成或编辑图片；关闭时完全剔除并拒绝，开启后通过 `PreToolUse` (`force_ask`) 与路径守卫严格限制 `ImageName` 与 `ImagePaths`（最多 3 张，仅限当前工作区或本会话 `brain` 媒体目录），需 `agy >= 1.5.27`。 |
| `cancelGraceMs` | `30000` | 是 | 用户取消后等待 agent 确认停止的上限（毫秒）；`0` 表示立即回收进程。 |
| `idleRecycleMs` | `900000` | 是 | 空闲共享 ACP 进程保留时长（毫秒，默认 15 分钟）；超时回收，下次按 `session/resume` 接回。`0` 表示不回收。 |
| `extraArgs` | `[]` | 否 | 传给 `agy acp` 的额外命令行参数。 |
| `requestTimeoutMs` | `30000` | 否 | 普通 ACP 请求超时（毫秒）。 |
| `handshakeTimeoutMs` | `120000` | 否 | `initialize` 握手等待上限（毫秒）。 |
| `promptTimeoutMs` | `1800000` | 否 | `session/prompt` 无活动超时上限（毫秒）；每次收到 `session/update`、权限询问或工具往返时自动续期，等待宿主执行工具期间暂停计时，避免长任务多步工具循环被误掐断。 |
| `bridgeParkSettleMs` | `50` | 否 | 并发 MCP `tools/call` 聚合窗口（毫秒）。 |

## 环境变量

| 变量 | 用途 |
|---|---|
| `AGY_CLI_BIN` | 官方 `agy` CLI 路径覆盖，优先级低于 `agyCliPath`。 |
| `AGY_ACP_ACCOUNTS_DIR` | 多账号根目录覆盖（默认 `~/.antigravity-acp-accounts`）；每个账号目录经官方 `--gemini-dir` + `--app-data-dir antigravity-cli` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 隔离。支持 OAuth、RT 导入与 Enterprise LLM Gateway（`<accountDir>/.gemini/config/config.json`，仅白名单复制 `gateway` 与 `models` 段，可选自动/手动同步宿主机 `~/.gemini/config/config.json`）。 |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`（含小写） | `proxyUrl` 留空时继承的宿主代理环境。 |
| `DSH_HOME` | 数据缓存目录（`catalog.json`、`sessions.json`）所在宿主目录。 |
