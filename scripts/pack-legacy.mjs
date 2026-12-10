// Собирает локальный совместимый архив, не изменяя исходники и рабочий dist.
import assert from 'node:assert/strict'
import { execFileSync, execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const stage = mkdtempSync(join(tmpdir(), 'dsh-legacy-pack-'))
console.log(`Изолированный каталог: ${stage}`)
const modern = '@devos-dsh/dsh-antigravity-acp-ru'
const legacy = 'dsh-bundle-antigravity-acp'
const version = process.argv[2]
assert.match(version ?? '', /^\d+\.\d+\.\d+-ru\.\d+$/, 'Укажите отдельную версию вида 1.2.5-ru.1')
for (const name of ['src', 'tsconfig.json', 'tsconfig.build.json', 'scripts/build-client.mjs', 'cordis.patch.yml', 'locale', 'docs', 'README.md', 'icon.svg', 'LICENSE', 'package.json']) {
  cpSync(join(root, name), join(stage, name), { recursive: true })
}

// Заменяет только полное npm-имя в текстовых файлах копии, до компиляции клиента и хоста.
function rewrite(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) rewrite(path)
    else if (/\.(?:tsx?|mjs|json|ya?ml|md|svg)$/.test(entry.name)) {
      const text = readFileSync(path, 'utf8')
      if (text.includes(modern)) writeFileSync(path, text.replaceAll(modern, legacy))
    }
  }
}
rewrite(stage)
const text = name => readFileSync(join(stage, name), 'utf8')
const manifest = JSON.parse(text('package.json'))
assert.equal(manifest.name, legacy)
manifest.version = version
writeFileSync(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
symlinkSync(join(root, 'node_modules'), join(stage, 'node_modules'), 'junction')
const opts = { cwd: stage, stdio: 'inherit' }
execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json'], opts)
execFileSync(process.execPath, ['scripts/build-client.mjs'], opts)
assert.match(text('cordis.patch.yml'), /^\s*name: ['"]?dsh-bundle-antigravity-acp['"]?\s*$/m)
assert.match(text('cordis.patch.yml'), /^\s*- id: llm-antigravity-acp\s*$/m)
assert.match(text('dist/client.js'), /id: ['"]dsh-bundle-antigravity-acp['"]/)
for (const [key, value] of Object.entries({ PACKAGE_NAME: legacy, REMOTE_SERVICE_NAME: 'antigravity', PROVIDER_ID: 'antigravity-acp', SETTINGS_ENTRY_ID: 'llm-antigravity-acp' })) {
  assert(text('dist/shared/rpc-contract.js').includes(`const ${key} = '${value}'`), key)
}
assert.match(text('dist/protocol/agent-link.js'), /AGY_CLIENT_INFO\s*=\s*\{ name: ['"]dsh-bundle-antigravity-acp['"]/)
assert(!text('dist/client.js').includes(modern))
const [pack] = JSON.parse(execSync('npm pack --ignore-scripts --json', { cwd: stage, encoding: 'utf8', maxBuffer: 8 << 20 }))
assert.equal(pack.name, legacy)
assert.equal(pack.version, version)
for (const filename of ['dist/index.js', 'dist/client.js', 'dist/shared/rpc-contract.js', 'cordis.patch.yml', 'locale/ru.json']) assert(pack.files.some(f => f.path === filename), filename)
const archive = join(stage, pack.filename)
console.log(`Архив: ${archive}\nSHA256: ${createHash('sha256').update(readFileSync(archive)).digest('hex')}`)
