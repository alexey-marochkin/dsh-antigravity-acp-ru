/**
 * 官方 CLI 一键安装测试：纯函数校验（平台、白名单、manifest、tar 提取）+ 实机访问官方 manifest 端点。
 */

import { createHash } from 'node:crypto'
import { access, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import {
  AGY_CLI_INSTALL_ERROR,
  AGY_CLI_MANIFEST_BASE,
  AgyCliInstallError,
  assertAgyCliUrl,
  extractExecutableFromTar,
  gunzipArchive,
  installAgyCli,
  MAX_BINARY_UNCOMPRESSED_BYTES,
  parseAgyCliManifest,
  resolveAgyCliTarget,
  resolveDefaultAgyCliInstallDir,
} from '../src/runtime/agy-cli-install.js'
import { agyCliCandidates } from '../src/runtime/binary.js'
import { createRealProxiedFetch, REAL_TESTS_ENABLED } from './helpers/real-env.js'

/** 造一个单条目 tar 块序列（不含尾部全零块，便于拼接多条目）。 */
function tarEntry(name: string, body: Buffer, typeFlag = '0'): Buffer {
  const header = Buffer.alloc(512)
  header.write(name, 0, 'utf8')
  header.write('0000644\0', 100, 'utf8')
  header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 'utf8')
  header.write(typeFlag, 156, 'utf8')
  header.write('ustar\0', 257, 'utf8')
  header.write('00', 263, 'utf8')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'utf8')
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512)
  return Buffer.concat([header, body, pad])
}

/** 造一个最小 ustar 归档，含一个名为 name 的普通文件。 */
function tarWith(name: string, body: Buffer): Buffer {
  return Buffer.concat([tarEntry(name, body, '0'), Buffer.alloc(1024)])
}

/** 造一条 PAX 扩展记录：`<len> <key>=<value>\n`。 */
function paxRecord(key: string, value: string): Buffer {
  const tail = ` ${key}=${value}\n`
  let len = Buffer.byteLength(tail) + 1
  while (Buffer.byteLength(`${len}${tail}`) !== len) {
    len = Buffer.byteLength(`${len}${tail}`)
  }
  return Buffer.from(`${len}${tail}`, 'utf8')
}

/** 把 Buffer 拆成细粒度 Web ReadableStream（模拟真实网络分片）。 */
function chunkedStream(data: Buffer, chunkSize = 17): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= data.length) {
        controller.close()
        return
      }
      const next = data.subarray(offset, Math.min(offset + chunkSize, data.length))
      offset += next.length
      controller.enqueue(new Uint8Array(next))
    },
  })
}

describe('官方 CLI 一键安装', () => {
  it('平台识别与官方 install.sh / install.ps1 一致', () => {
    expect(resolveAgyCliTarget({ platform: 'linux', arch: 'x64' })).toEqual({
      platform: 'linux_amd64',
      executable: 'agy',
    })
    expect(resolveAgyCliTarget({ platform: 'linux', arch: 'x64', isMusl: true }).platform).toBe('linux_amd64_musl')
    expect(resolveAgyCliTarget({ platform: 'linux', arch: 'arm64', isAndroid: true }).platform).toBe('android_arm64')
    expect(resolveAgyCliTarget({ platform: 'android', arch: 'arm64' })).toEqual({
      platform: 'android_arm64',
      executable: 'agy',
    })
    expect(resolveAgyCliTarget({ platform: 'darwin', arch: 'arm64' }).platform).toBe('darwin_arm64')
    expect(resolveAgyCliTarget({ platform: 'win32', arch: 'x64' })).toEqual({
      platform: 'windows_amd64',
      executable: 'agy.exe',
    })
    expect(resolveAgyCliTarget({ platform: 'win32', arch: 'arm64' })).toEqual({
      platform: 'windows_arm64',
      executable: 'agy.exe',
    })
    expect(() => resolveAgyCliTarget({ platform: 'linux', arch: 'ia32' })).toThrow(/64 位/)
    expect(() => resolveAgyCliTarget({ platform: 'win32', arch: 'ia32' })).toThrow(/64 位/)
    expect(() => resolveAgyCliTarget({ platform: 'freebsd', arch: 'x64' })).toThrow(/不支持的平台/)
  })

  it('默认安装目录按平台对齐官方脚本并与 agyCliCandidates 候选一致', () => {
    expect(resolveDefaultAgyCliInstallDir({}, '/home/alice', 'linux')).toBe('/home/alice/.local/bin')
    expect(resolveDefaultAgyCliInstallDir({}, '/Users/alice', 'darwin')).toBe('/Users/alice/.local/bin')

    const winDir = resolveDefaultAgyCliInstallDir(
      { LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local' },
      'C:\\Users\\Alice',
      'win32',
    )
    expect(winDir).toBe('C:\\Users\\Alice\\AppData\\Local\\agy\\bin')

    // 兼容 Windows 混合大小写环境变量名（如 LocalAppData）与缺省回退
    expect(resolveDefaultAgyCliInstallDir({ LocalAppData: 'D:\\LocalApp' }, 'C:\\Users\\Alice', 'win32')).toBe(
      'D:\\LocalApp\\agy\\bin',
    )
    expect(resolveDefaultAgyCliInstallDir({}, 'C:\\Users\\Alice', 'win32')).toBe(
      'C:\\Users\\Alice\\AppData\\Local\\agy\\bin',
    )

    // 安装落盘路径必须在 agyCliCandidates 的默认探测列表中（即使未加入 PATH）
    const winCandidates = agyCliCandidates({ LocalAppData: 'D:\\LocalApp' }, 'C:\\Users\\Alice', undefined, 'win32')
    expect(winCandidates).toContain('D:\\LocalApp\\agy\\bin\\agy.exe')
  })

  it('P3: resolveAgyCliTarget 缺省输入时自动探测 android 与 Linux musl', () => {
    const originalPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform')
    const originalArchDesc = Object.getOwnPropertyDescriptor(process, 'arch')
    try {
      // 1. process.platform === 'android' 时自动映射 android_<arch>
      Object.defineProperty(process, 'platform', { value: 'android', configurable: true })
      Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true })
      expect(resolveAgyCliTarget()).toEqual({ platform: 'android_arm64', executable: 'agy' })

      // 2. Linux 下根据 process.report.getReport() 自动探测 musl 与 glibc，并吞掉 getReport 异常
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
      Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })

      const reportSpy = vi.spyOn(process.report, 'getReport')
      try {
        // glibcVersionRuntime 为空 -> musl
        reportSpy.mockReturnValue({ header: { glibcVersionRuntime: '' }, sharedObjects: [] } as unknown as ReturnType<
          typeof process.report.getReport
        >)
        expect(resolveAgyCliTarget()).toEqual({ platform: 'linux_amd64_musl', executable: 'agy' })

        // sharedObjects 含 musl -> musl
        reportSpy.mockReturnValue({
          header: { glibcVersionRuntime: '2.39' },
          sharedObjects: ['/lib/ld-musl-x86_64.so.1'],
        } as unknown as ReturnType<typeof process.report.getReport>)
        expect(resolveAgyCliTarget()).toEqual({ platform: 'linux_amd64_musl', executable: 'agy' })

        // 显式 isMusl: false 优先于自动探测
        expect(resolveAgyCliTarget({ isMusl: false })).toEqual({ platform: 'linux_amd64', executable: 'agy' })

        // 正常 glibc -> linux_amd64
        reportSpy.mockReturnValue({
          header: { glibcVersionRuntime: '2.39' },
          sharedObjects: ['/lib/x86_64-linux-gnu/libc.so.6'],
        } as unknown as ReturnType<typeof process.report.getReport>)
        expect(resolveAgyCliTarget()).toEqual({ platform: 'linux_amd64', executable: 'agy' })

        // getReport 抛错时安全回退 glibc
        reportSpy.mockImplementation(() => {
          throw new Error('report unavailable')
        })
        expect(resolveAgyCliTarget()).toEqual({ platform: 'linux_amd64', executable: 'agy' })
      } finally {
        reportSpy.mockRestore()
      }
    } finally {
      if (originalPlatformDesc) Object.defineProperty(process, 'platform', originalPlatformDesc)
      if (originalArchDesc) Object.defineProperty(process, 'arch', originalArchDesc)
    }
  })

  it('只接受白名单内的 https 地址', () => {
    expect(assertAgyCliUrl('https://storage.googleapis.com/a').hostname).toBe('storage.googleapis.com')
    expect(() => assertAgyCliUrl('https://evil.example.com/a')).toThrow(/白名单/)
    expect(() => assertAgyCliUrl('http://storage.googleapis.com/a')).toThrow(/https/)
    expect(() => assertAgyCliUrl('not-a-url')).toThrow()
  })

  it('manifest 缺字段或 sha512 形态不对一律拒绝', () => {
    expect(() => parseAgyCliManifest(undefined)).toThrow(/url|sha512/)
    expect(() => parseAgyCliManifest({ url: 'https://storage.googleapis.com/a' })).toThrow()
    expect(() => parseAgyCliManifest({ url: 'https://storage.googleapis.com/a', sha512: 'abc' })).toThrow()
    const ok = parseAgyCliManifest({
      version: '1.2.3',
      url: 'https://storage.googleapis.com/a',
      sha512: 'a'.repeat(128),
    })
    expect(ok.version).toBe('1.2.3')
  })

  it('从 tar 里只取目标可执行文件，支持 PAX (x) / GNU LongName (L) 并校验边界截断', () => {
    const body = Buffer.from('#!/bin/sh\necho hi\n')
    const archive = tarWith('antigravity', body)
    expect(extractExecutableFromTar(archive, ['agy', 'antigravity']).toString()).toBe(body.toString())
    expect(() => extractExecutableFromTar(archive, ['agy'])).toThrow(/没有找到/)

    // PAX (x) 覆盖长路径与大小
    const paxPayload = Buffer.concat([
      paxRecord('path', `${'deep/'.repeat(30)}agy`),
      paxRecord('size', String(body.length)),
    ])
    const paxTar = Buffer.concat([
      tarEntry('PaxHeader/agy', paxPayload, 'x'),
      tarEntry('truncated_placeholder', body, '0'),
      Buffer.alloc(1024),
    ])
    expect(extractExecutableFromTar(paxTar, ['agy']).toString()).toBe(body.toString())

    // GNU LongName (L) 覆盖超长路径
    const longPath = `${'nested/'.repeat(25)}antigravity\0`
    const gnuTar = Buffer.concat([
      tarEntry('././@LongLink', Buffer.from(longPath, 'utf8'), 'L'),
      tarEntry('short_placeholder', body, '0'),
      Buffer.alloc(1024),
    ])
    expect(extractExecutableFromTar(gnuTar, ['agy', 'antigravity']).toString()).toBe(body.toString())

    // 截断的条目必须抛出 EXTRACT_FAILED，绝不静默返回不完整切片
    const truncated = tarEntry('agy', Buffer.alloc(1000), '0').subarray(0, 700)
    expect(() => extractExecutableFromTar(truncated, ['agy'])).toThrow(AgyCliInstallError)
  })

  it('流式解包 .tar.gz（含 PAX 扩展头与多片分块）、支持 force 覆盖升级并在校验失败或超时时清理临时文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-stream-install-'))
    try {
      const v1Body = Buffer.from('#!/bin/sh\necho agy-v1\n')
      const v2Body = Buffer.from('#!/bin/sh\necho agy-v2\n')
      const makeGz = (body: Buffer, usePax: boolean): Buffer => {
        const tar = usePax
          ? Buffer.concat([
              tarEntry('README.md', Buffer.from('ignored readme\n'), '0'),
              tarEntry('PaxHeader/agy', paxRecord('path', `${'release/'.repeat(20)}agy`), 'x'),
              tarEntry('short_name', body, '0'),
              Buffer.alloc(1024),
            ])
          : tarWith('bin/agy', body)
        return gzipSync(tar)
      }

      const v1Gz = makeGz(v1Body, true)
      const v1Sha = createHash('sha512').update(v1Gz).digest('hex')
      const v2Gz = makeGz(v2Body, false)
      const v2Sha = createHash('sha512').update(v2Gz).digest('hex')
      const manifestUrl = `${AGY_CLI_MANIFEST_BASE}/manifests/linux_amd64.json`
      const archiveUrl = 'https://storage.googleapis.com/agy-test/agy-linux-amd64.tar.gz'

      let activeVersion = '1.5.30'
      let activeSha = v1Sha
      let activeBody: Buffer = v1Gz
      const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url === manifestUrl) {
          return new Response(JSON.stringify({ version: activeVersion, url: archiveUrl, sha512: activeSha }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url === archiveUrl) {
          return new Response(chunkedStream(activeBody, 19), { status: 200 })
        }
        return new Response('not found', { status: 404 })
      }) as typeof fetch

      // 1. 首次流式安装（PAX 长路径 + 19 字节细粒度网络分片）
      const res1 = await installAgyCli({
        targetDir: dir,
        fetchImpl: fakeFetch,
        target: { platform: 'linux_amd64', executable: 'agy' },
      })
      expect(res1).toEqual({ installed: true, path: join(dir, 'agy'), version: '1.5.30' })
      expect(await readFile(join(dir, 'agy'), 'utf8')).toBe(v1Body.toString())
      if (process.platform !== 'win32') {
        expect((await stat(join(dir, 'agy'))).mode & 0o777).toBe(0o755)
      }
      expect((await readdir(dir)).some((name) => name.endsWith('.tmp'))).toBe(false)

      // 2. 默认不覆盖已存在文件，但 force: true 可原子覆盖升级到新版
      activeVersion = '1.5.31'
      activeSha = v2Sha
      activeBody = v2Gz
      const skipped = await installAgyCli({
        targetDir: dir,
        fetchImpl: fakeFetch,
        target: { platform: 'linux_amd64', executable: 'agy' },
      })
      expect(skipped.installed).toBe(false)
      expect(await readFile(join(dir, 'agy'), 'utf8')).toBe(v1Body.toString())

      const upgraded = await installAgyCli({
        targetDir: dir,
        fetchImpl: fakeFetch,
        target: { platform: 'linux_amd64', executable: 'agy' },
        force: true,
      })
      expect(upgraded).toEqual({ installed: true, path: join(dir, 'agy'), version: '1.5.31' })
      expect(await readFile(join(dir, 'agy'), 'utf8')).toBe(v2Body.toString())
      expect((await readdir(dir)).some((name) => name.endsWith('.tmp'))).toBe(false)

      // 3. 篡改数据（非合法 gzip 且 SHA-512 不匹配）报 CHECKSUM_MISMATCH，原文件完好且无 .tmp 残留
      activeBody = Buffer.from('tampered-not-even-gzip')
      await expect(
        installAgyCli({
          targetDir: dir,
          fetchImpl: fakeFetch,
          target: { platform: 'linux_amd64', executable: 'agy' },
          force: true,
        }),
      ).rejects.toMatchObject({ code: AGY_CLI_INSTALL_ERROR.CHECKSUM_MISMATCH })
      expect(await readFile(join(dir, 'agy'), 'utf8')).toBe(v2Body.toString())
      expect((await readdir(dir)).some((name) => name.endsWith('.tmp'))).toBe(false)

      // 4. 网络超时触发 DOWNLOAD_FAILED，无 .tmp 残留
      const stallingFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url === manifestUrl) {
          return new Response(JSON.stringify({ version: '1.5.32', url: archiveUrl, sha512: v2Sha }), { status: 200 })
        }
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), {
            once: true,
          })
        })
      }) as typeof fetch
      await expect(
        installAgyCli({
          targetDir: dir,
          fetchImpl: stallingFetch,
          target: { platform: 'linux_amd64', executable: 'agy' },
          force: true,
          timeoutMs: 30,
        }),
      ).rejects.toMatchObject({ code: AGY_CLI_INSTALL_ERROR.DOWNLOAD_FAILED })
      expect((await readdir(dir)).some((name) => name.endsWith('.tmp'))).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('Windows 目标直连下载 .exe 校验落盘、跳过已存在普通文件、支持 force 升级并拒绝 .zip 归档', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-win-install-'))
    try {
      const v1Exe = Buffer.from('MZ-fake-agy-exe-v1')
      const v1Sha = createHash('sha512').update(v1Exe).digest('hex')
      const v2Exe = Buffer.from('MZ-fake-agy-exe-v2-upgraded')
      const v2Sha = createHash('sha512').update(v2Exe).digest('hex')

      const manifestUrl = `${AGY_CLI_MANIFEST_BASE}/manifests/windows_amd64.json`
      let activeVersion = '1.6.3'
      let activeUrl =
        'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.3/windows-x64/cli_windows_x64.exe'
      let activeSha = v1Sha
      let activeBody = v1Exe
      let downloads = 0

      const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url === manifestUrl) {
          return new Response(JSON.stringify({ version: activeVersion, url: activeUrl, sha512: activeSha }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url === activeUrl) {
          downloads += 1
          return new Response(chunkedStream(activeBody, 5), {
            status: 200,
            headers: { 'content-length': String(activeBody.byteLength) },
          })
        }
        return new Response('not found', { status: 404 })
      }) as typeof fetch

      // 1. 首次安装 windows_amd64 -> agy.exe，并按节流上报结构化进度阶段
      const stages: string[] = []
      const progressPhases: Array<{ phase: string; percent?: number; downloadedBytes?: number; totalBytes?: number }> =
        []
      const res1 = await installAgyCli({
        targetDir: dir,
        fetchImpl: fakeFetch,
        target: resolveAgyCliTarget({ platform: 'win32', arch: 'x64' }),
        onStage: (stage) => stages.push(stage),
        onProgress: (progress) => progressPhases.push(progress),
      })
      expect(res1).toEqual({ installed: true, path: join(dir, 'agy.exe'), version: '1.6.3' })
      expect((await readFile(join(dir, 'agy.exe'))).equals(v1Exe)).toBe(true)
      expect((await readdir(dir)).some((name) => name.endsWith('.tmp'))).toBe(false)
      expect(downloads).toBe(1)
      expect(stages.some((s) => s.includes('下载 1.6.3…') && s.includes('(100%)'))).toBe(true)
      expect(stages).toContain('校验安装包…')
      expect(stages).toContain('写入安装目录…')
      expect(progressPhases[0]?.phase).toBe('manifest')
      expect(
        progressPhases.some(
          (p) =>
            p.phase === 'downloading' &&
            p.downloadedBytes === v1Exe.byteLength &&
            p.totalBytes === v1Exe.byteLength &&
            p.percent === 100,
        ),
      ).toBe(true)
      expect(progressPhases.some((p) => p.phase === 'verifying' && p.percent === 100)).toBe(true)
      expect(progressPhases.at(-1)).toMatchObject({ phase: 'writing', percent: 100 })

      // 2. 已存在（即使在 POSIX 上写入的普通文件不带 +x）不设 force 直接跳过
      const skipped = await installAgyCli({
        targetDir: dir,
        fetchImpl: fakeFetch,
        target: resolveAgyCliTarget({ platform: 'win32', arch: 'x64' }),
      })
      expect(skipped).toEqual({ installed: false, path: join(dir, 'agy.exe'), version: 'unknown' })
      expect(downloads).toBe(1)

      // 3. force: true 原子覆盖升级
      activeVersion = '1.6.4'
      activeSha = v2Sha
      activeBody = v2Exe
      const upgraded = await installAgyCli({
        targetDir: dir,
        fetchImpl: fakeFetch,
        target: resolveAgyCliTarget({ platform: 'win32', arch: 'x64' }),
        force: true,
      })
      expect(upgraded).toEqual({ installed: true, path: join(dir, 'agy.exe'), version: '1.6.4' })
      expect((await readFile(join(dir, 'agy.exe'))).equals(v2Exe)).toBe(true)
      expect((await readdir(dir)).some((name) => name.endsWith('.tmp'))).toBe(false)

      // 4. 校验不符时不覆盖原 agy.exe 且无 .tmp 残留
      activeBody = Buffer.from('MZ-tampered')
      await expect(
        installAgyCli({
          targetDir: dir,
          fetchImpl: fakeFetch,
          target: resolveAgyCliTarget({ platform: 'win32', arch: 'x64' }),
          force: true,
        }),
      ).rejects.toMatchObject({ code: AGY_CLI_INSTALL_ERROR.CHECKSUM_MISMATCH })
      expect((await readFile(join(dir, 'agy.exe'))).equals(v2Exe)).toBe(true)
      expect((await readdir(dir)).some((name) => name.endsWith('.tmp'))).toBe(false)

      // 5. 若上游意外下发 .zip，拒绝当作裸可执行文件写入
      activeUrl = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4/windows-x64/agy.zip'
      activeBody = v2Exe
      await expect(
        installAgyCli({
          targetDir: dir,
          fetchImpl: fakeFetch,
          target: resolveAgyCliTarget({ platform: 'win32', arch: 'x64' }),
          force: true,
        }),
      ).rejects.toMatchObject({ code: AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED })
      expect((await readFile(join(dir, 'agy.exe'))).equals(v2Exe)).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('目标文件已存在时直接跳过下载', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-exist-'))
    try {
      await writeFile(join(dir, 'agy'), '#!/bin/sh\n', { mode: 0o755 })
      const result = await installAgyCli({
        targetDir: dir,
        fetchImpl: (() => {
          throw new Error('不应触发网络下载')
        }) as unknown as typeof fetch,
        target: { platform: 'linux_amd64', executable: 'agy' },
      })
      expect(result.installed).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('gunzipArchive 与 installAgyCli 强制限制解压输出上限，阻断 gzip 炸弹且不误杀真实二进制', async () => {
    // 默认上限不低于 512 MiB，确保 320+ MiB 真实官方 agy 二进制不被误杀
    expect(MAX_BINARY_UNCOMPRESSED_BYTES).toBeGreaterThanOrEqual(512 * 1024 * 1024)

    const small = Buffer.from('hello-agy-archive')
    expect((await gunzipArchive(gzipSync(small), 1024)).equals(small)).toBe(true)

    // 压缩后仅几百字节、解压后 128 KiB 的全零 gzip 超过 64 KiB 上限时必须抛出 EXTRACT_FAILED
    const bombGz = gzipSync(Buffer.alloc(128 * 1024))
    expect(bombGz.byteLength).toBeLessThan(2048)
    await expect(gunzipArchive(bombGz, 64 * 1024)).rejects.toSatisfy(
      (error: unknown) => error instanceof AgyCliInstallError && error.code === AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED,
    )

    // 端到端 installAgyCli：即使 manifest 合法且 sha512 与压缩包匹配，解压超限也必须中止且不落盘
    const dir = await mkdtemp(join(tmpdir(), 'agy-bomb-'))
    try {
      const bombSha512 = createHash('sha512').update(bombGz).digest('hex')
      const manifestUrl = `${AGY_CLI_MANIFEST_BASE}/manifests/linux_amd64.json`
      const archiveUrl = 'https://storage.googleapis.com/agy-test/agy-linux-amd64.tar.gz'
      const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url === manifestUrl) {
          return new Response(JSON.stringify({ version: '9.9.9', url: archiveUrl, sha512: bombSha512 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url === archiveUrl) {
          return new Response(new Uint8Array(bombGz), { status: 200 })
        }
        return new Response('not found', { status: 404 })
      }) as typeof fetch

      await expect(
        installAgyCli({
          targetDir: dir,
          fetchImpl: fakeFetch,
          target: { platform: 'linux_amd64', executable: 'agy' },
          maxUncompressedBytes: 64 * 1024,
        }),
      ).rejects.toMatchObject({ code: AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED })

      await expect(access(join(dir, 'agy'))).rejects.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('流式下载只要持续推进就不因短空闲超时误杀，但中途停顿超限会立即失败', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-install-watchdog-'))
    try {
      const payload = Buffer.from('#!/bin/sh\necho ok\n')
      const digest = createHash('sha512').update(payload).digest('hex')
      const manifestUrl = `${AGY_CLI_MANIFEST_BASE}/manifests/linux_amd64.json`
      const binUrl = 'https://storage.googleapis.com/antigravity-releases/agy-slow'

      // 1. 分 4 片每片间隔 80ms（总耗时 >320ms > timeoutMs=240ms），因每片都重置空闲计时器应成功安装（留足 CI 调度余量）
      const slowChunks = [payload.subarray(0, 4), payload.subarray(4, 8), payload.subarray(8, 12), payload.subarray(12)]
      const steadyFetch = (async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === manifestUrl) {
          return new Response(JSON.stringify({ version: '1.5.30', url: binUrl, sha512: digest }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            for (const part of slowChunks) {
              await new Promise((r) => setTimeout(r, 80))
              controller.enqueue(new Uint8Array(part))
            }
            controller.close()
          },
        })
        return new Response(stream, { status: 200 })
      }) as typeof fetch

      const ok = await installAgyCli({
        targetDir: dir,
        fetchImpl: steadyFetch,
        target: { platform: 'linux_amd64', executable: 'agy' },
        timeoutMs: 240,
        downloadTimeoutMs: 5_000,
      })
      expect(ok.installed).toBe(true)

      // 2. 流中途卡死无数据超过 idle timeoutMs=80ms -> 立即中止并抛 DOWNLOAD_FAILED
      const stalledFetch = (async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === manifestUrl) {
          return new Response(JSON.stringify({ version: '1.5.30', url: binUrl, sha512: digest }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(payload.subarray(0, 4)))
            // 故意挂起不再推送也不 close
          },
        })
        return new Response(stream, { status: 200 })
      }) as typeof fetch

      await expect(
        installAgyCli({
          targetDir: dir,
          fetchImpl: stalledFetch,
          target: { platform: 'linux_amd64', executable: 'agy' },
          force: true,
          timeoutMs: 80,
          downloadTimeoutMs: 5_000,
        }),
      ).rejects.toMatchObject({ code: AGY_CLI_INSTALL_ERROR.DOWNLOAD_FAILED })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(!REAL_TESTS_ENABLED)(
    '实机拉取官方 release manifest（含当前平台与 Windows 64 位）并通过地址白名单与 sha512 校验',
    async () => {
      const realFetch = createRealProxiedFetch()
      try {
        const targets = [
          resolveAgyCliTarget(),
          resolveAgyCliTarget({ platform: 'win32', arch: 'x64' }),
          resolveAgyCliTarget({ platform: 'win32', arch: 'arm64' }),
        ]
        const uniquePlatforms = [...new Set(targets.map((item) => item.platform))]
        for (const platform of uniquePlatforms) {
          const resp = await realFetch(`${AGY_CLI_MANIFEST_BASE}/manifests/${platform}.json`, {
            redirect: 'error',
          })
          expect(resp.ok, `官方 manifest (${platform}) 返回 HTTP ${resp.status}`).toBe(true)
          const manifest = parseAgyCliManifest(await resp.json())
          expect(manifest.version.length).toBeGreaterThan(0)
          expect(manifest.sha512).toMatch(/^[a-f0-9]{128}$/)
          expect(assertAgyCliUrl(manifest.url).hostname).toBe('storage.googleapis.com')
        }
      } finally {
        await realFetch.close()
      }
    },
    30_000,
  )
})
