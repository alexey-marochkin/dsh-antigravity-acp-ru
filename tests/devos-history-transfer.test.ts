import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { type IncomingMessage, request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { text } from 'node:stream/consumers'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { appDataDirOf } from '../src/runtime/agy-paths.js'
import { HISTORY_BATCH_COUNT, HISTORY_TICKET_PREFIX } from '../src/runtime/history-hook.js'
import { HistoryTransfer } from '../src/session/history-transfer.js'

const active: HistoryTransfer[] = []
let root: string
let directory: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-history-transfer-'))
  directory = join(root, 'tickets')
  await mkdir(directory, { mode: 0o700 })
})

afterEach(async () => {
  for (const tx of active.splice(0)) tx.dispose()
  vi.useRealTimers()
  await rm(root, { recursive: true, force: true })
})

// Внутри общего тестового HOME каждая передача имеет свой журнал, билет и контрольный текст.
function options() {
  return {
    sessionId: randomUUID(),
    directory,
    home: join(root, 'home'),
    contextWindow: 1_048_576,
    parts: [`Первая запись 🙂 ${randomUUID()}`, 'Вторая запись\nс продолжением'],
    current: randomUUID(),
    isCurrent: () => true,
  }
}

// Повторяем только контракт HTTP хука. Содержимое заголовков в результат проверки не попадает.
async function fixture(imageCount?: number) {
  const opts = options()
  const { home, sessionId, current, parts } = opts
  const abort = new AbortController()
  const onTimeout = vi.fn()
  const tx = await HistoryTransfer.open({
    ...opts,
    imageCount,
    signal: abort.signal,
    isCurrent: () => opts.isCurrent(),
    onTimeout,
  })
  active.push(tx)
  const ticket = join(directory, `${HISTORY_TICKET_PREFIX}${sessionId}.json`)
  const credentials = JSON.parse(await readFile(ticket, 'utf8'))
  expect(Object.keys(credentials).sort()).toEqual(['port', 'token'])
  expect(tx.seed.includes(current)).toBe(false)
  const log = join(appDataDirOf(home), 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl')
  await mkdir(dirname(log), { recursive: true })
  const rows = [tx.seed, ...parts].map((value, index) => ({
    step_index: index,
    type: 'USER_INPUT',
    status: 'DONE',
    source: index ? 'SYSTEM_SDK' : 'USER_EXPLICIT',
    content: `<USER_REQUEST>\n${value}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n</ADDITIONAL_METADATA>`,
  }))
  const journal = () => `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`

  // Вместо текста предыдущего шага отправляем его отпечаток, как и автономный скрипт agy.
  async function post(stage: number | 'final', last: string, fault?: 'token' | 'origin' | 'id') {
    const req = request({
      host: '127.0.0.1',
      port: credentials.port,
      path: `/history/${stage}`,
      method: 'POST',
      agent: false,
      headers: {
        Authorization: `Bearer ${fault === 'token' ? randomUUID() : credentials.token}`,
        ...(fault === 'origin' ? { Origin: 'null' } : {}),
        'Content-Type': 'application/json',
      },
    })
    const response = once(req, 'response')
    req.end(
      JSON.stringify({
        sessionId: fault === 'id' ? randomUUID() : sessionId,
        previous: createHash('sha256').update(last).digest('hex'),
      }),
    )
    const res = (await response)[0] as IncomingMessage
    const raw = await text(res)
    if (fault === 'origin' || fault === 'token') {
      expect(res.statusCode).toBe(403)
      expect(raw.length).toBe(0)
      return
    }
    expect(res.statusCode).toBe(200)
    if (stage !== 'final') expect(raw.includes(current)).toBe(false)
    return JSON.parse(raw)
  }

  // Шаги хука и эхо из ACP независимы: с правильными эхо всё ещё можно получить повреждённый журнал.
  async function start() {
    let last = tx.seed
    const history: string[] = []
    for (let i = 0; i < HISTORY_BATCH_COUNT; i++) {
      const { injectSteps = [] } = await post(i, last)
      for (const { userMessage } of injectSteps) {
        last = userMessage
        history.push(last)
        tx.observe(last)
      }
    }
    expect(history).toEqual(parts)
    expect(tx.failed || tx.acknowledged).toBe(false)
  }

  // Даже полное эхо истории недостаточно: до отдельного финального эха квитанции нет.
  async function finish(allowed: boolean) {
    const reply = await post('final', parts.at(-1)!)
    expect(tx.acknowledged).toBe(false)
    expect(tx.failed).toBe(!allowed)
    if (!allowed) {
      expect(JSON.stringify(reply).includes(current)).toBe(false)
      expect(reply).toEqual({ terminationBehavior: 'terminate' })
      return
    }
    expect(reply.injectSteps).toHaveLength(1)
    const issued = reply.injectSteps[0].userMessage as string
    expect(issued.endsWith(`\n${current}`)).toBe(true)
    expect(/^\[DSH-CURRENT:[\da-f-]{36}\]\n/.test(issued)).toBe(true)
    expect(tx.seed.includes(issued.split('\n')[0]!)).toBe(true)
    tx.observe(issued)
    expect(tx.acknowledged).toBe(true)
    expect(tx.failed).toBe(false)
  }
  return { tx, opts, ticket, log, rows, journal, abort, onTimeout, post, start, finish }
}

// Имитируем только запись agy: каталог медиа и сами файлы не существуют.
function uploads({ home, sessionId }: ReturnType<typeof options>, count: number) {
  const dir = join(appDataDirOf(home), 'brain', sessionId, '.user_uploaded').replaceAll(sep, '/')
  return Array.from({ length: count }, (_, i) => ({
    mime_type: 'image/jpeg',
    uri: `${dir}/uploaded_media_${count === 1 ? '' : `${i}_`}1798583319312.jpg`,
  }))
}

it.each([0, 1, 2])('сверяет вложения только на первом шаге, количество: %i', async (count) => {
  const f = await fixture(count)
  expect(f.tx.seed.includes('dshImage')).toBe(count > 0)
  expect(f.tx.seed).not.toContain(f.opts.sessionId)
  expect(f.tx.seed).not.toContain('.user_uploaded')
  Object.assign(f.rows[0]!, { media: uploads(f.opts, count) })
  Object.assign(f.rows[1]!, { media: [] })
  await f.start()
  await writeFile(f.log, f.journal())
  await f.finish(true)
})

it.each([
  'нет',
  'не массив',
  'недостача',
  'порядок',
  'дубль',
  'чужая сессия',
  'обход',
  'MIME',
  'тип файла',
  'подмена',
  'на шаге SDK',
  'лишнее',
])('блокирует выдачу запроса при нарушении media: %s', async (fault) => {
  const f = await fixture(fault === 'лишнее' ? 0 : 2)
  const media = uploads(f.opts, 2)
  const first = media[0]!
  if (fault === 'недостача') media.pop()
  if (fault === 'порядок') media.reverse()
  if (fault === 'дубль') media[1] = first
  if (fault === 'чужая сессия') first.uri = first.uri.replace(f.opts.sessionId, randomUUID())
  if (fault === 'обход') first.uri = first.uri.replace('uploaded_media_', '../.user_uploaded/uploaded_media_')
  if (fault === 'MIME') first.mime_type = 'application/octet-stream'
  if (fault === 'тип файла') first.uri = first.uri.replace('.jpg', '.png')
  if (fault === 'подмена') first.uri += '?url=другое'
  if (fault === 'на шаге SDK') Object.assign(f.rows[1]!, { media })
  if (fault !== 'нет') Object.assign(f.rows[0]!, { media: fault === 'не массив' ? null : media })
  await f.start()
  await writeFile(f.log, f.journal())
  await f.finish(false)
})

it('не раскрывает историю по чужому билету или браузеру; не смешивает две одновременные передачи', async () => {
  const [a, b] = await Promise.all([fixture(), fixture()])
  await a.post(0, a.tx.seed, 'token')
  await a.post(0, a.tx.seed, 'origin')
  await expect(HistoryTransfer.open(a.opts)).rejects.toMatchObject({ code: 'AGY_HISTORY_UNCONFIRMED' })
  expect(existsSync(a.ticket)).toBe(true)
  await Promise.all([a.start(), b.start()])
  await writeFile(a.log, a.journal())
  await writeFile(b.log, b.journal())
  await a.finish(true)
  a.tx.dispose()
  expect(existsSync(a.ticket)).toBe(false)
  expect(existsSync(b.ticket)).toBe(true)
  await b.finish(true)
})

it.each(['обрезан', 'подмена', 'позиция', 'источник', 'статус', 'жёсткая ссылка', 'только краткий журнал'])(
  'не выдаёт новый запрос после правильного эха, если нарушен журнал: %s',
  async (fault) => {
    const f = await fixture()
    await f.start()
    const row = f.rows[1]!
    if (fault === 'подмена') row.content = row.content.replace('Первая', 'Третья')
    if (fault === 'позиция') row.step_index++
    if (fault === 'источник') row.source = 'USER_EXPLICIT'
    if (fault === 'статус') row.status = 'PENDING'
    if (fault === 'обрезан') f.rows.pop()
    if (fault === 'только краткий журнал') await writeFile(join(dirname(f.log), 'transcript.jsonl'), f.journal())
    else await writeFile(f.log, f.journal())
    if (fault === 'жёсткая ссылка') await link(f.log, join(root, 'copy'))
    await f.finish(false)
  },
)

it.each(['повтор', 'пропуск', 'другой UUID', 'отпечаток', 'порядок эха', 'нет эха', 'смена владельца'])(
  'отклоняет запрос даже с полным журналом: %s',
  async (fault) => {
    const f = await fixture()
    const { tx, opts } = f
    await writeFile(f.log, f.journal())
    if (fault === 'смена владельца' || fault === 'повтор') {
      await f.start()
      if (fault === 'смена владельца') opts.isCurrent = () => false
      else expect(await f.post(0, opts.parts.at(-1)!)).toEqual({})
    } else if (fault === 'нет эха' || fault === 'порядок эха') {
      await f.post(0, tx.seed)
      if (fault === 'порядок эха') tx.observe(opts.parts[1]!)
      expect(await f.post(1, opts.parts.at(-1)!)).toEqual({})
    } else {
      expect(
        await f.post(
          fault === 'пропуск' ? 1 : 0,
          fault === 'отпечаток' ? 'ошибка' : tx.seed,
          fault === 'другой UUID' ? 'id' : undefined,
        ),
      ).toEqual({})
    }
    expect(tx.failed).toBe(fault !== 'смена владельца')
    await f.finish(false)
  },
)

it.each(['повторный final', 'отзыв разрешения', 'изменённое эхо'])(
  'не подтверждает выдачу после final: %s',
  async (fault) => {
    const f = await fixture()
    await f.start()
    await writeFile(f.log, f.journal())
    const reply = await f.post('final', f.opts.parts.at(-1)!)
    expect(reply.injectSteps).toHaveLength(1)
    expect(f.tx.failed || f.tx.acknowledged).toBe(false)
    if (fault === 'повторный final') await f.finish(false)
    if (fault === 'отзыв разрешения') f.opts.isCurrent = () => false
    if (fault === 'изменённое эхо') f.tx.observe(`${reply.injectSteps[0].userMessage}!`)
    f.tx.observe(reply.injectSteps[0].userMessage)
    expect(f.tx.acknowledged).toBe(false)
    expect(f.tx.failed).toBe(true)
  },
)

it.each(['отмена', 'тайм-аут'])('закрывает билет без квитанции: %s', async (fault) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const f = await fixture()
  if (fault === 'отмена') f.abort.abort()
  else vi.advanceTimersByTime(60_001)
  expect(existsSync(f.ticket)).toBe(false)
  expect(f.tx.failed).toBe(true)
  expect(f.tx.acknowledged).toBe(false)
  if (fault === 'тайм-аут') expect(f.onTimeout).toHaveBeenCalledOnce()
})

it('отклоняет неверный UUID, переполнение шага или окна до выдачи билета', async () => {
  await expect(HistoryTransfer.open({ ...options(), sessionId: '../other' })).rejects.toMatchObject({
    code: 'AGY_HISTORY_UNCONFIRMED',
  })
  for (const update of [
    { parts: ['я'.repeat(60_000)] },
    { current: 'x'.repeat(150_000) },
    { contextWindow: 1 },
    { extraBytes: 2_000_000 },
  ]) {
    await expect(HistoryTransfer.open({ ...options(), ...update })).rejects.toMatchObject({
      code: 'AGY_PROMPT_TOO_LARGE',
    })
  }
  expect(await readdir(directory)).toEqual([])
})
