import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { type ClientMountContext, createAntigravityClientApi, mountAntigravityRemote } from '../src/client/remote.js'
import { ANTIGRAVITY_REMOTE_INVOCATIONS, PACKAGE_NAME } from '../src/shared/rpc-contract.js'

class TypertProbe extends Service {
  readonly contributions: unknown[] = []

  constructor(ctx: Context) {
    super(ctx, 'typert')
  }

  register(contribution: unknown): () => void {
    this.contributions.push(contribution)
    return () => {}
  }
}

class RemoteProbe extends Service {
  readonly mounted: Array<{ package: string; descriptors: unknown[] }> = []

  constructor(ctx: Context) {
    super(ctx, 'remote')
  }

  async $mount(spec: { package: string; descriptors: unknown[] }): Promise<() => void> {
    // Same access pattern as dsh-api-gateway's mountContribution: it reads
    // `typert` from `this.ctx`, which must resolve through Cordis's shadow
    // context (the gateway's context that injected `typert`).
    ;(this.ctx as unknown as { typert: TypertProbe }).typert.register(spec)
    this.mounted.push(spec)
    return () => {}
  }
}

describe('mountAntigravityRemote', () => {
  it('keeps the gateway shadow context by calling ctx.remote.$mount as a method', async () => {
    const root = new Context()
    let typert: TypertProbe | undefined
    let remote: RemoteProbe | undefined
    await root.plugin({
      name: 'typert-probe',
      apply(ctx) {
        typert = new TypertProbe(ctx)
      },
    })
    await root.plugin({
      name: 'gateway-probe',
      inject: ['typert'],
      apply(ctx) {
        remote = new RemoteProbe(ctx)
      },
    })

    let dispose: (() => void | Promise<void>) | undefined
    await root.plugin({
      name: 'client-probe',
      inject: ['remote'],
      async apply(ctx) {
        dispose = await mountAntigravityRemote(ctx as unknown as ClientMountContext)
      },
    })

    expect(dispose).toBeTypeOf('function')
    expect(remote?.mounted).toHaveLength(1)
    expect(remote?.mounted[0]?.package).toBe(PACKAGE_NAME)
    expect(remote?.mounted[0]?.descriptors).toHaveLength(ANTIGRAVITY_REMOTE_INVOCATIONS.length)
    expect(typert?.contributions).toHaveLength(1)

    await dispose?.()
    await root.fiber.dispose()
  })

  it('отменяет отложенные чтения при выгрузке клиента', async () => {
    vi.useFakeTimers()
    const listModels = vi.fn().mockRejectedValue(new Error('HTTP 503'))
    const api = createAntigravityClientApi({
      listModels,
      async *watchEvents(s: AbortSignal) {
        await new Promise((resolve) => s.addEventListener('abort', resolve, { once: true }))
      },
    } as unknown as Parameters<typeof createAntigravityClientApi>[0])
    const dispose = api.startEventStream()
    try {
      const done = expect(api.listModels()).rejects.toMatchObject({ name: 'AbortError' })
      await vi.advanceTimersByTimeAsync(10)
      dispose()
      await done
      expect(vi.getTimerCount()).toBe(0)
      expect(listModels).toHaveBeenCalledOnce()
    } finally {
      dispose()
      vi.useRealTimers()
    }
  })

  it('unwraps Gateway results and stops the event stream on scope disposal', async () => {
    let signal: AbortSignal | undefined
    const api = createAntigravityClientApi({
      async *watchEvents(s: AbortSignal) {
        signal = s
        await new Promise((resolve) => s.addEventListener('abort', resolve, { once: true }))
      },
      readQuota: async () => ({ ok: true, value: { status: 'ok', groups: [] } }),
      listModels: async () => ({ ok: false, error: { message: 'catalog unavailable' } }),
    } as unknown as Parameters<typeof createAntigravityClientApi>[0])
    const dispose = api.startEventStream()
    expect((await api.readCurrentQuota()).status).toBe('ok')
    await expect(api.listModels()).rejects.toThrow('catalog unavailable')
    expect(signal?.aborted).toBe(false)
    dispose()
    expect(signal?.aborted).toBe(true)
  })
})
