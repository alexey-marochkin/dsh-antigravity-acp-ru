/**
 * 诊断文本脱敏（纯函数，无 IO）。
 *
 * 为什么需要：官方 `agy` CLI / ACP 进程可能把完整的 Google OAuth 授权 URL、
 * 凭据头或令牌片段打印到 stderr / 错误文本中（含 `state`、`code_challenge`、
 * `code_verifier`、`code`、Bearer/Basic/OTel 令牌等）。宿主收集 stderr 后会拼接进
 * 错误消息并进入日志与 UI，因此需要在截断与输出前先做结构化脱敏。
 *
 * 策略：只做**结构化、可证明**的替换，不做关键词猜测：
 * 1. URL userinfo（`scheme://user:pass@host`，兼容密码含 `@`）→ `scheme://***@`；
 * 2. JSON/Python 字典形式的敏感字段 → `"***"`；
 * 3. URL query 中命中敏感键名的参数值（含 `&amp;` 与 `\u0026` 转义）→ `***`；
 * 4. `Bearer <token>` / `Basic <token>` 形态的凭据头 → `Bearer ***` / `Basic ***`；
 * 5. 不在 URL 里的敏感裸键值对（不含 `code`，避免误伤 `exit code: 1` / `code=EPERM`）→ `***`；
 * 6. 裸高熵凭据字面量（Google `ya29.*`、`1//*`、`AIza*` 与三段式 JWT）→ `***`。
 *
 * 刻意不做：不删除整行（保留诊断上下文）；不猜测泛化键名（如 `key`）或裸 `code`，
 * 避免误伤正常错误日志。
 */

/** URL query 中一律打码的键（小写比较；按长度降序拼接以保证长键优先匹配）。 */
const SENSITIVE_QUERY_KEYS = [
  'x-agy-otel-token',
  'code_challenge',
  'code_verifier',
  'client_secret',
  'refresh_token',
  'access_token',
  'clientSecret',
  'refreshToken',
  'accessToken',
  'csrf_token',
  'id_token',
  'password',
  'idToken',
  'api_key',
  'apikey',
  'secret',
  'state',
  'token',
  'code',
] as const

/**
 * 键值对与 JSON/Header 字段中一律打码的键：
 * - 刻意排除 `code`（避免把 `exit code: 1`、`code=EPERM`、`{"code":"ENOENT"}` 误打码）；
 * - 新增 camelCase 令牌键与敏感 HTTP header（`authorization` / `cookie` / `set-cookie` / `x-agy-otel-token` / `csrf_token`）。
 */
const SENSITIVE_PAIR_KEYS = [
  'proxy-authorization',
  'x-agy-otel-token',
  'code_challenge',
  'code_verifier',
  'authorization',
  'client_secret',
  'refresh_token',
  'access_token',
  'clientSecret',
  'refreshToken',
  'accessToken',
  'set-cookie',
  'csrf_token',
  'id_token',
  'password',
  'idToken',
  'api_key',
  'apikey',
  'cookie',
  'secret',
  'state',
  'token',
] as const

function escapeKeyPattern(keys: readonly string[]): string {
  return [...keys]
    .sort((a, b) => b.length - a.length)
    .map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')
}

const QUERY_KEYS_PATTERN = escapeKeyPattern(SENSITIVE_QUERY_KEYS)
const PAIR_KEYS_PATTERN = escapeKeyPattern(SENSITIVE_PAIR_KEYS)

/** URL 里的 userinfo：`scheme://user:p@ss@host` → `scheme://***@host`（贪婪匹配至 authority 内最后一个 `@`）。 */
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/\s?#"'<>]+@/gi

/** 单个 query 参数：`name=value`，兼容 `?`/`&`/`;`/`&amp;`/`\u0026` 分隔符。 */
const SENSITIVE_QUERY_PARAM = new RegExp(
  `((?:&amp;|[?&;]|\\\\u0026)(?:${QUERY_KEYS_PATTERN})=)((?:(?!\\\\u0026)[^&#\\s"'])*)`,
  'gi',
)

/**
 * 不在 URL 里的裸键值对，例如 `code_challenge: XXX`、`state=YYY`、`x-agy-otel-token: ZZZ`。
 * 跳过值以 `Bearer ` / `Basic ` 开头的认证头（已由 BEARER_TOKEN / BASIC_TOKEN 保留 scheme 并打码密文）。
 */
const BARE_SENSITIVE_PAIR = new RegExp(
  `(?<![A-Za-z0-9_-])(${PAIR_KEYS_PATTERN})(\\s*[:=]\\s*)(?!(?:Bearer|Basic)\\s)("[^"]*"|'[^']*'|(?!(?:\\\\u0026))(?:(?!\\\\u0026)[^\\s,;&)"'])+)`,
  'gi',
)

/** JSON/Python 字典形式的敏感字段；保留键与引号，兼容转义字符。 */
const QUOTED_SENSITIVE_PAIR = new RegExp(
  `(["'](?:${PAIR_KEYS_PATTERN})["']\\s*:\\s*)("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s,}\\]]+)`,
  'gi',
)

/** `Authorization: Bearer <token>` / `Bearer <token>` 形态的凭据值。 */
const BEARER_TOKEN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi

/** `Proxy-Authorization: Basic <base64>` / `Authorization: Basic <base64>` 形态的凭据值。 */
const BASIC_TOKEN = /\b(Basic\s+)[A-Za-z0-9+/=]{8,}/gi

/** 裸 Google OAuth access token（`ya29.*`）。 */
const GOOGLE_ACCESS_TOKEN = /\bya29\.[A-Za-z0-9._-]+/g

/** 裸 Google OAuth refresh token（`1//*`）。 */
const GOOGLE_REFRESH_TOKEN = /(?<![A-Za-z0-9_-])1\/\/[A-Za-z0-9._-]+/g

/** 裸 Google API key（`AIza*`）。 */
const GOOGLE_API_KEY = /\bAIza[0-9A-Za-z_-]{20,}/g

/** 裸三段式 JWT（`eyJ*.eyJ*.*`）。 */
const JWT_TOKEN = /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g

/** 打码占位符；刻意不可反推原值。 */
const MASK = '***'

/** 对任意文本做脱敏。空值与空串原样返回，便于直接包在模板字符串里。 */
export function redactSensitiveText(text: string | undefined | null): string {
  if (!text) return ''
  return text
    .replace(URL_USERINFO, `$1${MASK}@`)
    .replace(QUOTED_SENSITIVE_PAIR, `$1"${MASK}"`)
    .replace(SENSITIVE_QUERY_PARAM, `$1${MASK}`)
    .replace(BEARER_TOKEN, `$1${MASK}`)
    .replace(BASIC_TOKEN, `$1${MASK}`)
    .replace(BARE_SENSITIVE_PAIR, `$1$2${MASK}`)
    .replace(GOOGLE_ACCESS_TOKEN, MASK)
    .replace(GOOGLE_REFRESH_TOKEN, MASK)
    .replace(GOOGLE_API_KEY, MASK)
    .replace(JWT_TOKEN, MASK)
}
