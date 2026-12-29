/**
 * 统一出网代理：环境变量解析 + undici ProxyAgent fetch。
 *
 * 合并原 proxy-env.ts 与 proxied-fetch.ts，保证 OAuth、Cloud Code Assist HTTP、
 * CLI 安装、ACP server 与 agy CLI 子进程共用同一套代理解析口径。
 */
import { isIP } from 'node:net'
import type { RequestInit as UndiciRequestInit } from 'undici'
import { ProxyAgent, fetch as undiciFetch } from 'undici'

export interface ProxySettings {
  url?: string | undefined
  bypass?: string | undefined
}

export interface ResolvedProxy {
  url: string
  bypass: string
}

export class ProxyConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProxyConfigError'
  }
}

const ALWAYS_BYPASS = ['localhost', '127.0.0.1', '::1'] as const
const KNOWN_PROTOCOLS = ['http:', 'https:', 'socks5:', 'socks5h:'] as const

export function normalizeProxyUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim() ?? ''
  if (trimmed === '') return undefined
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new ProxyConfigError('代理地址无法解析（示例：http://127.0.0.1:7890）；请检查主机名和端口')
  }
  const protocol = parsed.protocol.toLowerCase()
  if (!KNOWN_PROTOCOLS.includes(protocol as (typeof KNOWN_PROTOCOLS)[number])) {
    throw new ProxyConfigError(
      `不支持的代理协议 ${parsed.protocol}（支持 ${KNOWN_PROTOCOLS.map((item) => item.replace(':', '')).join('、')}）`,
    )
  }
  if (!parsed.hostname) {
    throw new ProxyConfigError('代理地址缺少主机名（示例：http://127.0.0.1:7890）')
  }
  const credentials = parsed.username ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@` : ''
  return `${protocol}//${credentials}${parsed.host}`
}

export function resolveProxyBypass(raw?: string): string {
  const entries: string[] = []
  for (const part of (raw ?? '').split(',')) {
    const entry = part.trim()
    if (entry !== '' && !entries.includes(entry)) entries.push(entry)
  }
  for (const entry of ALWAYS_BYPASS) {
    if (!entries.includes(entry)) entries.push(entry)
  }
  return entries.join(',')
}

export function resolveProxy(settings: ProxySettings | undefined): ResolvedProxy | undefined {
  const url = normalizeProxyUrl(settings?.url)
  if (!url) return undefined
  return { url, bypass: resolveProxyBypass(settings?.bypass) }
}

/** 显式代理优先，留空继承宿主环境中的 HTTPS / ALL / HTTP 代理。 */
export function resolveHttpsProxy(
  settings: ProxySettings | undefined,
  parent: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedProxy | undefined {
  const ambient = ambientProxyEnv(parent)
  return resolveProxy({
    url: normalizeProxyUrl(settings?.url) ?? ambient?.HTTPS_PROXY ?? ambient?.HTTP_PROXY,
    bypass: settings?.bypass ?? ambient?.NO_PROXY,
  })
}

export function buildProxyEnv(settings: ProxySettings | undefined): NodeJS.ProcessEnv | undefined {
  const resolved = resolveProxy(settings)
  if (!resolved) return undefined
  return {
    HTTP_PROXY: resolved.url,
    HTTPS_PROXY: resolved.url,
    ALL_PROXY: resolved.url,
    NO_PROXY: resolved.bypass,
    http_proxy: resolved.url,
    https_proxy: resolved.url,
    all_proxy: resolved.url,
    no_proxy: resolved.bypass,
  }
}

export function ambientProxyEnv(
  parent: Readonly<Record<string, string | undefined>> = process.env,
): NodeJS.ProcessEnv | undefined {
  const pick = (names: readonly string[]): string | undefined => {
    for (const name of names) {
      const value = parent[name]
      if (value && value.trim().length > 0) return value.trim()
    }
    return undefined
  }
  const generic = pick(['all_proxy', 'ALL_PROXY'])
  const httpProxy = pick(['http_proxy', 'HTTP_PROXY']) ?? generic
  const httpsProxy = pick(['https_proxy', 'HTTPS_PROXY']) ?? generic
  if (!httpProxy && !httpsProxy) return undefined
  const bypass = resolveProxyBypass(pick(['no_proxy', 'NO_PROXY']))
  const env: NodeJS.ProcessEnv = { NO_PROXY: bypass, no_proxy: bypass }
  if (httpProxy) {
    env.HTTP_PROXY = httpProxy
    env.http_proxy = httpProxy
  }
  if (httpsProxy) {
    env.HTTPS_PROXY = httpsProxy
    env.https_proxy = httpsProxy
  }
  if (generic) {
    env.ALL_PROXY = generic
    env.all_proxy = generic
  }
  return env
}

/* ── undici ProxyAgent fetch ───────────────────────────────────────── */

export type ManagedFetch = typeof fetch & { close(): Promise<void> }
export const PROXY_CLOSE_TIMEOUT_MS = 2_000

export interface ProxiedFetchDeps {
  fallback?: typeof fetch
}

function isSupportedProxy(url: string): boolean {
  return /^(https?|socks5h?):\/\//i.test(url)
}

function parseIpv4Int(address: string): number | undefined {
  const parts = address.split('.')
  if (parts.length !== 4) return undefined
  let acc = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    if (part.length > 1 && part.startsWith('0')) return undefined
    const octet = Number(part)
    if (octet < 0 || octet > 255) return undefined
    acc = ((acc << 8) | octet) >>> 0
  }
  return acc
}

function matchesIpv4Cidr(hostIpv4: number | undefined, entry: string): boolean {
  if (hostIpv4 === undefined) return false
  const slash = entry.indexOf('/')
  if (slash === -1) return false
  const networkStr = entry.slice(0, slash)
  const prefixStr = entry.slice(slash + 1)
  if (!/^\d{1,2}$/.test(prefixStr)) return false
  const prefix = Number(prefixStr)
  if (prefix < 0 || prefix > 32) return false
  const network = parseIpv4Int(networkStr)
  if (network === undefined) return false
  if (prefix === 0) return true
  const mask = (0xffffffff << (32 - prefix)) >>> 0
  return (hostIpv4 & mask) >>> 0 === (network & mask) >>> 0
}

export function matchesBypass(hostname: string, bypass: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const hostIpv4 = parseIpv4Int(host)
  for (const raw of bypass.split(',')) {
    let entry = raw.trim().toLowerCase()
    if (!entry) continue
    if (entry === '*') return true
    if (entry.includes('/')) {
      if (matchesIpv4Cidr(hostIpv4, entry)) return true
      continue
    }
    if (entry.startsWith('[')) entry = /^\[([^\]]+)\](?::\d+)?$/.exec(entry)?.[1] ?? entry
    else if (entry.split(':').length === 2) entry = entry.replace(/:\d+$/, '')
    if (entry === host) return true
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1)
      if (host.endsWith(suffix) && host.length > suffix.length) return true
      continue
    }
    if (entry.startsWith('.')) {
      if (host.endsWith(entry) && host.length > entry.length) return true
      continue
    }
    // 裸域名后缀匹配（如 `example.com` 命中 `sub.example.com`），跳过 IPv4 / IPv6 字面量避免误匹配。
    if (!entry.includes(':') && isIP(entry) === 0 && host.endsWith(`.${entry}`)) {
      return true
    }
  }
  return false
}

export function createLiveProxiedFetch(
  readProxy: () => ResolvedProxy | undefined,
  deps: ProxiedFetchDeps = {},
): ManagedFetch {
  interface LiveRoute {
    readonly key: string
    readonly fetch: ManagedFetch
    inflight: number
    retired: boolean
  }
  let active: LiveRoute | undefined
  const retiring = new Set<LiveRoute>()
  let closed = false

  const closeIfDrained = (route: LiveRoute): void => {
    if (!route.retired || route.inflight > 0) return
    retiring.delete(route)
    void route.fetch.close().catch(() => undefined)
  }

  const request: typeof fetch = (input, init) => {
    if (closed) return Promise.reject(new ProxyConfigError('代理传输已关闭；请求未发送'))
    let proxy: ResolvedProxy | undefined
    try {
      proxy = readProxy()
    } catch (error) {
      return Promise.reject(error)
    }
    const key = JSON.stringify(proxy ?? null)
    if (active && active.key !== key) {
      const previous = active
      active = undefined
      previous.retired = true
      retiring.add(previous)
      closeIfDrained(previous)
    }
    if (!active) {
      let managed: ManagedFetch
      try {
        managed = createProxiedFetch(proxy, deps)
      } catch (error) {
        return Promise.reject(error)
      }
      active = { key, fetch: managed, inflight: 0, retired: false }
    }
    const route = active
    route.inflight += 1
    return Promise.resolve()
      .then(() => route.fetch(input, init))
      .finally(() => {
        route.inflight -= 1
        closeIfDrained(route)
      })
  }
  return Object.assign(request, {
    close: async () => {
      closed = true
      const targets: LiveRoute[] = [...retiring]
      if (active) targets.push(active)
      active = undefined
      retiring.clear()
      const results = await Promise.allSettled(targets.map((route) => route.fetch.close()))
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failed) throw failed.reason
    },
  })
}

function buildProxyAgent(proxyUrl: string): ProxyAgent {
  try {
    const uri = new URL(proxyUrl)
    if (uri.protocol === 'socks5h:') uri.protocol = 'socks5:'
    if (uri.protocol === 'socks5:') {
      return new ProxyAgent({
        uri: uri.href,
        username: decodeURIComponent(uri.username),
        password: decodeURIComponent(uri.password),
      } as ProxyAgent.Options)
    }
    const token =
      uri.username || uri.password
        ? `Basic ${Buffer.from(`${decodeURIComponent(uri.username)}:${decodeURIComponent(uri.password)}`).toString('base64')}`
        : undefined
    uri.username = ''
    uri.password = ''
    return new ProxyAgent({ uri: uri.href, ...(token ? { token } : {}) })
  } catch {
    throw new ProxyConfigError('无法初始化代理传输；请求未发送，请检查代理设置')
  }
}

export function createProxiedFetch(proxy: ResolvedProxy | undefined, deps: ProxiedFetchDeps = {}): ManagedFetch {
  const fallback = deps.fallback ?? ((input, init) => globalThis.fetch(input, init))
  if (!proxy) {
    return Object.assign(((input, init) => fallback(input, init)) as typeof fetch, { close: async () => undefined })
  }
  if (!isSupportedProxy(proxy.url)) {
    throw new ProxyConfigError('插件请求支持 HTTP、HTTPS、SOCKS5 代理；不支持 SOCKS4')
  }
  let closed = false
  let agent: ProxyAgent | undefined
  const getAgent = (): ProxyAgent => {
    agent ??= buildProxyAgent(proxy.url)
    return agent
  }
  const doFetch: typeof fetch = async (input, init) => {
    if (closed) throw new ProxyConfigError('代理传输已关闭；请求未发送')
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    let hostname = ''
    try {
      hostname = new URL(url).hostname
    } catch {
      throw new ProxyConfigError('请求地址无效；请求未发送')
    }
    if (matchesBypass(hostname, proxy.bypass)) return fallback(input, init)
    const dispatcher = getAgent()
    if (closed) throw new ProxyConfigError('代理传输已关闭；请求未发送')
    const requestInit: Record<string, unknown> =
      input instanceof Request
        ? {
            method: input.method,
            headers: input.headers,
            signal: input.signal,
            redirect: input.redirect,
            credentials: input.credentials,
            cache: input.cache,
            integrity: input.integrity,
            keepalive: input.keepalive,
            referrer: input.referrer,
            referrerPolicy: input.referrerPolicy,
            ...(input.body !== null && init?.body !== null ? { body: input.body, duplex: 'half' } : {}),
          }
        : {}
    const mergedInit: Record<string, unknown> = {
      ...requestInit,
      ...(init as Record<string, unknown> | undefined),
      dispatcher,
    }
    return (await undiciFetch(url, mergedInit as UndiciRequestInit)) as unknown as Response
  }
  let closing: Promise<void> | undefined
  return Object.assign(doFetch, {
    close: () => {
      closed = true
      closing ??= (async () => {
        const stop = (async () => {
          if (!agent) return
          await agent.destroy()
        })()
        stop.catch(() => undefined)
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            stop,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => reject(new ProxyConfigError('代理连接回收超时')), PROXY_CLOSE_TIMEOUT_MS)
              timer.unref?.()
            }),
          ])
        } finally {
          if (timer) clearTimeout(timer)
        }
      })()
      return closing
    },
  })
}
