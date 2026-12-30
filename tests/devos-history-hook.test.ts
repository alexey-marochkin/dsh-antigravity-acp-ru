import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { link, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { text } from 'node:stream/consumers'
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { buildManagedHooksJson, ensureManagedCustomAgent, historyHooksIntact } from '../src/runtime/custom-agent.js'
import { HISTORY_BATCH_COUNT, HISTORY_HOOK_SCRIPT, HISTORY_TICKET_PREFIX } from '../src/runtime/history-hook.js'

const options = { enableHistoryInjection: true }
const sessionId = randomUUID()
const token = 'ab'.repeat(32)
const start = {
  hookEventName: 'SessionStart',
  conversationId: sessionId,
  rootConversationId: sessionId,
  lastUserInput: '[DSH-RESTORE:v1:тест] 🧩\nне отправлять текст',
}
const final = { ...start, hookEventName: 'PreInvocation', invocationNum: 0 }
const stop = { terminationBehavior: 'terminate' }
let root: string
let cwd: string
let ticket: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh history & hooks-'))
  ticket = join(root, `dsh-restore-${sessionId}.json`)
  cwd = dirname((await ensureManagedCustomAgent(root, undefined, undefined, options)).hooksFile)
})

afterEach(async () => {
  await rm(root, { force: true, recursive: true })
})

// Запускаем именно команду из профиля. Пустая ветка shell не должна даже искать исполняемый файл Node.
async function run(command: string, input: unknown, dir = root, proxyPort?: number) {
  const child = spawn(command, {
    cwd,
    shell: true,
    timeout: 15_000,
    env: {
      SystemRoot: process.env.SystemRoot,
      HOME: root,
      USERPROFILE: root,
      DSH_HOME: root,
      DSH_ACP_HISTORY_DIR: dir,
      NODE_USE_ENV_PROXY: proxyPort ? '1' : undefined,
      HTTP_PROXY: proxyPort ? `http://127.0.0.1:${proxyPort}` : undefined,
    },
  })
  const closed = once(child, 'close')
  // Без билета shell сразу выходит: передаём EOF без записи в закрытый канал.
  if (input === '') child.stdin.end()
  else child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input))
  const [[code], stdout, stderr] = await Promise.all([closed, text(child.stdout), text(child.stderr)])
  expect(stderr).toBe('')
  expect(code).toBe(0)
  expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(900_000)
  return JSON.parse(stdout)
}

// Ответы выдаёт только тестовый сервер на случайном порту loopback; редирект остаётся на нём же.
async function listen() {
  const calls: { url?: string; method?: string; headers: IncomingHttpHeaders; body: string }[] = []
  const replies: string[] = []
  const server = createServer(async (req, res) => {
    calls.push({ url: req.url, method: req.method, headers: req.headers, body: await text(req) })
    const reply = replies.shift()
    if (reply === undefined) res.writeHead(302, { Location: '/redirect' })
    res.end(reply ?? '{}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const { port } = server.address() as AddressInfo
  await writeFile(ticket, JSON.stringify({ port, token }), { mode: 0o600 })
  return { calls, replies, port, server }
}

const hooks = JSON.parse(buildManagedHooksJson(undefined, undefined, options))['dsh-history']
const firstCommand: string = hooks.SessionStart[0].command
const finalCommand: string = hooks.PreInvocation[0].command

describe('Управляемый хук восстановления истории', { timeout: 30_000 }, () => {
  it.each(['hooks.json', 'hooks/history.mjs'])(
    'перед восстановлением выявляет замену %s того же размера',
    async (file) => {
      expect(historyHooksIntact(dirname(cwd))).toBe(true)
      const path = join(cwd, file)
      const data = await readFile(path)
      data[0] = 0
      await writeFile(path, data)
      expect(historyHooksIntact(dirname(cwd))).toBe(false)
    },
  )

  it('не меняет профиль по умолчанию и добавляет только упорядоченные команды истории', async () => {
    const plain = await ensureManagedCustomAgent(join(root, 'plain'))
    const original = JSON.parse(await readFile(plain.hooksFile, 'utf8'))
    expect(Object.keys(original)).toEqual(['dsh-read-gate'])
    await expect(readFile(join(dirname(plain.hooksFile), 'hooks', 'history.mjs'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(JSON.parse(await readFile(join(cwd, 'hooks.json'), 'utf8'))).toEqual({ ...original, 'dsh-history': hooks })
    expect(await readFile(join(cwd, 'hooks', 'history.mjs'), 'utf8')).toBe(HISTORY_HOOK_SCRIPT)
    expect(HISTORY_TICKET_PREFIX).toBe('dsh-restore-')
    expect(HISTORY_BATCH_COUNT).toBe(4)
    for (const [platform, exec] of [
      ['win32', 'C:\\Host App\\host.exe'],
      ['linux', "/opt/Host's App/node"],
    ] as const) {
      const { SessionStart, PreInvocation } = JSON.parse(buildManagedHooksJson(exec, platform, options))['dsh-history']
      expect(SessionStart).toHaveLength(4)
      expect(PreInvocation).toHaveLength(1)
      for (const [i, hook] of [...SessionStart, ...PreInvocation].entries()) {
        expect(hook).toEqual({ type: 'command', command: expect.any(String), timeout: 15 })
        expect(hook.command).toContain('DSH_ACP_HISTORY_DIR')
        expect(hook.command).toContain('dsh-restore-*.json')
        expect(hook.command).toContain('ELECTRON_RUN_AS_NODE=1')
        expect(hook.command).toContain(platform === 'win32' ? `"${exec}"` : "'/opt/Host'\\''s App/node'")
        expect(hook.command).toMatch(new RegExp(`history\\.mjs["']? ${i === 4 ? 'final' : i}\\b`))
      }
    }
  })

  it('без билетов обходится без Node, с чужим билетом не отправляет запросов', async () => {
    const missing = JSON.parse(buildManagedHooksJson('no such executable', undefined, options))['dsh-history']
    expect(await run(missing.SessionStart[0].command, '')).toEqual({})
    expect(await run(missing.PreInvocation[0].command, '', '')).toEqual({})
    const { calls } = await listen()
    const other = randomUUID()
    const own = { ...final, conversationId: other, rootConversationId: other, transcriptPath: ticket }
    expect(await run(firstCommand, { ...own, hookEventName: 'SessionStart' })).toEqual({})
    expect(await run(finalCommand, { ...own, lastUserInput: 'обычный вопрос' })).toEqual({})
    expect(await run(finalCommand, own)).toEqual(stop)
    expect(calls).toHaveLength(0)
  })

  it('передаёт только UUID и SHA-256 предыдущего текста по порядку, без путей и открытого текста', async () => {
    const { calls, replies, port } = await listen()
    let previous = start.lastUserInput
    for (const [i, hook] of [...hooks.SessionStart, ...hooks.PreInvocation].entries()) {
      const stage = i === 4 ? 'final' : i
      const steps = i === 4 ? ['текущий запрос'] : [`порция ${i}а`, `порция ${i}б`]
      const reply = i === 3 ? {} : { injectSteps: steps.map((userMessage) => ({ userMessage })) }
      replies.push(JSON.stringify(reply))
      expect(await run(hook.command, { ...(i === 4 ? final : start), lastUserInput: previous, cwd: root })).toEqual(
        reply,
      )
      expect(calls[i]).toMatchObject({
        url: `/history/${stage}`,
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      })
      expect(JSON.parse(calls[i]!.body)).toEqual({
        sessionId,
        previous: createHash('sha256').update(previous).digest('hex'),
      })
      expect(JSON.stringify(calls[i])).not.toContain('DSH-RESTORE')
      if (i !== 3) previous = steps.at(-1)!
    }
    expect(calls).toHaveLength(5)
  })

  it('игнорирует подмену сеанса, вложенные и повторные события, пути из stdin и неправильный этап', async () => {
    const { calls } = await listen()
    for (const input of [
      '{',
      null,
      final,
      { ...start, rootConversationId: randomUUID() },
      { ...start, conversationId: [sessionId] },
    ]) {
      expect(await run(firstCommand, input)).toEqual({})
    }
    for (const id of [`../${sessionId}`, `${sessionId}\n`, 'not-a-uuid']) {
      expect(await run(finalCommand, { ...final, rootConversationId: id, conversationId: id })).toEqual({})
    }
    expect(await run(finalCommand, start)).toEqual({})
    expect(await run(finalCommand, { ...final, invocationNum: 1 })).toEqual({})
    expect(await run(firstCommand.replace(/history\.mjs(["']?) 0/, 'history.mjs$1 4'), start)).toEqual({})
    expect(await run(firstCommand, start, join('..', '..'))).toEqual({})
    expect(calls).toHaveLength(0)
  })

  it('отклоняет недопустимый билет и ссылки до соединения с сервером', async () => {
    const { calls, port } = await listen()
    const valid = JSON.stringify({ port, token })
    for (const raw of [
      '{',
      valid.padEnd(513),
      JSON.stringify({ port, token: 'xyz' }),
      JSON.stringify({ port: `${port}`, token }),
      JSON.stringify({ port, token, host: '127.0.0.1' }),
    ]) {
      await writeFile(ticket, raw)
      expect(await run(firstCommand, start)).toEqual(stop)
    }
    const target = join(root, 'target')
    await writeFile(target, valid)
    await rm(ticket)
    await link(target, ticket)
    expect(await run(firstCommand, start)).toEqual(stop)
    if (process.platform !== 'win32') {
      await rm(ticket)
      await symlink(target, ticket)
      expect(await run(firstCommand, start)).toEqual(stop)
    }
    expect(calls).toHaveLength(0)
  })

  it('принимает ровно 900000 байт напрямую, а при обрыве соединения останавливает ход', async () => {
    const { calls, replies, port, server } = await listen()
    const envelope = JSON.stringify({ injectSteps: [{ userMessage: '' }] })
    const message = 'x'.repeat(900_000 - Buffer.byteLength(envelope))
    replies.push(JSON.stringify({ injectSteps: [{ userMessage: message }] }))
    const result = await run(firstCommand, start, root, port)
    expect(result.injectSteps[0].userMessage === message).toBe(true)
    expect(calls.map(({ url }) => url)).toEqual(['/history/0'])
    server.once('connection', (socket) => socket.destroy())
    expect(await run(finalCommand, final)).toEqual(stop)
  })

  it('не принимает чужих команд, редиректов и ответов свыше лимита в байтах', async () => {
    const { calls, replies } = await listen()
    const step = { userMessage: 'тест' }
    const oversized = { userMessage: 'я'.repeat(450_000) }
    for (const reply of [
      stop,
      { decision: 'allow' },
      { injectSteps: [step], other: true },
      { injectSteps: [{ ...step, toolCall: {} }] },
      { injectSteps: [oversized] },
    ]) {
      replies.push(JSON.stringify(reply))
      expect(await run(firstCommand, start)).toEqual(stop)
    }
    replies.push(JSON.stringify({ injectSteps: [step, step] }), '{')
    expect(await run(finalCommand, final)).toEqual(stop)
    expect(await run(finalCommand, final)).toEqual(stop)
    expect(await run(finalCommand, final)).toEqual(stop)
    expect(calls).toHaveLength(8)
  })
})
