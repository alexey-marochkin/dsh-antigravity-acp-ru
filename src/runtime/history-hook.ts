export const HISTORY_BATCH_COUNT = 4
export const HISTORY_TICKET_PREFIX = 'dsh-restore-'

// Автономный обработчик agy. Ни текст запроса, ни пути из события не передаются локальному серверу.
export const HISTORY_HOOK_SCRIPT = `import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { request } from 'node:http'
import { isAbsolute, join } from 'node:path'
import { addAbortSignal } from 'node:stream'

const BATCHES = ${JSON.stringify(Array.from({ length: HISTORY_BATCH_COUNT }, (_, i) => String(i)))}
const PREFIX = ${JSON.stringify(HISTORY_TICKET_PREFIX)}
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const STOP = { terminationBehavior: 'terminate' }
const stage = process.argv[2]
const final = stage === 'final'
// Общий предел ожидания stdin и HTTP короче тайм-аута команды agy.
const signal = AbortSignal.timeout(8_000)
const decoder = new TextDecoder('utf-8', { fatal: true })

// Ограничение относится к байтам, а не к числу символов после декодирования.
async function readJson(stream, limit) {
  const chunks = []
  let bytes = 0
  for await (const chunk of addAbortSignal(signal, stream)) {
    bytes += chunk.length
    if (bytes > limit) throw new Error()
    chunks.push(chunk)
  }
  return JSON.parse(decoder.decode(Buffer.concat(chunks)))
}

// Проверяем как имя, так и открытый дескриптор: не читаем ссылки, подменённый или выросший файл.
function readTicket(path, entry) {
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > 512) throw new Error()
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== entry.dev || stat.ino !== entry.ino) throw new Error()
    const buffer = Buffer.alloc(513)
    const size = readSync(fd, buffer, 0, buffer.length, 0)
    if (size !== entry.size) throw new Error()
    const ticket = JSON.parse(decoder.decode(buffer.subarray(0, size)))
    if (Object.keys(ticket).length !== 2) throw new Error()
    const { port, token } = ticket
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error()
    if (typeof token !== 'string' || !/^[0-9a-f]{64}$/i.test(token)) throw new Error()
    return { port, token }
  } finally {
    closeSync(fd)
  }
}

// Не используем глобальный агент, системные прокси и переходы по редиректам.
async function exchange({ port, token }, sessionId, lastUserInput) {
  const previous = createHash('sha256').update(lastUserInput, 'utf8').digest('hex')
  const body = JSON.stringify({ sessionId, previous })
  const response = await new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, path: '/history/' + stage, method: 'POST', agent: false, signal,
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, resolve)
    req.once('error', reject)
    req.end(body)
  })
  if (response.statusCode !== 200) {
    response.destroy()
    return STOP
  }
  const result = await readJson(response, 900_000)
  if (!result || typeof result !== 'object' || Array.isArray(result)) return STOP
  const fields = Object.keys(result).length
  if (fields === 0) return {}
  // Явный terminate и любой неподдерживаемый ответ дают один и тот же безопасный результат.
  const steps = result.injectSteps
  if (fields !== 1 || !Array.isArray(steps) || steps.length === 0 || (final && steps.length !== 1)) return STOP
  if (!steps.every(step => typeof step?.userMessage === 'string' && Object.keys(step).length === 1)) return STOP
  return result
}

// Другие сеансы и повторные вызовы не участвуют в восстановлении. Служебный маркер без билета
// нельзя оставлять вместо запроса пользователя при первом обращении к модели.
async function decide(input) {
  const id = input?.conversationId
  if (typeof id !== 'string' || !UUID.test(id) || input.rootConversationId !== id) return {}
  if (final) {
    if (input.hookEventName !== 'PreInvocation' || input.invocationNum !== 0) return {}
  } else if (input.hookEventName !== 'SessionStart' || !BATCHES.includes(stage)) return {}

  const last = input.lastUserInput
  const missing = final && typeof last === 'string' && last.startsWith('[DSH-RESTORE:v1:') ? STOP : {}
  const dir = process.env.DSH_ACP_HISTORY_DIR
  if (!dir || !isAbsolute(dir)) return missing
  const path = join(dir, PREFIX + id + '.json')
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry) return missing
  if (typeof last !== 'string') return STOP
  return exchange(readTicket(path, entry), id, last)
}

const input = await readJson(process.stdin, 1_048_576).catch(() => null)
const result = await decide(input).catch(() => STOP)
process.stdout.write(JSON.stringify(result))
`
