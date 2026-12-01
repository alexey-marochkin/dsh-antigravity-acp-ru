/** Перевод встроенных сообщений хоста для интерфейса. Коды ошибок и диагностические детали сохраняются. */
import React from 'react'

export type HostMessageLocalizer = (message: string | undefined | null) => string

/** Минимальная форма locale-сервиса DSH, достаточная для определения языка. */
export interface HostLocaleLike {
  getLocale?(): { active?: string; revision?: number } | undefined
  getSnapshot?(): { active?: string; revision?: number } | undefined
  subscribe?(listener: () => void): () => void
}

/** Частая сетевая ошибка Node/undici «fetch failed» — переводится, но сохраняем оригинал в скобках. */
const FETCH_FAILED_RE = /\bfetch failed\b/gi

function localizeKnownDetail(text: string): string {
  return text.replace(FETCH_FAILED_RE, 'сбой сетевого запроса (fetch failed)')
}

/** Точные встроенные фразы Host → русский перевод. */
const EXACT: Record<string, string> = {
  // src/auth/code-assist.ts — ошибки чтения квоты
  '响应不是合法 JSON': 'Ответ не является корректным JSON',
  'loadCodeAssist 未返回 cloudaicompanionProject': 'loadCodeAssist не вернул cloudaicompanionProject',
  'access token 已过期且登录态缺少 refresh_token，请重新登录':
    'Срок действия access token истёк, а в сессии нет refresh_token — войдите заново',
  '无法读取系统钥匙串中的官方 CLI 登录态（钥匙串已锁定或未授权），请解锁钥匙串或改用「添加账号」登录':
    'Не удалось прочитать сессию официального CLI из системной связки ключей (связка заблокирована или нет разрешения); разблокируйте её или войдите через «Добавить аккаунт»',
  '读不到官方 CLI 登录态（antigravity-oauth-token 与系统钥匙串均未找到），请先用 agy 登录或改用「添加账号」':
    'Не найдена сессия официального CLI (ни antigravity-oauth-token, ни системная связка ключей); сначала войдите через agy или используйте «Добавить аккаунт»',
  '读不到官方 CLI 登录态（antigravity-oauth-token）':
    'Не найден файл сессии официального CLI (antigravity-oauth-token)',
  '官方 CLI 登录态里没有可用 token，请先在 Antigravity 登录':
    'В сессии официального CLI нет рабочего токена — сначала войдите в Antigravity',

  // src/runtime/agy-cli.ts — ошибки CLI-каналов (квота / credits / модели)
  'agy models 输出里没有模型': 'В выводе agy models нет моделей',
  'agy /usage 未返回成功的本地额度报告': 'agy /usage не вернул успешный локальный отчёт о квоте',
  'agy /usage 输出不是合法 JSON': 'Вывод agy /usage не является корректным JSON',
  'agy /credits 未返回成功的本地余额报告': 'agy /credits не вернул успешный локальный отчёт о балансе',
  'agy /credits 缺少有效的 remaining_credits 非负整数':
    'agy /credits не вернул корректное неотрицательное целое remaining_credits',
  '官方 CLI 未提供此账户的 AI Credits 信息': 'Официальный CLI не предоставил сведения об AI Credits для этого аккаунта',
  '当前官方 CLI 不支持无头 /credits 查询': 'Текущий официальный CLI не поддерживает headless-запрос /credits',
  'agy /credits 输出不是合法 JSON': 'Вывод agy /credits не является корректным JSON',

  // src/remote/service.ts — RPC-слой квоты
  '账号不存在或已删除': 'Аккаунт не существует или был удалён',
  '已开启 cliQuotaEnabled 但找不到 agy CLI：请配置 agyCliPath 或关闭该开关（不回落 HTTP）':
    'Включён cliQuotaEnabled, но agy CLI не найден: укажите agyCliPath или отключите переключатель (без запасного HTTP-пути)',

  // src/accounts/manager.ts — состояния входа / импорта / аккаунтов
  '请输入有效的 refresh_token': 'Введите корректный refresh_token',
  'JSON 格式不合法，无法解析 refresh_token': 'Некорректный JSON — не удалось извлечь refresh_token',
  'JSON 中未找到 refresh_token 字段': 'В JSON не найдено поле refresh_token',
  'refresh_token 格式不合法（请粘贴纯 token 或完整 JSON）':
    'Некорректный формат refresh_token (вставьте чистый токен или полный JSON)',
  '账号服务已卸载': 'Служба аккаунтов уже выгружена',
  '已有一条登录流程在进行中；请先完成或取消当前登录':
    'Уже выполняется вход; сначала завершите или отмените текущий вход',
  '系统账号使用本机官方 CLI 登录态，请在终端执行 agy 登录':
    'Системный аккаунт использует сессию официального CLI — выполните вход agy в терминале',
  '系统账号使用本机官方 CLI 登录态，不支持通过 RT 覆盖':
    'Системный аккаунт использует сессию официального CLI — перезапись через RT не поддерживается',
  '生成的账号标识不合法': 'Сгенерированный идентификатор аккаунта некорректен',
  '正在准备授权流程…': 'Подготовка авторизации…',
  '登录已取消': 'Вход отменён',
  '已打开浏览器，请在页面中完成 Google 授权…': 'Браузер открыт — завершите авторизацию Google на странице…',
  '请点击授权链接在浏览器中完成登录；无头主机可直接粘贴回调地址':
    'Откройте ссылку авторизации в браузере; на headless-хосте можно вставить адрес обратного вызова',
  '等待浏览器授权…': 'Ожидание авторизации в браузере…',
  '已收到回调地址，正在完成登录…': 'Адрес обратного вызова получен — завершаем вход…',
  '正在验证 refresh_token 并换取登录态…': 'Проверка refresh_token и получение сессии…',
  '插件已停止，导入已取消': 'Плагин остановлен — импорт отменён',
  '目标账号已删除，导入已取消': 'Целевой аккаунт удалён — импорт отменён',
  'RT 导入成功，已切换到该账号': 'RT импортирован — аккаунт переключён',
  'RT 导入成功；点「使用此账号」切换': 'RT импортирован — нажмите «Использовать этот аккаунт» для переключения',
  '当前没有进行中的登录': 'Нет выполняющегося входа',
  '已取消登录': 'Вход отменён',
  '已切换当前账号（将在下次连接时生效）': 'Текущий аккаунт переключён (применится при следующем подключении)',
  '系统账号不可删除': 'Системный аккаунт нельзя удалить',
  '目标账号已删除，登录已取消': 'Целевой аккаунт удалён — вход отменён',
  '已收到授权，正在换取登录态…': 'Авторизация получена — обмениваем код на сессию…',
  'Google 未返回 refresh_token；请重新授权并确认 consent':
    'Google не вернул refresh_token; авторизуйтесь заново и подтвердите согласие',
  '登录成功，已切换到该账号': 'Вход выполнен — аккаунт переключён',
  '登录成功；点「使用此账号」切换': 'Вход выполнен — нажмите «Использовать этот аккаунт» для переключения',

  // src/auth/oauth-client.ts — ошибки OAuth и ручного колбэка
  'OAuth token 端点未返回 access_token': 'Токен-эндпоинт OAuth не вернул access_token',
  '等待浏览器授权超时': 'Таймаут ожидания авторизации в браузере',
  '回调地址为空': 'Адрес обратного вызова пуст',
  '这不是一个完整地址；请粘贴浏览器地址栏里的整条 URL':
    'Это не полный адрес — вставьте весь URL из адресной строки браузера',
  '地址里没有 code 参数；请确认复制的是授权完成后的那条地址':
    'В адресе нет параметра code — убедитесь, что скопировали адрес после завершения авторизации',
  '地址里没有 state 参数；请确认复制的是完整地址':
    'В адресе нет параметра state — убедитесь, что скопировали полный адрес',
  'state 不匹配：这条地址可能来自上一次登录或已过期，请重新发起登录':
    'state не совпадает: адрес, возможно, от предыдущего входа или устарел — начните вход заново',

  // src/auth/token-store.ts — заметки о связке ключей и подготовке ACP-сессии
  '读取系统钥匙串超时（可能正在等待解锁或权限确认）':
    'Таймаут чтения системной связки ключей (возможно, ожидание разблокировки или подтверждения прав)',
  '系统钥匙串中的登录态格式无法解析': 'Не удалось разобрать формат сессии в системной связке ключей',
  '无法读取系统钥匙串中的官方 CLI 登录态（钥匙串已锁定或拒绝访问），请解锁钥匙串或在设置页「添加账号」登录':
    'Не удалось прочитать сессию официального CLI из системной связки ключей (связка заблокирована или доступ запрещён); разблокируйте её или войдите через «Добавить аккаунт» в настройках',
  '未找到可用的 Antigravity 登录态（acp_token.json 与 CLI 登录态均缺失）':
    'Не найдена доступная сессия Antigravity (нет ни acp_token.json, ни сессии CLI)',

  // src/runtime/agy-cli-install.ts — установка официального CLI
  'Windows 请用官方安装包；这里的一键安装只覆盖 macOS 与 Linux':
    'На Windows используйте официальный установщик; встроенная установка покрывает только macOS и Linux',
  'manifest 缺少可用的 url 或 sha512，已放弃安装': 'В manifest нет рабочего url или sha512 — установка отменена',
  '安装包 SHA-512 与官方清单不符，已中止（文件可能损坏或被篡改）':
    'SHA-512 пакета не совпадает с официальным manifest — установка прервана (файл может быть повреждён или изменён)',

  // src/accounts/types.ts — системный аккаунт
  '主账号（系统登录）': 'Основной аккаунт (системный вход)',

  // Общие встроенные строки
  '未知错误': 'Неизвестная ошибка',
  '额度': 'Квота',
  '请求 Host 超时，请稍后重试': 'Таймаут запроса к Host — повторите позже',
}

interface TemplateRule {
  re: RegExp
  render(m: RegExpMatchArray): string
}

/** Шаблоны с динамическими деталями (пути, коды выхода, stderr, имена методов). */
const PATTERNS: TemplateRule[] = [
  // Сначала распознаём операцию обновления токена, затем общий формат сбоя запроса.
  { re: /^请求 换发 access token 失败：?\s*(.*)$/, render: (m) => `Не удалось обновить токен доступа: ${m[1]}` },
  { re: /^请求 (.+?) 失败：(.*)$/, render: (m) => `Ошибка запроса ${m[1]}: ${m[2]}` },
  { re: /^(.+?) 请求超过 (\d+) 秒未完成；请检查网络或代理设置$/, render: (m) => `Запрос ${m[1]} не завершился за ${m[2]} с; проверьте сеть или настройки прокси` },
  { re: /^(.+?) 请求超过 (\d+) 毫秒未完成；请检查网络或代理设置$/, render: (m) => `Запрос ${m[1]} не завершился за ${m[2]} мс; проверьте сеть или настройки прокси` },
  { re: /^(.+?) 请求在完成前被中止$/, render: (m) => `Запрос ${m[1]} был прерван до завершения` },
  { re: /^(.+?) 失败（HTTP (\d+)）$/, render: (m) => `${m[1]} не удался (HTTP ${m[2]})` },

  // src/runtime/agy-cli.ts
  { re: /^agy models 退出码 (\d+)：(.*)$/, render: (m) => `agy models завершился с кодом ${m[1]}: ${m[2]}` },
  { re: /^agy \/usage 退出码 (\d+)：(.*)$/, render: (m) => `agy /usage завершился с кодом ${m[1]}: ${m[2]}` },
  { re: /^agy \/usage 退出码 (\d+)$/, render: (m) => `agy /usage завершился с кодом ${m[1]}` },
  { re: /^agy \/credits 退出码 (\d+)：(.*)$/, render: (m) => `agy /credits завершился с кодом ${m[1]}: ${m[2]}` },
  { re: /^agy \/credits 退出码 (\d+)$/, render: (m) => `agy /credits завершился с кодом ${m[1]}` },
  {
    re: /^官方 agy CLI 无法完成登录态刷新（等待登录超时）：登录已失效，或当前网络\/代理无法访问 Google；请先检查出网代理，再重新登录 Antigravity 账号$/,
    render: () => 'Официальный agy CLI не смог обновить сессию (таймаут ожидания входа): сессия недействительна, либо сеть/прокси не может связаться с Google; проверьте исходящий прокси и войдите в Antigravity заново',
  },
  {
    re: /^官方 agy CLI 无法完成登录态刷新（退出码 (\d+)）：登录已失效，或当前网络\/代理无法访问 Google；请先检查出网代理，再重新登录 Antigravity 账号$/,
    render: (m) => `Официальный agy CLI не смог обновить сессию (код выхода ${m[1]}): сессия недействительна, либо сеть/прокси не может связаться с Google; проверьте исходящий прокси и войдите в Antigravity заново`,
  },

  // src/accounts/manager.ts
  { re: /^无法启动本机授权回调监听：(.*)$/, render: (m) => `Не удалось запустить локальный слушатель обратного вызова OAuth: ${m[1]}` },
  { re: /^RT 导入成功，但 ACP 登录态写入失败：(.*)$/, render: (m) => `RT импортирован, но не удалось записать сессию ACP: ${m[1]}` },
  { re: /^登录成功，但 ACP 登录态写入失败：(.*)$/, render: (m) => `Вход выполнен, но не удалось записать сессию ACP: ${m[1]}` },
  { re: /^已删除账号「(.*)」$/, render: (m) => `Аккаунт «${m[1]}» удалён` },
  { re: /^换发 access token 失败：(.*)$/, render: (m) => `Не удалось обновить access token: ${m[1]}` },

  // src/auth/oauth-client.ts
  { re: /^OAuth token 端点失败（HTTP (\d+)，(.*)）$/, render: (m) => `Ошибка токен-эндпоинта OAuth (HTTP ${m[1]}, ${m[2]})` },
  { re: /^OAuth token 端点失败（HTTP (\d+)）$/, render: (m) => `Ошибка токен-эндпоинта OAuth (HTTP ${m[1]})` },
  { re: /^OAuth 请求超过 (\d+) 秒未完成；请检查网络或代理设置$/, render: (m) => `Запрос OAuth не завершился за ${m[1]} с; проверьте сеть или настройки прокси` },
  { re: /^OAuth token 端点响应不是合法 JSON（HTTP (\d+)）$/, render: (m) => `Ответ токен-эндпоинта OAuth не является корректным JSON (HTTP ${m[1]})` },
  { re: /^google oauth error: (.*)$/, render: (m) => `ошибка Google OAuth: ${m[1]}` },
  { re: /^端口 (\d+) 已被占用（EADDRINUSE），请关闭占用该端口的程序或稍后重试$/, render: (m) => `Порт ${m[1]} занят (EADDRINUSE) — закройте использующую его программу или повторите позже` },
  { re: /^Google 返回授权错误：(.*)$/, render: (m) => `Google вернул ошибку авторизации: ${m[1]}` },

  // src/runtime/agy-cli-install.ts + src/index.ts (installCli)
  { re: /^官方 CLI 只提供 64 位包，当前架构是 (.+)$/, render: (m) => `Официальный CLI предоставляет только 64-битные сборки; текущая архитектура — ${m[1]}` },
  { re: /^不支持的平台：(.*)$/, render: (m) => `Неподдерживаемая платформа: ${m[1]}` },
  { re: /^下载地址不是合法 URL：(.*)$/, render: (m) => `Некорректный URL загрузки: ${m[1]}` },
  { re: /^下载地址必须是 https：(.*)$/, render: (m) => `Адрес загрузки должен использовать https: ${m[1]}` },
  { re: /^下载地址主机不在白名单内：(.*)$/, render: (m) => `Хост адреса загрузки не в белом списке: ${m[1]}` },
  { re: /^tar 条目长度非法：(.*)$/, render: (m) => `Некорректная длина записи tar: ${m[1]}` },
  { re: /^归档里没有找到可执行文件（期望 (.+)）$/, render: (m) => `В архиве не найден исполняемый файл (ожидалось: ${m[1]})` },
  { re: /^无法连接官方安装服务（([^）]+)）：(.*)$/, render: (m) => `Не удалось подключиться к официальному сервису установки (${m[1]}): ${m[2]}` },
  { re: /^官方安装服务返回 HTTP (\d+)（([^）]+)）$/, render: (m) => `Официальный сервис установки вернул HTTP ${m[1]} (${m[2]})` },
  { re: /^下载失败：HTTP (\d+)$/, render: (m) => `Ошибка загрузки: HTTP ${m[1]}` },
  { re: /^下载失败：(.*)$/, render: (m) => `Ошибка загрузки: ${m[1]}` },
  { re: /^安装包过大（(\d+) 字节）$/, render: (m) => `Установочный пакет слишком велик (${m[1]} байт)` },
  { re: /^安装包过大（>(\d+) 字节）$/, render: (m) => `Установочный пакет слишком велик (>${m[1]} байт)` },
  { re: /^下载流读取失败：(.*)$/, render: (m) => `Ошибка чтения потока загрузки: ${m[1]}` },
  { re: /^写入 (.+?) 失败：(.*)$/, render: (m) => `Не удалось записать ${m[1]}: ${m[2]}` },
  { re: /^官方 CLI 已存在：(.*)$/, render: (m) => `Официальный CLI уже установлен: ${m[1]}` },
  { re: /^已安装官方 CLI (.+?)（(.+)）$/, render: (m) => `Официальный CLI ${m[1]} установлен (${m[2]})` },
]

function isRussianLang(lang: string | undefined): boolean {
  return (lang ?? '').toLowerCase().startsWith('ru')
}

/** Переводит известное сообщение Host при русской локали; иначе возвращает оригинал. */
export function localizeHostMessage(message: string | undefined | null, lang: string | undefined): string {
  if (message === undefined || message === null) return ''
  const text = String(message)
  if (!isRussianLang(lang)) return text

  let result = Object.hasOwn(EXACT, text) ? EXACT[text] : undefined
  if (result === undefined) {
    for (const rule of PATTERNS) {
      const match = rule.re.exec(text)
      if (match) {
        result = rule.render(match)
        break
      }
    }
  }
  return localizeKnownDetail(result ?? text)
}

/** Фабрика локализатора по фиксированному языку (для тестов и статического дефолта). */
export function createHostMessageLocalizer(lang?: string): HostMessageLocalizer {
  return (message) => localizeHostMessage(message, lang)
}

/** Дефолтный локализатор-заглушка (без русской локали возвращает оригинал). */
export const DEFAULT_HOST_LOCALIZE: HostMessageLocalizer = createHostMessageLocalizer(undefined)

function resolveLangFromLocale(locale: HostLocaleLike | undefined): string | undefined {
  return locale?.getSnapshot?.()?.active ?? locale?.getLocale?.()?.active
}

/** React-хук: реактивно пересоздаёт локализатор при смене активной локали. */
export function useHostMessageLocalizer(locale?: HostLocaleLike): HostMessageLocalizer {
  const subscribe = React.useCallback(
    (onStoreChange: () => void) =>
      typeof locale?.subscribe === 'function' ? locale.subscribe(onStoreChange) : () => undefined,
    [locale],
  )
  const getSnapshot = React.useCallback(() => {
    const snap = locale?.getSnapshot?.() ?? locale?.getLocale?.()
    return `${snap?.active ?? ''}:${snap?.revision ?? 0}`
  }, [locale])

  React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const lang = resolveLangFromLocale(locale)
  return React.useMemo(() => createHostMessageLocalizer(lang), [lang])
}
