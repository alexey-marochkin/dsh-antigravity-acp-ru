# Справочник исходной версии

Справочные данные upstream 3.0.3. Для [DevOS](../README.md) приоритет имеют [правила смены аккаунта](DETAIL.ru.md), [переход с 1.x](legacy-upgrade.ru.md) и [реестр проверок](claims.md). Не используйте инструкции upstream для удаления резервных копий или смены пакета DevOS.

[返回主页](../README.md) · [配置](configuration.md) · [更新记录](changelog.md) · [开发与验证](development.md)

## 升级与排障

插件、DSH 和 `agy` 是三个独立的版本号。请先查阅[兼容性](../README.md#兼容性)，再按症状处理。

| 症状 | 建议操作 |
| --- | --- |
| DSH 报 `incompatible-version` | 插件 3.x 要求 DSH `^0.4.0-rc.1`。仍用 0.3.x 或 0.4.0 alpha 时固定插件 2.7.1；0.2.x 固定插件 1.3.23。切换版本时确认 `--profile` 指向实际使用的环境。 |
| 安装后没有设置入口 | 检查是否安装到了正在运行的 profile，按安装结果重载对应服务并刷新浏览器。直接从仓库安装时先[构建客户端](development.md#从源码安装)。 |
| `agy` 在终端可用，插件却找不到 | 服务和交互式终端的系统用户、`PATH` 可能不同。在「连接与高级」指定宿主机上的可执行文件绝对路径并保存。 |
| `agy acp` 提示无法识别参数 | 在 DSH 宿主机上检查 `agy --version` 和 `agy acp --help`，核实插件实际使用的 CLI 路径。低于支持下限时先更新官方 CLI。 |
| 报 `AGY_EFFORT_UNSUPPORTED` | 刷新模型目录，重新选择当前模型支持的思考档位。 |
| 报 `RESOURCE_EXHAUSTED (HTTP 429)`，但额度仍有剩余 | `e.g. check quota` 只是排查建议，不代表额度已用完。先核对同一账号的 `agy usage --json` 和官方客户端是否可用。若只有插件持续失败，请附上脱敏后的错误原文、时间、模型及插件和 `agy` 版本，避免连续重试。 |
| 报 `AGY_SESSION_UNRECOVERABLE` | 检查「跨进程恢复会话」是否开启，以及原来的会话映射是否仍在。不要先清空缓存。若历史已不连续或无法恢复，可新建对话并提供必要的上下文。 |

### CLI 能力与版本

- 插件当前要求的官方 `agy` 最低基线为 `1.5.28`（依赖 `agy login --status` 登录态探测、原生 `session/resume` / `session/fork` 与逐轮 `messageId` 精确分叉），推荐基线为 `1.5.32+` 并已实测验证至 `1.6.4`（接通 ACP 侧 `AGY_CLI_AUTO_COMPACT_OVERRIDE`，可将 Gemini 4 & Helium / Claude 5.5 / Argon 有效上下文上限分别释放至 `786,432` / `872,000` / `983,040`，证据见[上游行为记录](claims.md)第 68、69、71、80 项）。
- `agy usage --json`（1.5.22 起）用于查询套餐额度，不新建对话。`session/fork`（1.5.23 起）允许符合条件的子会话继承上下文。这两个版本号只描述单项能力，不是插件的完整运行要求。
- 插件默认使用 `--cli_dir_name` 隔离 CLI 设置。1.5.25 的帮助信息已包含该参数；1.5.30 起 `agy acp` 开始遵循 `settings.json` 的 `permissions` 规则。这是两项不同的变化，证据见[上游行为记录](claims.md)第 64、65 项。
- DSH 的普通分叉与带有父会话标识的子会话并不等价。后者满足条件时可走 ACP `session/fork`，不能分叉时可能需要用已有历史重建。

<details>
<summary>仅供兼容性验证：DSH 的精确版本豁免与撤销</summary>

优先安装匹配版本。豁免只会放宽 DSH 的版本检查，不会修复 API 差异，也不会使旧版 Node.js 或 CLI 获得新能力。强行运行可能导致崩溃或数据损坏。仅在隔离的测试 profile 中评估风险后使用。

以下是命令格式；执行前将占位符替换为实际名称和精确版本。撤销时使用授予豁免时的同一组版本号。

```text
dsh plugin --profile <profile> allow-version dsh-bundle-antigravity-acp@<插件版本> --dsh-version <DSH版本> --accept-risk
dsh plugin --profile <profile> revoke-version dsh-bundle-antigravity-acp@<插件版本> --dsh-version <DSH版本>
```

</details>

## 账号与数据存储

| 数据 | 默认位置与行为 |
| --- | --- |
| 托管账号 | 所有账号均独立保存在 `~/.antigravity-acp-accounts/<id>` 下的隔离环境，不复用宿主机 `~/.gemini` 的终端登录态。`agy acp --login` 负责授权换码；插件要求 CLI 将凭据保存在隔离目录，并验证隔离是否生效。未填写备注名时默认以账号邮箱作为标题。 |
| 账号索引 | 位于 `~/.antigravity-acp-accounts/accounts.json`。可用 `AGY_ACP_ACCOUNTS_DIR` 为不同 profile 分别指定账号根目录。仅切换 `DSH_HOME` 不会切换此目录。 |
| 会话映射 | `$DSH_HOME/cache/antigravity-acp/sessions.json` 将 DSH 对话关联到 ACP 会话。默认 `DSH_HOME` 为 `~/.dsh`。映射按最近更新时间裁剪，最多 500 条，保留期 30 天。它不是完整的历史备份。 |

常规登录不需要提供 Refresh Token。「导入 RT」仅用于迁移本人的账号：插件会将导入信息写入临时隔离目录，再由官方 CLI 刷新验证。不要分享账号目录、令牌、授权回调地址或未经脱敏的日志。

## 核心架构

### 对话与工具权限

- **进程复用**：`AcpRuntimeManager` 按账号及其登录版本复用常驻 `agy acp` 进程。多个对话通过 ACP 会话 ID 区分，切换账号或重新登录后旧进程会被回收。
- **工具桥**：`McpToolBridge` 在本机回环地址提供 MCP 服务。每个对话使用独立的 Bearer token、工具目录、挂起队列和监听器。`session/new` / `resume` / `fork` 返回后会校验上游已完成 `tools/list` 预载，未命中时自动轮换凭证同链路重试或退位冷启，避免 0 工具空跑。桥接的工具调用由 DSH 按当前审批和沙箱策略处理，工具目录变化时可在活跃响应流中发送 `notifications/tools/list_changed`。
- **托管 Agent**：默认在插件缓存目录生成 `dsh-bridge`，通过 `--add-dir` 和 `--agent` 加载，减少原生工具与 DSH 工具的冲突。原生 `read_file`/`view_file` 只用于回读 CLI 落盘的工具图片与原生生成的图片：仅目标符合当前会话两类允许图片路径形状时进入权限请求并经路径校验（被拒绝时回合仍会结束）；包括 `brain` 内落盘文本（如 `output.txt`）与转录在内的其余原生读取均由钩子直接带内拒绝并提示改用随会话工具，回合不会因此结束。显式指定其他 `--agent` 或 CLI 设置目录会改变这些默认行为。
- **超时**：`promptTimeoutMs` 衡量无活动时长，不是整轮对话的总耗时。收到进度、权限询问或工具交互时重新计时，等待 DSH 执行工具期间暂停计时。

### 模型与会话连续性

`CatalogStore` 结合 ACP 的 `model`、`thought_level`、`models.availableModels` 和 `agy models` 构建模型目录。`hiddenModels` 只控制显示，不改变上游访问权限。

`SessionCoordinator` 根据账号、工作目录、系统提示和历史连续性决定如何继续对话：

- `reuse` / `resume`：复用活跃会话，或通过 `session/resume` 接回持久化映射指向的会话。满足连续性要求时，可以原位同步同一提供方的模型和思考档位。
- `reset-fresh`：切换账号、变更工作目录、压缩历史或上轮异常中断等情况可能需要新建 ACP 会话，用可用历史继续。
- `unrecoverable`：无法确认历史连续性时，拒绝本次续接并报告原因，而不是将工具结果串到其他会话。

### 思考强度与请求项

| 请求项 | 行为 |
| --- | --- |
| `reasoningEffort` | 写入 `thought_level`。不支持的档位返回 `AGY_EFFORT_UNSUPPORTED`，不自动改成相邻档位。 |
| `maxTokens` | 忽略，输出上限由官方 Agent 决定。 |
| `temperature` / `stop` | 记录警告并忽略，ACP v1 无对应通道。 |

## 额度与用量

**套餐额度**来自 `agy usage --json`，由宿主 `QuotaStore` 持久化缓存（`<cacheDir>/quota-snapshots.json`）并后台单飞异步刷新。Web 客户端默认以 `mode: 'swr'` 毫秒级非阻塞读取快照，后台刷新完成后经 `watchEvents` 实时推送 `quota-updated` 至全部标签页（避免长阻塞 HTTP 请求在反向代理下触发 502），并对瞬态传输故障提供短退避重试与无闪烁保态。输入框旁的额度标签根据当前模型匹配额度组，切换模型时复用同一份快照；关闭 `showComposerQuota` 只会关闭该入口及其轮询。

**会话用量**只反映已完成的模型调用，不预测下一次请求。每次 `session/prompt` 从零开始，插件对相邻 `usage_update._meta.antigravity.turnUsage` 的六个累计字段分别求差。输入、缓存读取、缓存写入之和是本次上下文输入；再加输出应等于 `used`。思考已包含在输出中，不重复相加。

一个 DSH 步骤内若发生多次上游重试，只上报最后一次调用，不能把它当作整轮计费总量。末步会与 `PromptResponse.usage` 核对；若末帧只有 `used`，只有总账减去此前累计恰好与它一致时才补回明细。无法核实则不报该步用量，不再使用前缀估算或本地 OTel 接收器。详见[实测记录 #81](claims.md)。

Host 与 Web Client 通过 `remote:antigravity` 交换账号、模型、额度和存储维护等数据，并通过 `watchEvents` 实时事件流推送账号、目录与额度变更（断线时自动回退温和轮询）；全部方法、事件流及深层运行时校验规则以[共享 RPC 契约](../src/shared/rpc-contract.ts)为准。
