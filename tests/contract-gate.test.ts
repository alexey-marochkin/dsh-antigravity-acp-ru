/**
 * 机械执行的真实契约门禁（离线必跑，纳入 `npm run check`）。
 *
 * 目的：不依赖 AGENTS.md 自觉遵守，而是在构建/测试阶段以代码机械拦截：
 * 1. 篡改或脱离 `/root/re/agy/current` 的契约快照；
 * 2. 生产代码向 `agy` 发出的任何未在真实 `--help` 中声明的子命令或 `--flag`；
 * 3. 生产代码设置的任何未在真实 `agy` 二进制中证实的 `AGY_*` / `ANTIGRAVITY_*` 环境变量；
 * 4. `settings.json` / CustomAgent / `PreToolUse` hook / L5 工具参数 / `--effort` 枚举漂移；
 * 5. 把 L1 proto 字段错当 L3 CLI JSON 字段的自证式 mock，或未在二进制中证实的 OTel 属性；
 * 6. 门禁本身退化为恒真（通过显式负向自检确保假契约必被拦下）。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgyAuthDriver } from '../src/accounts/agy-auth-driver.js'
import { emailFromAgyLog, isolationArgsForAccount } from '../src/accounts/isolation.js'
import { MCP_TOOL_ALWAYS_LOAD_META } from '../src/bridge/tool-router-plan.js'
import { isRecord } from '../src/core/guards.js'
import { AGY_CLIENT_CAPABILITIES } from '../src/protocol/acp-types.js'
import {
  cleanAgyConversationIds,
  fetchAgyConversationsSummary,
  maintainAgyConversations,
  parseAgyConversationsList,
} from '../src/runtime/agy-conversations.js'
import { fetchAgyModels, fetchAgyUsage, parseAgyUsage } from '../src/runtime/agy-usage.js'
import { resolveAgentArgs } from '../src/runtime/binary.js'
import type { CliRun } from '../src/runtime/cli-runner.js'
import { buildManagedCustomAgentMarkdown, buildManagedHooksJson } from '../src/runtime/custom-agent.js'
import {
  MANAGED_CLI_DIR_NAME,
  readCliDirOverrides,
  STRIPPED_SETTINGS_KEYS,
} from '../src/runtime/isolated-cli-settings.js'
import { buildSubprocessEnv, DEFAULT_ACP_AUTO_COMPACT_OVERRIDE, isolatedHomeEnv } from '../src/runtime/process-env.js'
import { matchNativeImageGeneration } from '../src/session/media-path-guard.js'
import { extractAutoReviewMeta } from '../src/session/permission.js'
import { buildSessionMeta, extractAntigravityTierName } from '../src/session/session-lifecycle.js'
import { EFFORT_ORDER, foldCliModelFamilies, parseAgyModels } from '../src/shared/model-families.js'
import {
  assertRealOtlpUsageSpanAttributes,
  assertRealUsagePayloadShape,
  assertValidAgyEnvKeys,
  assertValidCliInvocation,
  CONTRACT_SNAPSHOT_PATH,
  ContractIntegrityError,
  ContractViolationError,
  cloneRealAcpInitializeResponse,
  computeSnapshotSha256,
  createStrictOtlpUsagePayload,
  createStrictUsageEnvelope,
  loadVerifiedContractEnvelope,
} from './contracts/snapshot-loader.js'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('真实契约机械门禁（Contract Gate）', () => {
  const envelope = loadVerifiedContractEnvelope()
  const snapshot = envelope.snapshot

  describe('门禁 A：真实契约快照完整性、脱敏与本机同步校验', () => {
    it('快照 SHA-256 完整性签名有效且不包含本机敏感路径或凭据', () => {
      expect(envelope.generatedBy).toBe('scripts/sync-agy-contract-fixtures.mjs')
      expect(computeSnapshotSha256(snapshot)).toBe(envelope.contentSha256)
      expect(snapshot.agyVersion).toMatch(/^\d+\.\d+\.\d+/)
      expect(snapshot.binarySha256).toMatch(/^[0-9a-f]{64}$/)

      const rawText = readFileSync(CONTRACT_SNAPSHOT_PATH, 'utf8')
      expect(rawText).not.toMatch(/\/root\/dsh-antigravity-acp/)
      expect(rawText).not.toMatch(/\.antigravity-acp-accounts/)
      expect(rawText).not.toMatch(/refresh_token|access_token|ya29\.|1\/\//i)
    })

    it('本机存在 /root/re/agy/current 时，快照必须与最新反编译基线版本和哈希完全一致', () => {
      const reDir = process.env.AGY_RE_DIR?.trim() || '/root/re/agy/current'
      const manifestPath = join(reDir, 'manifest.json')
      if (process.env.CI === 'true' || process.env.AGY_ALLOW_STALE_CONTRACT === '1' || !existsSync(manifestPath)) {
        return
      }
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: string; sha256?: string }
      expect(snapshot.agyVersion, '仓库契约快照已落后于本机 /root/re/agy/current，请先运行 npm run contract:sync').toBe(
        manifest.version,
      )
      expect(
        snapshot.binarySha256,
        '仓库契约快照 binarySha256 与本机反编译产物不一致，请运行 npm run contract:sync',
      ).toBe(manifest.sha256)
    })
  })

  describe('门禁 B：生产代码发出的全部 agy CLI 子命令与 flags 必须存在于真实 --help', () => {
    it('resolveAgentArgs / isolationArgsForAccount / readCliDirOverrides 使用的全部 ACP flags 全部合法', () => {
      const isolationArgs = isolationArgsForAccount('/tmp/fake-account')
      const acpArgv = [
        '/usr/bin/agy',
        ...resolveAgentArgs(isolationArgs, {
          managedAgent: { rootDir: '/tmp/managed-agent', agentName: 'dsh-bridge' },
          isolatedCliDir: { dirName: MANAGED_CLI_DIR_NAME },
        }),
      ]
      assertValidCliInvocation(acpArgv, snapshot)

      // 验证 readCliDirOverrides 识别的每一组别名 flag 至少主形式真实存在于 `agy acp --help`
      const acpFlags = new Set(snapshot.cli.subcommandFlags.acp)
      for (const required of ['--gemini-dir', '--gemini_dir', '--app-data-dir', '--app_data_dir', '--cli_dir_name']) {
        expect(acpFlags.has(required), `agy acp --help 缺少 ${required}`).toBe(true)
      }
      expect(
        readCliDirOverrides([
          '--gemini-dir',
          '/tmp/g',
          '--app-data-dir',
          'antigravity-cli',
          '--cli_dir_name',
          'custom',
        ]),
      ).toEqual({
        geminiDir: '/tmp/g',
        appDataDir: 'antigravity-cli',
        cliDirName: 'custom',
      })
    })

    it('agy-usage / agy-conversations / agy-auth-driver 实际构造的每一条 CLI argv 全部合法', async () => {
      const capturedArgvs: string[][] = []
      const stubCliRun: CliRun = async (req) => {
        capturedArgvs.push([...req.argv])
        const cmd = req.argv[1]
        if (cmd === 'usage') {
          return { exitCode: 0, stdout: JSON.stringify(snapshot.l3Envelope.samples.usage), stderr: '' }
        }
        if (cmd === 'models') {
          return { exitCode: 0, stdout: 'gemini-4-neon-high\tGemini 4 Neon (High)\n', stderr: '' }
        }
        if (cmd === 'conversations' && req.argv[2] === 'list') {
          return { exitCode: 0, stdout: 'Saved conversations: 2 (total 1.2 MB)\n', stderr: '' }
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '' }
      }

      await fetchAgyUsage(stubCliRun, '/usr/bin/agy')
      await fetchAgyModels(stubCliRun, '/usr/bin/agy')
      await fetchAgyConversationsSummary(stubCliRun, '/usr/bin/agy')
      await cleanAgyConversationIds(stubCliRun, '/usr/bin/agy', ['conv_12345678'])
      await maintainAgyConversations(stubCliRun, '/usr/bin/agy', 'compact')
      await maintainAgyConversations(stubCliRun, '/usr/bin/agy', 'clean-old')

      // 同样拦截 agy-auth-driver 构造的 `agy login --status` 与 `agy acp --login ...` argv
      const accountDir = mkdtempSync(join(tmpdir(), 'dsh-contract-gate-acc-'))
      tempDirs.push(accountDir)
      const subprocessArgvs: string[][] = []
      const stubSubprocess: SubprocessRuntime = {
        spawn(options: Parameters<SubprocessRuntime['spawn']>[0]) {
          subprocessArgvs.push(options.argv.map(String))
          const stdout = new PassThrough()
          const stderr = new PassThrough()
          const isLogin = options.argv.includes('--login')
          if (isLogin) {
            queueMicrotask(() => {
              stdout.write('https://accounts.google.com/o/oauth2/v2/auth?client_id=test\n')
              stdout.end()
              stderr.end()
            })
          }
          const handle: SubprocessHandle = {
            stdin: isLogin ? new PassThrough() : null,
            stdout: isLogin ? stdout : null,
            stderr: isLogin ? stderr : null,
            control: undefined,
            collected: {
              stdout: {
                readFrom: () => ({ text: 'Signed in as user@example.com\n', nextOffset: 0, truncated: false }),
              },
              stderr: { readFrom: () => ({ text: '', nextOffset: 0, truncated: false }) },
            },
            done: Promise.resolve({ exitCode: 0, signal: null }),
            terminate: () => undefined,
            waitForExit: async () => true,
          } as unknown as SubprocessHandle
          return handle
        },
      } as unknown as SubprocessRuntime

      const authDriver = createAgyAuthDriver({
        subprocess: stubSubprocess,
        resolveCliPath: () => '/usr/bin/agy',
      })
      const status = await authDriver.probeAccountStatus({ accountDir })
      expect(status).toEqual({ signedIn: true, authKind: 'oauth', email: 'user@example.com' })

      const loginSession = await authDriver.startInteractiveLogin({ accountDir, timeoutMs: 5_000 })
      loginSession.cancel()
      await loginSession.result.catch(() => undefined)

      const allArgvs = [...capturedArgvs, ...subprocessArgvs]
      expect(allArgvs.length).toBeGreaterThanOrEqual(9)
      for (const argv of allArgvs) {
        assertValidCliInvocation(argv, snapshot)
      }
    })
  })

  describe('门禁 C：生产代码设置的全部 AGY_* / ANTIGRAVITY_* 环境变量必须真实存在于二进制', () => {
    it('buildSubprocessEnv（系统账号 + 隔离账号 + autoCompact）零假键且不启用遥测', () => {
      const systemEnv = buildSubprocessEnv({
        disableAutoUpdate: true,
        autoCompactOverride: DEFAULT_ACP_AUTO_COMPACT_OVERRIDE,
      })
      const isolatedEnv = buildSubprocessEnv({
        // 只核验插件主动构造的键；宿主动态覆盖的删除墓碑由 gateway-env 单测覆盖。
        parent: {},
        homeDir: '/tmp/isolated-home',
        forceFileTokenStorage: true,
        disableAutoUpdate: true,
        autoCompactOverride: DEFAULT_ACP_AUTO_COMPACT_OVERRIDE,
      })
      const directIsolated = isolatedHomeEnv('/tmp/isolated-home')

      assertValidAgyEnvKeys(systemEnv, snapshot)
      assertValidAgyEnvKeys(isolatedEnv, snapshot)
      assertValidAgyEnvKeys(directIsolated, snapshot)
      for (const env of [systemEnv, isolatedEnv]) {
        expect(
          Object.entries(env).filter(([key, value]) => key.startsWith('ANTIGRAVITY_OTEL_') && value !== undefined),
        ).toEqual([])
      }
    })
  })

  describe('门禁 D：Settings / CustomAgent / Hooks / L5 工具参数 / Effort 枚举必须对齐真实快照', () => {
    it('STRIPPED_SETTINGS_KEYS 全部存在于真实 slash-config.json 的配置键中', () => {
      const configKeys = new Set(snapshot.settingsConfigKeys)
      expect(configKeys.size).toBeGreaterThan(20)
      for (const key of STRIPPED_SETTINGS_KEYS) {
        expect(configKeys.has(key), `settings.json 真实配置键中不存在 ${key}`).toBe(true)
      }
    })

    it('EFFORT_ORDER 与真实 help.txt --effort 枚举完全一致', () => {
      expect([...EFFORT_ORDER]).toEqual([...snapshot.cli.effortValues])
    })

    it('CustomAgent frontmatter 键与 PreToolUse hooks matcher 均对齐真实二进制与工具清单', () => {
      const tokens = new Set(snapshot.protocolTokensVerifiedInBinary)
      const initTools = new Set(snapshot.l4Stream.initTools)
      // L5 实测调用名别名（见 CONTRACT.md：view_file -> read_file）
      const knownL5Aliases = new Set(['read_file', 'write_file', 'edit_file', 'run_command'])

      const md = buildManagedCustomAgentMarkdown({ enableNativeImageGeneration: true })
      for (const frontmatterKey of ['excludeDefaultComponents', 'inheritCustomizations', 'inheritMcp']) {
        expect(md).toContain(`${frontmatterKey}:`)
        expect(tokens.has(frontmatterKey), `真实二进制中缺少 frontmatter 键 ${frontmatterKey}`).toBe(true)
      }

      const hooks = JSON.parse(buildManagedHooksJson('/usr/bin/node', 'linux')) as {
        'dsh-read-gate': { PreToolUse: Array<{ matcher: string }> }
      }
      expect(tokens.has('PreToolUse')).toBe(true)
      expect(tokens.has('force_ask')).toBe(true)

      const matchedTools = hooks['dsh-read-gate'].PreToolUse.flatMap((entry) => entry.matcher.split('|'))
      expect(matchedTools.length).toBeGreaterThanOrEqual(5)
      for (const tool of matchedTools) {
        expect(
          initTools.has(tool) || knownL5Aliases.has(tool),
          `hooks.json matcher 中的工具名 "${tool}" 不在真实 init.tools 或已知 L5 别名集合中`,
        ).toBe(true)
      }
    })

    it('generate_image 的 L5 参数名与 7 种 AspectRatio 枚举与 tool-params-full.json 完全对齐', () => {
      expect(snapshot.l5ToolParams.aspectRatios).toEqual(['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9'])
      for (const field of ['Prompt', 'ImageName', 'AspectRatio', 'ImagePaths', 'Path']) {
        expect(
          snapshot.l5ToolParams.verifiedFields[field]?.occurrences ?? 0,
          `tool-params-full.json 中未找到字段 ${field}`,
        ).toBeGreaterThan(0)
      }

      // 确认生产守卫 matchNativeImageGeneration 放行每一个真实枚举比例，拒绝越界比例
      for (const ratio of snapshot.l5ToolParams.aspectRatios) {
        const req = {
          sessionId: 'sid-ratio',
          toolCall: {
            toolCallId: 'tc-1',
            name: 'generate_image',
            kind: 'other',
            rawInput: { Prompt: 'draw a tree', ImageName: 'tree_art', AspectRatio: ratio },
          },
          options: [],
        } as unknown as RequestPermissionRequest
        expect(
          matchNativeImageGeneration(req, { sessionId: 'sid-ratio', enabled: true }),
          `真实 AspectRatio=${ratio} 应被放行`,
        ).toEqual({ imageName: 'tree_art', referenceCount: 0 })
      }
      const badReq = {
        sessionId: 'sid-ratio',
        toolCall: {
          toolCallId: 'tc-2',
          name: 'generate_image',
          kind: 'other',
          rawInput: { Prompt: 'draw a tree', ImageName: 'tree_art', AspectRatio: '21:9' },
        },
        options: [],
      } as unknown as RequestPermissionRequest
      expect(matchNativeImageGeneration(badReq, { sessionId: 'sid-ratio', enabled: true })).toBeUndefined()
    })
  })

  describe('门禁 E：真实采集样本直喂生产解析器与协议元数据核验', () => {
    it('parseAgyUsage 无损解析真实采集的 slash-usage.json（不靠手编 mock）', () => {
      const realUsage = createStrictUsageEnvelope(snapshot)
      assertRealUsagePayloadShape(realUsage, snapshot)

      const parsed = parseAgyUsage(realUsage, '2026-12-17T00:00:00Z')
      expect(parsed.status).toBe('ok')
      expect(parsed.description).toBe(realUsage.command.data.description)
      expect(parsed.groups).toHaveLength(realUsage.command.data.groups.length)

      for (let i = 0; i < realUsage.command.data.groups.length; i += 1) {
        const expectedGroup = realUsage.command.data.groups[i]!
        const actualGroup = parsed.groups[i]!
        expect(actualGroup.name).toBe(expectedGroup.name)
        expect(actualGroup.description).toBe(expectedGroup.description)
        expect(actualGroup.buckets).toHaveLength(expectedGroup.buckets.length)

        for (let j = 0; j < expectedGroup.buckets.length; j += 1) {
          const expectedBucket = expectedGroup.buckets[j]!
          const actualBucket = actualGroup.buckets[j]!
          expect(actualBucket.id).toBe(expectedBucket.id)
          expect(actualBucket.name).toBe(expectedBucket.name)
          expect(actualBucket.window).toBe(expectedBucket.window)
          expect(actualBucket.remainingFraction).toBe(expectedBucket.remaining_fraction)
          expect(actualBucket.resetTime).toBe(expectedBucket.reset_time)
          expect(actualBucket.description).toBe(expectedBucket.description)
        }
      }
    })

    it('parseAgyModels + foldCliModelFamilies 与真实 slash-model.json 样本一致', () => {
      const realModelSample = snapshot.l3Envelope.samples.model
      const responseLine = typeof realModelSample.response === 'string' ? realModelSample.response : ''
      expect(responseLine.length).toBeGreaterThan(0)
      const parsed = parseAgyModels(responseLine)
      expect(parsed).toHaveLength(1)
      const folded = foldCliModelFamilies(parsed)
      expect(folded).toHaveLength(1)
      const data =
        isRecord(realModelSample.command) && isRecord(realModelSample.command.data) ? realModelSample.command.data : {}
      expect(folded[0]?.tiers).toContain(String(data.effort))
    })

    it('历史 OTLP 对照样本只包含真实二进制证实的属性键', () => {
      const otlpPayload = createStrictOtlpUsagePayload(snapshot, [
        {
          startTimeUnixNano: '1796710000000000000',
          attributes: [
            { key: 'event.name', value: { stringValue: 'antigravity.gen_ai.usage' } },
            { key: 'gen_ai.conversation.id', value: { stringValue: 'sess-real-1' } },
            { key: 'antigravity.execution_id', value: { stringValue: 'exec-real-1' } },
            { key: 'antigravity.generator.index', value: { intValue: '0' } },
            { key: 'gen_ai.response.id', value: { stringValue: 'resp-real-1' } },
            { key: 'gen_ai.usage.input_tokens', value: { intValue: '1024' } },
            { key: 'gen_ai.usage.cache_read.input_tokens', value: { intValue: '512' } },
            { key: 'gen_ai.usage.cache_creation.input_tokens', value: { intValue: '64' } },
            { key: 'gen_ai.usage.output_tokens', value: { intValue: '256' } },
            { key: 'antigravity.usage.thinking_output_tokens', value: { intValue: '128' } },
          ],
        },
      ])
      const attributes = otlpPayload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.attributes
      const event = attributes.find(({ key }) => key === 'event.name')
      expect(snapshot.otelAttributesVerifiedInBinary).toContain(event?.value.stringValue)
    })

    it('ACP initialize / session _meta / AutoReview / MCP alwaysLoad 与真实快照和二进制对齐', () => {
      const tokens = new Set(snapshot.protocolTokensVerifiedInBinary)
      const init = cloneRealAcpInitializeResponse(snapshot)
      const caps = isRecord(init.agentCapabilities) ? init.agentCapabilities : {}
      const metaAgy = isRecord(caps._meta) && isRecord(caps._meta.antigravity) ? caps._meta.antigravity : {}

      expect(init.protocolVersion).toBe(1)
      expect(metaAgy.tier).toBe(true)
      expect(metaAgy.autoReview).toBe(true)
      expect(tokens.has('turnUsage')).toBe(true)
      expect(metaAgy.turnUsage).toBe(true)
      expect(isRecord(metaAgy.systemPrompt) && metaAgy.systemPrompt.append).toBe(true)

      const sessionCaps = isRecord(caps.sessionCapabilities) ? caps.sessionCapabilities : {}
      expect(sessionCaps.resume).toBeDefined()
      expect(sessionCaps.close).toBeDefined()
      expect(sessionCaps.fork).toBeDefined()

      // 验证生产代码构造的 session _meta 与工具 meta 键均真实存在
      const sessionMeta = buildSessionMeta({ hasBridgeTools: true, systemAppend: 'extra' })
      expect(sessionMeta.disableBuiltInTools).toBe(true)
      expect(tokens.has('disableBuiltInTools')).toBe(true)
      expect(tokens.has('eagerMcpServers')).toBe(true)
      expect(tokens.has('systemPrompt')).toBe(true)
      for (const metaKey of Object.keys(MCP_TOOL_ALWAYS_LOAD_META)) {
        expect(tokens.has(metaKey), `MCP tool _meta 键 ${metaKey} 未在真实二进制中证实`).toBe(true)
      }

      // AutoReview JSON tag 对齐 go-reflect-structs.json
      expect(snapshot.reflectJsonTags.AutoReview).toContain('autoReview')
      expect(
        extractAutoReviewMeta({
          antigravity: {
            autoReview: {
              decision: 'ask',
              mode: 'auto',
              trigger: { type: 'policy', detail: 'workspace-escape' },
            },
          },
        }),
      ).toEqual({
        decision: 'ask',
        mode: 'auto',
        trigger: { type: 'policy', detail: 'workspace-escape' },
      })

      expect(extractAntigravityTierName({ antigravity: { tier: { name: 'Google AI Pro' } } })).toBe('Google AI Pro')
      expect(AGY_CLIENT_CAPABILITIES).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false })

      // 验证日志/输出解析锚点真实存在于二进制
      expect(tokens.has('Saved conversations:')).toBe(true)
      expect(tokens.has('No saved conversations found')).toBe(true)
      expect(tokens.has('OAuth: authenticated successfully as ')).toBe(true)
      expect(tokens.has('applyAuthResult: email=')).toBe(true)
      expect(parseAgyConversationsList('Saved conversations: 3 (total 12 MB)\n')).toEqual({
        count: 3,
        totalSize: '12 MB',
      })
      expect(emailFromAgyLog('OAuth: authenticated successfully as alice@example.com\n')).toBe('alice@example.com')
    })
  })

  describe('门禁 F：负向自检（证明门禁不是恒真摆设，假契约与假 mock 必被拦截）', () => {
    it('拦截不存在的 CLI 子命令与猜出来的 flag', () => {
      expect(() => assertValidCliInvocation(['agy', 'acp', '--disable-built-in-tools'], snapshot)).toThrow(
        ContractViolationError,
      )
      expect(() => assertValidCliInvocation(['agy', 'acp', '--no-telemetry'], snapshot)).toThrow(ContractViolationError)
      expect(() => assertValidCliInvocation(['agy', 'quota', '--json'], snapshot)).toThrow(ContractViolationError)
      expect(() => assertValidCliInvocation(['agy', 'conversations', 'purge', '--yes'], snapshot)).toThrow(
        ContractViolationError,
      )
    })

    it('拦截未在二进制中证实的假 AGY_* / ANTIGRAVITY_* 环境变量', () => {
      expect(() => assertValidAgyEnvKeys({ ANTIGRAVITY_FAKE_SETTING: '1' }, snapshot)).toThrow(ContractViolationError)
      expect(() => assertValidAgyEnvKeys({ AGY_CLI_AUTO_COMPACT_THRESHOLD: '100%' }, snapshot)).toThrow(
        ContractViolationError,
      )
    })

    it('拦截把 L1 proto 字段混入 L3 usage JSON 的错层 mock', () => {
      const badProtoMixedUsage = {
        ...createStrictUsageEnvelope(snapshot),
        command: {
          name: 'usage',
          data: {
            plan_name: 'Google AI Pro',
            groups: [
              {
                group_id: 'grp_1',
                display_name: 'Gemini',
                buckets: [{ bucket_id: 'b1', refresh_window_label: '5h', remaining_fraction: 0.5 }],
              },
            ],
          },
        },
      }
      expect(() => assertRealUsagePayloadShape(badProtoMixedUsage, snapshot)).toThrow(ContractViolationError)
    })

    it('拦截未在二进制中证实的假 OTel 属性键', () => {
      expect(() =>
        assertRealOtlpUsageSpanAttributes(
          [{ key: 'gen_ai.usage.imagined_tokens', value: { intValue: '10' } }],
          snapshot,
        ),
      ).toThrow(ContractViolationError)
    })

    it('拦截快照 SHA-256 被篡改的场景', () => {
      const tampered = structuredClone(snapshot)
      ;(tampered as { agyVersion: string }).agyVersion = '9.9.9-tampered'
      expect(computeSnapshotSha256(tampered)).not.toBe(envelope.contentSha256)
      expect(() => {
        if (computeSnapshotSha256(tampered) !== envelope.contentSha256) {
          throw new ContractIntegrityError('tampered')
        }
      }).toThrow(ContractIntegrityError)
    })
  })
})
