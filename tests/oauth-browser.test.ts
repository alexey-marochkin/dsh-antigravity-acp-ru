import { win32 } from 'node:path'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { describe, expect, it, vi } from 'vitest'
import { buildAuthorizeUrl } from '../src/auth/oauth-client.js'
import { openOAuthBrowser } from '../src/index.js'

const url = buildAuthorizeUrl({ clientId: 'test-client', challenge: 'test-challenge', state: 'test & 100% + /' })
const windowsOpener = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe')

describe('openOAuthBrowser', () => {
  it.each([
    ['win32', [windowsOpener, 'url.dll,FileProtocolHandler', url]],
    ['darwin', ['open', url]],
    ['linux', ['xdg-open', url]],
  ] as const)('передаёт OAuth URL целиком на %s', async (platform, argv) => {
    const spawn = vi.fn<SubprocessRuntime['spawn']>().mockReturnValue({
      done: Promise.resolve({ exitCode: 0, signal: null }),
    } as SubprocessHandle)
    expect(url).toContain('&state=test+%26+100%25+%2B+%2F&')
    expect(await openOAuthBrowser({ spawn }, url, platform)).toBe(true)
    expect(spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ argv }))
  })

  it.each([
    'http://accounts.google.com/o/oauth2/v2/auth?state=test',
    'https://accounts.google.com.example/o/oauth2/v2/auth?state=test',
    'https://accounts.google.com/other?state=test',
  ])('не запускает обработчик для постороннего адреса %s', async (otherUrl) => {
    const spawn = vi.fn<SubprocessRuntime['spawn']>()
    expect(await openOAuthBrowser({ spawn }, otherUrl, 'win32')).toBe(false)
    expect(spawn).not.toHaveBeenCalled()
  })
})
