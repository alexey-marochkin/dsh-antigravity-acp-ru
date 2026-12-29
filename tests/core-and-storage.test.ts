import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import { createDomAbortError, throwIfAborted, withAbort } from '../src/core/abort.js'
import { AGY_BRIDGE_ERROR, AGY_LINK_ERROR, BridgeError, readErrorCode, toLlmError } from '../src/core/errors.js'
import { accountKeyOf, asNonNegativeInt, isRecord, timingSafeTokenEqual, utf8Bytes } from '../src/core/guards.js'
import { isAlreadyRegisteredError, startConflictRetry } from '../src/shared/retry.js'
import {
  renameWithRetry,
  writeAtomicFile,
  writeAtomicIfChanged,
  writeAtomicJson,
  writeAtomicJsonSync,
} from '../src/storage/atomic-fs.js'
import { createStorageDirLock } from '../src/storage/dir-lock.js'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-core-storage-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('core primitives & storage', () => {
  it('guards enforce strict types and constant-time token comparison', () => {
    expect(isRecord({ a: 1 })).toBe(true)
    expect(isRecord([])).toBe(false)
    expect(isRecord(null)).toBe(false)
    expect(asNonNegativeInt(0)).toBe(0)
    expect(asNonNegativeInt(42)).toBe(42)
    expect(asNonNegativeInt('123')).toBe(123)
    expect(asNonNegativeInt(1.5)).toBeUndefined()
    expect(asNonNegativeInt(-1)).toBeUndefined()
    expect(asNonNegativeInt('12.3')).toBeUndefined()
    expect(utf8Bytes('你好')).toBe(6)
    expect(accountKeyOf({ id: 'acc-1', revision: 3 })).toBe('acc-1:3')
    expect(timingSafeTokenEqual('secret-token', 'secret-token')).toBe(true)
    expect(timingSafeTokenEqual('secret-token', 'secret-toke')).toBe(false)
    expect(timingSafeTokenEqual('secret-token', ['secret-token'])).toBe(false)
    expect(timingSafeTokenEqual('secret-token', undefined)).toBe(false)
  })

  it('abort helpers preserve cause and short-circuit pre-aborted signals without unhandled rejection', async () => {
    const controller = new AbortController()
    const reason = new Error('user cancelled')
    controller.abort(reason)

    let caught: unknown
    try {
      throwIfAborted(controller.signal, 'custom abort')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(LlmError)
    expect(readErrorCode(caught)).toBe('ABORTED')
    expect((caught as Error).cause).toBe(reason)

    let caughtDom: unknown
    try {
      throwIfAborted(controller.signal, 'dom abort', createDomAbortError)
    } catch (error) {
      caughtDom = error
    }
    expect(caughtDom).toBeInstanceOf(DOMException)
    expect((caughtDom as DOMException).name).toBe('AbortError')

    const lateReject = Promise.reject(new Error('late background failure'))
    await expect(withAbort(lateReject, controller.signal, 'fast reject')).rejects.toThrow('fast reject')
  })

  it('BridgeError, readErrorCode, and toLlmError preserve structured error codes across DSH boundary', () => {
    const err = new BridgeError(AGY_BRIDGE_ERROR.UNKNOWN_SESSION, 'missing session')
    expect(readErrorCode(err)).toBe('AGY_BRIDGE_UNKNOWN_SESSION')

    const wrapped = toLlmError(err)
    expect(wrapped).toBeInstanceOf(LlmError)
    expect(wrapped.code).toBe(AGY_BRIDGE_ERROR.UNKNOWN_SESSION)
    expect(wrapped.failure.code).toBe(AGY_BRIDGE_ERROR.UNKNOWN_SESSION)
    expect(wrapped.cause).toBe(err)

    const existing = LlmError.fromFailure({ code: AGY_LINK_ERROR.REQUEST_TIMEOUT, message: 'timeout' })
    expect(toLlmError(existing)).toBe(existing)
    const testMessage = 'Сбой авторизации: https://example.invalid/?access_token=local-marker'
    for (const err of [
      new Error(testMessage),
      LlmError.fromFailure({ code: AGY_LINK_ERROR.REQUEST_TIMEOUT, message: testMessage }),
    ]) {
      const safe = toLlmError(err)
      expect(safe.failure.message).not.toContain('local-marker')
      expect(safe.cause).toBeUndefined()
    }

    const bare = new Error('boom')
    const wrappedBare = toLlmError(bare)
    expect(wrappedBare).toBeInstanceOf(LlmError)
    expect(wrappedBare.code).toBe('AGY_UNEXPECTED')
    expect(wrappedBare.cause).toBe(bare)
  })

  it('startConflictRetry retries Host and Client namespace conflicts and releases on dispose', async () => {
    expect(isAlreadyRegisteredError(new Error('Namespace already registered'))).toBe(true)
    expect(
      isAlreadyRegisteredError(new Error('client api: unary method antigravity.listAccounts is already mounted')),
    ).toBe(true)
    expect(
      isAlreadyRegisteredError(
        new Error('client api: namespace "antigravity" conflicts with an existing Remote namespace'),
      ),
    ).toBe(true)
    expect(isAlreadyRegisteredError(new Error('other error'))).toBe(false)

    let calls = 0
    let released = 0
    let firstConflict = 0
    const dispose = startConflictRetry<() => void>({
      intervalMs: 10,
      maxAttempts: 5,
      unrefTimer: true,
      attempt: () => {
        calls += 1
        if (calls < 3) throw new Error('already registered')
        return () => {
          released += 1
        }
      },
      release: (fn) => fn(),
      onFirstConflict: () => {
        firstConflict += 1
      },
    })

    await new Promise((r) => setTimeout(r, 60))
    expect(calls).toBe(3)
    expect(firstConflict).toBe(1)
    await dispose()
    expect(released).toBe(1)
  })

  it('atomic-fs writes binary/json/if-changed atomically with restrictive dir mode', async () => {
    const root = tempDir()
    const nested = join(root, 'secret-dir', 'data.json')
    await writeAtomicJson(nested, { ok: true })
    expect(JSON.parse(readFileSync(nested, 'utf8'))).toEqual({ ok: true })
    if (process.platform !== 'win32') {
      expect(statSync(join(root, 'secret-dir')).mode & 0o777).toBe(0o700)
      expect(statSync(nested).mode & 0o777).toBe(0o600)
    }

    const binPath = join(root, 'bin.dat')
    await writeAtomicFile(binPath, new Uint8Array([1, 2, 3, 4]), { mode: 0o600 })
    expect([...readFileSync(binPath)]).toEqual([1, 2, 3, 4])

    const textPath = join(root, 'memo.txt')
    expect(await writeAtomicIfChanged(textPath, 'hello')).toBe(true)
    expect(await writeAtomicIfChanged(textPath, 'hello')).toBe(false)
    expect(await writeAtomicIfChanged(textPath, 'world')).toBe(true)

    const syncPath = join(root, 'sync', 'state.json')
    writeAtomicJsonSync(syncPath, { version: 2 })
    expect(JSON.parse(readFileSync(syncPath, 'utf8'))).toEqual({ version: 2 })
  })

  it('renameWithRetry retries transient EPERM/EBUSY/EACCES only on win32', async () => {
    let winAttempts = 0
    await renameWithRetry('a.tmp', 'a.exe', {
      platform: 'win32',
      baseDelayMs: 1,
      retries: 3,
      renameImpl: async () => {
        winAttempts += 1
        if (winAttempts < 3) {
          const err = new Error('locked') as NodeJS.ErrnoException
          err.code = winAttempts === 1 ? 'EBUSY' : 'EPERM'
          throw err
        }
      },
    })
    expect(winAttempts).toBe(3)

    let linuxAttempts = 0
    await expect(
      renameWithRetry('a.tmp', 'a', {
        platform: 'linux',
        baseDelayMs: 1,
        retries: 3,
        renameImpl: async () => {
          linuxAttempts += 1
          const err = new Error('eperm') as NodeJS.ErrnoException
          err.code = 'EPERM'
          throw err
        },
      }),
    ).rejects.toThrow('eperm')
    expect(linuxAttempts).toBe(1)

    let nonRetryableAttempts = 0
    await expect(
      renameWithRetry('missing.tmp', 'a.exe', {
        platform: 'win32',
        baseDelayMs: 1,
        retries: 3,
        renameImpl: async () => {
          nonRetryableAttempts += 1
          const err = new Error('missing') as NodeJS.ErrnoException
          err.code = 'ENOENT'
          throw err
        },
      }),
    ).rejects.toThrow('missing')
    expect(nonRetryableAttempts).toBe(1)
  })

  it('StorageDirLock serializes per directory and allows parallel distinct directories', async () => {
    const lock = createStorageDirLock()
    const events: string[] = []
    await Promise.all([
      lock.runExclusive('/tmp/dir-a', async () => {
        events.push('a1-start')
        await new Promise((r) => setTimeout(r, 25))
        events.push('a1-end')
      }),
      lock.runExclusive('/tmp/dir-a', async () => {
        events.push('a2-start')
        events.push('a2-end')
      }),
      lock.runExclusive('/tmp/dir-b', async () => {
        events.push('b1')
      }),
    ])
    expect(events.indexOf('a1-end')).toBeLessThan(events.indexOf('a2-start'))
    expect(events).toContain('b1')
  })
})
