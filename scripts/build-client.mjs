/**
 * 使用 rolldown 将 `src/client/index.tsx` 打包成 DSH `window.__ModuleLoader__.load` 单文件 `dist/client.js`。
 * 外部化 React 19 共享模块表基线（`react` / `react/jsx-runtime` / `react-dom` / `react-dom/client`），
 * 从 `package.json` 读取包名并静态断言产物不包含任何 Node 原生模块导入（含 `node:*` 与裸内置名）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rolldown } from 'rolldown'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const entry = join(root, 'src', 'client', 'index.tsx')
const outFile = join(root, 'dist', 'client.js')
const mapFile = `${outFile}.map`

const NODE_BUILTINS = new Set(
  builtinModules.flatMap((name) => (name.startsWith('node:') ? [name, name.slice(5)] : [name, `node:${name}`])),
)

const bundle = await rolldown({
  input: entry,
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
  platform: 'browser',
  transform: {
    jsx: { runtime: 'automatic' },
  },
})

const banner = [
  '/* Generated from src/client/index.tsx via scripts/build-client.mjs */',
  'window.__ModuleLoader__.load({',
  `  id: ${JSON.stringify(pkg.name)},`,
  '  factory: (require) => {',
  '    const exports = {};',
  '    const module = { exports };',
].join('\n')

const footer = [
  '    return module.exports && module.exports.__esModule ? module.exports.default : module.exports;',
  '  },',
  '});',
].join('\n')

const { output } = await bundle.generate({
  entryFileNames: 'client.js',
  format: 'cjs',
  exports: 'auto',
  sourcemap: true,
  banner,
  footer,
})
await bundle.close()

const chunk = output.find((item) => item.type === 'chunk')
if (!chunk) throw new Error('rolldown 未生成客户端代码产物')

for (const match of chunk.code.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) {
  const spec = match[1]
  if (spec && NODE_BUILTINS.has(spec)) {
    throw new Error(`客户端产物禁止引用 Node 原生模块：${spec}`)
  }
}

mkdirSync(dirname(outFile), { recursive: true })
writeFileSync(outFile, chunk.code, 'utf8')
if (chunk.map) {
  writeFileSync(mapFile, chunk.map.toString(), 'utf8')
}
console.log(`Built ${outFile} (${Buffer.byteLength(chunk.code, 'utf8')} bytes)`)
