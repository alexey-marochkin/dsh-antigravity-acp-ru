import { expect, it, onTestFinished } from 'vitest'
import { OAUTH_CALLBACK_PATH, startCallbackListener } from '../src/auth/oauth-client.js'

const state = 'fixture-state'
const code = 'fixture-code'

// Запускает локальный обработчик на свободном порту и закрывает его после теста.
async function openCallback(timeoutMs = 5_000) {
  const listener = await startCallbackListener({ expectedState: state, port: 0, timeoutMs })
  onTestFinished(() => listener.close())
  const origin = `http://127.0.0.1:${listener.port}`
  return { listener, origin, callback: origin + OAUTH_CALLBACK_PATH }
}

it('сообщает о получении ответа, но не подтверждает сохранение аккаунта', async () => {
  const { listener, callback } = await openCallback()
  const response = await fetch(`${callback}?code=${code}&state=${state}`)
  const page = await response.text()
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/html; charset=utf-8')
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(response.headers.get('referrer-policy')).toBe('no-referrer')
  expect(page).toContain('Ответ Google получен')
  expect(page).toMatch(/результат сохранения/i)
  expect(page).toMatch(/ошибк/i)
  expect(page).toContain('«Аккаунты»')
  expect(page).not.toMatch(/успешн|аккаунт сохран[её]н|fixture-/i)
  await expect(listener.result).resolves.toEqual({ code, state })
})

it('отвечает по-русски на неполные и чужие запросы, затем принимает текущий ответ', async () => {
  const { listener, origin, callback } = await openCallback()
  for (const [url, status] of [
    [`${origin}/unknown`, 404],
    [`${callback}?code=${code}`, 400],
    [`${callback}?state=${state}`, 400],
    [`${callback}?error=fixture-denied`, 400],
    [`${callback}?error=fixture-denied&state=fixture-stale`, 400],
    [`${callback}?code=${code}&state=fixture-stale`, 400],
  ] as const) {
    const response = await fetch(url)
    const text = await response.text()
    expect(response.status).toBe(status)
    expect(text).toMatch(/[а-яё]/i)
    expect(text).not.toContain('fixture-')
  }
  await fetch(`${callback}?code=${code}&state=${state}`)
  await expect(listener.result).resolves.toEqual({ code, state })
})

it.each([
  ['access_denied', 'Приложению не предоставлен доступ.'],
  ['fixture-error', 'Google вернул ошибку авторизации.'],
])('принимает отказ %s с верным state, не показывает значения параметров', async (error, message) => {
  const { listener, callback } = await openCallback()
  const response = await fetch(`${callback}?state=${state}&error=${error}&error_description=fixture-description`)
  const page = await response.text()
  expect(response.status).toBe(400)
  expect(page).toContain(message)
  expect(page).toContain('«Аккаунты»')
  expect(page).not.toContain('fixture-')
  await expect(listener.result).rejects.toThrow(message)
})

it('прекращает ожидание по таймауту без ответа', async () => {
  const { listener } = await openCallback(10)
  await expect(listener.result).rejects.toMatchObject({ reason: 'timeout' })
})
