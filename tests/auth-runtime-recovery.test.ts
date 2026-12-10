import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { AgentLinkOptions } from '../src/protocol/agent-link.js'
import { AcpRuntimeManager } from '../src/runtime/acp-runtime.js'
import { CLI_TOKEN_SUBPATH, type EnsureAcpCredentialsDeps } from '../src/auth/token-store.js'
import { dirname } from 'node:path'

const fake = vi.hoisted(() => ({ cli: false, callbacks: [] as NonNullable<AgentLinkOptions['onAuthRequired']>[], launch: vi.fn(), terminate: vi.fn() }))
vi.mock('../src/runtime/binary.js', () => ({
  ensureAgentBinary: async () => ({ executablePath: 'mock', source: 'mock' }),
  isAgyCliExecutable: () => fake.cli,
  resolveAgentArgs: () => [], createRuntimeDirectory: async () => ({ tmpDir: 'mock' }),
  releaseRuntimeDirectory: async () => {}, DEFAULT_ACP_SERVER_VERSION: 'mock',
}))
vi.mock('../src/protocol/agent-link.js', () => ({
  AgentLink: class {
    constructor(options: AgentLinkOptions) { fake.callbacks.push(options.onAuthRequired!) }
    start() {} async initialize() {} async close() {} setHandlers() {}
  }, AGY_CLIENT_INFO: {}, AGY_LINK_ERROR: {}, agentStreamFromSubprocess: () => ({}),
  launchAcpAgent: fake.launch.mockImplementation(() => ({ terminate: fake.terminate, waitForExit: async () => true })),
}))

it('после отказа ACP выполняет один refresh и освобождает старый процесс только после завершения других запросов', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'auth-recovery-'))
  let busy = true
  const prepareCredentials = vi.fn(async (_: EnsureAcpCredentialsDeps) => ({ ready: true, status: 'existing' as const, tokenPath: '', settingsPath: '', settingsWritten: false }))
  const manager = new AcpRuntimeManager({
    subprocess: {} as never, readConfig: () => ({}), resolveAccount: () => ({ id: 'one', alias: 'Профиль', system: false, home: dir, dir, revision: 1 }),
    prepareCredentials, checkLowIntegrity: async () => false, isLinkBusy: () => busy,
  })
  try {
    const first = await manager.getLink({})
    expect(prepareCredentials).toHaveBeenCalledWith(expect.objectContaining({ homeDir: dir }))
    expect(fake.launch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ homeDir: dir, tmpDir: 'mock' }))
    expect(prepareCredentials.mock.invocationCallOrder[0]!).toBeLessThan(fake.launch.mock.invocationCallOrder[0]!)
    const recovery = fake.callbacks[0]!
    const outcomes = await Promise.allSettled([recovery(), recovery()])
    expect(outcomes).toMatchObject([{ status: 'rejected', reason: { code: 'AGY_ACCOUNT_AUTH_REFRESHED' } }, { status: 'rejected', reason: { code: 'AGY_ACCOUNT_AUTH_REFRESHED' } }])
    expect(prepareCredentials.mock.calls.filter(([deps]) => deps.forceRefresh)).toHaveLength(1)
    expect(manager.retiredCount).toBe(1)
    expect(fake.terminate).not.toHaveBeenCalled()
    expect(await manager.getLink({})).not.toBe(first)
    busy = false
    await manager.drainRetired()
    expect(fake.terminate).toHaveBeenCalledTimes(1)
  } finally { await manager.dispose(); await rm(dir, { recursive: true, force: true }) }
})

it('использует проверенный HOME официального CLI без обновления токенов standalone', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'auth-cli-'))
  const nativeHome = join(dir, '.native-cli'), file = join(nativeHome, ...CLI_TOKEN_SUBPATH)
  const prepareCredentials = vi.fn()
  const manager = new AcpRuntimeManager({ subprocess: {} as never, readConfig: () => ({ acpBackend: 'cli' }),
    resolveAccount: () => ({ id: 'one', alias: 'Профиль', system: false, home: dir, dir, revision: 1 }),
    prepareCredentials, checkLowIntegrity: async () => false })
  try {
    await mkdir(dirname(file), { recursive: true }); await writeFile(file, '{}'); fake.cli = true
    await manager.getLink({})
    expect(fake.launch).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ homeDir: nativeHome, nativeCliLogin: true }))
    await expect(fake.callbacks.at(-1)!()).rejects.toMatchObject({ code: 'AGY_ACCOUNT_AUTH_REQUIRED' })
    expect(prepareCredentials).not.toHaveBeenCalled()
  } finally { fake.cli = false; await manager.dispose(); await rm(dir, { recursive: true, force: true }) }
})
