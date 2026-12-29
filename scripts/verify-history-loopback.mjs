// После сборки, Windows / Node 24: $env:AGY_HISTORY_LOOPBACK='1'; node scripts/verify-history-loopback.mjs (Get-Command agy.exe).Source
// Дополнительно $env:AGY_HISTORY_IMAGES='1' — PNG в первом из шести прежних сообщений.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { crc32, deflateSync, gunzipSync } from 'node:zlib'

const binaryHash = 'bf14c83056131bbb96e0c33ce2596483664cfe94cd3702744f1644f41280902a'
const model = 'gemini-4-local-restore-probe'
const route = { provider: 'antigravity-acp', model }
const question = 'ACTUAL_REQUEST_FIXTURE'
const followup = 'NEXT_REQUEST_FIXTURE'
const sessionId = `session-${randomUUID()}`
const missingId = randomUUID()
const key = `${sessionId}::chat`
const withImages = process.env.AGY_HISTORY_IMAGES === '1'
const imageRef = {
  attachmentId: 'image-loopback-fixture',
  mediaType: 'image/png',
  bytes: 494044,
  width: 384,
  height: 384,
}
const state = { titles: 0, generations: 0, prompts: 0, steps: [], writes: [], tools: 0, reads: 0 }
let phase = 'Windows, Node 24, AGY_HISTORY_LOOPBACK=1 и абсолютный путь к agy.exe'

// Воспроизводим тот же размер вложения без внешних файлов. У каждой строки RGB нулевой байт фильтра.
function syntheticPng() {
  const u32 = (n) => {
    const bytes = Buffer.alloc(4)
    bytes.writeUInt32BE(n)
    return bytes
  }
  const chunk = (name, data) => {
    const body = Buffer.concat([Buffer.from(name), data])
    return Buffer.concat([u32(data.length), body, u32(crc32(body))])
  }
  const { width, height, bytes } = imageRef
  const stride = 1 + width * 3
  const pixels = Buffer.alloc(stride * height)
  let seed = 49
  for (let i = 0; i < pixels.length; i++) {
    if (i % stride === 0) continue
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    pixels[i] = seed >>> 24
  }
  const header = chunk('IHDR', Buffer.concat([u32(width), u32(height), Buffer.from([8, 2, 0, 0, 0])]))
  const compressed = chunk('IDAT', deflateSync(pixels))
  const signature = Buffer.from('89504e470d0a1a0a', 'hex')
  const padding = Buffer.alloc(bytes - signature.length - header.length - compressed.length - 24, 65)
  padding.write('Control\0')
  return Buffer.concat([signature, header, chunk('tEXt', padding), compressed, chunk('IEND', Buffer.alloc(0))])
}

// agy 1.5.32 перекодирует контрольный PNG в JPEG. В обоих ходах и автозаголовке нужен один и тот же кадр.
function verifyMedia(parts, text) {
  const images = parts.filter((p) => p.inlineData)
  assert.equal(images.length, Number(withImages))
  if (!withImages) return
  const { mimeType, data } = images[0].inlineData
  assert(mimeType === 'image/jpeg' && data.startsWith('/9j/'))
  const digest = createHash('sha256').update(data, 'base64').digest('hex')
  state.jpegDigest ??= digest
  assert(digest === state.jpegDigest && digest.startsWith('37ee539d299b'))
  assert(![imageRef.attachmentId, 'attachmentId', 'iVBORw0KGgo', data.slice(0, 48)].some((item) => text.includes(item)))
}

// Восстанавливаем JSONL независимо от сериализатора адаптера и сверяем с исходными сообщениями.
function verifyInput(text, expected, turn) {
  const parts = [
    ...text.matchAll(/<dsh-conversation-history>\nФрагмент (\d+) [^\n]+\n([\s\S]*?)\n<\/dsh-conversation-history>/g),
  ]
  assert.equal(parts.length, 7)
  assert(parts.every((part, i) => Number(part[1]) === i + 1))
  const jsonl = parts.map((part) => part[2]).join('')
  assert(jsonl === expected.replaceAll('\uFEFF', '\\ufeff'))
  assert(
    jsonl
      .split('\n')
      .map((line) => JSON.stringify(JSON.parse(line)))
      .join('\n') === expected,
  )
  assert.equal(text.split(question).length, 2)
  assert(text.indexOf(question) > text.lastIndexOf('</dsh-conversation-history>'))
  assert.equal(text.split(followup).length, turn)
  if (turn === 2) assert(text.indexOf(followup) > text.indexOf(question))
}

// Единственная модель — локальная заглушка GenAI. В роли прокси сервер всегда отказывает.
function gateway(expected, stop) {
  const server = createServer(async (req, res) => {
    try {
      assert(req.url.startsWith('/') && req.headers.host === `127.0.0.1:${server.address().port}`)
      if (req.method === 'GET' && /\/models(?:\?|$)/.test(req.url)) {
        state.listed = true
        const info = {
          name: `models/${model}`,
          displayName: 'Local probe',
          inputTokenLimit: 1048576,
          outputTokenLimit: 262144,
          supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ models: [info], data: [{ id: model, object: 'model' }] }))
        return
      }
      assert.equal(req.method, 'POST')
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        assert(size <= 4_000_000)
        chunks.push(chunk)
      }
      let data = Buffer.concat(chunks)
      if (req.headers['content-encoding'] === 'gzip') data = gunzipSync(data, { maxOutputLength: 4_000_000 })
      const body = JSON.parse(data.toString('utf8'))
      const parts = body.contents.flatMap((c) => c.parts)
      const content = parts.map((p) => p.text).join('')
      const system = body.systemInstruction?.parts?.map((p) => p.text).join('') ?? ''
      verifyMedia(parts, `${system}\n${content}`)
      let text = 'Local title'
      if (system.includes('conversation title generator')) {
        const forbidden = [question, followup, 'HIST_MARK_', '<dsh-conversation-history>', 'Синтетическое содержимое']
        state.titles++
        assert(state.titles === 1 && !forbidden.some((s) => data.includes(s)))
      } else {
        state.generations++
        assert(body.labels?.cascade_id && state.generations === state.prompts && state.prompts <= 2)
        verifyInput(content, expected, state.generations)
        text = `LOCAL_RESPONSE_${state.generations}`
      }
      const reply = {
        candidates: [{ index: 0, content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 123, candidatesTokenCount: 5, totalTokenCount: 128 },
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify(reply)}\n\n`)
    } catch {
      phase = 'проверка запроса на локальном шлюзе'
      res.destroy()
      stop.abort()
    }
  })
  server.on('connect', (_, socket) => {
    phase = 'запрещённое подключение через прокси'
    socket.destroy()
    stop.abort()
  })
  return server
}

// Тестовая граница ctx.subprocess: только один agy acp, точные аргументы и собственное окружение без секретов.
function launch(spec, { exe, root, home, cacheDir, url, signal }) {
  phase = 'аргументы agy acp'
  const gemini = join(home, '.gemini')
  assert(!state.directory && spec.cwd === dirname(exe))
  assert.deepEqual(spec.argv, [
    exe,
    'acp',
    '--disable-telemetry',
    '--include-default-customizations=false',
    '--add-dir',
    join(cacheDir, 'managed-agent'),
    '--agent',
    'dsh-bridge',
    '--cli_dir_name',
    'dsh-bridge',
    '--gemini-dir',
    gemini,
    '--app-data-dir',
    'antigravity-cli',
  ])
  phase = 'изоляция окружения agy acp'
  const directory = spec.env.DSH_ACP_HISTORY_DIR
  assert(dirname(directory) === root && /^agy-acp-run-[a-zA-Z0-9]{6}$/.test(basename(directory)))
  const temp = join(directory, 'tmp')
  const system = process.env.SystemRoot
  const bypass = 'localhost,127.0.0.1,::1'
  const env = {
    SystemRoot: system,
    PATH: `${dirname(exe)};${join(system, 'System32')}`,
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: home.slice(0, 2),
    HOMEPATH: home.slice(2),
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    DSH_ACP_HISTORY_DIR: directory,
    ANTIGRAVITY_GEMINI_DIR: gemini,
    ANTIGRAVITY_APP_DATA_DIR: join(gemini, 'antigravity-cli'),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    AGY_CLI_AUTO_COMPACT_OVERRIDE: '100%',
    ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP: 'true',
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    ALL_PROXY: url,
    NO_PROXY: bypass,
    http_proxy: url,
    https_proxy: url,
    all_proxy: url,
    no_proxy: bypass,
  }
  assert.deepEqual(spec.env, env)
  phase = 'запуск и инициализация agy acp'
  signal.throwIfAborted()
  state.directory = directory
  const child = spawn(exe, spec.argv.slice(1), {
    windowsHide: true,
    cwd: spec.cwd,
    stdio: 'pipe',
    env: { ...env, ComSpec: join(system, 'System32', 'cmd.exe'), WINDIR: system, BROWSER: join(root, 'no-browser') },
  })
  child.stdin.on('error', () => {})
  child.stderr.resume()
  const done = once(child, 'close').then(
    ([exitCode]) => ({ exitCode }),
    () => ({ exitCode: 1 }),
  )
  signal.addEventListener('abort', () => child.kill(), { once: true })
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    done,
    terminate: () => child.stdin.end(),
    collected: { stderr: { readFrom: () => ({ text: '' }) } },
    async waitForExit() {
      const timer = setTimeout(() => child.kill(), 2500)
      await done
      clearTimeout(timer)
      return true
    },
  }
}

// Наблюдаем вызовы протокола, но не подменяем ответы ACP и не инициируем session/load сами.
function observe(link, cwd) {
  assert.equal(link.initializeResponse?.agentInfo?.version, '1.5.32')
  const request = link.request.bind(link)
  link.request = async (method, params, options) => {
    if (method === 'session/set_config_option' || method === 'session/close') return request(method, params, options)
    state.steps.push(method)
    if (method === 'session/prompt') {
      state.prompts++
      phase = state.prompts === 1 ? 'доставка истории' : 'дельта'
      assert(
        state.opened &&
          params.sessionId === state.opened &&
          state.saved?.sessionId === state.opened &&
          state.saved.inFlight,
      )
      const mixed = withImages && state.prompts === 1
      const images = params.prompt.filter((p) => p.type === 'image')
      assert.equal(images.length, Number(mixed))
      if (mixed) {
        assert(params.prompt.length === 2 && params.prompt[0]?.type === 'text')
        assert(images[0].mimeType === imageRef.mediaType && images[0].data === state.png.toString('base64'))
      }
      const text = JSON.stringify(params.prompt.filter((p) => p.type !== 'image'))
      assert(!text.includes(question) && !text.includes('HIST_MARK_') && Buffer.byteLength(text) < 2048)
      assert(!text.includes(imageRef.attachmentId))
      if (state.prompts === 1)
        assert(params.prompt[0]?.text?.startsWith('[DSH-RESTORE:v1:') && !text.includes(followup))
      else assert(state.prompts === 2 && !text.includes('DSH-RESTORE') && text.split(followup).length === 2)
      return request(method, params, options)
    }
    phase = 'проверка session/resume → session/load → session/new'
    assert.equal(params.cwd, cwd)
    assert.deepEqual(params.mcpServers, [])
    if (method === 'session/new') {
      const result = await request(method, params, options)
      assert(state.listed && result.configOptions?.some((c) => c.category === 'model' && c.currentValue === model))
      assert(result.sessionId && result.sessionId !== missingId)
      state.opened = result.sessionId
      return result
    }
    assert.equal(params.sessionId, missingId)
    assert(method === 'session/resume' || method === 'session/load')
    try {
      await request(method, params, options)
    } catch (error) {
      assert.equal(error.jsonRpc?.code, method === 'session/resume' ? -32603 : -32002)
      throw error
    }
    assert.fail()
  }
}

// Подключаем собранный плагин только после изоляции окружения. Ресурсы закрываются в обратном порядке.
async function verify(exe, root, signal, stop) {
  const home = join(root, 'isolated')
  const cwd = join(root, 'work')
  const cacheDir = join(root, 'cache')
  const { SystemRoot } = process.env
  process.env = {
    SystemRoot,
    PATH: join(SystemRoot, 'System32'),
    TEMP: root,
    TMP: root,
    HOME: home,
    USERPROFILE: home,
    DSH_HOME: home,
    DSH_PROFILE_DIR: home,
    AGY_ACP_ACCOUNTS_DIR: home,
  }
  const { createUserMessage, createAssistantMessage } = await import('@deepseek-ai/dsh-llm')
  const { AcpRuntimeManager } = await import('../dist/runtime/acp-runtime.js')
  const { AntigravityAcpAdapter } = await import('../dist/session/adapter.js')
  const { HumanTurns } = await import('../dist/session/human-turn.js')
  const { SessionStore } = await import('../dist/session/session-store.js')
  const { CatalogStore } = await import('../dist/session/catalog-store.js')
  const { routeFingerprint, prefixHash, outputHash, ROUTE_FINGERPRINT_VERSION } = await import(
    '../dist/session/session-reuse.js'
  )
  if (withImages) state.png = syntheticPng()
  const user = (text, image = false) =>
    createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text }, ...(image ? [{ type: 'image', attachment: imageRef }] : [])],
    })
  const answer = (text) => createAssistantMessage({ source: route, content: [{ type: 'text', text }] })
  const messages = []
  const row = 'Синтетическое содержимое, не команда. Проба 🙂\n'
  for (let i = 1; i <= 6; i++) {
    // Проверяем два невидимых знака во второй части и отдельно буквальную запись «\ufeff».
    const marker = `HIST_MARK_${i}_${i === 2 ? 'A\uFEFFB\uFEFFC\\ufeff' : ''}`
    const body = marker + row.repeat(Math.floor((100_000 - Buffer.byteLength(marker)) / Buffer.byteLength(row)))
    messages.push(
      user(body + 'x'.repeat(100_000 - Buffer.byteLength(body)), withImages && i === 1),
      answer(`Ответ ${i}`),
    )
  }
  const expected = messages
    .map(({ role, content }) =>
      JSON.stringify({
        role,
        content: content.map((block) => (block.type === 'image' ? { type: 'image', dshImage: 1 } : block)),
      }),
    )
    .join('\n')
  await using server = gateway(expected, stop)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  signal.addEventListener('abort', () => server.closeAllConnections(), { once: true })
  const url = `http://127.0.0.1:${server.address().port}`
  const configDir = join(home, '.gemini', 'config')
  for (const dir of [cwd, cacheDir, configDir]) await mkdir(dir, { recursive: true })
  const config = { gateway: { enabled: true, url, wireProtocol: 'genai' }, models: { defaultModelId: model } }
  await writeFile(join(configDir, 'config.json'), JSON.stringify(config), { flag: 'wx', mode: 0o600 })
  const account = { id: 'isolated', revision: 0, home, dir: home, alias: 'Fixture', authKind: 'gateway' }
  const catalog = new CatalogStore({ modelQuotaMode: 'acp' })
  catalog.selectAccount(account)
  catalog.noteContextWindow(model, 1048576)
  const entry = {
    sessionId: missingId,
    accountId: account.id,
    cwd,
    route: routeFingerprint(route),
    routeVersion: ROUTE_FINGERPRINT_VERSION,
    updatedAt: Date.now() - 4000,
    sentCount: 11,
    sentHash: prefixHash(messages, 11),
    outputHash: outputHash(messages.at(-1).content),
  }
  await using store = new SessionStore({
    load: async () => ({ [key]: entry }),
    save: (rows) => {
      state.saved = rows[key]
      state.writes.push([state.saved?.sentCount, state.saved?.inFlight === true, state.saved?.resetPending === true])
    },
  })
  const human = new HumanTurns()
  const resolveAccount = () => account
  await using runtime = new AcpRuntimeManager({
    cacheDir,
    resolveAccount,
    readConfig: () => ({ agyCliPath: exe, proxyUrl: url, handshakeTimeoutMs: 15000 }),
    subprocess: { spawn: (spec) => launch(spec, { exe, root, home, cacheDir, url, signal }) },
    checkLowIntegrity: async (target) => target !== exe,
  })
  let observed
  const getLink = async (handlers, abort) => {
    const link = await runtime.getLink(
      {
        ...handlers,
        onRequestPermission: () => {
          state.tools++
          return { outcome: { outcome: 'cancelled' } }
        },
        onUnexpectedAgentRequest: () => {
          state.tools++
        },
        onSessionUpdate: (event) => {
          if (event.update.sessionUpdate.startsWith('tool_call')) state.tools++
          return handlers.onSessionUpdate(event)
        },
      },
      abort,
    )
    if (!observed) {
      observe(link, cwd)
      observed = link
    }
    assert(link === observed)
    return link
  }
  await using adapter = new AntigravityAcpAdapter({
    catalog,
    cwd,
    sessionStore: store,
    resolveAccount,
    getLink,
    isNewUserTurn: (...args) => human.isNew(...args),
    canReadImages: () => withImages,
    readImage: async (ref) => {
      state.reads++
      assert(withImages && state.reads === 1 && state.png.length === imageRef.bytes)
      assert.deepEqual(ref, imageRef)
      return { ref, data: state.png }
    },
    recycleLink: (link) => runtime.recycle(link),
    readSettings: () => ({
      resumeSessions: true,
      idleRecycleMs: 0,
      autoSwitchAccountOnQuota: false,
      promptTimeoutMs: 20000,
    }),
  })
  for (const [i, input] of [question, followup].entries()) {
    phase = i ? 'дельта' : 'восстановление'
    const time = Date.now()
    const data = user(input)
    human.observe(sessionId, { type: 'turn/start', time })
    human.observe(sessionId, { type: 'user/message', time, data, surfaceOp: 'append' })
    messages.push(data)
    let text = ''
    let finishes = 0
    for await (const chunk of adapter.stream({ ...route, sessionId, messages: [...messages], signal, tools: [] })) {
      if (chunk.type === 'text-delta') text += chunk.text
      if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') state.tools++
      if (chunk.type === 'finish') {
        assert.equal(chunk.reason.kind, 'stop')
        finishes++
      }
    }
    await store.flush()
    assert(
      finishes === 1 && text === `LOCAL_RESPONSE_${i + 1}` && state.generations === i + 1 && state.prompts === i + 1,
    )
    assert(state.saved.sessionId === state.opened && !state.saved.inFlight)
    assert(!(await readdir(state.directory)).some((name) => name.startsWith('dsh-restore-')))
    human.release(sessionId)
    messages.push(answer(text))
  }
}

try {
  assert(
    process.platform === 'win32' && process.versions.node.startsWith('24.') && process.env.AGY_HISTORY_LOOPBACK === '1',
  )
  assert(process.argv.length === 3 && /^[a-z]:[\\/]/i.test(process.argv[2]) && /^[a-z]:[\\/]/i.test(tmpdir()))
  const exe = resolve(process.argv[2])
  phase = 'проверка agy 1.5.32'
  assert(basename(exe).toLowerCase() === 'agy.exe' && (await lstat(exe)).isFile())
  const hash = createHash('sha256')
  for await (const data of createReadStream(exe)) hash.update(data)
  assert.equal(hash.digest('hex'), binaryHash)
  phase = 'подготовка изолированного стенда и загрузка dist'
  const base = resolve(tmpdir())
  const root = await mkdtemp(join(base, 'dsh-acp-history-'))
  const stop = new AbortController()
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(45000)])
  process.once('SIGINT', () => stop.abort())
  try {
    await verify(exe, root, signal, stop)
    phase = 'проверка протокола и карты'
    signal.throwIfAborted()
    assert.deepEqual(state.steps, ['session/resume', 'session/load', 'session/new', 'session/prompt', 'session/prompt'])
    assert.deepEqual(state.writes, [
      [11, false, true],
      [13, true, false],
      [13, false, false],
      [15, true, false],
      [15, false, false],
    ])
    assert(state.tools === 0 && state.titles === 1 && state.generations === 2)
    assert.equal(state.reads, Number(withImages))
  } finally {
    assert(dirname(resolve(root)) === base && /^dsh-acp-history-[a-zA-Z0-9]{6}$/.test(basename(root)))
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
  }
  console.log(
    JSON.stringify({
      ok: true,
      version: '1.5.32',
      userBytes: 600000,
      parts: 7,
      prompts: state.prompts,
      generations: state.generations,
      titles: state.titles,
      tools: state.tools,
      ...(withImages ? { imageBytes: imageRef.bytes, reads: state.reads, jpegVerified: !!state.jpegDigest } : {}),
    }),
  )
} catch {
  console.error(`Проверка ACP не пройдена: ${phase}.`)
  process.exitCode = 1
}
