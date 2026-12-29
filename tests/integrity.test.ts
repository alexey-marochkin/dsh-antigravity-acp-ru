/**
 * Windows 强制完整性标签的只读诊断（原创回归测试）。
 *
 * 样本取自 2026-10-16 的真实 `icacls` 输出（中文系统，但该字段不本地化）。
 */

import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { describe, expect, it } from 'vitest'
import {
  describeLowIntegrity,
  isLowIntegrityTarget,
  LOW_INTEGRITY_MARKER,
  parseLowIntegrityLabel,
  runIcacls,
} from '../src/runtime/integrity.js'

/** 真实样本：位于 ~/.dsh 下的二进制，继承了 Low 标签。 */
const LOW_SAMPLE = [
  'C:\\Users\\Fractal\\.dsh\\cache\\antigravity-acp\\1.4.0\\extract-1.4.0\\agy_acp_server.exe FRACTAL-WS\\Fractal:(I)(F)',
  '',
  '                                                                Mandatory Label\\Low Mandatory Level:(I)(NW)',
  '',
  '已成功处理 1 个文件; 处理 0 个文件时失败',
].join('\n')

/** 真实样本：位于 %LOCALAPPDATA% 下的同一份二进制，无标签（等效中等完整性）。 */
const MEDIUM_SAMPLE = [
  'C:\\Users\\Fractal\\AppData\\Local\\dsh-antigravity-host\\1.4.0\\agy_acp_server.exe FRACTAL-WS\\Fractal:(F)',
  '',
  '已成功处理 1 个文件; 处理 0 个文件时失败',
].join('\n')

/** 真实样本：目录本身带 Low 标签（`(OI)(CI)` 模板继承）。 */
const LOW_DIR_SAMPLE = 'C:\\Users\\Fractal\\.dsh Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)'

describe('parseLowIntegrityLabel', () => {
  it('识别 Low 标签（文件与目录两种形态）', () => {
    expect(parseLowIntegrityLabel(LOW_SAMPLE)).toBe(true)
    expect(parseLowIntegrityLabel(LOW_DIR_SAMPLE)).toBe(true)
  })

  it('无标签即中等完整性，不误报', () => {
    expect(parseLowIntegrityLabel(MEDIUM_SAMPLE)).toBe(false)
    expect(parseLowIntegrityLabel('Medium Mandatory Level')).toBe(false)
    expect(parseLowIntegrityLabel('')).toBe(false)
  })

  it('标记常量与实际输出一致（大小写不敏感）', () => {
    expect(LOW_INTEGRITY_MARKER).toBe('Mandatory Label\\Low Mandatory Level')
    expect(parseLowIntegrityLabel(LOW_INTEGRITY_MARKER.toLowerCase())).toBe(true)
  })
})

describe('isLowIntegrityTarget', () => {
  it('只在 windows 上探测，其他平台直接放行且不调用 runner', async () => {
    let called = 0
    const run = async () => {
      called += 1
      return LOW_SAMPLE
    }
    expect(await isLowIntegrityTarget('x', run, 'linux')).toBe(false)
    expect(called).toBe(0)
  })

  it('runner 抛错或返回 undefined 时 fail-open（探测失败不得阻断启动）', async () => {
    expect(await isLowIntegrityTarget('x', async () => undefined, 'win32')).toBe(false)
    expect(
      await isLowIntegrityTarget(
        'x',
        async () => {
          throw new Error('icacls 不可用')
        },
        'win32',
      ),
    ).toBe(false)
  })

  it('windows 上命中 Low 标签返回 true', async () => {
    expect(await isLowIntegrityTarget('x', async () => LOW_SAMPLE, 'win32')).toBe(true)
    expect(await isLowIntegrityTarget('x', async () => MEDIUM_SAMPLE, 'win32')).toBe(false)
  })
})

describe('describeLowIntegrity', () => {
  it('给出路径、机制与可执行的修法，且提到两个覆盖入口', () => {
    const text = describeLowIntegrity('C:\\x\\agy.exe')
    expect(text).toContain('C:\\x\\agy.exe')
    expect(text).toContain('AGY_CLI_BIN')
    expect(text).toContain('agyCliPath')
    expect(text).toContain('低完整性')
    expect(text).toContain('agy')
  })
})

describe('runIcacls', () => {
  it('透传目录与参数并在退出码为 0 时返回 stdout', async () => {
    let captured: { argv: readonly string[]; cwd?: string; signal?: AbortSignal } | undefined
    const subprocess = {
      spawn(opts: Parameters<SubprocessRuntime['spawn']>[0]) {
        captured = { argv: opts.argv, cwd: opts.cwd, signal: opts.signal }
        return {
          done: Promise.resolve({ exitCode: 0, signal: null }),
          collected: {
            stdout: { readFrom: () => ({ text: LOW_SAMPLE, nextOffset: LOW_SAMPLE.length, truncated: false }) },
          },
        } as unknown as SubprocessHandle
      },
    } as unknown as SubprocessRuntime

    const output = await runIcacls(subprocess, 'C:\\work', ['C:\\x\\agy.exe'], 3_000)
    expect(output).toBe(LOW_SAMPLE)
    expect(captured?.argv).toEqual(['icacls', 'C:\\x\\agy.exe'])
    expect(captured?.cwd).toBe('C:\\work')
    expect(captured?.signal).toBeInstanceOf(AbortSignal)
    expect(await isLowIntegrityTarget('C:\\x\\agy.exe', (t) => runIcacls(subprocess, 'C:\\work', [t]), 'win32')).toBe(
      true,
    )
  })

  it('非零退出码或 spawn 异常时 fail-open 返回 undefined', async () => {
    const nonZeroSubprocess = {
      spawn() {
        return {
          done: Promise.resolve({ exitCode: 5, signal: null }),
          collected: {
            stdout: { readFrom: () => ({ text: LOW_SAMPLE, nextOffset: LOW_SAMPLE.length, truncated: false }) },
          },
        } as unknown as SubprocessHandle
      },
    } as unknown as SubprocessRuntime
    expect(await runIcacls(nonZeroSubprocess, 'C:\\work', ['C:\\x\\agy.exe'])).toBeUndefined()

    const throwingSubprocess = {
      spawn() {
        throw new Error('ENOENT')
      },
    } as unknown as SubprocessRuntime
    expect(await runIcacls(throwingSubprocess, 'C:\\work', ['C:\\x\\agy.exe'])).toBeUndefined()
  })
})
