import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { describe, expect, it } from 'vitest'

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  name: string
  version: string
  icon?: string
  exports?: Record<string, string>
  files?: string[]
  engines?: { node?: string; dsh?: string }
  devDependencies: Record<string, string>
  peerDependencies?: Record<string, string>
  dsh?: { client?: { inject?: string[]; platform?: string } }
}

/** 宿主判定用到的 peer 名判定。 */
function isHostCheckedPeer(name: string): boolean {
  return name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')
}

// 与 dsh-app-boot 的版本门禁保持一致，包含预发布版。
function satisfies(version: string, range: string): boolean {
  return semver.satisfies(version, range, { includePrerelease: true })
}

describe('宿主兼容性声明', () => {
  const peers = Object.entries(manifest.peerDependencies ?? {}).filter(([name]) => isHostCheckedPeer(name))

  it('至少声明了本包真正依赖的宿主服务（dsh-llm / dsh-subprocess / dsh-typert-protocol）', () => {
    const names = peers.map(([name]) => name)
    expect(names).toContain('@deepseek-ai/dsh-llm')
    expect(names).toContain('@deepseek-ai/dsh-subprocess')
    expect(names).toContain('@deepseek-ai/dsh-typert-protocol')
  })

  it('宿主与 SDK peers 只接受 0.4.0-rc.1 起的 0.4 系列', () => {
    const target = '^0.4.0-rc.1'
    expect(manifest.engines?.dsh).toBe(target)
    for (const [name, range] of peers) expect(range, name).toBe(target)
    for (const version of ['0.4.0-rc.1', '0.4.0-rc.2', '0.4.0', '0.4.9']) {
      expect(satisfies(version, target), version).toBe(true)
    }
    for (const version of [
      '0.3.0-rc.5',
      '0.3.9',
      '0.4.0-alpha.2',
      '0.4.0-alpha.3',
      '0.4.0-rc.0',
      '0.5.0-0',
      '0.5.0-alpha.1',
      '0.5.0',
      '1.0.0',
    ]) {
      expect(satisfies(version, target), version).toBe(false)
    }
  })

  it('编译基线与宿主门禁一致，使用新版 Cordis 和组件库', () => {
    const dev = manifest.devDependencies
    for (const [name, version] of Object.entries(dev)) {
      if (isHostCheckedPeer(name)) expect(version, name).toBe('0.4.0-rc.1')
    }
    expect(dev['dsh-provider-ui']).toBe('2.0.0')
    expect(dev['@deepseek-ai/cordis']).toBe('4.3.0')
    expect(manifest.peerDependencies?.['@deepseek-ai/cordis']).toBe('^4.3.0')
  })

  it('客户端注入清单覆盖本包实际用到的客户端包', () => {
    const inject = manifest.dsh?.client?.inject ?? []
    for (const pkg of [
      '@deepseek-ai/dsh-client-ui-settings',
      '@deepseek-ai/dsh-client-ui-model-selection',
      '@deepseek-ai/dsh-api-remotes',
    ]) {
      expect(inject).toContain(pkg)
    }
    expect(inject).not.toContain('@deepseek-ai/dsh-client-ui-slots')
  })

  it('engines.node 与 DSH 自身的 Node 要求一致（排除 25.x 等非受支持版本）', () => {
    expect(manifest.engines?.node).toBe('^24.22.3 || >=26.13.1')
    const range = manifest.engines!.node!
    for (const version of ['24.22.3', '24.23.0', '24.99.9', '26.13.1', '26.14.0', '27.0.0']) {
      expect(satisfies(version, range), `Node ${version} 应满足 ${range}`).toBe(true)
    }
    for (const version of ['24.22.2', '24.21.0', '25.0.0', '25.9.9', '26.13.0', '22.19.0', '23.11.0']) {
      expect(satisfies(version, range), `Node ${version} 不应满足 ${range}`).toBe(false)
    }
  })

  it('声明图标与多语言展示元数据', () => {
    expect(manifest.icon).toBe('./icon.svg')
    expect(manifest.exports?.['./icon']).toBe('./icon.svg')
    expect(manifest.exports?.['./locale/*.json']).toBe('./locale/*.json')
    expect(manifest.files).toContain('icon.svg')
    expect(manifest.files).toContain('locale/*.json')
    expect(existsSync(join(root, 'icon.svg'))).toBe(true)

    for (const lang of ['en', 'zh']) {
      const parsed = JSON.parse(readFileSync(join(root, 'locale', `${lang}.json`), 'utf8')) as {
        meta?: { title?: string; description?: string }
      }
      expect(parsed.meta?.title?.length).toBeGreaterThan(0)
      expect(parsed.meta?.description?.length).toBeGreaterThan(0)
    }
  })
})
